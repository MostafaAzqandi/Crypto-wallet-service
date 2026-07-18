# Roadmap

Phased plan to take the service from its current state to full compliance with [`requirements.md`](./requirements.md). Ordered by priority — earlier phases fix correctness/data-loss issues that would undermine anything built on top of them.

## Phase 0 — Correctness & data-loss bugs

1. ~~Fix deposit persistence for Solana and TON (missing `blockNumber` on `Transaction.create`, currently causing silent insert failures).~~ — done: `DepositService` now only includes `blockNumber` in the write when it's defined. *(Double-check the `Transaction` schema actually marks `blockNumber` as optional — if it's still `required: true`, this fix only works by accident.)*
2. ~~Enforce wallet uniqueness at the database level~~ — done: `{userId, blockchain}` is now a unique index on `Wallet`. *(Verify no pre-existing duplicate rows blocked the index build — see `status.md`.)*
3. ~~Stop silently swallowing all errors during deposit ingestion~~ — done: `DepositService` now logs via Pino (`err` field) and re-throws anything that isn't the expected duplicate-key (11000) error, instead of swallowing everything. *(Verify each scanner's call site catches this re-thrown error and logs-and-continues rather than letting an unhandled rejection kill the polling loop.)*
## Phase 1 — Reliability of the deposit pipeline

4. ~~Persist scanner block cursors~~ — done. Block-based cursors (`CursorStore.load`/`save`) implemented for BTC/ETH/BSC/TRON. TON now uses a per-address logical-time cursor (`loadAddressCursor`/`saveAddressCursor`) matching Solana's pre-existing per-address signature cursor. All five active scanners survive a restart without skipping activity.
5. Implement Redis address-cache backfill on boot from MongoDB, so a cache loss doesn't silently blind the scanners to existing users.
6. Implement confirmation-depth tracking per chain, advancing transactions from `detected` → `confirmed` only after the configured number of confirmations, with basic reorg awareness.
7. Add input validation (Zod/Joi) to the deposit-address endpoint.

## Phase 2 — Complete the core product

8. Implement the sweeper: build unsigned sweep transactions per chain, integrate with the Vault for gas-seeding and signing, and drive transactions through `seeding_gas → completed`.
9. Add the read API: list a user's addresses, list/paginate a user's transactions, look up a transaction by hash/id.
10. Add a webhook-replay endpoint for operational recovery.
11. Normalize the deposit-address response shape (TON currently returns a different shape than other chains).
12. Add an `AssetConfig` management surface (authenticated CRUD) so supported assets don't require direct database writes. *(Partially mitigated: a repeatable seed script now exists for known assets, but there's still no way to add/update an asset without editing and re-running code — this item is about a runtime-manageable surface, which is still open.)*
13. Send the "confirmed" notification as its own webhook event (or status field), distinct from "detected."
13a. Reclaim orphaned `SolanaPool` rows — a row can end up permanently `isAllocated: true` with no corresponding `Wallet` document if two concurrent first-time Solana requests race (see `status.md`, bug #4's follow-up). Low priority (leaks pool capacity slowly, doesn't cause incorrect behavior for users), but worth a periodic cleanup job or a fix at allocation time eventually.

## Phase 3 — Security & operational hardening

14. Centralize environment-variable validation at process startup.
15. Move rate limiting to a shared (Redis-backed) store.
16. Fix `trust proxy` configuration for the real deployment topology; switch the API-key comparison to constant-time.
17. Decide on and implement a secrets-management approach (KMS/Vault/SOPS) rather than bare environment variables in production.
18. ~~Adopt structured logging with redaction rules~~ — done (Pino, see `security.md`). ~~Consistent correlation IDs~~ — done for the ingestion→webhook path (`eventId` generated once in `DepositService`, logged and reused in the webhook payload). Still open: threading that same `eventId` through `webhookWorker`'s logs so a deposit's full lifecycle is traceable by one ID end-to-end.
19. Add metrics (scanner lag vs. chain tip, queue depth, webhook success rate) and basic alerting.
20. Add graceful shutdown handling for scanners, the webhook worker, and DB/Redis connections.

## Phase 4 — Scale-out

21. Split scanners out of the API process into independently deployable worker(s), decoupling API scaling from scanner scaling.
22. Move Solana (and ideally TON) from fixed-interval per-address polling to a push/webhook-based ingestion model as user volume grows.
23. Add RPC failover/circuit-breaking per chain.

## Phase 5 — Quality gates

24. Unit tests for `AddressService` (highest-value test surface — HD-derivation bugs are cheap to test and expensive to get wrong in production).
25. Integration tests for webhook idempotency and the deposit-detection → notification pipeline.
26. Stand up CI (lint, typecheck, test, secret scan) gating merges.
27. Finalize `api.md` and `deployment.md` as the "complete API documentation and deployment instructions" deliverable required by the spec, keeping them in sync with each phase above as it lands.

---

Each completed item should update the corresponding row in [`status.md`](./status.md) in the same change, so that file stays an accurate current-state snapshot rather than drifting the way the original `project-context.md` had from the implementation.
