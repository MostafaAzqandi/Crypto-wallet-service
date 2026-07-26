# Roadmap

Phased plan to take the service from its current state to full compliance with [`requirements.md`](./requirements.md). Ordered by priority — earlier phases fix correctness/data-loss issues that would undermine anything built on top of them.

## Phase 0 — Correctness & data-loss bugs — ✅ Complete

1. ~~Fix deposit persistence for Solana and TON~~ — done: `DepositService` only includes `blockNumber` in `Transaction.create` when defined.
2. ~~Enforce wallet uniqueness at the database level~~ — done: `{userId, blockchain}` is now a unique index on `Wallet`.
3. ~~Stop silently swallowing all errors during deposit ingestion~~ — done: centralized in `DepositService`, which logs via Pino (`err` reserved key) and re-throws anything that isn't the expected duplicate-key (11000) error.
4. ~~Solana deposits were unrecoverable~~ (found during this phase of testing, not originally listed here) — done: `allocateSolanaFromPool` now creates a `Wallet` document, matching every other chain. See `status.md` bug #5.
5. ~~TON deposits could be misattributed to the wrong user~~ (found during this phase of testing) — done: `DepositService` and `TonScanner` now thread the on-chain memo through the deposit lookup. See `status.md` bug #6.

All six chains (BTC, ETH, BSC, TRON, Solana, TON) have been validated end-to-end on real testnets: address issuance → on-chain deposit → detection → ingestion → webhook delivery.

## Phase 1 — Reliability of the deposit pipeline — ✅ Complete

6. ~~Persist scanner cursors so restarts resume where they left off~~ — done for all five active scanners. Block-based cursors (`CursorStore.load`/`save`) for BTC/ETH/BSC/TRON; per-address cursors (`loadAddressCursor`/`saveAddressCursor`) for TON, matching Solana's pre-existing per-address signature cursor. Validated via a real mid-scan restart.
7. ~~Implement Redis address-cache backfill on boot from MongoDB~~ — done: `seedRedisAddressCache` now queries all `Wallet` documents, groups by chain, and batch-`sAdd`s each chain's addresses into `scanner:addresses:{chain}` — reusing `WalletService.formatScannerAddress` (now public) rather than a third copy of the EVM-casing rule. Idempotent, safe to run on every boot regardless of whether the cache was actually lost. Validated by manually flushing the Redis keys with existing wallets in Mongo and confirming a restart repopulates them.
8. ~~Implement confirmation-depth tracking per chain~~ — done: `ConfirmationTracker` runs as an independent polling loop, advancing `detected` → `confirmed`/`failed` per chain against `config/confirmations.ts`, re-verifying on-chain state before trusting block-depth alone. All five real sweepers now gate on `status: "confirmed"` instead of `"detected"` as a result — this was the actual blocker keeping the sweeper from being automatable, and it's now closed.
9. ~~Add input validation to the deposit-address endpoint~~ — done: Zod schema (`validators/walletValidators.ts`) enforced via a generic `validate` middleware. `blockchain` is a strict enum, `userId` is a bounded, character-restricted string. Confirmed closing the NoSQL-injection surface directly (`{"userId":{"$ne":null}}` now rejected before reaching `Wallet.findOne`) and confirmed rejecting invalid chain values (the exact `"ETHERIUM"`-typo class of bug from earlier this session).

## Phase 2 — Complete the core product

