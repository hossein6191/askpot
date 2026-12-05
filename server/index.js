// Local app server for Askpot (on Vercel the same logic runs from api/).
//  - GET  /api/config          template, chain and contract the web app should use
//  - POST /api/sign            signs zkTLS requests with the Primus appSecret (it never reaches the browser)
//  - POST /api/dev/mock-proof  local chain only: an answer proof signed by the mock attestor
//  - POST /api/dev/setup       local chain only: test ETH and a handle in the dev registry
//  - POST /api/dev/warp        local chain only: move the chain clock forward
// With NODE_ENV=production it also serves the built web app from dist/.

import path from "node:path";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import { getConfig, signRequest, mockProof, setupLocal, warpLocal, errorResponse } from "./core.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.API_PORT || 8791);
const app = express();
app.use(express.json({ limit: "16kb" }));

const handle = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    const { status, body } = errorResponse(err);
    res.status(status).json(body);
  }
};

app.get("/api/config", handle(() => getConfig()));
app.post("/api/sign", handle((req) => signRequest(req.body?.signParams)));
app.post("/api/dev/mock-proof", handle((req) => mockProof(req.body)));
app.post("/api/dev/setup", handle((req) => setupLocal(req.body)));
app.post("/api/dev/warp", handle((req) => warpLocal(req.body)));
// Local server only (never on Vercel): keeps the last real proof in a gitignored file, to compare it with what the
// contract expects. Attestations hold no secrets, they end up onchain anyway.
app.post("/api/dev/last-proof", (req, res) => {
  writeFileSync(path.join(root, "last-proof.json"), JSON.stringify(req.body, null, 2));
  res.json({ ok: true });
});

if (process.env.NODE_ENV === "production") {
  const dist = path.join(root, "dist");
  app.use(express.static(dist));
  app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));
}

app.listen(port, () => {
  const config = getConfig();
  console.log(`API on http://localhost:${port}  (chain: ${config.chain.name})`);
  if (!config.askpot) console.log("No Askpot contract on this chain yet. Run the deploy script first.");
  if (config.mockProofs) console.log("Mock proofs are on (local chain only)");
  if (!config.realProofs) console.log("Real proofs are off: set PRIMUS_APP_ID, PRIMUS_APP_SECRET and PRIMUS_TEMPLATE_ID in .env");
});
