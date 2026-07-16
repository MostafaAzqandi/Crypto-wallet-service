# Project Context: Wallet Management Service

**Last updated:** 2026-07-15
**Status:** Phase 1 — early implementation, not production-ready
**Related docs:** [`requirements.md`](./requirements.md) · [`status.md`](./status.md) · [`architecture.md`](./architecture.md) · [`security.md`](./security.md) · [`api.md`](./api.md) · [`deployment.md`](./deployment.md) · [`roadmap.md`](./roadmap.md)

This file is the single entry point for understanding what this project is, why it exists, and where it currently stands. Read this first; the other files in `docs/` go deeper on each topic.

---

## 1. What this project is

An **independent Wallet Management Service** that connects to an existing exchange backend (Node.js) via internal APIs and webhooks. It is a non-custodial, public-key-only microservice: it generates deposit addresses, watches blockchains for incoming funds, and notifies the exchange backend when deposits are detected/confirmed. It never holds or touches private keys or seed phrases — signing is delegated to a separate, isolated Vault/signing service.

**Tech stack:** Node.js, TypeScript (ES Modules), Express 5, MongoDB (Mongoose), Redis, BullMQ.

## 2. Business requirements (target scope)

The full requirements this project is being built against are captured verbatim in [`requirements.md`](./requirements.md). In short:

- One deposit address per user, per supported blockchain, derived from HD wallets (xPub-only, no private keys).
- Detect deposits, wait for sufficient confirmations, prevent duplicate processing, and notify the exchange backend.
- Periodically sweep user deposit addresses into a centralized hot wallet.
- Strict security posture: API auth + IP whitelisting + rate limiting on every endpoint, encrypted secrets, no keys/secrets in Git or logs, idempotent transaction processing, queue-based processing with retries.
- Supported networks (Phase 1): TRON/TRC20 (USDT), TRX, Ethereum/ERC20, BSC/BEP20, Bitcoin, TON, Solana.
- Deliverables include full API documentation and deployment instructions (this `docs/` folder is the start of that).

## 3. Current implementation stage (summary)

The codebase already implements the *shape* of this system correctly — the vault pattern, per-chain derivation strategies, a Redis-backed hot-path address cache, and an idempotent BullMQ webhook pipeline — but several requirements above are **not yet met**. A full gap analysis lives in [`status.md`](./status.md); the highlights:

**Implemented and working:**
- `POST /deposit-address` — issues or returns a deposit address per `{userId, blockchain}`, with correct per-chain derivation logic (BIP84 for BTC, BIP44 for EVM/BSC, EVM-math + Base58 for TRON, pre-generated pool for Solana, shared master wallet + memo for TON).
- Background scanners for 5 of 6 chains (BTC, ETH, BSC, TRON, Solana, TON — all six exist, but see gaps below) that detect deposits and write `Transaction` records.
- An idempotent, HMAC-signed, retried webhook pipeline (BullMQ) that notifies the exchange backend of detected deposits.
- API-key + IP-allowlist + rate-limiting middleware on the one existing endpoint.
- Basic centralized error handling and a `/health` endpoint reporting per-chain scanner status.

**Not yet implemented (open gaps against the requirements above):**
- **No confirmation-depth tracking.** Deposits are recorded as "detected" the instant they're seen; nothing waits for N confirmations or handles reorgs before treating a deposit as final.
- **No sweeping.** The sweeper module exists as a file but has no logic in it yet — funds are never moved from user deposit addresses to a hot wallet.
- **No read API.** There's no endpoint to list a user's addresses/transactions or check deposit status — only the one write-oriented "get or create address" endpoint exists.
- **Two known bugs** that undermine the "prevent duplicate processing" and "no lost deposits" requirements: the database uniqueness constraint that should guarantee one address per `{user, chain}` isn't actually enforced, and two of the six scanners are currently failing to persist detected transactions due to a schema mismatch. See `status.md` for details.
- **No cursor persistence for scanners** — a service restart currently causes scanners to silently skip whatever blocks occurred during downtime, which works against the "comprehensive logs" and "no missed deposits" intent of the requirements.
- **No deployment documentation or environment-variable validation** existed before this `docs/` folder — see `deployment.md`, now added.

## 4. How to use this docs folder

- Start with this file for orientation.
- `requirements.md` — the source-of-truth spec (unmodified from what was provided).
- `status.md` — requirement-by-requirement gap analysis against the current codebase.
- `architecture.md` — how the system is put together today (components, data flow, data models).
- `security.md` — the security requirements checklist and current compliance state.
- `api.md` — current and planned API/webhook documentation.
- `deployment.md` — how to configure and run the service.
- `roadmap.md` — the phased plan to close the gaps in `status.md`, in priority order.

This folder is meant to be kept current as the project evolves — when a gap in `status.md` is closed, update that file (and `api.md`/`architecture.md` if the change is user- or integrator-facing) in the same change.
