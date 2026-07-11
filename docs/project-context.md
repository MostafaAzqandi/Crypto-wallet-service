# Project Context: Standalone Crypto Wallet Management Service

This document serves as an authoritative context reference for the current design, state, and architectural decisions of the standalone Crypto Wallet Management Microservice. It is optimized for direct ingestion by an AI assistant or engineer to instantly bootstrap project context.

---

## 1. Project Overview

- **What the Project Does:** A secure, high-performance standalone microservice engineered to manage multi-chain cryptographic wallets, monitor real-time user blockchain deposits, orchestrate fee-pooling structures, and execute automated sweeping schedules.
- **Main Goals:**
  - Maintain strict operational independence from the core exchange platform.
  - Generate individual, trackable user deposit addresses across multiple layer-1 and layer-2 blockchains.
  - Implement an asynchronous, fault-tolerant sweeping mechanism to pool distributed customer deposits back into a central corporate hot wallet.
  - Provide an abstract interface enabling support for alternative blockchain protocols.
- **Target Users:** Internal platform infrastructure components, automated exchange systems, and downstream financial ledgers.

---

## 2. Technology Stack

- **Programming Language:** TypeScript (v5.x) configured under strict compile-time verification options (`strict: true`).
- **Runtime Environment:** Node.js (v20+ / ES2022 syntax execution target).
- **Web Framework:** Express.js (v4.x) utilizing custom TypeScript middleware definitions.
- **Database Systems:**
  - **Primary Database:** MongoDB via Mongoose ODM for persistence of addresses, transactions, and state.
  - **Caching & State Engine:** Redis for managing real-time block scanner cursor positions, processing mutex locks, and managing API rate limits.
- **Core Execution Utilities:** `tsx` for high-fidelity hot-reloading development environments, and `tsc` for outputting clean JavaScript builds to the `dist/` directory for production.

---

## 3. Architecture & Codebase Design

### Project Structure & Folder Responsibilities

The project adheres to a highly modular, decoupled layered architecture:

```text
├── dist/                        # Compiled production-ready JavaScript assets
├── src/
│   ├── config/                  # Environment variables, database clients, and node configurations
│   ├── models/                  # Mongoose data models defining document structures and constraints
│   ├── services/                # Core domain business logic (address generation, scanners, sweeper)
│   ├── controllers/             # Express handlers to decode and process incoming API requests
│   ├── routes/                  # Route definitions mapping network paths to controllers
│   └── server.ts                # Application execution bootstrap and HTTP lifecycle management
├── tsconfig.json                # TypeScript compiler rules and resolution rules
└── package.json                 # Dependency manifests and automation script aliases
```

### Important Architectural Decisions

- **Database vs. Blockchain Separation:** The user profile balance is completely decoupled from the actual on-chain ledger state. Customer dashboard metrics reside exclusively in the platform's standard application database, while this microservice manages physical on-chain liquidity routing.
- **Standalone Microservice Isolation:** The entire application is designed to operate completely independently of the primary client application or exchange interface via isolated internal API networks.

---

## 4. Database Design (Planned Core Schema)

### Entities & Relationships

- **Wallet / Address Model:**
  - `userId`: Unique reference mapping back to the primary platform user account.
  - `blockchain`: String identifier denoting the specific network (e.g., `'TRON'`, `'Ethereum'`).
  - `address`: The physical public key string generated via deterministic derivation paths.
  - `derivationIndex`: Sequential integer ensuring determinism when calculating multi-addresses from an extended public key (`xPub`).
- **Transaction / Deposit Model:**
  - `txHash`: Unique cryptographic identifier of the on-chain event (Primary key constraint).
  - `address`: Target deposit address matching a registered wallet model document.
  - `amount`: Precise decimal value indicating the incoming token value.
  - `asset`: Token designation indicator (e.g., `'USDT'`).
  - `status`: State tracking enumeration (`'detected'`, `'seeding_gas'`, `'sweeping'`, `'completed'`).

---

## 5. Authentication & Authorization (Planned Structure)

- **Service-to-Service Authentication:** Since this microservice is strictly non-public, interactions from the main exchange core are protected via highly secure JSON Web Token (JWT) signatures or internal static secret API headers.
- **Middleware Pipeline:**
  ```text
  Incoming Request ──> Rate Limiter ──> Auth Middleware ──> Validator ──> Controller
  ```

---

## 6. API Design (Planned & Evolving Routes)

### Core Integration Contracts

- `POST /api/v1/wallets/generate` -> Allocates and derives an independent public deposit address for a specific `userId`.
- `GET /api/v1/transactions/deposit-history` -> Fetches recent on-chain transactions stored by the scanner.
- `POST /api/v1/sweeper/trigger` -> Manually wakes up or overrides automated cron routines to pool tokens into corporate addresses.

---

---

## 7. Current Implementation Status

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

- [ ] Reviewing and establishing basic TypeScript core foundations (Interfaces, Union types, and Generics) before expanding code layers.

### Remaining Foundation Work

- [ ] Constructing Mongoose schemas for Deposit transactions (`Transaction` model)[cite: 1].
- [ ] Building the Core Address Generation system using cryptographic HD wallet functions[cite: 1].
- [ ] Programming the automated Block Scanner loop daemon and the 2-step Sweeper logic (gas fueling and token collection)[cite: 1].

### Completed

- [x] Set up a Private GitHub Repository infrastructure using standard copyright configurations.
- [x] Configured strict TypeScript compiler properties (`tsconfig.json`) leveraging native type resolutions (`NodeNext`).
- [x] Formulated the initial workspace folder topology (`src/config`, `models`, `services`, `controllers`, `routes`).
- [x] Tested structural hot-reload configurations and verified automated script loops (`npm run dev`).

### In Progress

- [ ] Establishing native database connection frameworks for Mongoose ODM and Redis clients inside `src/config/`.

### Remaining Foundation Work

- [ ] Constructing Mongoose schemas for Wallet tracking and Deposit transactions.
- [ ] Building the Core Address Generation system using cryptographic HD wallet functions.
- [ ] Programming the automated Block Scanner loop daemon and the 2-step Sweeper logic (gas fueling and token collection).

---

## 8. Important Structural Decisions & Principles

- **Gas Management Loop (The 2-Step Fee Rule):** Blockchains natively prohibit paying transaction fees (gas) using arbitrary smart contract tokens (e.g., paying a TRON network fee using USDT tokens). Therefore, the backend must dynamically balance corporate pools by injecting native gas funds (`TRX` or `ETH`) into user addresses before sweeping tokens.
- **The Virtual Deduction Illusion:** To prevent users from needing to buy or handle native network gas tokens, the backend automatically offsets corporate gas expenditures by computing deductions against user platform profile accounts on the database layer. This ensures the physical corporate wallet collects full on-chain token counts while the internal system ledger remains balanced.

---

## 9. Known Issues & Lessons Learned

- **SSH vs HTTPS Git Handshakes:** Standard public-key configuration conflicts can impede rapid workspace deployment over raw SSH interfaces. Opting into explicitly secured Personal Access Token (PAT) authentication configurations via strict HTTPS links resolves network handshake bottlenecks instantly.

---

## 10. Immediate Next Steps

1.  Install Mongoose and Redis connection packages inside the development pipeline.
2.  Configure database initiation drivers inside `src/config/`.
3.  Design the structural Mongoose models inside `src/models/` to prepare the workspace for cryptographic address mapping routines.
