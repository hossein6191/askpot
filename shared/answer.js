// Shared by the server, the web app and the tests: the template fields, tweet ids and the attestation hash.
import { SigningKey, computeAddress, getAddress, keccak256, solidityPacked } from "ethers";
import SOURCE from "./source.json" with { type: "json" };

export { SOURCE };

/// X tweet ids are Snowflake ids: (creation time in ms - this epoch) << 22.
export const TWITTER_EPOCH_MS = 1288834974657n;

/// Creation time of a tweet in seconds, read from its id (same math as Askpot.tweetTime).
export function tweetTime(id) {
  return Number(((BigInt(id) >> 22n) + TWITTER_EPOCH_MS) / 1000n);
}

/// A made-up tweet id for a tweet posted at `ms` (local tests only).
export function tweetIdAt(ms, seq = 1) {
  return ((BigInt(Math.floor(ms)) - TWITTER_EPOCH_MS) << 22n) | BigInt(seq);
}

/// Reads "https://x.com/name/status/123?s=20" (or twitter.com, or a bare id) into { handle, id }.
export function parseTweetUrl(text) {
  const s = String(text ?? "").trim();
  if (/^\d{5,20}$/.test(s)) return { handle: null, id: s };
  const m = s.match(/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{5,20})/i);
  return m ? { handle: m[1], id: m[2] } : null;
}

/// The resolve list an answer proof must carry, in template order.
export function expectedResolve(source = SOURCE) {
  return [source.author, source.replyTo, source.tweetId].map((f) => ({ keyName: f.keyName, parseType: "", parsePath: f.parsePath }));
}

/// Same hash as PrimusZKTLS.encodeAttestation().
export function encodeAttestation(a) {
  const request = keccak256(solidityPacked(["string", "string", "string", "string"], [a.request.url, a.request.header, a.request.method, a.request.body]));
  const types = [];
  const values = [];
  for (const r of a.reponseResolve) {
    types.push("string", "string", "string");
    values.push(r.keyName, r.parseType, r.parsePath);
  }
  const response = keccak256(types.length ? solidityPacked(types, values) : "0x");
  return keccak256(
    solidityPacked(
      ["address", "bytes32", "bytes32", "string", "string", "uint64", "string"],
      [a.recipient, request, response, a.data, a.attConditions, a.timestamp, a.additionParams],
    ),
  );
}

/// Local development only: an attestation shaped like a real answer proof, signed by a test attestor.
export function mockAnswer({ attestorKey, recipient, author, replyTo, tweetId, timestampMs, source = SOURCE }) {
  const data = JSON.stringify({
    [source.author.keyName]: author,
    [source.replyTo.keyName]: String(replyTo),
    [source.tweetId.keyName]: String(tweetId),
  });
  const a = {
    recipient: getAddress(recipient),
    request: {
      url: `${source.urlPrefix}mockQueryId${source.urlMarker || "/"}variables=%7B%22focalTweetId%22%3A%22${tweetId}%22%7D`,
      header: "",
      method: "GET",
      body: "",
    },
    reponseResolve: expectedResolve(source),
    data,
    attConditions: "",
    timestamp: timestampMs,
    additionParams: "",
    attestors: [{ attestorAddr: computeAddress(attestorKey), url: "https://primuslabs.xyz" }],
    signatures: [],
  };
  a.signatures = [new SigningKey(attestorKey).sign(encodeAttestation(a)).serialized];
  return a;
}

/// Reads the three values out of an attestation's data (what the contract reads too).
export function readAnswer(a, source = SOURCE) {
  const d = JSON.parse(a.data);
  return {
    author: String(d[source.author.keyName] ?? ""),
    replyTo: String(d[source.replyTo.keyName] ?? ""),
    tweetId: String(d[source.tweetId.keyName] ?? ""),
  };
}

/// Clock difference allowed between X and the chain, same as Askpot.DRIFT.
export const DRIFT = 300;

/// Checks a pasted reply link against a pot before any proof is made.
/// Returns { id, handle, postedAt } or { error } with a message for the person claiming.
export function checkReplyLink(text, { askedHandle, myHandle, createdAt, deadline, questionId }) {
  const parsed = parseTweetUrl(text);
  if (!parsed || !parsed.handle) return { error: "Paste the full link of your reply, like https://x.com/you/status/123…" };
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  if (!same(parsed.handle, askedHandle)) return { error: `This link is a tweet by @${parsed.handle}, but this pot asks @${askedHandle}` };
  if (myHandle && !same(parsed.handle, myHandle)) return { error: `This wallet is sealed to @${myHandle}, not @${parsed.handle}` };
  if (questionId && parsed.id === String(questionId)) return { error: "This is the question itself. Paste the link of your reply to it" };
  const postedAt = tweetTime(parsed.id);
  if (postedAt + DRIFT < createdAt) return { error: "This reply was posted before the pot opened. Post a new reply and paste its link" };
  if (postedAt > deadline) return { error: "This reply was posted after the deadline" };
  return { id: parsed.id, handle: parsed.handle, postedAt };
}
