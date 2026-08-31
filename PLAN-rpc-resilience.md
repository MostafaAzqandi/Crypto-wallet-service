# Plan: RPC Failover/Circuit-Breaking (Roadmap Item 26)

## Goal

Add timeout protection, exponential backoff, and circuit-breaking per chain RPC. Prepare comma-separated URL infrastructure for future secondary endpoints (no secondary URLs added yet).

## Why previous attempt likely failed

1. Scanners poll in tight `while` loops — a circuit breaker that throws breaks the loop if not caught properly
2. SweeperEngine creates ephemeral providers per sweep — failover state was lost between calls
3. TRON `getConfirmedTransaction` has no timeout — a hanging RPC blocked the sweeper forever, making it look like "sweeper stopped working"
4. Flat 5s/10s error sleeps don't adapt — rapid-fire failing calls hammer a degraded node
5. **`ethers.FallbackProvider` with `quorum: 1` let independent calls (`getBlockNumber()`, `getBlock(n)`) land on different underlying nodes with different indexing lag** — `getBlock(n)` could return `null` for a block the "latest" call already knew existed. Combined with `evmScanner.ts`'s `if (!block) continue`, this silently and permanently skipped blocks (and any deposit in them) with zero error logged. This is a distinct failure mode from #1–#4 and is the reason this plan does not reuse `FallbackProvider` — see "Design constraint" below.

## Design constraint: no multi-node quorum, ever, for a single logical operation

This is the single most important invariant carried over from the last attempt's post-mortem, and it must survive into any future secondary-URL work:

> **All RPC calls that need to agree with each other (e.g. "the block number I just fetched" and "the block I'm about to fetch by that number") must be routed through the same underlying node for that operation.** A quorum/fallback abstraction that silently load-balances *independent* calls across multiple nodes (like `ethers.FallbackProvider`) breaks this invariant and reintroduces the null-block bug, even with `quorum: 1`.

Concretely, for this phase: **one URL per chain, no client-side multi-node abstraction.** If/when secondary URLs are actually activated in a later phase, failover must happen at the level of "this node is dead, switch entirely to the next one for all subsequent calls" — not per-call load balancing.

## Architecture

### New file: `src/config/rpcResilience.ts`

Shared module providing three things:

1. **`parseRpcUrls(raw: string): string[]`** — splits comma-separated env var into URL list
2. **`RpcCircuitBreaker`** — per-chain state machine (CLOSED → OPEN → HALF_OPEN → CLOSED)
3. **`callWithResilience(chain, fn, options?)`** — wraps any async RPC call with timeout + circuit breaker check

```
States:
  CLOSED    — normal operation, calls go through
  OPEN      — consecutiveFailures >= threshold, calls blocked for cooldownMs
  HALF_OPEN — cooldown expired, allow ONE test call

Transitions:
  CLOSED  → OPEN      when consecutiveFailures >= threshold (default: 5)
  OPEN    → HALF_OPEN when cooldownMs elapsed (default: 60s)
  HALF_OPEN → CLOSED  on success
  HALF_OPEN → OPEN    on failure (resets timer)
```

The breaker state must be a **module-level singleton, keyed by chain** — not attached to any provider/connection instance. This is what fixes failure mode #2 above: `SweeperEngine`'s ephemeral per-sweep providers no longer lose failover state between calls, because the state was never on the provider to begin with.

### Call pattern for all consumers:

```ts
import { callWithResilience } from "../config/rpcResilience.js";

// In scanner/sweeper:
const result = await callWithResilience("ETHEREUM", () => provider.getBlockNumber(), { timeoutMs: 10_000 });
```

If the circuit is OPEN, `callWithResilience` throws immediately (no RPC call made). If CLOSED, it wraps the call with `AbortSignal.timeout()`. On success it resets the failure counter. On failure it increments and possibly trips the breaker.

## Changes by file

### 1. `src/config/rpcResilience.ts` (NEW)
- `parseRpcUrls(raw: string): string[]` — trim, filter empty
- `RpcCircuitBreaker` class with per-chain state
- `callWithResilience(chain, fn, opts?)` — timeout + circuit check
- Export singleton `circuitBreaker` instance
- On OPEN and on CLOSED transitions, call into `AlertService.fire`/`.resolve` (see item 9 below) — do not leave circuit state observable only via Prometheus.

