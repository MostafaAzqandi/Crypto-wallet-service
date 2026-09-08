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

6. ~~Persist scanner cursors so restarts resume where they left off~~ — done for all five active scanners.
7. ~~Implement Redis address-cache backfill on boot from MongoDB~~ — done.
8. ~~Implement confirmation-depth tracking per chain~~ — done.
9. ~~Add input validation to the deposit-address endpoint~~ — done.

## Phase 2 — Complete the core product — ✅ Complete

10. ~~Implement the sweeper~~ — done for all six chains, native and token assets.
    10a. ~~Automate sweeping~~ — done via `SweepDispatcher`/`SweepScheduler`.
11. ~~Add the read API~~ - done.
12. ~~Add a webhook-replay endpoint~~ - done.
13. ~~Normalize the deposit-address response shape~~ - done. `WalletService.getOrCreateAddress` now always returns `{ address: string, memo: string | null }` regardless of chain, instead of a bare `string` for five chains and `{ address, memo }` for TON specifically. `POST /api/v1/wallets/deposit-address` and `GET /api/v1/wallets/:userId` both surface `memo` as a stable field on every response (`null` for chains that don't use one), rather than TON alone getting a differently-shaped `address` field or `memo` being conditionally present/absent per row. See `api.md` for the updated contract.
14. ~~Add an `AssetConfig` management surface~~ - done.
15. ~~Send the "confirmed" notification as its own webhook event~~ — done.
    15a. ~~Document exchange-side guidance in `api.md`~~ — done.
16. ~~Reclaim orphaned `SolanaPool` rows~~ - done.

## Phase 3 — Security & operational hardening

17. ~~Centralize environment-variable validation at process startup~~ — done. `src/config/env.ts`'s `validateEnvironment("api" | "worker")` runs first thing in each entrypoint, before `bootstrapInfrastructure()`. Validates presence/format only (no semantic checks like xpub-checksum validity - `AddressService.sanitizeExtendedPublicKey` already throws a clear runtime error for that) via two passes that always both run and get merged: a Zod field-level schema, plus a separate conditional-checks pass for cross-field requirements (Zod's `.superRefine()` doesn't run once base field-level errors exist, confirmed against this repo's Zod version - chaining would have meant only ever seeing one category of problem per restart). Collects every issue in one shot via `logger.fatal` before `process.exit(1)`, rather than failing on the first miss.

