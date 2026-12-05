import { PrimusZKTLS } from "@primuslabs/zktls-js-sdk";
import { BrowserProvider, Contract, JsonRpcProvider, Wallet, formatEther, getAddress, parseEther } from "ethers";
import { ASKPOT_ABI, REGISTRY_ABI, ERROR_TEXT, toAttestationStruct } from "./abi.js";
import { checkReplyLink, parseTweetUrl, readAnswer, tweetTime } from "../shared/answer.js";

const $ = (id) => document.getElementById(id);
const INSTALL_URL = "https://chromewebstore.google.com/detail/pado/oeiomhmbaapihbilkfkhmlajkeegnjhe";
const ZERO = "0x0000000000000000000000000000000000000000";
const STATUS = { Open: 0, Answered: 1 };
// Public Anvil test keys #1 to #4, local chain only (pick one with ?wallet=1..4).
const ANVIL_KEYS = [
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
];

const state = {
  config: null,
  rpc: null,
  reader: null,
  registry: null,
  signer: null,
  account: null,
  handle: null,
  credit: 0n,
  chainOffset: 0, // chain time minus local time, in seconds
  asks: [],
  backed: new Map(), // id -> wei this wallet put in (still refundable)
  filter: "all",
  primus: new PrimusZKTLS(),
  primusReady: false,
  busy: false,
  cardStatus: new Map(), // id -> [text, tone]
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const now = () => Math.floor(Date.now() / 1000 + state.chainOffset);
const sym = () => state.config?.chain.currency.symbol ?? "tBNB";
const fmtAmount = (wei) => `${Number(formatEther(wei)).toLocaleString("en-US", { maximumFractionDigits: 5 })} ${sym()}`;
const isLocal = () => state.config?.chain.id === 31337;

function fmtDuration(s) {
  s = Math.max(0, Math.round(s));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${String(h).padStart(2, "0")}h`;
  if (h) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${s}s`;
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}

function setStatus(id, text, tone = "") {
  const node = $(id);
  node.className = `status ${tone}`.trim();
  node.replaceChildren(...[text].flat().filter(Boolean));
}

let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 3200);
}

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

function explain(err) {
  const name = err?.revert?.name || err?.info?.error?.data?.name;
  if (name && ERROR_TEXT[name]) return ERROR_TEXT[name];
  const data = err?.data || err?.info?.error?.data || err?.error?.data;
  if (typeof data === "string" && data.startsWith("0x")) {
    try {
      const parsed = state.reader.interface.parseError(data);
      if (parsed && ERROR_TEXT[parsed.name]) return ERROR_TEXT[parsed.name];
    } catch {}
  }
  const msg = err?.shortMessage || err?.message || String(err);
  if (/user rejected|denied|ACTION_REJECTED/i.test(msg) || err?.code === "ACTION_REJECTED") return "Cancelled in the wallet";
  if (/insufficient funds/i.test(msg)) return `Not enough ${sym()} for this, including gas`;
  if (/Invalid signature/i.test(msg)) return "The proof signature is not from a trusted Primus attestor";
  return msg.replace(/\.$/, "").slice(0, 220);
}

// ---------------------------------------------------------------------------
// Chain and wallet
// ---------------------------------------------------------------------------

async function syncClock() {
  try {
    const block = await state.rpc.getBlock("latest");
    state.chainOffset = block.timestamp - Date.now() / 1000;
  } catch {}
}

async function connect() {
  const { chain } = state.config;
  const testIndex = Number(new URLSearchParams(location.search).get("wallet") || 0);
  try {
    if (isLocal() && (testIndex || !window.ethereum)) {
      const key = ANVIL_KEYS[(testIndex || 1) - 1] ?? ANVIL_KEYS[0];
      state.signer = new Wallet(key, state.rpc);
    } else {
      if (!window.ethereum) throw new Error("No wallet found. Install MetaMask or Rabby");
      const provider = new BrowserProvider(window.ethereum);
      await provider.send("eth_requestAccounts", []);
      await switchChain(chain);
      state.signer = await new BrowserProvider(window.ethereum).getSigner();
    }
    state.account = getAddress(await state.signer.getAddress());
    await refreshMe();
    render();
  } catch (err) {
    toast(explain(err));
  }
}