### 2. `src/config/env.ts`
- Change `ETH_RPC_URL`, `BSC_RPC_URL`, `TRON_RPC_URL`, `BTC_RPC_URL`, `SOLANA_RPC_URL`, `TON_RPC_URL` validation from `z.string().url()` to a **per-segment URL-list validator**, not a bare `z.string().min(1)`.
- **This logic already existed** before the item-26 revert (`validateUrlListField`/`runUrlListChecks` in the pre-revert `env.ts`). Pull it forward via `git show <pre-revert-commit>:src/config/env.ts` rather than re-deriving it from scratch — it already handled splitting, trimming, and flagging which comma-separated position failed validation.
- Do **not** ship `z.string().min(1)` as even a temporary placeholder — that accepts any non-empty garbage string at startup and defers the failure to first use, which is exactly the kind of silent-until-runtime gap `env.ts` was built to close in the first place (roadmap item 17).

### 3. `src/scannerWorker.ts`
- Parse comma-separated URLs, take first URL for scanner construction
- Store full list on each scanner for future failover

### 4. Scanners — add timeouts + wrap RPC calls with `callWithResilience`

#### `src/services/scanners/evmScanner.ts`
- Wrap `provider.getBlockNumber()`, `provider.getBlock()`, `provider.getLogs()`, `provider.getTransactionReceipt()` with `callWithResilience`
- Timeout: 10s for getBlockNumber/getBlock/getLogs, 5s for getTransactionReceipt
- Continues to use a single, long-lived `ethers.JsonRpcProvider` per chain (no `FallbackProvider`) — see "Design constraint" above.

#### `src/services/scanners/btcScanner.ts`
- Wrap `fetch()` calls in `getRpcBlockCount`, `getRpcBlockHash`, `getRpcBlock` with `callWithResilience`
- Add `data.error` checks to `getRpcBlockHash` and `getRpcBlock` (currently missing)
- Timeout: 15s

#### `src/services/scanners/tronScanner.ts`
- Wrap `fetch()` calls in `getLatestBlockNumber` and `fetchBlock` with `callWithResilience`
- Timeout: 10s

#### `src/services/scanners/solanaScanner.ts`
- Wrap `connection.getSignaturesForAddress()`, `connection.getParsedTransaction()` with `callWithResilience`
- Timeout: 15s

#### `src/services/scanners/tonScanner.ts`
- Wrap `fetch()` in `processTonAccountTransactions` with `callWithResilience`
- Timeout: 15s

### 5. Scanner error loops — exponential backoff

Replace flat `setTimeout(r, 5000)` / `setTimeout(r, 10000)` with:

```ts
const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 60_000;
let errorCount = 0;

// In catch block:
const delay = Math.min(BASE_DELAY_MS * 2 ** errorCount, MAX_DELAY_MS);
const jitter = delay * 0.1 * Math.random();
await new Promise(r => setTimeout(r, delay + jitter));
errorCount++;

// In success path (after recovery):
errorCount = 0;
```

Apply to: `evmScanner.ts`, `btcScanner.ts`, `tronScanner.ts`, `solanaScanner.ts`, `tonScanner.ts`

### 6. `src/services/confirmationTracker.ts`
- Wrap RPC calls in each `check*Confirmations` method with `callWithResilience`
- Timeout: 10s for EVM, 15s for BTC/TRON, 20s for Solana

