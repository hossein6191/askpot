# Askpot

Put money on a question to someone on X. They get it only if they reply to that exact tweet before the deadline,
proven with a Primus zkTLS attestation of X's own data. No reply in time, and everyone who put money in gets it back.

**Live:** https://askpot.vercel.app (BNB Smart Chain Testnet, needs desktop Chrome with the Primus extension to claim)

- **Ask**: post a question on X as a new tweet, then lock tBNB on it for one handle and a deadline
- **Back**: anyone who wants the same answer can add to an open pot
- **Claim**: the person asked opens their reply in Chrome, the Primus extension proves who wrote it and which tweet it
  answers, and the contract sends them the whole pot
- **Refund**: with no valid proof by the deadline plus the proof window (1 hour on testnet), each backer takes their part back

## How this is different

The closest projects found in a short web search (their pages or code, not a full review):

| Project | What it does | Difference |
| --- | --- | --- |
| [buy-my-tweet](https://github.com/MatteoMer/buy-my-tweet) | Pay someone to post a tweet, they claim with a zkTLS proof that they tweeted (Hyle, RISC Zero) | Pays for a post with given content. No refund path or deadline found in its server code. Askpot pays for a *reply to a given tweet* by a given account, with a deadline and refunds |
| [ArbiFans](https://arbitrum.hackquest.io/projects/ArbiFans) (from a search summary, the page could not be opened) | Tips locked on a message, released on a reply, refunded after 24 hours | The messages live inside that app. Askpot works on public X replies and proves them with zkTLS |
| [ProofPay](https://github.com/petersfolorunso-png/proofpay) | An AI agent checks a post against a brief and pays from escrow | AI judgment, not a cryptographic proof |
| [HandleSeal](https://handleseal.vercel.app) and [Outpace](https://outpace-xi.vercel.app) (my earlier projects) | Prove an X handle for a wallet; stake on growth of X counts | Askpot uses HandleSeal to know which wallet may claim for a handle, and settles on a single reply instead of counts |

The main idea is a **reply escrow**: the payout condition is "this account replied to this tweet in this time", read from
X with zkTLS. The reply time comes from the reply's tweet id (X ids carry their creation time), so the contract does not
need to parse dates.

## Live on BNB Smart Chain Testnet

- Askpot: [`0x84C9fB679fF19B53F5095e2D3912bcd6459D1900`](https://testnet.bscscan.com/address/0x84C9fB679fF19B53F5095e2D3912bcd6459D1900)
- Primus verifier copy: [`0x980201a11a460bE5213d75b708200C9A79BEf35B`](https://testnet.bscscan.com/address/0x980201a11a460bE5213d75b708200C9A79BEf35B) (shared with HandleSeal; it has an owner who can change the trusted attestors)
- HandleSeal registry: [`0x60D230207363dbE9F008a7460eDeD2984Fb4e320`](https://testnet.bscscan.com/address/0x60D230207363dbE9F008a7460eDeD2984Fb4e320)
- Primus template: `3a06b35e-f44d-4341-a093-adde7d9f4fb8` (data source `https://x.com/home`, request `TweetDetail`, fields in [`shared/source.json`](shared/source.json))

First run with a real Primus attestation (one wallet both asked and answered, so it only shows the proof path works):

1. [Pot #0 opened](https://testnet.bscscan.com/tx/0x2ce47716e090e37829bc51d5e89f0301912b6d174ef4ba8a71d18a02c9781404): 0.005 tBNB for the author's X account to reply to [a Primus Labs tweet](https://x.com/primus_labs/status/2129072650748366998) within 1 hour
2. A new reply was posted on X after the pot opened
3. [Reply proven and pot paid](https://testnet.bscscan.com/tx/0x165051b7620825e344c95df3ad845bcb077f5a097b2b778bbd05f6742428a9cb) to the wallet sealed to that account on HandleSeal

An earlier try proved an older reply and the contract rejected it as posted before the pot opened, which is the intended check.

## How to claim

1. Press "Prove my reply and claim" on the pot and paste the link of your reply. The page checks the handle and the
   reply time (from the tweet id) before any proof, and copies the link
2. The Primus extension opens X Home in a new tab. Paste the link into that tab's address bar and press Enter
3. When Primus finishes, the page checks that the proof is for the same tweet, then you confirm the transaction

## What the contract checks on a claim

- the caller's wallet is sealed to the asked handle on the handle registry (HandleSeal on testnet)
- `primus.verifyAttestation`: signed by an attestor the Primus verifier trusts
- `recipient == msg.sender`: the proof was made for this wallet
- the request URL starts with `https://x.com/i/api/graphql/` and contains `/TweetDetail?`
- exactly the three template fields, matched by `keyName` and `parsePath` (see [`shared/source.json`](shared/source.json))
- the proven author equals the asked handle (case insensitive) and the proven `in_reply_to_status_id_str` equals the question id
- the reply was posted after the pot opened (5 minutes of clock drift allowed) and before the deadline

Payouts are pushed. If a receiver refuses the transfer, the amount is kept as a credit to `withdraw()`.

## Run it locally

Needs Node 22.9+ and [Foundry](https://book.getfoundry.sh).

```bash
npm install
cp .env.example .env
npm run dev
```

`npm run dev` starts Anvil, deploys the contracts with a test attestor and a writable test handle registry, then starts
the API (port 8791) and the web app (http://localhost:5177). Open `?wallet=1`, `?wallet=2` and so on to act as test
wallets: seal a test handle, open a pot, back it, sign a test reply proof, and skip time with the local tools.

```bash
npm test                 # Foundry tests (real PrimusZKTLS verifier) and Node unit tests
```

## Limits

- The question must be a new tweet, not a reply: the proof reads the second tweet of the reply's thread page
  (`instructions[1].entries[1]`). If X lays out the page differently (a deleted or hidden question, a long thread), the
  proof reads another tweet and the contract rejects it. No money is lost, but that reply cannot claim
- The template has a fixed X query ID, so it can stop working when X changes it
- The contract cannot judge the reply's content. A one-word reply counts as an answer
- One reply can answer every pot on the same question for the same handle
- The person asked needs a HandleSeal seal and desktop Chrome with the Primus extension
- Not tested with real proofs yet: backing by a second wallet, a refund on testnet, and an answer from a second X account

## License

MIT
