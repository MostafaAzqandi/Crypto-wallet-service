# Project Context: Institutional Crypto Wallet API Service

## 1. Project Overview

- **Type:** Training project built with commercial/B2B SaaS viability in mind (designed to be sold to cryptocurrency exchanges or fintech platforms).
- **Core Product:** An independent, stateless, event-driven cryptocurrency wallet microservice that integrates seamlessly with an exchange main backend via internal REST APIs, Webhooks, and high-speed memory structures.
- **Tech Stack:** Node.js, TypeScript, ES Modules (`import/export`), Express.js, MongoDB (Mongoose), and Redis.

---

## 2. Architecture & Security Framework

- **Security Boundary:** The Wallet API Service is _strictly public-key only_. It does not store or touch seed phrases or private keys.
- **The Vault Pattern:** Key pair generation, transaction signing, and seed storage are entirely offloaded to an isolated, secure, and whitelisted internal Transaction Signer / Vault tier.
- **Access Control:** All API surfaces are designed to be IP-whitelisted, rate-limited, and authenticated via internal tokens/HMAC signatures.
- **Idempotency Engine:** Built to prevent duplicate transaction processing or double-crediting at the database and application levels using compound unique indexes and Redis locks.

---

## 3. Network & Derivation Strategy (Phase 1)

The service handles dynamic address allocation across multiple blockchain curves:

| Blockchain   | Asset Type          | Derivation Strategy                 | Implementation Detail                                                                                                     |
| :----------- | :------------------ | :---------------------------------- | :------------------------------------------------------------------------------------------------------------------------ |
| **Bitcoin**  | BTC (Native SegWit) | Hierarchical Deterministic ($xPub$) | BIP84 standard (`bc1...` addresses). Uses `bitcoinjs-lib` and `bip32`.                                                    |
| **Ethereum** | ETH & ERC20 (USDT)  | Hierarchical Deterministic ($xPub$) | BIP44 standard ($m/44'/60'/0'/0$). Uses `ethers`.                                                                         |
| **BSC**      | BNB & BEP20         | Hierarchical Deterministic ($xPub$) | Shares exact derivation curve and path with Ethereum.                                                                     |
| **TRON**     | TRX & TRC20 (USDT)  | Hierarchical Deterministic ($xPub$) | Derived via EVM math, then converted via `TronWeb` base58 encoding.                                                       |
| **Solana**   | SOL & SPL Tokens    | Pre-Generated Pool Allocation       | Ed25519 curve constraint. Vault pre-seeds a `SolanaPool` database collection; API claims keys atomically.                 |
| **TON**      | TON & Jettons       | Master Wallet + Memo ID             | Shared central corporate wallet. Users are uniquely identified via a numeric metadata Memo tag ($100000 + \text{index}$). |

---

## 4. Database & Cache Layout (MongoDB + Redis)

### MongoDB Models (`/src/models`)

- **`Wallet.ts`:** Maps `userId` and `blockchain` to a derived address and its respective `derivationIndex`. Features a unique compound index on `{ userId: 1, blockchain: 1 }`.
- **`SolanaPool.ts`:** Manages pre-generated independent Solana public addresses, tracking assignment state via `isAllocated` and `assignedToUser`.
- **`Transaction.ts`:** Logs detected deposits. Guarded against double-crediting using a compound unique index on `{ txHash: 1, address: 1 }` (allowing multi-output UTXO chains like Bitcoin).

### Redis Cache Blueprint (`/src/config/redis.ts`)

Powering up the high-speed background blockchain scanner using RAM lookups to bypass MongoDB I/O bottlenecks:

- `scanner:addresses:{chain}` (Set) -> Active user deposit addresses stored in lowercase for $O(1)$ block hit-testing.
- `scanner:whitelist:{chain}` (Set) -> Contract addresses of officially supported tokens (e.g., USDT) to auto-drop spam.
- `scanner:last_block:{chain}` (String) -> Persisted cursor marking the last successfully parsed block number.
- `tx:processing:{txHash}` (String + TTL) -> Fast distributed locking mechanism to prevent worker race conditions.

---

## 5. Current Implementation Progress

- **`src/server.ts`:** Sequential data-layer bootstrap server for runtime testing.
- **`src/config/`:** Database initialization files for Mongoose and native Redis clients.
- **`src/services/addressService.ts`:** Cryptographic mathematical utility parsing $xPub$ tracks for BTC, EVM, TRON, and configuration maps for TON/Solana.
- **`src/services/walletService.ts`:** Core business engine utilizing atomic Redis `.incr()` indexes for concurrency protection, explicit pool routing for Solana, and write-through mapping directly into the live Redis scanner cache sets.
- **`.env`:** Highly clean configuration structure using explicitly isolated public roots, internal application tokens, and local infrastructure connection string values.

---

## 6. Pending Design Tasks / Next Steps

1. **Blockchain Monitoring Workers:** Writing the loop systems to parse node blocks, cross-reference the Redis address sets, track blocks confirmations, and mark finality.
2. **Webhook & Resiliency Layers:** Creating a queueing machine (e.g., BullMQ) with an exponential backoff retry network to reliably notify the main exchange platform engine.
3. **The Sweeper Engine:** Structuring the out-of-gas fallback provisioning scripts and transaction unsigned builder blocks destined for the secure signing vault.
