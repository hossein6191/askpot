// Unit tests for the shared answer helpers and the server's signing guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Wallet, recoverAddress, keccak256, toUtf8Bytes, verifyMessage } from "ethers";
import { SOURCE, expectedResolve, encodeAttestation, mockAnswer, readAnswer, tweetTime, tweetIdAt, parseTweetUrl, checkReplyLink } from "../shared/answer.js";
import { primusSign, signRequest } from "../server/core.js";

const KEY = "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6"; // Anvil #9, public test key
const USER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

test("source.json asks for three fields of the same tweet, from the TweetDetail request", () => {
  const paths = expectedResolve().map((r) => r.parsePath);
  assert.equal(new Set(expectedResolve().map((r) => r.keyName)).size, 3);
  const tweet = (p) => p.slice(0, p.indexOf(".tweet_results.result") + ".tweet_results.result".length);
  assert.equal(new Set(paths.map(tweet)).size, 1, "all fields must come from one tweet");
  assert.ok(SOURCE.urlMarker.includes("TweetDetail"));
});

test("tweet ids carry their creation time", () => {
  assert.equal(tweetTime("1585841080431321088"), 1666928951); // same value the Foundry test checks
  assert.equal(tweetTime(tweetIdAt(1_790_000_000_000, 5)), 1_790_000_000);
});

test("parseTweetUrl reads x.com and twitter.com links and bare ids", () => {
  assert.deepEqual(parseTweetUrl("https://x.com/Primus_Labs/status/1885841080431321088?s=20"), { handle: "Primus_Labs", id: "1885841080431321088" });
  assert.deepEqual(parseTweetUrl("twitter.com/a_b/status/123456"), { handle: "a_b", id: "123456" });
  assert.deepEqual(parseTweetUrl(" 1885841080431321088 "), { handle: null, id: "1885841080431321088" });
  assert.equal(parseTweetUrl("https://example.com/a/status/1"), null);
  assert.equal(parseTweetUrl("https://x.com/home"), null);
});

test("checkReplyLink checks handle and time before a proof is made", () => {
  const createdAt = 1_790_000_000;
  const pot = { askedHandle: "Creator_X", myHandle: "creator_x", createdAt, deadline: createdAt + 3600, questionId: "1111111" };
  const link = (handle, sec) => `https://x.com/${handle}/status/${tweetIdAt(sec * 1000, 3)}?s=20`;

  const ok = checkReplyLink(link("creator_X", createdAt + 60), pot);
  assert.equal(ok.error, undefined);
  assert.equal(ok.handle, "creator_X");
  assert.equal(ok.postedAt, createdAt + 60);
  assert.equal(ok.id, tweetIdAt((createdAt + 60) * 1000, 3).toString());

  assert.match(checkReplyLink("hello", pot).error, /full link/);
  assert.match(checkReplyLink(String(tweetIdAt(createdAt * 1000)), pot).error, /full link/); // a bare id has no handle
  assert.match(checkReplyLink(link("someone", createdAt + 60), pot).error, /tweet by @someone, but this pot asks @Creator_X/);
  assert.match(checkReplyLink(link("creator_x", createdAt + 60), { ...pot, myHandle: "other" }).error, /sealed to @other/);
  assert.match(checkReplyLink("https://x.com/creator_x/status/1111111", pot).error, /question itself/);
  assert.match(checkReplyLink(link("creator_x", createdAt - 600), pot).error, /before the pot opened/);
  assert.equal(checkReplyLink(link("creator_x", createdAt - 200), pot).error, undefined); // inside the 5 minute drift
  assert.match(checkReplyLink(link("creator_x", createdAt + 3601), pot).error, /after the deadline/);
  assert.equal(checkReplyLink(link("creator_x", createdAt + 3600), pot).error, undefined);
});

test("mock answer is signed by the attestor over the Primus hash", () => {
  const a = mockAnswer({ attestorKey: KEY, recipient: USER, author: "alice_x", replyTo: "123", tweetId: 456n, timestampMs: 1_790_000_000_000 });
  const signer = recoverAddress(encodeAttestation(a), a.signatures[0]);
  assert.equal(signer, new Wallet(KEY).address);
  assert.equal(a.attestors[0].attestorAddr, signer);
  assert.deepEqual(readAnswer(a), { author: "alice_x", replyTo: "123", tweetId: "456" });
  assert.ok(a.request.url.startsWith(SOURCE.urlPrefix) && a.request.url.includes(SOURCE.urlMarker));
  const b = { ...a, data: a.data.replace('"123"', '"124"') };
  assert.notEqual(encodeAttestation(a), encodeAttestation(b));
});

test("primusSign makes an EIP-191 signature over keccak256 of the request", async () => {
  const secret = Wallet.createRandom().privateKey;
  const params = JSON.stringify({ appId: "x", attTemplateID: "y", userAddress: USER });
  const out = JSON.parse(await primusSign(secret, params));
  assert.deepEqual(out.attRequest, JSON.parse(params));
  assert.equal(verifyMessage(keccak256(toUtf8Bytes(params)), out.appSignature), new Wallet(secret).address);
});

test("signRequest only signs this app and template", async () => {
  process.env.PRIMUS_APP_ID = "app-1";
  process.env.PRIMUS_APP_SECRET = Wallet.createRandom().privateKey;
  process.env.PRIMUS_TEMPLATE_ID = "template-1";
  const ok = { appId: "app-1", attTemplateID: "template-1", userAddress: USER };
  assert.ok((await signRequest(JSON.stringify(ok))).signResult);
  await assert.rejects(signRequest(JSON.stringify({ ...ok, appId: "other" })), /Wrong appId/);
  await assert.rejects(signRequest(JSON.stringify({ ...ok, attTemplateID: "other" })), /Wrong template/);
  await assert.rejects(signRequest(JSON.stringify({ ...ok, userAddress: "0x0000000000000000000000000000000000000000" })), /wallet/);
  await assert.rejects(signRequest("not json"), /not valid JSON/);
});