+    Process-specific schemas, not one shared schema: `apiServer.ts` and `scannerWorker.ts` genuinely need different variables (the API process never delivers a webhook itself, so `EXCHANGE_WEBHOOK_URL`/`WEBHOOK_SECRET` aren't required there; the worker never serves exchange-facing traffic, so `ALLOWED_EXCHANGE_IPS` isn't relevant to it). Per-chain xpub/master-address vars are conditionally required based on the same implicit "is this chain enabled" signal the code already uses (presence of that chain's `*_RPC_URL`) - no new `ENABLED_CHAINS` var introduced. Sweeper hot-wallet vars are further gated on `ENABLE_SWEEPERS === "true"`.

+    Found and fixed two real gaps along the way, both worth calling out since they'd have kept silently biting in production:
+    - **`REDIS_URL` and `REDIS_HOST`/`REDIS_PORT` are not interchangeable**, despite `deployment.md`'s previous phrasing suggesting they were. `config/redis.ts`'s shared client reads only `REDIS_URL` (silent localhost fallback); the BullMQ webhook queue/worker connection reads only `REDIS_HOST`/`REDIS_PORT`/`REDIS_PASSWORD` (silent `127.0.0.1:6379` fallback). Setting one and not the other now fails validation - previously it would boot fine with BullMQ silently pointed at the wrong Redis instance.
+    - **`METRICS_ACCESS_TOKEN` was unvalidated entirely.** `validateMetricsAccess` already fails closed (500) without it, but that failure only ever surfaced the first time Prometheus tried to scrape - silently breaking both processes' `/metrics` endpoint with no boot-time signal. Now required in the shared core schema.

+    A NETWORK-style testnet/mainnet env var was considered and deliberately dropped - five of six chains already switch networks purely via which RPC URL is configured, no app code involved; Bitcoin mainnet support (the one chain still hardcoded to testnet in `AddressService`) isn't on the current roadmap, so introducing the abstraction now would be solving a problem that doesn't exist yet.
18. ~~Move rate limiting to a shared (Redis-backed) store.~~ — done.
19. Fix `trust proxy` configuration for the real deployment topology; switch the API-key comparison to constant-time. — API-key comparison is done; `trust proxy` value itself remains deliberately unset, pending known deployment topology (see `security.md`).
20. Decide on and implement a secrets-management approach (KMS/Vault/SOPS) rather than bare environment variables in production.
21. ~~Adopt structured logging with redaction rules~~ — done. ~~Consistent correlation IDs~~ — done.
22. ~~Add metrics and basic alerting~~ - done.
23. ~~Add graceful shutdown handling~~ - done.

23a. **~~Fix confirmed findings from an external security/logic audit~~ — done.** A review pass surfaced eight candidate issues; two didn't reproduce against this codebase's actual control flow and were dropped after verification (`ConfirmationTracker` never re-checks a transaction once it leaves `status: "detected"`, so the claimed post-sweep "false failed" re-flagging on Bitcoin can't occur; `paginationQuerySchema` already coerces `page`/`limit` to numbers with defaults before the controller runs, so the claimed `NaN`-pagination path was already closed). The remaining six were confirmed and fixed in one change, docs updated in the same pass per this repo's convention — see `status.md` bugs #9–#14 for the full writeup. Summary:

- `AddressService.sanitizeExtendedPublicKey` was silently corrupting `zpub`/`ypub`/`vpub`/`upub` keys (wrong decode path, no real checksum recomputation) — now a correct Base58Check round-trip via `bs58`.
- `validateExchangeAccess` failed _open_ (skipped the whitelist check entirely) when the client IP couldn't be determined, and never normalized IPv6-mapped IPv4 — now fails closed and normalizes via `ipaddr.js`.
- TON Jetton deposits were unconditionally skipped by a self-defeating guard (the memo was read from a field that's empty by construction exactly when the Jetton-detection branch is taken) — now sourced from the actual transfer message.
- `TronScanner` ingested `TransferContract`/`TriggerSmartContract` transactions without checking `tx.ret[0].contractRet`, so a reverted/out-of-energy transaction could still be credited as a deposit — now gated on `contractRet === "SUCCESS"`.
- `EvmScanner.checkNativeDeposit` trusted block inclusion for native transfers without checking the receipt status (token transfers were already unaffected, since they're driven off emitted `Transfer` events) — now verifies `receipt.status === 1`.
- `AssetConfig`'s EVM-lowercasing schema setter silently no-oped during `findOneAndUpdate`-style writes (setters see the query, not a document, in that path) — `upsertAssetConfig` now normalizes explicitly instead of relying on the setter.
- `SolanaScanner.processAccountSignatures` made a single `getSignaturesForAddress` call with `limit: 10`, permanently skipping anything past the 10th result if more transactions landed between polls — now pages backward with `before` until the stored cursor is reached (bounded by a page ceiling per pass). SPL token amount formatting also moved off `Number()`/`Math.pow` float division onto exact BigInt arithmetic, closing a precision-loss path for large raw amounts or high-decimal tokens.

## Phase 4 — Scale-out

24. ~~Split scanners out of the API process into independently deployable worker(s).~~ - done.
25. Move Solana (and ideally TON) from fixed-interval per-address polling to a push/webhook-based ingestion model as user volume grows.
26. ~~Add RPC failover/circuit-breaking per chain.~~ — Done. `src/config/rpcResilience.ts` provides `RpcCircuitBreaker` (CLOSED→OPEN→HALF_OPEN state machine per URL), `callWithFailover()` wrapper that tries each URL in order with individual circuit breakers, `callWithResilience()` for single-URL backward compat, and `parseRpcUrls()` for comma-separated URL lists. All RPC calls across all five chain scanners, the confirmation tracker, and the sweeper engine use `callWithFailover` with full URL arrays. Exponential backoff (2s base, 60s max + jitter) replaces flat error delays. Prometheus gauge `rpc_circuit_breaker_state{blockchain, url}` tracks per-URL circuit state. AlertService integration on circuit OPEN/CLOSED transitions. Operators configure failover via `ETH_RPC_URL=url1,url2,url3` — single-URL configs work identically to before. Failover attempts are logged at `warn` level with URL, error, and attempt number; successful fallbacks at `info`; all-exhausted at `error`. 26 unit tests for state transitions, timeout, and parseRpcUrls.

## Phase 5 — Quality gates

27. ~~Unit tests for `AddressService`~~ - done (core coverage). **Follow-up from this session's audit fixes:** add a regression test for `sanitizeExtendedPublicKey` specifically — feed it a real `zpub`/`vpub` test vector and assert the output is a valid `xpub`/`tpub` that `bip32.fromBase58()` accepts without throwing, and a second test asserting a corrupted/mistyped extended key is rejected with a clear error rather than silently deriving wrong addresses. This is exactly the class of bug (looks correct, subtly wrong checksum handling) that a test would have caught before it reached a live debugging session.
28. **Test coverage beyond `AddressService` - substantially expanded this session.** Status by area:
    - ✅ `AddressService` — deterministic derivation for EVM, Bitcoin, Tron; vpub-to-tpub normalization and corrupted-checksum rejection (audit bug); valid address format assertions for each chain.
    - ✅ `validateEnvironment` (`env.ts`) — exhaustive coverage for both API and Worker schemas: all core required vars (MONGO_URI, REDIS_URL vs. REDIS_HOST/PORT, INTERNAL_API_SECRET, METRICS_ACCESS_TOKEN), per-chain conditional requirements (ETHEREUM, TRON, SOLANA, TON xpub/master-address gating), sweeper hot-wallet conditional requirements, TON_RPC_URL `/api/v2` path validation, SWEEPER_MODE validation, and multi-error accumulation in a single pass.
    - ✅ `DepositService.processDeposit` — wallet-match gating, EVM-lowercase vs. TRON case-preservation, TON memo threading, `blockNumber` omission, duplicate-key idempotency.
    - ✅ `NotificationService.notifyStatusChange` / `retryMissedNotifications` — including regression coverage for bug #15 above.
    - ✅ `SweepDispatcher` — kill switch, `minSweepThreshold` gate (including the "no `AssetConfig` configured" fail-open behavior - flagged as a product question, not yet resolved either way), all six chain/asset routing branches, error handling.
    - ✅ `SweepScheduler` — grouping/accumulation across multiple deposits per wallet+asset, independent handling of distinct groups in one pass, `sweep_backlog`/`seeding_gas_stuck` alert thresholds, gauge values, orphaned `SolanaPool` row reclaim.
    - ⚠️ `ConfirmationTracker` — done for EVM (`checkEvmConfirmations`), Bitcoin (`checkBitcoinConfirmations`), TRON (`checkTronConfirmations`), Solana (`checkSolanaConfirmations`), and TON (`checkTonConfirmations`): confirmation-depth math, reorg/receipt re-verification, event-mode sweep triggering, Solana 30-minute age fallback for null statuses, TON tx-hash lookup and 50-tx window.
    - ✅ `TronScanner.processTronTransaction`'s `contractRet` gate — both `TransferContract` (native) and `TriggerSmartContract` (TRC20, the actual bug #12 scenario) branches.
    - ✅ `TonScanner`'s Jetton memo extraction — including multi-`out_msg` `logIndex` assignment, the `envelopeMemo` fallback, and regression coverage for the zero-value bug (#16 above).
    - ✅ `SolanaScanner`'s pagination logic — extracted into a standalone pure function, `src/services/scanners/solanaSignaturePaginator.ts` (`paginateSignaturesUntilCursor`), specifically so the cursor-walking algorithm itself could be unit tested without mocking a live/heavily-faked `Connection`. See `architecture.md`.
    - ✅ `SweeperEngine` — done for `sweepTonDeposit` (pure bookkeeping path), `sweepEthereumDeposit` (full eligibility-gate → balance/fee check → vault sign-request → signature-recovery-verify → broadcast chain, including bug #7 regression coverage and vault-rejection handling), `sweepBscDeposit`, `sweepTronDeposit`, `sweepTrc20Deposit`, `sweepErc20Deposit`, `sweepBitcoinDeposit`, `sweepSolanaDeposit` (eligibility gates, wallet-existence, chain-mismatch, and empty-deposit-skip paths for all chains).
    - ❌ Still not covered at all: the scanners' live polling loops themselves (acknowledged as the hardest to unit test well), and any API/route/middleware-level integration tests (`walletController`, `transactionController`, `auth.ts`, `rateLimiter.ts`) - these exercise real HTTP request/response shape and are a different kind of test than the service-layer unit tests above.
29. ~~Stand up CI~~ - done.
29a. ~~Add ESLint with typescript-eslint~~ — done. Flat config (`eslint.config.mjs`), rules: `consistent-type-imports` (error), `no-unused-vars` (error, `_`-prefixed allowed), `no-explicit-any` (warn), `no-console` (warn, off in tests). Scripts: `npm run lint`, `npm run lint:fix`. Note: `typescript-eslint` requires TS <6.1; project pinned to `typescript@6.0.3` until typescript-eslint adds TS7 support (tracking: typescript-eslint#10940).
29b. **Upgrade TypeScript back to7.x** — blocked on `typescript-eslint` adding support for TS >=7.1 (see typescript-eslint#10940). Currently pinned to `typescript@6.0.3`. Check the tracking issue periodically; once a release supports7, upgrade and run `npm run lint` + `npx tsc --noEmit` to verify no regressions.
30. Finalize `api.md` and `deployment.md` as the "complete API documentation and deployment instructions" deliverable required by the spec.

---

Each completed item should update the corresponding row in [`status.md`](./status.md) in the same change, so that file stays an accurate current-state snapshot rather than drifting the way the original `project-context.md` had from the implementation.
