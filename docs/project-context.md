# Project Context: Standalone Crypto Wallet Management Service

This document serves as an authoritative context reference for the current design, state, and architectural decisions of the standalone Crypto Wallet Management Microservice. It is optimized for direct ingestion by an AI assistant or engineer to instantly bootstrap project context.

---

## 1. Project Overview

- **What the Project Does:** A secure, high-performance standalone microservice engineered to manage multi-chain cryptographic wallets, monitor real-time user blockchain deposits, orchestrate fee-pooling structures, and execute automated sweeping schedules.
- **Main Goals:**
  - Maintain strict operational independence from the core exchange platform.
  - Generate individual, trackable user deposit addresses or tracking configurations across multiple layer-1 and layer-2 blockchains.
  - Implement an asynchronous, fault-tolerant sweeping mechanism to pool distributed customer deposits back into a central corporate hot wallet.
  - Provide an abstract interface enabling support for alternative blockchain protocols.
- **Target Users:** Internal platform infrastructure components, automated exchange systems, and downstream financial ledgers.

---

## 2. Technology Stack

- **Programming Language:** TypeScript (v5.x) configured under strict compile-time verification options (`strict: true`, `moduleResolution: "NodeNext"`).
- **Runtime Environment:** Node.js (v20+ / ES2022 syntax execution target).
- **Web Framework:** Express.js (v4.x) utilizing custom TypeScript middleware definitions.
- **Database Systems:**
  - **Primary Database:** MongoDB via Mongoose ODM for persistence of addresses, transactions, and state.
  - **Caching & State Engine:** Redis for managing real-time block scanner cursor positions, processing mutex locks, and managing API rate limits.
- **Cryptographic & Blockchain Utilities:**
  - `ethers` (v6.x) for EVM (Ethereum / BSC) and TRON derivation logic.
  - `tronweb` (v6.x) for TRON Base58 address conversions.
  - `bitcoinjs-lib` & `bip32` + `tiny-secp256k1` for Bitcoin Native SegWit address trees.
  - `@solana/web3.js` for Solana Ed25519 deterministic Program Derived Addresses.
- **Core Execution Utilities:** `tsx` for high-fidelity hot-reloading development environments, and `tsc` for outputting clean JavaScript builds to the `dist/` directory for production.

---

## 3. Database Design (Planned Core Schema)

### Entities & Relationships

- **Wallet / Address Model:**
  - `userId`: Unique reference mapping back to the primary platform user account.
  - `blockchain`: String identifier denoting the network (`'BTC'`, `'ETH'`, `'BSC'`, `'TRON'`, `'SOL'`, `'TON'`).
  - `address`: The physical public wallet string generated for deposits.
  - `derivationIndex`: Sequential integer ensuring determinism when calculating multi-addresses from parent scopes (`xPub` index or Solana PDA seed index).
  - `memo`: Optional tracking payload string specifically required for networks using shared-address architectures (`TON`).
- **Transaction / Deposit Model:**
  - `txHash`: Unique cryptographic identifier of the on-chain event (Primary key constraint).
  - `address`: Target deposit address matching a registered wallet model document.
  - `memo`: Payload tracking verification to identify deposits targeting shared addresses.
  - `amount`: Precise decimal value indicating the incoming token value.
  - `asset`: Token designation indicator (e.g., `'USDT'`, `'TRX'`, `'SOL'`).
  - `status`: State tracking enumeration (`'detected'`, `'seeding_gas'`, `'sweeping'`, `'completed'`).

---

## 4. Authentication & Authorization (Planned Structure)

- **Service-to-Service Authentication:** Since this microservice is strictly non-public, interactions from the main exchange core are protected via highly secure JSON Web Token (JWT) signatures or internal static secret API headers.
- **Middleware Pipeline:**
  ```text
  Incoming Request ──> Rate Limiter ──> Auth Middleware ──> Validator ──> Controller
  ```

## 5. API Design (Planned & Evolving Routes)

- \*\*Core Integration Contracts
- \*\*POST /api/v1/wallets/generate -> Allocates and derives an independent public deposit configuration for a specific userId.

- \*\*GET /api/v1/transactions/deposit-history -> Fetches recent on-chain transactions stored by the scanner.

- \*\*POST /api/v1/sweeper/trigger -> Manually wakes up or overrides automated cron routines to pool tokens into corporate addresses.

---

## 6. Current Implementation Status

### Completed