async function switchChain(chain) {
  const hex = `0x${chain.id.toString(16)}`;
  const current = await window.ethereum.request({ method: "eth_chainId" });
  if (current === hex) return;
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (err) {
    if (err.code !== 4902) throw err;
    await window.ethereum.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId: hex, chainName: chain.name, rpcUrls: [chain.rpcUrl], nativeCurrency: chain.currency, blockExplorerUrls: chain.explorer ? [chain.explorer] : [] }],
    });
  }
}

function disconnect() {
  Object.assign(state, { signer: null, account: null, handle: null, credit: 0n, backed: new Map() });
  render();
}

async function refreshMe() {
  if (!state.account) return;
  const [handle, credit] = await Promise.all([
    state.registry ? state.registry.handleOf(state.account).catch(() => "") : "",
    state.reader ? state.reader.credit(state.account).catch(() => 0n) : 0n,
  ]);
  state.handle = handle || null;
  state.credit = credit;
  await refreshBacked();
}

async function writer() {
  if (!state.signer) throw new Error("Connect a wallet first");
  if (window.ethereum && state.signer.provider instanceof BrowserProvider) {
    await switchChain(state.config.chain);
    state.signer = await new BrowserProvider(window.ethereum).getSigner();
  }
  return new Contract(state.config.askpot, ASKPOT_ABI, state.signer);
}

