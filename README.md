<div align="center">

# Crypto Wallet Service

**A secure, non-custodial multi-chain wallet microservice for exchanges — deposit address issuance, real-time blockchain monitoring, confirmation tracking, and automated sweeping.**

[![CI](https://github.com/MostafaAzqandi/Crypto-wallet-service/actions/workflows/ci.yml/badge.svg)](https://github.com/MostafaAzqandi/Crypto-wallet-service/actions/workflows/ci.yml)
![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)
![TypeScript](https://img.shields.io/badge/TypeScript-6.x-blue)
![License](https://img.shields.io/badge/license-ISC-blue)
![Tests](https://img.shields.io/badge/tests-186%20passing-brightgreen)

</div>

---

## Overview

This service sits between an exchange backend and six blockchains. It hands users a deposit address, watches the chain for incoming funds, verifies confirmations, notifies the exchange via signed webhooks, and sweeps deposits to a centralized hot wallet — **without ever touching a private key**.

- **Non-custodial by design** — address generation uses extended public keys (xPub/tPub) only; signing lives in an external Vault/signing service, never in this repo.
- **Six chains, one interface** — Bitcoin, Ethereum, BSC, TRON, TON, and Solana share a common `IBlockchainScanner` contract; adding a chain is one class + one registration.
- **Production-grade delivery** — idempotent webhooks over BullMQ with retries, confirmation-depth tracking, Redis-backed rate limiting, structured logging with secret redaction, and Prometheus metrics.
- **Battle-tested** — every chain validated end-to-end on real testnets, 186 unit tests, CI on every push (lint, typecheck, test coverage, build, Gitleaks secret scan).

## Supported networks

| Network | Address derivation | Deposits | Sweep |
|---|---|---|---|
| Bitcoin | BIP84 (`bc1…`) | ✅ regtest E2E | ✅ native |
| Ethereum / ERC20 | BIP44 | ✅ Sepolia E2E | ✅ native + token |
| BSC / BEP20 | BIP44 | ✅ testnet E2E | ✅ native + token |
| TRON / TRC20 | EVM-math + Base58 | ✅ Nile E2E | ✅ native + token |
| TON | Shared master address + memo | ✅ testnet E2E | ✅ native + Jettons |
| Solana | Pre-generated address pool | ✅ devnet E2E | ✅ native + SPL |

> Solana (Ed25519) and TON don't support public-key-only HD derivation, so they use a pre-generated pool and a shared-address + memo scheme respectively — both also fully public-key-only, no private keys involved.

## Architecture

```mermaid
flowchart LR
    subgraph Exchange["Exchange Backend"]
        API["REST client"]
        WH["Webhook receiver<br/>(HMAC-verified)"]
    end

    subgraph Service["Wallet Service"]
        Express["Express API<br/>:5000"]
        Worker["Scanner Worker<br/>:5001"]
        SC["Scanners<br/>BTC · ETH · BSC · TRON · TON · SOL"]
        Dep["DepositService<br/>(dedupe + persist)"]
        Conf["ConfirmationTracker"]
        Sweep["SweeperEngine"]
        Q["BullMQ<br/>wallet-webhooks"]
    end

    subgraph Data["Data stores"]
        Mongo[("MongoDB")]
        Redis[("Redis")]
    end

    subgraph Infra["Observability & secrets"]
        Prom["Prometheus + Alertmanager"]
        Vault["HashiCorp Vault"]
    end

    API --> Express
    Express --> Mongo
    Express --> Redis
    Worker --> SC
    SC --> Dep
    Dep --> Mongo
    Dep --> Q
    Q -->|HMAC-signed POST| WH
    Conf --> Mongo
    Conf --> Q
    Sweep -->|unsigned tx → external signer| Q
    Worker --> Conf
    Worker --> Sweep
    Prom -->|scrape /metrics| Worker
    Vault -->|AppRole injection| Service
```

**Design highlights**

| Component | Responsibility |
|---|---|
| `AddressService` | Pure per-chain derivation (BIP84/BIP44, Base58Check, memo config, pool claim) — no side effects |
| `IBlockchainScanner` | Shared `start/stop/status` interface; all scanners hand deposits to a single `DepositService` (no duplicated ingestion) |
| `ConfirmationTracker` | Independent polling loop advancing `detected → confirmed/failed` per chain, re-verifying on-chain state as reorg protection |
| `SweeperEngine` | Event- or schedule-driven sweeps to the hot wallet, with token-owned Redis locks safe for multiple workers |
| `CursorStore` | Persists block-height and per-address cursors so restarts resume instead of skipping activity |
| BullMQ + `NotificationService` | Deterministic job IDs + status-scoped events make webhook delivery idempotent (`at-least-once`) |

Full details: [`docs/architecture.md`](docs/architecture.md)

## Quick start

### Prerequisites

- Node.js ≥ 22
- MongoDB and Redis (or `docker compose up` for the full stack)

### Setup

```bash
git clone https://github.com/MostafaAzqandi/Crypto-wallet-service.git
cd Crypto-wallet-service
npm ci

# Configure environment (all values documented inline)
cp .env.example .env
```

### Development

```bash
npm run dev:api      # Express API on :5000 (watch mode)
npm run dev:worker   # Scanner worker on :5001 (watch mode)
```

### Production

```bash
npm run build
npm run start:api
npm run start:worker
```

### Full stack (app + MongoDB + Redis + Prometheus + Vault)

```bash
docker compose up -d
```

### Quality gates

```bash
npm run lint          # ESLint
npx tsc --noEmit      # Typecheck
npm test              # Vitest unit tests
npm run test:coverage # Coverage report
```

## API overview

**Base URL:** `/api/v1` · **Auth:** `x-api-key` header + IP allowlist + rate limit (constant-time compare, fail-closed)

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/wallets/deposit-address` | Create or fetch a user's deposit address (idempotent) |
| `GET` | `/wallets/:userId` | List a user's addresses across all chains |
| `GET` | `/transactions/:userId` | Paginated transaction history |
| `GET` | `/transactions/tx/:txHash` | Single transaction lookup (user-scoped) |
| `POST` | `/webhooks/replay/:txHash` | Re-enqueue a dropped notification |
| `GET`/`POST` | `/assets` | List / upsert supported asset configuration |
| `GET` | `/health` | Liveness / readiness probe |
| `GET` | `/metrics` | Prometheus metrics (separate bearer token) |

```bash
curl -X POST http://localhost:5000/api/v1/wallets/deposit-address \
  -H "x-api-key: YOUR_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"userId":"user-123","blockchain":"ETHEREUM"}'
```

Outbound webhooks are signed with `X-Wallet-Signature: HMAC-SHA256(rawBody, WEBHOOK_SECRET)` and fire at every status transition (`detected`, `confirmed`/`failed`, `completed`). Full request/response shapes: [`docs/api.md`](docs/api.md)

## Security

- 🔐 **No private keys, ever** — derivation is public-key-only; signing is delegated to an external Vault/signing service by design.
- 🛡️ **API hardening** — `crypto.timingSafeEqual` auth, IP allowlist that fails closed, Redis-shared rate limiting (100 req/15 min/IP), Zod validation on every route (NoSQL-injection safe).
- 🗝️ **Secrets** — HashiCorp Vault (KV v2, AppRole auth, Vault Agent sidecar injection) in production; `.env` files are strictly gitignored.
- 📋 **Supply chain** — Gitleaks runs locally and in CI on full history; no secrets have ever been committed.
- 📝 **Logging** — Pino with automatic redaction of tokens, keys, xpubs, passwords, and auth headers.

Posture details: [`docs/security.md`](docs/security.md) · Known issues: [`docs/status.md`](docs/status.md)

## Project structure

```
├── src/
│   ├── apiServer.ts          # Express API entrypoint (:5000)
│   ├── scannerWorker.ts      # Scanner/confirmation/sweep worker (:5001)
│   ├── config/               # Env, DB, Redis, metrics, logger, resilience
│   ├── services/
│   │   ├── scanners/         # One scanner per chain + cursor store
│   │   ├── queue/            # BullMQ webhook queue + worker
│   │   ├── addressService.ts # Per-chain derivation (pure)
│   │   ├── depositService.ts # Centralized ingestion
│   │   ├── confirmationTracker.ts
│   │   └── sweeperEngine.ts  # Sweep to hot wallet
│   ├── controllers/ routes/ validators/ middlewares/
│   └── models/               # Wallet, Transaction, SolanaPool, AssetConfig
├── test/unit/                # Vitest suite (186 tests)
├── monitoring/               # Prometheus, alerts, Alertmanager
├── vault/                    # Vault setup script + Agent config
├── docs/                     # Architecture, API, deployment, security…
└── docker-compose.yml        # App + MongoDB + Redis + monitoring + Vault
```

## Documentation

| Document | Contents |
|---|---|
| [`docs/architecture.md`](docs/architecture.md) | System diagram, component responsibilities, data models, adding a chain |
| [`docs/api.md`](docs/api.md) | All endpoints, validation rules, webhook contract |
| [`docs/deployment.md`](docs/deployment.md) | Native / Docker / Compose installs, full env reference, Vault setup, troubleshooting |
| [`docs/security.md`](docs/security.md) | Security posture checklist |
| [`docs/status.md`](docs/status.md) | Requirement-by-requirement status and bug history |
| [`docs/roadmap.md`](docs/roadmap.md) | What's built and what's next |

## License

[ISC](LICENSE)