- [x] Set up a Private GitHub Repository infrastructure using standard copyright configurations.
- [x] Configured strict TypeScript compiler properties (`tsconfig.json`) leveraging native type resolutions (`NodeNext`).
- [x] Formulated the initial workspace folder topology (`src/config`, `models`, `services`, `controllers`, `routes`).
- [x] Tested structural hot-reload configurations and verified automated script loops (`npm run dev`).
- [x] Installed runtime dependencies for MongoDB (Mongoose), Redis, and environment variables (dotenv).
- [x] Secured configuration paths using an isolated `.env` system and strict `.gitignore` rules.
- [x] Programmed and integrated resilient connection lifecycle configurations for MongoDB and Redis drivers within `src/config/`.
- [x] Built the Core Address Generation Layer (`src/services/addressService.ts`) providing full support for the Phase 1 target network scope:
  - **EVM (ETH / BSC):** Standard `xPub` unhardened path derivation.
  - **TRON:** Underlying `xPub` derivation transformed via `41` byte network hex prefixing and Base58 encoding.
  - **Bitcoin:** Native SegWit Bech32 (`bc1`) structural generations.
  - **Solana:** Asynchronous PDA generation utilizing public master roots combined with dynamic string seeds (`PublicKey.createWithSeed`).
  - **TON:** Master Wallet destination + unique user numerical Memo assignment profiles.

### In Progress

### Remaining Foundation Work

- [ ] Programming the automated Block Scanner loop daemon to track incoming native tokens and contract events (ERC20/BEP20/TRC20).
- [ ] Coding the 2-step Sweeper logic microservice wrapper (gas fueling and token collection operations).

### Completed

- [x] Set up a Private GitHub Repository infrastructure using standard copyright configurations.
- [x] Configured strict TypeScript compiler properties (`tsconfig.json`) leveraging native type resolutions (`NodeNext`).
- [x] Formulated the initial workspace folder topology (`src/config`, `models`, `services`, `controllers`, `routes`)[cite: 1].
- [x] Tested structural hot-reload configurations and verified automated script loops (`npm run dev`)[cite: 1].
- [x] Installed runtime dependencies for MongoDB (Mongoose), Redis, and environment variables (dotenv).
- [x] Secured configuration paths using an isolated `.env` system and strict `.gitignore` rules.
- [x] Programmed and integrated resilient connection lifecycle configurations for MongoDB and Redis drivers within `src/config/`.
- [x] Built the foundational `Wallet` tracking data schema interface and model utilizing strict TypeScript generics.
- [x] Constructed Mongoose schemas for Deposit transactions (`Transaction` model).

### In Progress

- [x] Reviewing and establishing basic TypeScript core foundations (Interfaces, Union types, and Generics) before expanding code layers.

### Remaining Foundation Work

- [x] Constructing Mongoose schemas for Deposit transactions (`Transaction` model)[cite: 1].
- [x] Building the Core Address Generation system using cryptographic HD wallet functions[cite: 1].
- [ ] Programming the automated Block Scanner loop daemon and the 2-step Sweeper logic (gas fueling and token collection)[cite: 1].

---

## 7. Important Structural Decisions & Principles

- **Gas Management Loop (The 2-Step Fee Rule):** Blockchains natively prohibit paying transaction fees (gas) using arbitrary smart contract tokens (e.g., paying a TRON network fee using USDT tokens). Therefore, the backend must dynamically balance corporate pools by injecting native gas funds (`TRX` or `ETH`) into user addresses before sweeping tokens.
- **The Virtual Deduction Illusion:** To prevent users from needing to buy or handle native network gas tokens, the backend automatically offsets corporate gas expenditures by computing deductions against user platform profile accounts on the database layer. This ensures the physical corporate wallet collects full on-chain token counts while the internal system ledger remains balanced.
- **Decoupled Sweeper Context:** Sweeping requires signing with master private keys (`xPrv` or raw seeds). To avoid storing these keys inside the public web container, sweeping code will be handled entirely via decoupled scripts or firesafe cron worker agents that never expose their memory to incoming network traffic.

---

## 8. Known Issues & Lessons Learned

- **SSH vs HTTPS Git Handshakes:** Standard public-key configuration conflicts can impede rapid workspace deployment over raw SSH interfaces. Opting into explicitly secured Personal Access Token (PAT) authentication configurations via strict HTTPS links resolves network handshake bottlenecks instantly.
- **Elliptic Curve Incompatibilities (Secp256k1 vs Ed25519):** Secp256k1 networks (Bitcoin, Ethereum, BSC, TRON) support unhardened derivation using a shared `xPub` string wrapper. Ed25519 networks (Solana, TON) do not mathematically support public-only hierarchical derivation. Solana requires a Program Derived Address (PDA) seed framework, while TON requires an external tracking payload (Memo / Destination Tag) pointing to a uniform corporate address configuration.

---

## 9. Immediate Next Steps

1. Formulate the core `WalletService` orchestrator to safely look up, query, and provision empty database indexes for users requesting multi-chain configurations.
