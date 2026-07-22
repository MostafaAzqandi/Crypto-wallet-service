# Roadmap

Phased plan to take the service from its current state to full compliance with [`requirements.md`](./requirements.md). Ordered by priority — earlier phases fix correctness/data-loss issues that would undermine anything built on top of them.

## Phase 0 — Correctness & data-loss bugs — ✅ Complete

1. ~~Fix deposit persistence for Solana and TON~~ — done: `DepositService` only includes `blockNumber` in `Transaction.create` when defined.
2. ~~Enforce wallet uniqueness at the database level~~ — done: `{userId, blockchain}` is now a unique index on `Wallet`.
3. ~~Stop silently swallowing all errors during deposit ingestion~~ — done: centralized in `DepositService`, which logs via Pino (`err` reserved key) and re-throws anything that isn't the expected duplicate-key (11000) error.
4. ~~Solana deposits were unrecoverable~~ (found during this phase of testing, not originally listed here) — done: `allocateSolanaFromPool` now creates a `Wallet` document, matching every other chain. See `status.md` bug #5.
5. ~~TON deposits could be misattributed to the wrong user~~ (found during this phase of testing) — done: `DepositService` and `TonScanner` now thread the on-chain memo through the deposit lookup. See `status.md` bug #6.

All six chains (BTC, ETH, BSC, TRON, Solana, TON) have been validated end-to-end on real testnets: address issuance → on-chain deposit → detection → ingestion → webhook delivery.

## Phase 1 — Reliability of the deposit pipeline

6. ~~Persist scanner cursors so restarts resume where they left off~~ — done for all five active scanners. Block-based cursors (`CursorStore.load`/`save`) for BTC/ETH/BSC/TRON; per-address cursors (`loadAddressCursor`/`saveAddressCursor`) for TON, matching Solana's pre-existing per-address signature cursor. Validated via a real mid-scan restart.
7. Implement Redis address-cache backfill on boot from MongoDB (`seedRedisAddressCache` is still a documented stub), so a cache loss doesn't silently blind the scanners to existing users.
8. Implement confirmation-depth tracking per chain, advancing transactions from `detected` → `confirmed` only after the configured number of confirmations, with basic reorg awareness. This is the next reliability gap most worth closing — the webhook currently fires on first sight, not on finality.
9. Add input validation (Zod/Joi) to the deposit-address endpoint. Closes a real NoSQL-injection surface (unvalidated `userId`/`blockchain` reach a Mongoose query directly) and would have caught several of this session's own test-payload typos (e.g. `"ETHERIUM"`) before they ever reached a Redis key.

## Phase 2 — Complete the core product

