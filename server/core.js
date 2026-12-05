// Shared by the local Express server (server/index.js) and the Vercel functions (api/).
import { readFileSync, existsSync } from "node:fs";
import { Contract, JsonRpcProvider, Wallet, ethers } from "ethers";
import { CHAINS } from "../web/chains.js";
import { SOURCE, mockAnswer, tweetIdAt } from "../shared/answer.js";

// Public Anvil test keys, local chain only. #0 funds wallets, #9 is the mock attestor.
const ANVIL_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const MOCK_ATTESTOR_KEY = "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6";

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function readEnv() {
  const env = {
    appId: process.env.PRIMUS_APP_ID?.trim(),
    appSecret: process.env.PRIMUS_APP_SECRET?.trim(),
    templateId: process.env.PRIMUS_TEMPLATE_ID?.trim() || SOURCE.templateId || "",
    // Local runs default to Anvil, Vercel deployments to BNB Smart Chain Testnet.
    chainId: Number(process.env.CHAIN_ID || (process.env.VERCEL ? 97 : 31337)),
  };
  if (!CHAINS[env.chainId]) throw new HttpError(500, `CHAIN_ID ${env.chainId} is not supported.`);
  return env;
}

export function readDeployment(chainId) {
  const file = new URL(`../contracts/deployments/${chainId}.json`, import.meta.url);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

const isLocal = (env) => env.chainId === 31337;

export function getConfig() {
  const env = readEnv();
  const deployment = readDeployment(env.chainId);
  return {
    appId: env.appId ?? null, // public, the browser SDK needs it
    templateId: env.templateId || null,
    realProofs: Boolean(env.appId && env.appSecret && env.templateId),
    mockProofs: isLocal(env) && Boolean(deployment?.devRegistry),
    chain: CHAINS[env.chainId],
    askpot: deployment?.askpot ?? null,
    handleRegistry: deployment?.handleRegistry ?? null,
    devRegistry: Boolean(deployment?.devRegistry),
    proofWindow: deployment?.proofWindow ?? null,
    deployBlock: deployment?.deployBlock ?? 0,
    dataSourceUrl: SOURCE.dataSourceUrl,
    sourceUrl: process.env.SOURCE_URL?.trim() || null,
    handleSealUrl: process.env.HANDLESEAL_URL?.trim() || "https://handleseal.vercel.app",
  };
}

/// Same output as PrimusZKTLS.sign() in @primuslabs/zktls-js-sdk 0.3.15 (checked in HandleSeal's
/// test/sign-compat.js): an EIP-191 signature, made with the appSecret, over keccak256 of the request.
export async function primusSign(appSecret, signParams) {
  const wallet = new ethers.Wallet(appSecret);
  const appSignature = await wallet.signMessage(ethers.keccak256(ethers.toUtf8Bytes(signParams)));
  return JSON.stringify({ attRequest: JSON.parse(signParams), appSignature });
}

/// Signs a zkTLS request, but only for this app, this template and a real wallet,
/// so the secret cannot be used to sign anything else.
export async function signRequest(signParams) {
  if (typeof signParams !== "string" || signParams.length > 8000) throw new HttpError(400, "signParams must be a string");
  let request;
  try {
    request = JSON.parse(signParams);
  } catch {
    throw new HttpError(400, "signParams is not valid JSON");
  }
  const env = readEnv();
  if (!env.appId || !env.appSecret || !env.templateId) throw new HttpError(503, "Real proofs are not set up on this server yet");
  if (request.appId !== env.appId) throw new HttpError(400, "Wrong appId");
  if (request.attTemplateID !== env.templateId) throw new HttpError(400, "Wrong template");
  if (!ethers.isAddress(request.userAddress) || request.userAddress === ethers.ZeroAddress) {
    throw new HttpError(400, "A wallet address is required");
  }
  return { signResult: await primusSign(env.appSecret, signParams) };
}

// ---------------------------------------------------------------------------
// Local chain only
// ---------------------------------------------------------------------------

function localOnly() {
  const env = readEnv();
  const deployment = readDeployment(env.chainId);
  if (!isLocal(env) || !deployment?.devRegistry) throw new HttpError(404, "Only available on the local chain");
  return deployment;
}

const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const ID_RE = /^\d{1,20}$/;

/// An answer proof shaped like a real one, signed by the mock attestor that only local deployments trust.
/// The reply id is `tweetId` when given, else made from the chain clock (minus `minutesAgo`), like a tweet posted then.
export async function mockProof(body = {}) {
  localOnly();
  const { address, author, replyTo } = body;
  const minutesAgo = Number(body.minutesAgo ?? 0);
  if (!ethers.isAddress(address)) throw new HttpError(400, "Invalid address");
  if (!HANDLE_RE.test(String(author ?? ""))) throw new HttpError(400, "Invalid handle");
  if (!ID_RE.test(String(replyTo ?? ""))) throw new HttpError(400, "Invalid tweet id");
  if (!Number.isInteger(minutesAgo) || minutesAgo < 0 || minutesAgo > 60 * 24 * 60) throw new HttpError(400, "Invalid time");
  // Use the chain clock, so proofs match the time the contract sees (Anvil can be ahead after time jumps).
  const block = await new JsonRpcProvider(CHAINS[31337].rpcUrl).getBlock("latest");
  const nowMs = Math.max(Date.now(), block.timestamp * 1000);
  if (body.tweetId != null && !ID_RE.test(String(body.tweetId))) throw new HttpError(400, "Invalid tweet id");
  const tweetId = body.tweetId != null ? String(body.tweetId) : tweetIdAt(nowMs - minutesAgo * 60_000, Math.floor(Math.random() * 4096));
  return { attestation: mockAnswer({ attestorKey: MOCK_ATTESTOR_KEY, recipient: address, author, replyTo, tweetId, timestampMs: nowMs }) };
}

/// Sends 1 test ETH and, when given, writes a handle into the local dev registry.
export async function setupLocal(body = {}) {
  const deployment = localOnly();
  const { address, handle } = body;
  if (!ethers.isAddress(address)) throw new HttpError(400, "Invalid address");
  if (handle != null && !HANDLE_RE.test(String(handle))) throw new HttpError(400, "Invalid handle");
  const wallet = new Wallet(ANVIL_KEY, new JsonRpcProvider(CHAINS[31337].rpcUrl));
  const tx = await wallet.sendTransaction({ to: address, value: ethers.parseEther("1") });
  await tx.wait();
  if (handle) {
    const registry = new Contract(deployment.handleRegistry, ["function setHandle(address,string)"], wallet);
    await (await registry.setHandle(address, handle)).wait();
  }
  return { ok: true };
}

/// Local chain only: moves the chain clock forward, to try deadlines without waiting.
export async function warpLocal(body = {}) {
  localOnly();
  const seconds = Number(body.seconds);
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > 400 * 86400) throw new HttpError(400, "Invalid seconds");
  const rpc = new JsonRpcProvider(CHAINS[31337].rpcUrl);
  await rpc.send("evm_increaseTime", [seconds]);
  await rpc.send("evm_mine", []);
  return { ok: true };
}

export function errorResponse(err) {
  if (err instanceof HttpError) return { status: err.status, body: { error: err.message } };
  console.error(err);
  return { status: 500, body: { error: "Server error" } };
}
