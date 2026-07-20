# Testnet-First Milestone Plan

A learning-paced roadmap for getting this project to a genuinely complete, deployable-on-testnets state — solo, going deep enough to actually understand each piece rather than just getting it to run. Complements [`roadmap.md`](./roadmap.md) (the production/real-funds roadmap), but reorders and rescopes everything around one goal: **a working end-to-end demo on free testnets**, no real money involved anywhere.

Pace assumed: part-time, steady. Adjust freely — the point is the order and the "definition of done," not the calendar.

---

## Milestone 0 — Fix the known bugs (1–2 weeks) — ✅ Done

Good first milestone: contained, well-understood problems, in code you already have.

- Fix `Transaction.create` calls in the Solana/TON scanners so `blockNumber` is supplied (or made optional).
- Add `unique: true` to the `{userId, blockchain}` index on `Wallet`, and handle the duplicate-key case.
- Stop swallowing all errors in `ingest()` — only suppress the expected duplicate-key error; log everything else.

**Definition of done:** you can create a wallet for a fake user on every chain, and a manually-inserted fake `Transaction` document doesn't silently vanish or duplicate.

**What you'll learn:** Mongoose indexes/validation, why "swallow all errors" is a trap, basic debugging discipline.

---

## Milestone 1 — One chain, fully end-to-end (3–5 weeks) — ✅ Done (Ethereum, Sepolia)

Pick **Ethereum (Sepolia testnet)** first — best tooling, best docs, most Stack Overflow answers when you get stuck.

1. Get a Sepolia RPC URL (Alchemy/Infura free tier) and a Sepolia xPub (derive one from a testnet-only seed phrase — never reuse a real one).
2. Confirm address generation works: hit your API, get an address, verify it in a Sepolia block explorer.
3. Fund that address from a faucet (e.g. Alchemy's Sepolia faucet, sepoliafaucet.com), watch your scanner detect it.
4. Implement basic confirmation-depth tracking for this one chain: don't mark `confirmed` until N blocks have passed.
5. Verify the webhook fires with a correct HMAC signature (you can stand up a tiny local endpoint with something like `ngrok` + a one-route Express app to receive and log it).

**Definition of done:** send yourself testnet ETH → see it detected → see it reach `confirmed` after N blocks → see a correctly-signed webhook land at a receiver you control.

**What you'll learn:** the full deposit lifecycle, HD derivation in practice (not just reading the code), confirmation semantics, HMAC verification.

---

## Milestone 2 — The other EVM-shaped chains (2–3 weeks) — ✅ Done (BSC + TRON, both native and token transfers, validated against official testnet faucet-issued tokens rather than mainnet contract addresses)

Now that one EVM chain works, BSC and TRON should go faster — same mental model, different quirks.

- **BSC testnet**: near-identical to Sepolia (same `EvmScanner` class); mainly a config change (RPC URL + xPub). Faucet: testnet.bnbchain.org.
- **TRON (Shasta testnet)**: different address format (Base58, not `0x...`), different RPC shape. This is where you'll actually exercise the TRC20 transfer-decoding logic. Faucet: available via TronLink wallet's testnet switch.

**Definition of done:** same demo as Milestone 1, repeated on BSC testnet and TRON Shasta.

**What you'll learn:** where "shared EVM logic" actually is shared vs. where TRON diverges (hex/Base58 conversion, contract call decoding).

---

## Milestone 3 — The non-EVM chains (3–4 weeks) — ✅ Done (Bitcoin/regtest, Solana/devnet, TON/testnet — including TON's memo-based user attribution, the trickiest part of this milestone)

These are conceptually the most different from each other — good for breadth of understanding.

- **Bitcoin (testnet3 or signet)**: UTXO model instead of account model — notice how differently `processBtcTransaction` has to work compared to EVM. Faucet: coinfaucet.eu, or mine signet blocks yourself for practice.
- **Solana (devnet)**: exercise the pool-allocation path instead of HD derivation — this is the chain where you'll really understand *why* Ed25519 forces a different strategy. Fund via `solana airdrop 1 <address> --url devnet`.
- **TON (testnet)**: shared master-wallet + memo model — the trickiest to reason about since "one address, many users" is unlike everything else. Faucet: `@testgiver_ton_bot` on Telegram.

**Definition of done:** the same "send → detect → confirm → webhook" demo working (or a reasonable equivalent, given Solana/TON's different address models) on all three.

**What you'll learn:** how fundamentally different account models (UTXO vs. account-based vs. pooled vs. shared+memo) shape wallet-service design — this is the single biggest conceptual payoff of the whole project.

---

## Milestone 4 — Build the sweeper (single chain first) (3–5 weeks) — ⚠️ Core Ethereum round trip proven, one real bug found (see `status.md`/`roadmap.md`) before it's safe to automate

Don't try to build it for all six chains at once. Pick Ethereum again (you understand it best by now).

1. Set up a minimal fake "Vault" yourself for now — even a local script holding a testnet-only private key is fine, since nothing real is at stake. (Keep this discipline anyway: never let this fake vault's key touch the wallet service's codebase or env.)
2. Implement the unsigned-transaction-building side in the wallet service: "sweep address X's balance to hot wallet Y," handing the unsigned tx to your fake Vault to sign and broadcast.
3. Wire up the `seeding_gas` step for a token (send yourself testnet USDC/a test ERC20 to a deposit address, and have the sweeper send a little Sepolia ETH to that address first to cover gas, then sweep the token).

**Definition of done:** a testnet deposit gets automatically swept to a hot wallet address you control, no manual steps.

**What you'll learn:** the actual custody boundary in practice — this is the part of the requirements that matters most for "real" wallet services, and the part most tutorials skip.

---

## Milestone 5 — Read API & polish (1–2 weeks)

- Add the missing `GET` endpoints (list a user's addresses, list transactions, look up by hash).
- Normalize the TON response shape.
- Write a short demo script/README showing the whole flow end-to-end — genuinely useful for a portfolio.

**Definition of done:** someone unfamiliar with the project could follow your README and run the full deposit→sweep flow on testnets themselves.

---

## Stretch goals (optional, do only if still enjoying it)

- Repeat Milestone 4's sweeper for one non-EVM chain (Bitcoin's UTXO-based sweep is meaningfully different and a good exercise).
- Add basic tests for `AddressService` (derive the same address twice, confirm determinism — a nice, satisfying first unit-test target).
- Add simple structured logging (pino) instead of `console.log`.

---

## What's intentionally *not* on this plan

Real secrets management, production-grade rate limiting, audit-readiness, and CI hardening (Phase 3+ of `roadmap.md`) are deliberately deferred — they matter a lot before real funds are involved, and much less for a testnet learning build. If this project later turns into something you'd trust with real money, come back to `roadmap.md`'s later phases before that happens.
