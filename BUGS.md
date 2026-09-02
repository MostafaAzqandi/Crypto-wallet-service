# Remaining Bugs to Fix

## Critical

### #10 Unhandled rejection — walletController.ts
- **File:** `src/controllers/walletController.ts:5-22`
- **Issue:** Async route handler has no try/catch. If `WalletService.getOrCreateAddress` throws (Redis down, DB error), the rejection may crash Express.
- **Fix:** Wrap handler body in try/catch, pass errors to `next()`.

### #16 Timing-safe length leak — auth.ts
- **File:** `src/middlewares/auth.ts:10`
- **Issue:** `if (bufA.length !== bufB.length) return false` leaks API key length via response timing. Attacker can brute-force the exact key length.
- **Fix:** Pad the shorter buffer to a fixed max length (e.g., 256 bytes) before comparing.

### #16b Timing-safe length leak — validateMetricsAccess.ts
- **File:** `src/middlewares/validateMetricsAccess.ts:8`
- **Issue:** Same timing-safe length leak as auth.ts.
- **Fix:** Same pad-before-compare approach.

### #2 Index counter corruption — walletService.ts
- **File:** `src/services/walletService.ts:67-70,92,148`
- **Issue:** Redis lock TTL (5s) can expire during slow DB `Wallet.create`, causing duplicate derivation indices. `decr` on duplicate key races with concurrent callers.
- **Fix:** Use Redis WATCH/MULTI or Lua scripts for atomic read-modify-write on the index key.

### #3 Index counter corruption on decr — walletService.ts
- **File:** `src/services/walletService.ts:148`
- **Issue:** `decr(indexKey)` assumes the key exists. If evicted by Redis LRU, `decr` creates it with value `-1`, corrupting the counter. Next `incr` returns `0`, causing index reuse.
- **Fix:** Check key existence before decr, or use a Lua script that atomically checks and decrements.

### #4 Index key initialization race — walletService.ts
- **File:** `src/services/walletService.ts:65-89`
- **Issue:** `exists` check and `set NX` lock are two separate Redis calls. A third caller could create the key between them.
- **Fix:** Combine existence check and lock acquisition into a single atomic operation.

### #12 Solana pool drain — walletService.ts
- **File:** `src/services/walletService.ts:175-228`
- **Issue:** When `Wallet.create` hits duplicate key, the claimed `SolanaPool` row stays `isAllocated: true` but is never linked to a Wallet. Orphans accumulate and pool depletes to zero.
- **Fix:** Reclaim orphaned pool rows on duplicate key, or release the allocation before falling back.

### #13 Connection leak — confirmationTracker.ts, sweeperEngine.ts
- **File:** `src/services/confirmationTracker.ts:97`, `src/services/sweeperEngine.ts:83,1076`
- **Issue:** New `ethers.JsonRpcProvider` created every loop iteration / sweep call. Each opens its own HTTP connection pool — leaks connections over time.
- **Fix:** Cache and reuse providers per blockchain.

### #14 Gas seeding race — sweeperEngine.ts
- **File:** `src/services/sweeperEngine.ts:858-879`
- **Issue:** Crash after seeding TRX but before reverting status to `confirmed` leaves deposits permanently stuck in `seeding_gas`.
- **Fix:** Add idempotent recovery logic or make the status revert atomic with the seed.

### #15 Float precision loss (BTC UTXO) — sweeperEngine.ts
- **File:** `src/services/sweeperEngine.ts:431`
- **Issue:** `Math.round(txout.value * 1e8)` uses floating-point multiplication for BTC→satoshi conversion. Compounds off-by-one errors across UTXOs.
- **Fix:** Use `BigInt` or integer math from the RPC response.

### #21 Retry loop breaks on failure — notificationService.ts
- **File:** `src/services/notificationService.ts:84-86`
- **Issue:** `retryMissedNotifications` uses `for...of` + `await`. If `notifyStatusChange` throws, the entire loop halts and remaining missed txs are never retried.
- **Fix:** Wrap each iteration in try/catch.