10. Implement the sweeper: build unsigned sweep transactions per chain, integrate with the Vault for signing, and drive transactions through `seeding_gas → completed`. **Native-token sweeps proven end-to-end on Ethereum (Sepolia), BSC (testnet), TRON (testnet), and Bitcoin (public testnet)** — see `status.md` for the working design (sign-and-return contract, `derivationIndex`-based key identification, an eligibility gate requiring a recorded `Transaction` before sweeping — bug #7, resolved). ETH/BSC share `sweepEvmNativeDeposit` (ethers.js, `recoveredSender` client-side signature verification). TRON needed its own `sweepTronDeposit` (TronWeb-based, coin type 195, relies on the node's own `SIGERROR` rejection rather than a client-side pre-broadcast check — worth adding one if TronWeb exposes an equivalent). Bitcoin needed its own `sweepBitcoinDeposit` (bitcoinjs-lib/PSBT, coin type 1' for testnet) — notably, its UTXO discovery is driven entirely by this system's own recorded `Transaction`s checked one-by-one via `gettxout`, since the public RPC provider (Alchemy) has no `scantxoutset`/address-indexing method; this ended up fitting the "trust our own records, not blind chain discovery" principle better than the originally-planned approach anyway. **Only Solana's native sweep remains unbuilt** — expected to be the simplest of the five, since it needs no `seeding_gas` step (the hot wallet can pay the transaction fee directly while the deposit address only signs to authorize the transfer). **Recurring lesson from this phase of work:** every chain's key material (xpub + Vault mnemonic) must be verified aligned via a direct derive-and-compare check *before* funding a test address — several rounds of debugging traced back to xpub/mnemonic pairs drifting out of sync while juggling multiple chains' key setups, not to logic bugs. Also worth remembering: public RPC providers vary significantly in which methods they expose (Alchemy's Bitcoin API lacks `scantxoutset`, for example) — check the provider's actual method list before assuming a standard `bitcoind`/`tronWeb`/etc. RPC surface is fully available. **ERC20/BEP20/TRC20 token sweeps designed but deliberately deferred, not yet built:** requires a gas/energy-seeding step, which introduces a second signing identity — the hot wallet's own key, not a derived deposit key. Decided approach: a reserved `derivationIndex` (`-1`) signals "sign with the hot wallet's key" to the same `/sign-transaction` endpoint, rather than a separate endpoint — worth revisiting if the real Vault's contract differs. **Hard dependency, still applies:** do not wire any sweeper into a scheduled/automated trigger until confirmation-depth tracking (item 8) exists — all tests so far were manual, one-off triggers, not representative of safe automated operation.
11. Add the read API: list a user's addresses, list/paginate a user's transactions, look up a transaction by hash/id.
12. Add a webhook-replay endpoint for operational recovery.
13. Normalize the deposit-address response shape (TON currently returns a different shape — `{address, memo}` — than every other chain's plain string).
14. Add an `AssetConfig` management surface (authenticated CRUD) so supported assets don't require direct database writes. *(Partially mitigated: a repeatable seed script now exists for known assets — remember it seeds mainnet contract addresses for ETH/BSC/TRON tokens by default and needs testnet-specific addresses swapped in for non-mainnet testing, per the comments in the script itself.)*
15. Send the "confirmed" notification as its own webhook event (or status field), distinct from "detected."
16. Reclaim orphaned `SolanaPool` rows — a row can end up permanently `isAllocated: true` with no corresponding `Wallet` document if two concurrent first-time Solana requests race (see `status.md`, bug #5's follow-up). Low priority: leaks pool capacity slowly, doesn't cause incorrect behavior for users.

## Phase 3 — Security & operational hardening

17. Centralize environment-variable validation at process startup. Would have caught this session's `SOLANA_RPC_URL` misconfiguration and the `TON_RPC_URL` missing-path-segment issue at boot instead of mid-request.
18. Move rate limiting to a shared (Redis-backed) store.
19. Fix `trust proxy` configuration for the real deployment topology; switch the API-key comparison to constant-time.
20. Decide on and implement a secrets-management approach (KMS/Vault/SOPS) rather than bare environment variables in production.
21. ~~Adopt structured logging with redaction rules~~ — done (Pino, see `security.md`). ~~Consistent correlation IDs~~ — done end-to-end: `eventId` is generated once in `DepositService`, logged at ingestion, carried through the webhook payload, and logged again at both success and failure in `webhookWorker` — a single deposit's full lifecycle is now traceable by one ID across both files/processes.
22. Add metrics (scanner lag vs. chain tip, queue depth, webhook success rate) and basic alerting.
23. Add graceful shutdown handling for scanners, the webhook worker, and DB/Redis connections.

## Phase 4 — Scale-out

24. Split scanners out of the API process into independently deployable worker(s), decoupling API scaling from scanner scaling.
25. Move Solana (and ideally TON) from fixed-interval per-address polling to a push/webhook-based ingestion model as user volume grows.
26. Add RPC failover/circuit-breaking per chain — this session hit real transient `ECONNRESET`/timeout errors from free-tier RPC providers on ETH, BSC, and TRON; the existing retry-after-delay loop handled them correctly, but a second provider to fail over to would be more robust than retrying the same flaky endpoint.

## Phase 5 — Quality gates

27. Unit tests for `AddressService` (highest-value test surface — HD-derivation bugs are cheap to test and expensive to get wrong in production).
28. Integration tests for webhook idempotency and the deposit-detection → notification pipeline.
29. Stand up CI (lint, typecheck, test, secret scan) gating merges.
30. Finalize `api.md` and `deployment.md` as the "complete API documentation and deployment instructions" deliverable required by the spec, keeping them in sync with each phase above as it lands.

---

Each completed item should update the corresponding row in [`status.md`](./status.md) in the same change, so that file stays an accurate current-state snapshot rather than drifting the way the original `project-context.md` had from the implementation.