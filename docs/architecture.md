# Architecture

## System overview

```
                         ┌─────────────────────────┐
                         │   Exchange Backend        │
                         │ (Node.js, external)       │
                         └───────────┬───────────────┘
                                     │ REST (API key + IP allowlist)   ▲ Webhook (HMAC)
                                     ▼                                 │
                         ┌─────────────────────────┐                   │
                         │   Wallet Service (this repo)│                │
                         │  Express API               │                │
                         └───────────┬───────────────┘                │
                                     │                                 │
                    ┌────────────────┼────────────────┐                │
                    ▼                ▼                 ▼               │
            WalletService     AddressService      (validation,         │
            (index alloc,     (per-chain crypto    auth, rate limit)   │
             pool alloc,       derivation)                             │
             Redis warmup)                                             │
                    │                                                   │
                    ▼                                                   │
            MongoDB: Wallet, SolanaPool, Transaction, AssetConfig       │
                    ▲                                                   │
     ┌──────────────┼─────────────────────────────────┐                │
     │              │                                 │                │
 BtcScanner   EvmScanner (ETH, BSC)   SolanaScanner  TonScanner  TronScanner
     │              │                                 │                │
     └──────────────┴───────── detected deposit ──────┴────────────────┘
                                     │
                                     ▼
                              DepositService
                        (dedupe, persist, enqueue)
                                     │
                        ┌────────────┴────────────┐
                        ▼                          ▼
              MongoDB: Transaction        BullMQ Queue: "wallet-webhooks"
                                     │
                                     ▼
                          webhookWorker (HMAC-signed POST)
                                     │
                                     └──────────────► Exchange webhook endpoint
```

**Not yet in the diagram, because not yet built:** the sweeper's connection to the external signing/Vault service, and confirmation-tracking as a distinct stage between "detected" and "notify exchange." See [`status.md`](./status.md) and [`roadmap.md`](./roadmap.md).

## Component responsibilities

| Component | Responsibility |
|---|---|
| **Express API** | Public surface for the exchange backend. Currently one route: create-or-fetch a deposit address. |
| **WalletService** | Orchestrates address issuance: checks for an existing wallet, allocates a Solana-pool address or derives a new HD address, persists it, and warms the Redis lookup cache. |
| **AddressService** | Pure cryptographic derivation logic per chain (BIP84/BIP44 math, xpub sanitization, TRON Base58 encoding, TON memo config, Solana pool claim). No side effects beyond the Solana DB read. |
| **Scanners (one per chain)** | Poll each blockchain (via RPC or a third-party API) and detect transfers to addresses this service manages. All implement a shared `IBlockchainScanner` interface (`start/stop/status`), which is what makes adding a new chain a matter of writing one new class and registering it. Scanners no longer duplicate persistence/enqueue logic themselves — each hands a detected deposit off to `DepositService`. |
| **DepositService** | Single, centralized entry point for "a scanner detected a candidate deposit." Handles writing the `Transaction` record (including duplicate-key handling) and enqueuing the webhook job. Replaces what used to be a near-identical `ingest()` method copy-pasted into all five scanners — any future change to ingestion behavior (e.g., confirmation-depth logic, better error handling) now happens in one place instead of five. |
| **BullMQ queue + worker** | Decouples "a deposit was detected" from "the exchange backend was notified." Retries with exponential backoff; deterministic job IDs make re-enqueuing the same deposit a no-op. |
| **Redis** | Two roles: (1) hot-path set membership (`scanner:addresses:{chain}`) so scanners can check "is this address ours" in O(1) without hitting MongoDB per transaction; (2) atomic counters/locks for concurrency-safe derivation-index allocation. |
| **MongoDB** | System of record for wallets, pooled Solana addresses, detected transactions, and supported-asset configuration. |
| **Logger** | All components log through a single shared Pino instance (`src/config/logger.ts`) rather than ad hoc `console.log` calls. |
| **CursorStore** | Persists scan progress so a restart resumes where scanning left off instead of silently skipping activity. Two modes: block-height cursors (`scanner:last_block:{chain}`) for BTC/ETH/BSC/TRON, and per-address logical-time/signature cursors (`scanner:last_lt:{chain}:{address}` / `scanner:last_sig:solana:{address}`) for TON/Solana, which don't have a single linear chain position to resume from. |

## Data models

### `Wallet`
`userId, blockchain, address, memo?, derivationIndex, createdAt`
One document per `{user, chain}` (intended — see the known bug in `status.md` about this not being fully enforced today).

### `SolanaPool`
`address, derivationIndex, isAllocated, assignedToUser, allocatedAt`
Pre-generated address pool, since Solana's Ed25519 curve doesn't support unhardened public-key derivation the way secp256k1-based chains do. **Allocating a `SolanaPool` row also creates a corresponding `Wallet` document** — `SolanaPool` tracks pool inventory (which pre-generated addresses exist and whether they're claimed), while `Wallet` remains the single source of truth every other part of the system (deposit matching, future read endpoints) queries against, same as every other chain.

### `Transaction`
`txHash, logIndex, address, memo?, blockchain, amount (string), userId, status, asset, blockNumber, createdAt`
One document per detected deposit event. `status` is modeled as `detected → confirmed → seeding_gas → completed | failed`, though today only `detected` is ever actually set — see `status.md`.

### `AssetConfig`
`symbol, blockchain, type (NATIVE|TOKEN), contractAddress?, decimals, minSweepThreshold, estimatedGasLimit`
Drives which tokens each scanner watches for, and (once the sweeper exists) the thresholds/gas limits used for sweeping.

## Adding a new blockchain

The architecture already supports this reasonably well:
1. Add the chain to the `Blockchain` union type in `src/types/index.ts`.
2. Add a derivation method to `AddressService` (or a pool-based allocation strategy, if the chain's curve doesn't support public-key-only HD derivation).
3. Implement `IBlockchainScanner` for the new chain (a `start/stop/status` class that detects deposits and hands each one to `DepositService.ingest()` — no need to reimplement persistence or webhook enqueueing).
4. Register the new scanner in `server.ts`.
5. Add any new required environment variables to `deployment.md`.

This is the one requirement ("design for easy integration of additional networks") that's cleanly met today.