/// Runs a contract call: a static call first (shows contract errors before paying gas), then the transaction.
async function send(method, args, opts, onStatus) {
  const c = await writer();
  onStatus("Checking with the contract…", "busy");
  await c[method].staticCall(...args, opts ?? {});
  onStatus("Confirm in your wallet…", "busy");
  const tx = await c[method](...args, opts ?? {});
  onStatus("Waiting for the block…", "busy");
  const receipt = await tx.wait();
  return { tx, receipt };
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

function toAsk(id, a) {
  return {
    id: Number(id),
    asker: a.asker,
    handle: a.handle,
    questionId: a.questionId.toString(),
    createdAt: Number(a.createdAt),
    deadline: Number(a.deadline),
    pot: a.pot,
    backers: Number(a.backers),
    status: Number(a.status),
    answerId: a.answerId.toString(),
    paidTo: a.paidTo,
  };
}

async function refreshAsks() {
  if (!state.reader) return;
  const [ids, list] = await state.reader.recentAsks(0, 50);
  state.asks = ids.map((id, i) => toAsk(id, list[i]));
}

async function refreshBacked() {
  state.backed = new Map();
  if (!state.account || !state.reader) return;
  const amounts = await Promise.all(state.asks.map((a) => state.reader.backed(a.id, state.account).catch(() => 0n)));
  state.asks.forEach((a, i) => amounts[i] > 0n && state.backed.set(a.id, amounts[i]));
}

async function refreshAll() {
  await Promise.all([syncClock(), refreshAsks().catch((e) => console.warn(e))]);
  await refreshMe().catch(() => {});
  render();
}

const sameHandle = (a, b) => Boolean(a && b) && a.toLowerCase() === b.toLowerCase();
const tweetUrl = (handle, id) => `https://x.com/${handle || "i/web"}/status/${id}`;

// ---------------------------------------------------------------------------
// Ask and back
// ---------------------------------------------------------------------------

function onTweetInput() {
  const parsed = parseTweetUrl($("f-tweet").value);
  $("f-tweet").setCustomValidity(!$("f-tweet").value.trim() || parsed ? "" : "Paste a link like https://x.com/you/status/123…");
}

async function create(e) {
  e.preventDefault();
  if (state.busy) return;
  const status = (t, tone) => setStatus("create-status", t, tone);
  try {
    if (!state.account) return status("Connect a wallet first", "warn");
    const parsed = parseTweetUrl($("f-tweet").value);
    if (!parsed) return status("Paste the link of your question tweet, like https://x.com/you/status/123…", "warn");
    const handle = $("f-handle").value.trim().replace(/^@/, "");
    if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) return status("Enter the X handle that should reply", "warn");
    if (parsed.handle && sameHandle(parsed.handle, handle)) return status("The question tweet is by that same handle. Link your own question tweet", "warn");
    const amountText = $("f-amount").value.trim();
    if (!(Number(amountText) > 0)) return status("Enter an amount above zero", "warn");
    const posted = tweetTime(parsed.id);
    if (posted > now() + 600) return status("That tweet id does not look right", "warn");
    state.busy = true;
    render();
    const { receipt } = await send("ask", [handle, BigInt(parsed.id), BigInt($("f-duration").value)], { value: parseEther(amountText) }, status);
    const log = receipt.logs.map((l) => state.reader.interface.parseLog(l)).find((l) => l?.name === "Asked");
    const id = log ? Number(log.args.id) : null;
    status(id != null ? `Pot #${id} is open. Share it with @${handle}` : "Pot open", "ok");
    toast("Pot open");
    await refreshAll();
    if (id != null) document.getElementById(`c-${id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (err) {
    status(explain(err), "err");
  } finally {
    state.busy = false;
    render();
  }
}

function cardStatus(a) {
  return (t, tone) => {
    state.cardStatus.set(a.id, [t, tone]);
    const node = document.querySelector(`#c-${a.id} .status`);
    if (node) {
      node.className = `status ${tone || ""}`.trim();
      node.textContent = t;
    }
  };
}

async function simpleAction(a, method, args, opts, done) {
  if (state.busy) return;
  const status = cardStatus(a);
  state.busy = true;
  render();
  try {
    await send(method, args, opts, status);
    status(done, "ok");
    toast(done);
    await refreshAll();
  } catch (err) {
    status(explain(err), "err");
  } finally {
    state.busy = false;
    render();
  }
}

function backPot(a, input) {
  const text = input.value.trim();
  if (!(Number(text) > 0)) return cardStatus(a)("Enter an amount above zero", "warn");
  return simpleAction(a, "back", [a.id], { value: parseEther(text) }, "Added to the pot");
}

// ---------------------------------------------------------------------------
// Proving the reply
// ---------------------------------------------------------------------------

const PASTE_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? "Cmd+V" : "Ctrl+V";
document.querySelectorAll(".paste-key").forEach((k) => (k.textContent = PASTE_KEY));

/// Two steps in one dialog: paste and check the reply link, then see how to open it in the X tab.
/// Resolves to the checked link (with a promise telling if it was copied), or null if cancelled.
function askReplyLink(a) {
  const dialog = $("claim-dialog");
  const input = $("claim-link");
  const error = $("claim-error");
  const mock = state.config.mockProofs;
  input.value = "";
  error.textContent = "";
  $("claim-stage-link").hidden = false;
  $("claim-stage-guide").hidden = true;
  $("claim-go").textContent = mock ? "Check link and sign test proof" : "Check link";
  $("claim-next").textContent = mock ? "Local chain: a test attestor signs a proof for this link" : "";
  const check = () =>
    checkReplyLink(input.value, { askedHandle: a.handle, myHandle: state.handle, createdAt: a.createdAt, deadline: a.deadline, questionId: a.questionId });
  let checked = null;
  let copied = Promise.resolve(false);
  return new Promise((resolve) => {
    const onGo = (e) => {
      const result = check();
      if (result.error) {
        e.preventDefault();
        error.textContent = result.error;
        input.focus();
        return;
      }
      checked = { ...result, url: input.value.trim() };
      if (mock) return; // closes the dialog with "ok"
      e.preventDefault();
      $("claim-stage-link").hidden = true;
      $("claim-stage-guide").hidden = false;
      $("claim-link-echo").textContent = checked.url;
      $("claim-start").focus();
    };
    // Copy inside the click, while the browser still counts it as a user action.
    const onStart = () => (copied = copyText(checked.url));
    const onInput = () => (error.textContent = "");
    $("claim-go").addEventListener("click", onGo);
    $("claim-start").addEventListener("click", onStart);
    input.addEventListener("input", onInput);
    dialog.addEventListener(
      "close",
      () => {
        $("claim-go").removeEventListener("click", onGo);
        $("claim-start").removeEventListener("click", onStart);
        input.removeEventListener("input", onInput);
        resolve(dialog.returnValue === "ok" && checked ? { ...checked, copied } : null);
      },
      { once: true },
    );
    dialog.returnValue = "";
    dialog.showModal();
    input.focus();
  });
}

function showDock(link) {
  $("dock").hidden = false;
  $("dock-copy").onclick = async () => toast((await copyText(link.url)) ? "Link copied" : `Copy this link: ${link.url}`);
}

const hideDock = () => ($("dock").hidden = true);

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

async function proveReply(a, link, onStatus) {
  const { config } = state;
  if (config.mockProofs) {
    onStatus("Signing the test proof…", "busy");
    const { attestation } = await api("/api/dev/mock-proof", { address: state.account, author: link.handle, replyTo: a.questionId, tweetId: link.id });
    return attestation;
  }
  if (!config.realProofs) throw new Error("Real proofs are not set up on this server yet");
  if (!window.primus) throw new Error("Install the Primus extension in Chrome, then reload this page");
  const copied = await link.copied;
  if (!state.primusReady) {
    onStatus("Connecting to the Primus extension…", "busy");
    await state.primus.init(config.appId);
    state.primusReady = true;
  }
  onStatus("Preparing the proof request…", "busy");
  const request = state.primus.generateRequestParams(config.templateId, state.account);
  request.setAttMode({ algorithmType: "proxytls" });
  request.setCloseDataSourceOnProofComplete(true);
  const { signResult } = await api("/api/sign", { signParams: request.toJsonString() });
  onStatus(
    copied
      ? `Link copied. In the X tab, click the address bar, press ${PASTE_KEY}, then Enter. Wait for Primus to finish`
      : `In the X tab, open this link in the address bar, then wait for Primus to finish: ${link.url}`,
    "busy",
  );
  showDock(link);
  let attestation;
  try {
    attestation = await state.primus.startAttestation(signResult);
  } finally {
    hideDock();
  }
  if (["localhost", "127.0.0.1"].includes(location.hostname)) api("/api/dev/last-proof", attestation).catch(() => {});
  if (!state.primus.verifyAttestation(attestation)) throw new Error("The proof signature did not check out");
  if (getAddress(attestation.recipient) !== state.account) throw new Error("The proof was made for a different wallet");
  return attestation;
}

async function claim(a) {
  const status = cardStatus(a);
  if (state.busy) return;
  const link = await askReplyLink(a);
  if (!link) return;
  state.busy = true;
  render();
  try {
    const attestation = await proveReply(a, link, status);
    const got = readAnswer(attestation);
    if (got.tweetId !== link.id) {
      throw new Error(`Primus proved tweet ${got.tweetId || "?"}, not the link you pasted. Try again and open your reply link in the X tab that opens`);
    }
    if (!sameHandle(got.author, a.handle)) throw new Error(`The proven tweet is by @${got.author || "?"}, not @${a.handle}`);
    if (got.replyTo !== a.questionId) throw new Error("This tweet does not reply to the question of this pot. Reply to the question tweet itself, then paste that reply");
    await send("claim", [a.id, toAttestationStruct(attestation)], null, status);
    status("Reply proven, the pot is yours", "ok");
    toast("Pot claimed");
    await refreshAll();
  } catch (err) {
    status(explain(err), "err");
  } finally {
    state.busy = false;
    render();
  }
}

async function withdraw() {
  try {
    state.busy = true;
    render();
    await send("withdraw", [], null, () => {});
    toast("Withdrawn");
    await refreshAll();
  } catch (err) {
    toast(explain(err));
  } finally {
    state.busy = false;
    render();
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function sealHint() {
  const url = state.config.handleSealUrl;
  return ["No X handle sealed to this wallet. You only need one to collect pots asked to you: ", el("a", { href: url, target: "_blank", rel: "noreferrer" }, "seal it on HandleSeal"), ", then reload"];
}

function render() {
  const { config } = state;
  if (!config) return;
  const connected = Boolean(state.account);

  $("connect").hidden = connected;
  $("who").hidden = !connected;
  if (connected) {
    $("who-addr").textContent = short(state.account);
    $("who-handle").textContent = state.handle ? `@${state.handle}` : "";
  }
  $("net").hidden = false;
  $("net").textContent = config.chain.name;

  $("me").hidden = !connected;
  if (connected) {
    $("me-handle").textContent = state.handle ? `@${state.handle}` : "Not sealed";
    $("me-note").replaceChildren(
      ...(state.handle
        ? [`Sealed to ${short(state.account)} on ${config.devRegistry ? "the local test registry" : "HandleSeal"}. Pots asked to @${state.handle} can be claimed with this wallet`]
        : sealHint()),
    );
    $("me-credit").hidden = $("withdraw").hidden = state.credit === 0n;
    $("me-credit").textContent = `Waiting for you: ${fmtAmount(state.credit)}`;
    $("dev").hidden = !config.mockProofs;
  }

  $("create-btn").disabled = state.busy || !config.askpot;
  $("f-unit").textContent = sym();
  renderCards();
}

function phaseOf(a) {
  const t = now();
  const w = state.config.proofWindow ?? 3600;
  if (a.status === STATUS.Answered) return { key: "answered", label: "Answered and paid" };
  if (t < a.deadline) return { key: "open", label: `${fmtDuration(a.deadline - t)} left to reply` };
  if (t <= a.deadline + w) return { key: "proof", label: `Deadline passed. Replies posted in time can be proven for ${fmtDuration(a.deadline + w - t)}` };
  return { key: "expired", label: "No reply in time. Backers can take their part back" };
}

/// Share of the reply time still left, for the ring around the jar.
function ringShare(a) {
  if (a.status === STATUS.Answered) return 1;
  const total = Math.max(1, a.deadline - a.createdAt);
  return Math.max(0, Math.min(1, (a.deadline - now()) / total));
}

function actionsFor(a, phase) {
  const out = [];
  const busy = state.busy;
  const me = state.account;
  const iAmAsked = sameHandle(state.handle, a.handle);
  if (phase.key === "open") {
    const input = el("input", { type: "number", min: "0", step: "0.001", value: "0.001", "aria-label": `Amount to drop into pot ${a.id}` });
    out.push(
      el(
        "div",
        { class: "back-row" },
        input,
        el("button", { class: "btn btn-line btn-sm", disabled: busy || !me, onclick: () => backPot(a, input) }, me ? "Drop in" : "Connect to drop in"),
      ),
    );
  }
  if ((phase.key === "open" || phase.key === "proof") && iAmAsked) {
    out.push(el("button", { class: "btn btn-accent btn-sm", disabled: busy, onclick: () => claim(a) }, "Prove my reply and claim"));
  }
  const mine = state.backed.get(a.id);
  if (phase.key === "expired" && mine) {
    out.push(el("button", { class: "btn btn-accent btn-sm", disabled: busy, onclick: () => simpleAction(a, "refund", [a.id, me], null, "Refunded") }, `Take back ${fmtAmount(mine)}`));
  }
  return out;
}

const SVG_NS = "http://www.w3.org/2000/svg";
function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) node.setAttribute(k, v);
  for (const c of children.flat()) if (c) node.append(c);
  return node;
}

const RING_R = 46;
const RING_LEN = 2 * Math.PI * RING_R;

/// A small jar: its fill shows the pot size next to the biggest pot, the ring shows the time left.
function jarView(a, fillShare) {
  const coins = Math.min(a.backers, 6);
  const spots = [
    [38, 78],
    [58, 78],
    [48, 68],
    [36, 62],
    [60, 62],
    [48, 54],
  ];
  const level = 86 - Math.round(36 * fillShare);
  return svg(
    "svg",
    { class: "pot-jar", viewBox: "0 0 96 104", "aria-hidden": "true" },
    svg("circle", { class: "ring-bg", cx: 48, cy: 52, r: RING_R }),
    svg("circle", { class: "ring", cx: 48, cy: 52, r: RING_R, "stroke-dasharray": RING_LEN.toFixed(1), "stroke-dashoffset": (RING_LEN * (1 - ringShare(a))).toFixed(1), "data-ring": a.id }),
    svg("clipPath", { id: `jc-${a.id}` }, svg("path", { d: "M32 36h32c4 0 6 3 6 6v36c0 7-5 11-12 11H38c-7 0-12-4-12-11V42c0-3 2-6 6-6z" })),
    svg(
      "g",
      { "clip-path": `url(#jc-${a.id})` },
      svg("rect", { class: "fill", x: 24, y: level, width: 48, height: 60 }),
      spots.slice(0, coins).map(([x, y]) => svg("circle", { class: "coin-s", cx: x, cy: y, r: 6 })),
    ),
    svg("path", { class: "glass", d: "M32 36h32c4 0 6 3 6 6v36c0 7-5 11-12 11H38c-7 0-12-4-12-11V42c0-3 2-6 6-6z" }),
    svg("rect", { class: "lid", x: 28, y: 27, width: 40, height: 8, rx: 3 }),
  );
}

function cardView(a, maxPot) {
  const phase = phaseOf(a);
  const mine = state.backed.has(a.id) || a.asker === state.account;
  const tag = { open: "OPEN", proof: "PROOF WINDOW", answered: "ANSWERED", expired: "EXPIRED" }[phase.key];
  const [text, tone] = state.cardStatus.get(a.id) ?? ["", ""];
  const asked = new Date(tweetTime(a.questionId) * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
  const fillShare = maxPot > 0n ? Math.max(0.2, Number((a.pot * 1000n) / maxPot) / 1000) : 0.2;
  return el(
    "article",
    { class: `pot state-${phase.key}${mine ? " mine" : ""}`, id: `c-${a.id}` },
    el("div", { class: "pot-top" }, el("span", {}, `#${a.id} · asked by ${short(a.asker)}`), el("span", { class: `tag ${phase.key}` }, tag)),
    el(
      "div",
      { class: "pot-body" },
      jarView(a, fillShare),
      el(
        "div",
        {},
        el("p", { class: "pot-to" }, "For ", el("a", { href: `https://x.com/${a.handle}`, target: "_blank", rel: "noreferrer" }, `@${a.handle}`)),
        el("a", { class: "pot-link", href: tweetUrl(null, a.questionId), target: "_blank", rel: "noreferrer" }, "Read the question ↗", el("small", {}, `Posted ${asked}`)),
        a.status === STATUS.Answered
          ? el("a", { class: "pot-link reply", href: tweetUrl(a.handle, a.answerId), target: "_blank", rel: "noreferrer" }, "Read the proven reply ↗", el("small", {}, `Paid to ${short(a.paidTo)}`))
          : null,
      ),
    ),
    el(
      "dl",
      { class: "pot-stats" },
      el("div", {}, el("dt", {}, "In the pot"), el("dd", { class: "amount" }, fmtAmount(a.pot))),
      el("div", {}, el("dt", {}, "Backers"), el("dd", {}, String(a.backers))),
      el("div", {}, el("dt", {}, "Status"), el("dd", { "data-phase": a.id }, phase.label)),
    ),
    el("div", { class: "pot-actions" }, actionsFor(a, phase)),
    el("p", { class: `status ${tone}`.trim(), role: "status" }, text),
  );
}

function matchesFilter(a) {
  const key = phaseOf(a).key;
  switch (state.filter) {
    case "open":
      return key === "open" || key === "proof";
    case "tome":
      return sameHandle(state.handle, a.handle);
    case "mine":
      return state.backed.has(a.id) || a.asker === state.account;
    case "done":
      return key === "answered" || key === "expired";
    default:
      return true;
  }
}

let shownPhases = "";
const phaseKeys = () => state.asks.map((a) => `${a.id}:${phaseOf(a).key}`).join(",");

/// Once a second: update countdowns in place, and redraw only when a phase changes (buttons appear or go).
function tick() {
  if (state.busy || !state.config) return;
  if (phaseKeys() !== shownPhases) return renderCards();
  for (const node of document.querySelectorAll("[data-phase]")) {
    const a = state.asks.find((x) => x.id === Number(node.dataset.phase));
    if (a) node.textContent = phaseOf(a).label;
  }
  for (const node of document.querySelectorAll("[data-ring]")) {
    const a = state.asks.find((x) => x.id === Number(node.dataset.ring));
    if (a) node.setAttribute("stroke-dashoffset", (RING_LEN * (1 - ringShare(a))).toFixed(1));
  }
}

function renderCards() {
  shownPhases = phaseKeys();
  const list = state.asks.filter(matchesFilter);
  $("pots-empty").hidden = list.length > 0;
  $("pots-empty").textContent = state.asks.length
    ? "Nothing here with this filter"
    : state.config.askpot
      ? "No questions yet. Ask the first one"
      : `The Askpot contract is not deployed on ${state.config.chain.name} yet`;
  const maxPot = state.asks.reduce((m, a) => (a.pot > m ? a.pot : m), 0n);
  $("cards").replaceChildren(...list.map((a) => cardView(a, maxPot)));
}

// ---------------------------------------------------------------------------
// Local test tools
// ---------------------------------------------------------------------------

async function devSetup() {
  const handle = $("dev-handle").value.trim().replace(/^@/, "");
  try {
    setStatus("dev-status", "Working…", "busy");
    await api("/api/dev/setup", { address: state.account, handle: handle || undefined });
    setStatus("dev-status", handle ? `Sealed @${handle} and sent 1 ETH` : "Sent 1 ETH", "ok");
    await refreshAll();
  } catch (err) {
    setStatus("dev-status", explain(err), "err");
  }
}

async function devWarp(seconds) {
  try {
    await api("/api/dev/warp", { seconds });
    setStatus("dev-status", `Skipped ${fmtDuration(seconds)}`, "ok");
    await refreshAll();
  } catch (err) {
    setStatus("dev-status", explain(err), "err");
  }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main() {
  $("connect").addEventListener("click", connect);
  $("disconnect").addEventListener("click", disconnect);
  $("create").addEventListener("submit", create);
  $("f-tweet").addEventListener("input", onTweetInput);
  $("withdraw").addEventListener("click", withdraw);
  $("dev-setup").addEventListener("click", devSetup);
  $("dev-warp").addEventListener("click", () => devWarp(3600));
  $("dev-warp-day").addEventListener("click", () => devWarp(86400));
  document.querySelectorAll("[data-filter]").forEach((b) =>
    b.addEventListener("click", () => {
      state.filter = b.dataset.filter;
      document.querySelectorAll("[data-filter]").forEach((x) => x.classList.toggle("active", x === b));
      renderCards();
    }),
  );

  try {
    state.config = await api("/api/config");
  } catch (err) {
    $("pots-empty").hidden = false;
    $("pots-empty").textContent = `Could not load the app config: ${explain(err)}`;
    return;
  }
  const { config } = state;
  state.rpc = new JsonRpcProvider(config.chain.rpcUrl, config.chain.id, { staticNetwork: true });
  if (config.askpot) state.reader = new Contract(config.askpot, ASKPOT_ABI, state.rpc);
  if (config.handleRegistry && config.handleRegistry !== ZERO) state.registry = new Contract(config.handleRegistry, REGISTRY_ABI, state.rpc);
  $("hs-link").href = config.handleSealUrl;
  if (config.askpot) {
    const url = config.chain.explorer ? `${config.chain.explorer}/address/${config.askpot}` : null;
    $("foot-contract").replaceChildren("Contract ", url ? el("a", { href: url, target: "_blank", rel: "noreferrer", class: "mono" }, short(config.askpot)) : el("span", { class: "mono" }, short(config.askpot)));
  }
  if (config.sourceUrl) Object.assign($("foot-source"), { href: config.sourceUrl, hidden: false });
  if (!config.mockProofs && !window.primus) {
    setTimeout(() => {
      if (!window.primus) console.info(`Primus extension not found: ${INSTALL_URL}`);
    }, 1500);
  }

  if (window.ethereum?.on) {
    window.ethereum.on("accountsChanged", (accounts) => {
      if (!state.account) return;
      if (!accounts.length) return disconnect();
      connect();
    });
  }

  await refreshAll();
  if (isLocal() && new URLSearchParams(location.search).get("wallet")) connect();
  else if (window.ethereum) {
    // Reconnect after a reload if the site is already allowed (no popup).
    const accounts = await window.ethereum.request({ method: "eth_accounts" }).catch(() => []);
    if (accounts.length) connect();
  }
  setInterval(tick, 1000);
  setInterval(() => !state.busy && refreshAll(), 15000);
}

main();