### #22 Balance race in EVM sweep — sweeperEngine.ts
- **File:** `src/services/sweeperEngine.ts:122-132`
- **Issue:** Balance read and broadcast are not atomic. Another tx could spend funds between read and broadcast, causing "insufficient funds" failure.
- **Fix:** Add retry with re-check of balance, or use maxFeePerGas-based amount calculation at broadcast time.

### #23 BTC scanner duplicate processing — btcScanner.ts
- **File:** `src/services/scanners/btcScanner.ts:134-141`
- **Issue:** If `processBtcTransaction` throws, `currentBlock` is not incremented. Next iteration reprocesses the entire block, causing duplicate deposit credits and webhooks.
- **Fix:** Increment `currentBlock` inside a try/finally, or track processed tx hashes.

### #24 TON scanner infinite loop — tonScanner.ts
- **File:** `src/services/scanners/tonScanner.ts:146-201`
- **Issue:** Pagination loop has no max iteration guard. If API always returns 100 results, scanner loops forever consuming 100% CPU.
- **Fix:** Add `MAX_PAGES` limit (like Solana scanner's `MAX_SIGNATURE_PAGES = 50`).

### #25 EVM token map briefly empty — evmScanner.ts
- **File:** `src/services/scanners/evmScanner.ts:97-111`
- **Issue:** `supportedTokens.clear()` before repopulation. If error occurs mid-sync, map is partially populated, silently missing token deposits.
- **Fix:** Build new map first, then swap atomically.

---

## High

### #26 Bitcoin hardcoded to testnet — addressService.ts
- **File:** `src/services/addressService.ts:126`
- **Issue:** `bitcoin.networks.testnet` is hardcoded. Mainnet xpubs produce wrong `tb1...` addresses instead of `bc1...`.
- **Fix:** Add env-based network selection (e.g., `BITCOIN_NETWORK` env var).

### #27 Duplicate key handling too broad — depositService.ts
- **File:** `src/services/depositService.ts:88-96`
- **Issue:** `code === 11000` check swallows any unique constraint violation, including ones on unrelated fields. May silently drop valid deposits.
- **Fix:** Check the specific error key pattern to match only the compound unique index.

### #28 Negative confirmations — confirmationTracker.ts
- **File:** `src/services/confirmationTracker.ts:107`
- **Issue:** `currentBlock - tx.blockNumber + 1` can underflow if `tx.blockNumber > currentBlock` (stale data), producing a negative number that always passes `< required`.
- **Fix:** Add guard: `if (tx.blockNumber > currentBlock) continue;`

### #29 Map key splitting assumes no colon — sweepScheduler.ts
- **File:** `src/services/sweepScheduler.ts:130`
- **Issue:** `key.split(":")` on `blockchain:address:asset` breaks if address contains `:` (e.g., Solana/TON addresses).
- **Fix:** Use `split(":", 3)` and rejoin remaining parts, or use a different delimiter.

### #30 Non-null assertions on env vars — walletService.ts
- **File:** `src/services/walletService.ts:104,107,110,116`
- **Issue:** `xpub!`, `tonMasterAddress!` throw unhelpful `TypeError` instead of `AppError` if env vars are missing.
- **Fix:** Validate env vars exist before use, throw `AppError` with descriptive message.

### #31 EVM concurrent block fetch stale data — evmScanner.ts
- **File:** `src/services/scanners/evmScanner.ts:148-155`
- **Issue:** During reorg, concurrent `getBlock` calls may return mixed canonical/non-canonical data.
- **Fix:** After fetching batch, verify chain continuity (each block's parent hash matches previous block's hash).

### #32 All scanners — loop() fire-and-forget — all scanners
- **Files:** `evmScanner.ts:74`, `btcScanner.ts:54`, `solanaScanner.ts:52`, `tonScanner.ts:44`, `tronScanner.ts:66`
- **Issue:** `this.loop()` called without `.catch()`. If code before the while loop throws, rejection is unhandled → process crash.
- **Fix:** Add `.catch()` to `this.loop()` call.

### #33 Float precision loss (TRON) — tronScanner.ts
- **File:** `src/services/scanners/tronScanner.ts:282`
- **Issue:** `Number(value.amount)` loses precision for TRX values > 2^53 raw units.
- **Fix:** Use `BigInt` for the division, same pattern as the TRC-20 fix.

### #34 Float precision loss (TON) — tonScanner.ts
- **File:** `src/services/scanners/tonScanner.ts:237,321`
- **Issue:** `Number()` precision loss for TON/Jetton amounts > 2^53 nanotons.
- **Fix:** Use `BigInt` for nanoton division.

### #35 Float division (SOL native) — solanaScanner.ts
- **File:** `src/services/scanners/solanaScanner.ts:230-232`
- **Issue:** Lamports divided using `Number` instead of `BigInt` for native SOL amounts. Inconsistent with SPL token path which correctly uses BigInt.
- **Fix:** Use `BigInt` for lamport division.

### #36 Derivation index -1 — sweeperEngine.ts
- **File:** `src/services/sweeperEngine.ts:988`
- **Issue:** `seedEvmNativeGas` and `seedTronNative` pass `derivationIndex: -1` to Vault. May fail if Vault validates indices.
- **Fix:** Use a dedicated hot wallet index or validate Vault accepts -1.

### #37 logIndex used as vout — confirmationTracker.ts
- **File:** `src/services/confirmationTracker.ts:162`
- **Issue:** `gettxout` requires vout (output index). Code passes `tx.logIndex` which may be the tx's position in the block, not the output index.
- **Fix:** Verify logIndex semantics or store vout separately during detection.

### #38 RPC resilience timer leak — rpcResilience.ts
- **File:** `src/config/rpcResilience.ts:148-175`
- **Issue:** After timeout, original `fn()` promise continues running, consuming connections.
- **Fix:** Use AbortController to cancel the underlying request on timeout.

### #39 Circuit breaker race — rpcResilience.ts
- **File:** `src/config/rpcResilience.ts:81-91`
- **Issue:** Two concurrent calls can both transition OPEN→HALF_OPEN. `halfOpenMaxCalls` defined but never enforced.
- **Fix:** Track active half-open calls and enforce the limit.

### #40 IP whitelist bypass in dev — auth.ts
- **File:** `src/middlewares/auth.ts:59-61`
- **Issue:** `NODE_ENV=development` silently disables IP whitelist. Common misconfiguration risk.
- **Fix:** Add startup warning or require explicit opt-in flag.

### #41 Logger redaction gaps — logger.ts
- **File:** `src/config/logger.ts:5`
- **Issue:** Missing redaction for `req.headers.authorization`, `*.privateKey`, `*.password`, `MONGO_URI`, `WEBHOOK_SECRET`.
- **Fix:** Add missing patterns to redact list.

### #42 MongoDB connection options — database.ts
- **File:** `src/config/database.ts:23`
- **Issue:** No `maxPoolSize`, `serverSelectionTimeoutMS`, or `retryWrites` configured. Default 5 pool size may be too low.
- **Fix:** Add explicit connection options.

### #43 minSweepThreshold not numeric — assetConfigValidators.ts
- **File:** `src/validators/assetConfigValidators.ts:11`
- **Issue:** `minSweepThreshold: z.string().trim()` accepts `"abc"`, `""`. Non-numeric threshold causes NaN comparisons in sweep logic.
- **Fix:** Add `.regex(/^\d+(\.\d+)?$/)` or use `z.coerce.number()`.

---

## Low

### #44 Alert cooldown lost on restart — alertService.ts
- **File:** `src/services/alertService.ts:4`
- **Issue:** In-memory `lastAlertedAt` map resets on restart, causing immediate re-alerting.
- **Fix:** Persist cooldowns in Redis, or accept the behavior with documentation.

### #45 Hardcoded BTC fee — sweeperEngine.ts
- **File:** `src/services/sweeperEngine.ts:462`
- **Issue:** `feeRateSatPerVByte = 10n` hardcoded. Underpay in congestion, overpay in low-fee periods.
- **Fix:** Use RPC fee estimation (`estimatesmartfee`).

### #46 Short retry delay — walletService.ts
- **File:** `src/services/walletService.ts:87`
- **Issue:** 100ms retry delay is too short for lock contention, creates tight retry loop under load.
- **Fix:** Use exponential backoff.

### #47 No index TTL on cursor keys — cursorStore.ts
- **File:** `src/services/scanners/cursorStore.ts:18,39`
- **Issue:** Cursor keys persist forever. Decommissioned chain keys become orphaned Redis data.
- **Fix:** Set TTL on cursor keys, or document cleanup procedure.

### #48 Misleading log message — solanaScanner.ts
- **File:** `src/services/scanners/solanaScanner.ts:123`
- **Issue:** "Scanner error processing block" is copy-pasted from EVM — Solana scans signatures, not blocks.
- **Fix:** Change to "Scanner error processing signatures".

### #49 TRON data prefix assumption — tronScanner.ts
- **File:** `src/services/scanners/tronScanner.ts:306`
- **Issue:** Assumes hex data has no `0x` prefix. If API adds one, all TRC-20 transfers silently missed.
- **Fix:** Normalize hex prefix before checking.

### #50 TON Jetton detection strict equality — tonScanner.ts
- **File:** `src/services/scanners/tonScanner.ts:255`
- **Issue:** `msg_data?.text === ""` misses `undefined`/`null` payloads. Jetton transfers silently skipped.
- **Fix:** Use `=== undefined || === null || === ""` or `!msg_data?.text`.

### #51 Solana duplicate signatures across pages — solanaSignaturePaginator.ts
- **File:** `src/services/scanners/solanaSignaturePaginator.ts:81`
- **Issue:** RPC pagination may return overlapping signatures if new txs arrive mid-pagination.
- **Fix:** Track seen signatures in a Set and skip duplicates.

### #52 Scanner start() race — all scanners
- **Files:** All scanner `start()` methods
- **Issue:** Double-call can pass `isRunning` check before either sets it to `true`, creating two competing loops.
- **Fix:** Use an atomic flag or mutex pattern.

### #53 AppError no cause support — AppError.ts
- **File:** `src/utils/AppError.ts:5`
- **Issue:** No way to chain inner errors. Constructor only accepts `message` and `statusCode`.
- **Fix:** Add optional `cause` parameter.

### #54 SolanaPool state inconsistency — SolanaPool.ts
- **File:** `src/models/SolanaPool.ts:24-33`
- **Issue:** No constraint ensuring `isAllocated` ↔ `assignedToUser` consistency.
- **Fix:** Add pre-save middleware or application-level validation.

### #55 AssetConfig model-validator mismatch — AssetConfig.ts
- **File:** `src/models/AssetConfig.ts:18-21`
- **Issue:** No `enum` constraint on `type` field. Direct DB inserts can create invalid types.
- **Fix:** Add `enum: ["NATIVE", "TOKEN"]` to schema.

### #56 Wallet/Transaction model-validator mismatch
- **Files:** `src/models/Wallet.ts:18`, `src/models/Transaction.ts:29`
- **Issue:** No `enum` constraint on `blockchain` or `status` fields. Only Zod validators enforce these at request time.
- **Fix:** Add `enum` constraints to Mongoose schemas.

### #57 Non-null assertions on env vars — walletService.ts
- **File:** `src/services/walletService.ts:104,107,110,116`
- **Issue:** `xpub!` throws unhelpful `TypeError` instead of `AppError` if env var is missing.
- **Fix:** Validate env var exists before use.

### #58 estimateGasLimit allows 0 — assetConfigValidators.ts
- **File:** `src/validators/assetConfigValidators.ts:12`
- **Issue:** `z.number().int().min(0)` allows `0`. Zero gas limit causes all sweeps to fail.
- **Fix:** Change to `.min(1)`.
opencode -s ses_fa3799890ffeKzUfo8EsyoKveX