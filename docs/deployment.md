# Deployment

## Prerequisites

- Node.js (version compatible with the ES2022/NodeNext TypeScript config in `tsconfig.json`)
- MongoDB instance
- Redis instance
- RPC/API access for each chain being scanned (see environment variables below)
- An external Vault/signing service already deployed and reachable (required for the sweeper once it's implemented; not required for address issuance and deposit detection alone)

## Install & run

```bash
npm install

# Development (auto-reload)
npm run dev

# Production
npm run build
npm start
```

## Environment variables

> **Not yet enforced at startup.** The application currently reads these via direct `process.env` access without a validation layer — a missing value typically surfaces as a runtime error the first time it's needed, not as a clean boot-time failure. See `roadmap.md` for the plan to add startup validation (e.g., Zod). Until then, double-check this list manually before deploying.

### Core

| Variable | Required | Purpose |
|---|---|---|
| `PORT` | No (defaults to `5000`) | HTTP port |
| `NODE_ENV` | Yes | `development` bypasses the IP-whitelist check and enables verbose error output — **must** be set to something else in production |
| `MONGO_URI` | Yes | MongoDB connection string |
| `REDIS_URL` | Yes | Redis connection string for the app's own shared client (rate limiter, address cache, cursor store). Independent of the BullMQ vars below - the app's client never reads `REDIS_HOST`/`REDIS_PORT`, and silently falls back to `localhost` if unset. |
| `ENABLE_SCANNERS` | No | Set to `true` to start all six blockchain scanners on boot. Currently an all-or-nothing switch per process — see `architecture.md`/`roadmap.md` for the plan to decouple scanners from API replicas |

### Queue (BullMQ / Redis for the job queue specifically)

| Variable | Required | Purpose |
|---|---|---|
| `REDIS_HOST` | Yes | Redis host used by the BullMQ connection. Independent of `REDIS_URL` above - BullMQ never reads it, and silently falls back to `127.0.0.1:6379` if unset. |
| `REDIS_PORT` | Yes | Redis port used by the BullMQ connection - see note above. |
| `REDIS_PASSWORD` | If applicable | Redis auth |

### API security

| Variable | Required | Purpose |
|---|---|---|
| `INTERNAL_API_SECRET` | Yes | Shared secret the exchange backend sends as `x-api-key` |
| `ALLOWED_EXCHANGE_IPS` | Yes (recommended) | Comma-separated IP allowlist for callers of this API. Defaults to loopback only if unset - **make sure this is set explicitly for any non-local deployment** |
| `TRUST_PROXY` | No (deliberately unset by default) | Configures Express's trust-proxy setting so `ALLOWED_EXCHANGE_IPS` checks the real client IP correctly behind a reverse proxy/load balancer. Value depends entirely on the exchange's actual deployment topology - not guessed here. See the comment in `server.ts` and `security.md`'s "IP whitelisting" row before setting this. Do not set speculatively: an incorrect value is a security regression in either direction. |

### Webhook delivery

| Variable | Required | Purpose |
|---|---|---|
| `EXCHANGE_WEBHOOK_URL` | Yes | URL this service POSTs deposit events to |
| `WEBHOOK_SECRET` | Yes | HMAC-SHA256 signing secret for outbound webhooks |

### Address derivation (per chain)

| Variable | Required | Purpose |
|---|---|---|
| `ETHEREUM_XPUB` | Yes (if ETH enabled) | Extended public key for Ethereum HD derivation |
| `BSC_XPUB` | Yes (if BSC enabled) | Extended public key for BSC HD derivation |
| `TRON_XPUB` | Yes (if TRON enabled) | Extended public key for TRON HD derivation |
| `BITCOIN_XPUB` | Yes (if BTC enabled) | Extended public key (accepts `zpub`/`ypub`/`vpub`/`upub`, auto-normalized) for Bitcoin HD derivation |
| `TON_MASTER_ADDRESS` | Yes (if TON enabled) | Shared TON deposit address; users are disambiguated by memo |
| `VAULT_SERVICE_URL` | Yes (if Solana enabled) | External Vault endpoint used to replenish the Solana address pool when it runs low |

### Blockchain connectivity

All `*_RPC_URL` variables accept comma-separated lists for multi-URL failover. When multiple URLs are provided, each endpoint gets its own circuit breaker — if one URL fails or its circuit opens, the next URL is tried automatically.

| Variable | Required | Purpose |
|---|---|---|
| `BTC_RPC_URL` | Yes (if BTC enabled) | Bitcoin JSON-RPC node URL (supports comma-separated failover) |
| `ETH_RPC_URL` | Yes (if ETH enabled) | Ethereum JSON-RPC provider URL (supports comma-separated failover) |
| `BSC_RPC_URL` | Yes (if BSC enabled) | BSC JSON-RPC provider URL (supports comma-separated failover) |
| `TRON_RPC_URL` | Yes (if TRON enabled) | TRON full-node HTTP API URL (supports comma-separated failover) |
| `SOLANA_RPC_URL` | Yes (if Solana enabled) | Solana RPC endpoint (supports comma-separated failover) |
| `TON_RPC_URL` | Yes (if TON enabled) | TON API base URL (supports comma-separated failover) |
| `TONCENTER_API_KEY` | Recommended | API key for the TON RPC provider, to avoid public rate limits |

Example with failover:
```
ETH_RPC_URL=https://rpc1.example.com,https://rpc2.example.com,https://rpc3.example.com
```

### RPC rate-limit tuning

If you're on a free-tier provider (Alchemy, Infura, etc.) that enforces compute-units-per-second limits, the scanner may hit rate errors. Tune these per-chain:

| Variable | Default | Purpose |
|---|---|---|
| `{CHAIN}_SCAN_BATCH_SIZE` | 10 | Number of blocks fetched per scan cycle |
| `{CHAIN}_RPC_PACE_MS` | 200 | Delay (ms) between each RPC call within a batch — increase if you hit rate limits |

For Alchemy free tier (10 CUPS), a good starting point:
```
ETH_SCAN_BATCH_SIZE=5
ETH_RPC_PACE_MS=300
BSC_SCAN_BATCH_SIZE=10
BSC_RPC_PACE_MS=200
```

## Monitoring

A local Prometheus + Grafana stack lives in `monitoring/` (`docker-compose.yml`, `prometheus.yml`):

```bash
cd monitoring
docker-compose up -d
```

Prometheus: `http://localhost:9090` (check Status -> Targets to confirm it's scraping `/metrics` successfully). Grafana: `http://localhost:3001`, login `admin` / whatever `GRAFANA_ADMIN_PASSWORD` is set to in `monitoring/.env` (gitignored - falls back to `admin` if unset, which is fine for local use only). Connect Grafana to Prometheus at `http://prometheus:9090` and import the dashboard covering scanner lag/status, deposit/webhook/sweep counters, and the two backlog gauges.

### New environment variables

| Variable | Required | Purpose |
|---|---|---|
| `ALERT_WEBHOOK_URL` | No | Slack/Discord-shaped incoming webhook for `AlertService`. Alerts always log via Pino regardless of whether this is set - unset just means no external delivery. |
| `ALERT_COOLDOWN_MS` | No (default 900000 / 15min) | Minimum time between repeated alerts for the same condition, per alert key. |
| `SWEEP_BACKLOG_ALERT_THRESHOLD` | No (default 50) | Confirmed-but-unswept deposit count that triggers a `sweep_backlog` alert. |
| `NOTIFICATION_BACKLOG_ALERT_THRESHOLD` | No (default 20) | Missed-webhook-notification count that triggers a `notification_backlog` alert. |

## Health checks

`GET /health` is unauthenticated and reports per-chain scanner status (`running`/`stopped`/`error`) plus an overall `success`/`degraded` status. Suitable as a liveness/readiness probe today, though see `security.md` regarding whether this level of internal detail should be exposed without authentication in production.

## Data seeding

`AssetConfig` (which chains/tokens are actively scanned) has no seed script or admin API yet — documents currently need to be inserted into MongoDB directly. See `roadmap.md`.

## Operational gaps to plan around until closed (see `roadmap.md`)

- No graceful shutdown handling — restarts/deploys can interrupt in-flight scanner work or webhook delivery without draining first.
- No cursor persistence for block-based scanners — a restart causes each scanner to resume from the current chain tip, not where it left off. Plan deploy windows accordingly until this is fixed.
- No horizontal-scaling guidance beyond "one process runs everything" — running multiple instances with `ENABLE_SCANNERS=true` on more than one will duplicate scanning work.