10. ~~Implement the sweeper~~ — done for all six chains, native and token assets. Native: Ethereum (Sepolia), BSC (testnet), TRON (testnet), Bitcoin (public testnet), Solana (devnet) all proven end-to-end — see `status.md` for the working design (sign-and-return contract, an eligibility gate requiring a recorded `Transaction` before sweeping — bug #7, resolved). ETH/BSC share `sweepEvmNativeDeposit`. TRON needed its own `sweepTronDeposit` (TronWeb, coin type 195). Bitcoin needed `sweepBitcoinDeposit` (PSBT, coin type 1', UTXO discovery via `gettxout` against recorded deposits rather than `scantxoutset`, since Alchemy's Bitcoin API doesn't expose it). Solana needed `sweepSolanaDeposit` — no `seeding_gas` step at all, since the hot wallet pays the fee as `feePayer` while the deposit address only authorizes the transfer of its own balance; this required the Vault to produce two independent detached signatures over one serialized message, and — unlike every other chain — Solana's deposit-pool addresses are randomly generated (`Keypair.generate()`, not xpub-derived), so the mock Vault had to actually persist generated keypairs (to a flat file, `test/solana-keys.txt`, gitignored) to be able to sign for them later at all; a real Vault needs a genuine secure-keystore answer to the same problem. TON's `sweepTonDeposit` performs no on-chain transfer — `TON_MASTER_ADDRESS` already functions as the hot wallet, so "sweeping" there is purely the `confirmed` → `completed` bookkeeping transition. **Token: `sweepErc20Deposit` (ETH + BSC, chain-agnostic) and `sweepTrc20Deposit` (TRON) now also proven end-to-end.** Both required a native-currency gas/energy-seeding step before the token transfer, sent from the hot wallet's own key — identified to the Vault via a reserved `derivationIndex: -1`, resolved to a separate, distinct hot-wallet mnemonic per chain (`HOT_WALLET_MNEMONIC_ETH`/`_BSC`/`_TRON`) rather than a derived deposit key. TRC20 additionally needed TronWeb's `balanceOf(...).call({ from: wallet.address })` — a read call silently fails with `owner_address isn't set` without an explicit caller — and hit the same `TronWeb.utils` vs. separately-imported `utils` inconsistency the native sweep had already surfaced once, recurring because the two import styles were mixed while adding the hot-wallet branch. **Recurring lesson from this whole phase of work:** every chain's key material (xpub/mnemonic pair, or for Solana, the actual persisted keypair) must be verified aligned/available *before* funding a test address or relying on a signature — nearly all debugging time across native and token sweeps traced back to key-material mismatches or inconsistent library usage, not logic bugs. Also worth remembering: public RPC providers vary in which methods they expose (Alchemy's Bitcoin API lacks `scantxoutset`) — check the provider's actual method list before assuming a standard RPC surface. All sweepers gate on `status: "confirmed"` — confirmation-depth tracking (item 8) is done, so this is genuinely safe to automate now. Remaining caveat before wiring up a real scheduler: the `notifiedAt` gap (item 15) means a webhook could still silently fail even though the underlying sweep succeeded — worth closing that first.
11. Add the read API: list a user's addresses, list/paginate a user's transactions, look up a transaction by hash/id.
12. Add a webhook-replay endpoint for operational recovery.
13. Normalize the deposit-address response shape (TON currently returns a different shape — `{address, memo}` — than every other chain's plain string).
14. Add an `AssetConfig` management surface (authenticated CRUD) so supported assets don't require direct database writes. *(Partially mitigated: a repeatable seed script now exists for known assets — remember it seeds mainnet contract addresses for ETH/BSC/TRON tokens by default and needs testnet-specific addresses swapped in for non-mainnet testing, per the comments in the script itself.)*
15. ~~Send the "confirmed" notification as its own webhook event~~ — done, and extended further: webhooks now fire on every status transition (`detected`, `confirmed`/`failed`, `completed`), via a shared `NotificationService.notifyStatusChange`, with a `status` field in the payload and status-scoped BullMQ job IDs so the events for one deposit don't collide as duplicates. **New follow-up, not yet done:** a webhook enqueue failure inside `notifyStatusChange` is caught and logged, not retried — the `Transaction` status update still succeeds regardless, so a dropped notification currently has no recovery path. Add a `notifiedAt` field (set only on successful enqueue) and a periodic pass that finds and retries any `confirmed`/`failed`/`completed` record where it's still null.
15a. Document exchange-side guidance in `api.md`: balance-crediting should key off `confirmed`, not `completed` — the latter is this system's internal "moved to hot wallet" bookkeeping and shouldn't gate anything on the exchange's side.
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