### 7. `src/services/sweeperEngine.ts`
- Wrap all RPC calls with `callWithResilience`
- Timeout: 10s for EVM, 15s for BTC/TRON, 20s for Solana
- Add timeout to `tronWeb.trx.getConfirmedTransaction()`.
  - **Verify first whether TronWeb's underlying HTTP client actually honors `AbortSignal`** before assuming `AbortSignal.timeout()` cancels the in-flight request. If it doesn't accept a signal, fall back to `Promise.race([call, timeoutPromise])` instead — this unblocks the sweeper (fixes failure mode #3) but does not cancel the outbound HTTP request itself. Note which of the two it actually is in the code comment, since they have different resource-exhaustion behavior under sustained RPC failure (a race-based "timeout" leaves the real request running in the background).
- Add timeout to `awaitBitcoinConfirmation` poll loop (already has 10min ceiling, but individual `gettransaction` calls need timeout)

### 8. Tests
- `test/unit/rpcResilience.test.ts` (NEW) — circuit breaker state transitions, parseRpcUrls, timeout behavior
- Update existing scanner/sweeper tests to mock `callWithResilience`

### 9. Alerting integration (NEW)

The codebase already wires `AlertService.fire`/`.resolve` into every scanner's error loop (`scanner_error_${blockchain}`). A circuit sitting OPEN is at least as urgent as a scanner error — arguably more, since it means every RPC call for that chain is being blocked outright — and should not be observable only via a Prometheus gauge that requires someone to be looking at a dashboard.

- On `CLOSED → OPEN`: `AlertService.fire('rpc_circuit_open_${chain}', ...)`
- On `→ CLOSED` (recovery): `AlertService.resolve('rpc_circuit_open_${chain}')`
- Keep the `rpc_circuit_breaker_state` Prometheus gauge as well — the two are complementary (gauge for dashboards/history, alert for immediate notification), not a replacement for each other.

## Timeout values by chain

| Chain | Scanner | ConfirmationTracker | SweeperEngine |
|-------|---------|-------------------|---------------|
| ETHEREUM/BSC | 10s | 10s | 10s |
| BITCOIN | 15s | 15s | 15s |
| TRON | 10s | 15s | 15s |
| SOLANA | 15s | 20s | 20s |
| TON | 15s | N/A (no RPC) | N/A (bookkeeping) |

## Circuit breaker defaults

| Parameter | Value | Rationale |
|-----------|-------|-----------|
| threshold | 5 | Avoid tripping on transient blips |
| cooldownMs | 60s | Give degraded node time to recover |
| halfOpenMaxCalls | 1 | Test with single call before resuming |

## What is NOT in scope

- Secondary RPC URLs (env var infrastructure only, no actual secondary URLs). Any future work here must preserve the "Design constraint" above — no per-call quorum across nodes.
- Provider lifecycle changes (scanners keep long-lived providers, sweeper/confirmation keep ephemeral — circuit breaker state is shared)
- Changing scanner polling intervals
- Retry-with-backoff for individual RPC calls (only the scanner loop sleep uses backoff; individual calls fail fast via timeout)
- **Adaptive batch-size-on-recovery.** Deferred to a fast-follow, deliberately. It's a reasonable idea, but it adds new mutable per-scanner state (`batchSizeMultiplier`) in the same change that's already touching every scanner's error-handling path — the same kind of bundling ("one commit, two unrelated behavior changes") that made the previous item-26 regression hard to isolate and made this revert necessary in the first place. Ship the core resilience layer alone, let it run clean, then revisit.

## Rollout process

Ship one commit per logical change:
1. **Seeding fix** — `sweepScheduler.ts` reverts stuck `seeding_gas` → `confirmed` before dispatching sweep (standalone bug fix, unrelated to RPC resilience)
2. **RPC resilience for all chains** — circuit breaker, timeout, exponential backoff across scanners, confirmation trackers, and sweeper engines

This is not a style preference — it's what makes a future "this chain regressed, revert just this" a one-line `git revert` instead of an archaeology session, which is exactly the situation the last attempt's bundled commit (`319677b`, EVM FallbackProvider + an unrelated Solana pagination fix in the same commit) put this project in.

## Verification

1. `npx tsc --noEmit` — clean compile
2. `npm run lint` — no new errors
3. `npm test` — all 126 existing tests pass
4. New circuit breaker tests pass
5. **Manual verification against real RPC endpoints**, not just mocks. Unit tests with a mocked `callWithResilience` confirm the state machine logic is correct but cannot catch real-provider quirks — both actual bugs from the last attempt (`prefetchedTransactions` incompatibility, cross-node indexing lag) were invisible to mocked tests and only showed up against live RPCs. Run each chain against its real testnet endpoint for a sustained window, ideally with one endpoint intentionally rate-limited or made temporarily unreachable, and confirm: the breaker actually trips, the scanner keeps its loop alive (doesn't crash or silently stall) while OPEN, an alert fires, and the scanner resumes making progress once the breaker closes again.
6. Circuit breaker metrics appear in Prometheus (new gauge `rpc_circuit_breaker_state`), and the corresponding `rpc_circuit_open_${chain}` alert fires/resolves correctly in the alerting test above.