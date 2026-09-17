# Deployment

## Prerequisites

* Node.js 22 (matches `Dockerfile:1` `node:22-alpine` and `tsconfig.json:3` `ES2022/NodeNext`)
* MongoDB 7+ (replica set recommended for transactions)
* Redis 7+ (single instance suffices; cluster supported)
* RPC/API for each enabled chain
* External Vault/signing service reachable at `VAULT_SERVICE_URL` (required for Solana pool + sweeper; not required for address issuance/detection alone)

## Environment Validation (Fail-Fast)

Both processes call `validateEnvironment("api"|"worker")` first (`src/apiServer.ts:9`, `src/scannerWorker.ts:8`). `src/config/env.ts:1` runs two passes (Zod field-level + cross-field conditional) and **exits 1 with full issue list** if any required var is missing/malformed. This catches a bad `SOLANA_RPC_URL`, `TON_RPC_URL` missing `/api/v2`, or `REDIS_HOST`/`REDIS_URL` miswire at boot, not mid-request.

`LOG_LEVEL` from `.env` is applied via `reloadLogLevel()` after `dotenv.config()` (`src/config/logger.ts:17`).

## Install & Run

### Native

```bash
npm ci
npm run build        # tsc → dist/
# API process
npm run start:api    # node dist/apiServer.js  (PORT 5000)
# Worker process (scanners + sweeper + BullMQ)
npm run start:worker # node dist/scannerWorker.js (metrics 5001)

# Dev (auto-reload)
npm run dev:api      # tsx watch src/apiServer.ts
npm run dev:worker   # tsx watch src/scannerWorker.ts
```

`npm start` / `npm run dev` do not exist — use the explicit `start:api`/`start:worker` scripts (`package.json:7`).

### Docker

**Standalone:**

```bash
docker build -t wallet-service .
# API (local dev — secrets in .env)
docker run --env-file .env -p 5000:5000 wallet-service
# Worker (override CMD)
docker run --env-file .env -p 5001:5001 wallet-service node dist/scannerWorker.js
```

In production, use Docker Compose with Vault Agent sidecar (see below) instead of `--env-file`.

**Docker Compose (full stack):**

`docker-compose.yml` defines 6 services: `vault`, `api`, `worker`, `vault-agent`, `prometheus`, `grafana`.

```bash
# 1. Copy and fill env files
cp .env.example .env              # non-secret config only (PORT, LOG_LEVEL, batch sizes)

# 2. Seed Vault with secrets (one-time)
#    Option A: from a secrets file
vault kv put secret/data/wallet-service \
  INTERNAL_API_SECRET=... \
  WEBHOOK_SECRET=... \
  METRICS_ACCESS_TOKEN=... \
  ETH_RPC_URL=... \
  BSC_RPC_URL=...

#    Option B: from the test migration script (dev only)
VAULT_TOKEN=root-token ./vault/vault-setup.sh

# 3. Start everything
docker compose up --build -d

# 4. Verify
curl http://localhost:5000/health   # API
curl http://localhost:5001/health   # Worker
# Prometheus: http://localhost:9090
# Grafana:    http://localhost:3001 (admin / $GRAFANA_ADMIN_PASSWORD)
```

**Without Vault (local dev):** comment out `vault` and `vault-agent` services, put all secrets directly in `.env`.

**Without monitoring:** comment out `prometheus` and `grafana` services.

`.dockerignore:1` excludes `.env`, `.env.vault`, `metrics_token`, `test`, `dist`.

## Quick-Start Checklist

From zero to a running local dev instance:

1. **Prereqs running:** MongoDB (`mongod` or Docker), Redis (`redis-server` or Docker)
2. **Env file ready:** `cp .env.example .env` — fill `MONGO_URI`, `REDIS_URL`, `REDIS_HOST`, `REDIS_PORT`, `METRICS_ACCESS_TOKEN` (minimum). Add `*_RPC_URL` for chains you want. For local dev, secrets can go directly in `.env`. For production, use Vault (see § Secrets).
3. **Build:** `npm ci && npm run build`
4. **Validate:** `npm run start:api` — exits immediately with full error list if anything is missing (env validation runs first, before binding)
5. **Start API:** `npm run start:api` (port 5000)
6. **Start worker:** `npm run start:worker` (port 5001, metrics)
7. **Verify:** `curl http://localhost:5000/health` → `{"status":"success","process":"api"}`
8. **Test a deposit address:** `curl -X POST http://localhost:5000/api/v1/wallets/deposit-address -H "x-api-key: YOUR_SECRET" -H "Content-Type: application/json" -d '{"userId":"test-1","blockchain":"ETHEREUM"}'`

For production with Vault: see § Secrets. For Docker Compose: see § Docker.

## Environment Variables

### Core (both processes)

| Variable | Required | Purpose |
|---|---|---|
| `NODE_ENV` | Yes | `development` bypasses IP whitelist + verbose errors — must not be `development` in prod |
| `MONGO_URI` | Yes | `mongodb://` or `mongodb+srv://` (`MONGO_URI_PATTERN`) |
| `REDIS_URL` | Yes | App shared client: rate limiter, `scanner:addresses:*`, `CursorStore` (`src/config/redis.ts:4`). Independent of BullMQ vars — app never reads `REDIS_HOST`; falls back to `localhost:6379` if unset (caught by validation) |
| `REDIS_HOST` | Yes | BullMQ queue/worker host (`src/services/queue/webhookQueue.ts:1`/`webhookWorker.ts:1`). Independent of `REDIS_URL` — BullMQ never reads it; falls back `127.0.0.1:6379` if unset (caught by validation) |
| `REDIS_PORT` | Yes | BullMQ port, numeric |
| `REDIS_PASSWORD` | If needed | BullMQ auth |
| `METRICS_ACCESS_TOKEN` | Yes | Bearer for `GET /metrics` on **both** processes (`src/middlewares/validateMetricsAccess.ts:1`). Prometheus `authorization.credentials_file` → `monitoring/metrics_token` (gitignored) |
| `PORT` | No (5000) | API HTTP |
| `WORKER_METRICS_PORT` | No (5001) | Worker `/health`+`/metrics` |
| `LOG_LEVEL` | No (info) | `debug`/`info`/etc; reloaded after dotenv |
| `PROMETHEUS_URL` | No | For boot-time `/-/healthy` check + 30s target scrape verification (`src/config/metrics.ts:67,95`) |
| `GRAFANA_URL` | No | Boot-time `/api/health` check |

### API Process

| Variable | Required | Purpose |
|---|---|---|
| `INTERNAL_API_SECRET` | Yes (≥16 chars) | `x-api-key` shared secret, constant-time compare (`src/middlewares/auth.ts:6`) |
| `ALLOWED_EXCHANGE_IPS` | Recommended | Comma `ip,ip` allowlist; defaults loopback only (`127.0.0.1,::1`). Normalized via `ipaddr.js` for `::ffff:` |
| `TRUST_PROXY` | No (unset by default) | `app.set("trust proxy", TRUST_PROXY)`. Set to `1` behind single proxy you control, or proxy IP/CIDR, or leave unset for direct. Wrong value = `X-Forwarded-For` spoof or legit traffic drop. See `src/apiServer.ts:42` + `docs/security.md` |

### Worker Process

| Variable | Required | Purpose |
|---|---|---|
| `INTERNAL_API_SECRET` | Yes (≥16) | Also Vault bearer token |
| `EXCHANGE_WEBHOOK_URL` | Yes | Outbound deposit POST target |
| `WEBHOOK_SECRET` | Yes (≥16) | HMAC-SHA256 for `X-Wallet-Signature` (`src/services/queue/webhookWorker.ts:1`) |
| `ENABLE_SCANNERS` | No | `true` to start scanners. Scanners built only where `*_RPC_URL` set |
| `ENABLE_SWEEPERS` | No | `true` to run sweeper (both `event` immediate` + scheduled catch-up). Worker logs `ENABLE_SWEEPERS is not true` otherwise |
| `SWEEPER_MODE` | No (`scheduled` default interval via `resolveInterval`) | `event` (sweep on `confirmed`) or `scheduled` (every 4h + 30m catch-up). Both modes share `SweepScheduler` catch-up net |
| `VAULT_SERVICE_URL` | If Solana enabled | Pool replenish (`/replenish-solana` 5000 batch) + signing (`/sign-transaction`, `/sign-solana-transaction`, 15s `vaultFetch` abort `src/services/sweeperEngine.ts:59`) |
| `ENABLE_SCANNERS`/`ENABLE_SWEEPERS` | No | Feature flags — `false` by default |

### Per-Chain Derivation & Hot Wallets

Required **only when that chain's `*_RPC_URL` is set** (validated conditionally `src/config/env.ts:230`):

| Variable | Chain | Purpose |
|---|---|---|
| `ETHEREUM_XPUB` / `BSC_XPUB` / `TRON_XPUB` / `BITCOIN_XPUB` | EVM/BTC/TRON | HD derivation (`src/services/addressService.ts:1`, `zpub` normalized via Base58Check) |
| `TON_MASTER_ADDRESS` | TON | Shared deposit address, memo disambiguates (`AddressService.generateTonMemoConfig`) |
| `HOT_WALLET_ADDRESS_ETHEREUM` etc | per chain | Sweep destination; required when `ENABLE_SWEEPERS=true` + chain enabled. TON uses `TON_MASTER_ADDRESS` as bookkeeping sweep — no separate hot var |
| `HOT_WALLET_ADDRESS_SOLANA` | SOL | `feePayer` for Solana sweep |

### Blockchain Connectivity (comma failover)

All `*_RPC_URL` accept **comma-separated** lists. `parseRpcUrls` splits + `callWithFailover` tries each with per-URL circuit breaker (`RpcCircuitBreaker` CLOSED→OPEN→HALF_OPEN `src/config/rpcResilience.ts:40`, gauge `rpc_circuit_breaker_state`, `AlertService` on OPEN). Timeout via `opts.timeoutMs`.

| Variable | Required | Purpose |
|---|---|---|
| `ETH_RPC_URL` / `BSC_RPC_URL` / `TRON_RPC_URL` / `BTC_RPC_URL` / `SOLANA_RPC_URL` | If chain enabled | Valid URL each segment (`validateUrlList`). EVM/TRON/BTC use `callWithFailover` in scanners `evmScanner.ts:59` etc |
| `TON_RPC_URL` | If TON enabled | Must include `/api/v2` path — TonCenter 404 trap validated `src/config/env.ts:273` |
| `TONCENTER_API_KEY` | Recommended | `X-API-Key` for TON |

Example:

```
ETH_RPC_URL=https://rpc1.example.com,https://rpc2.example.com,https://rpc3.example.com
```

### RPC Tuning

| Variable | Default | Purpose |
|---|---|---|
| `{CHAIN}_SCAN_BATCH_SIZE` | 10 | Blocks per scan cycle |
| `{CHAIN}_RPC_PACE_MS` | 200 | Delay between RPC calls in batch (increase on Alchemy 10 CUPS) |

Alchemy free-tier:

```
ETH_SCAN_BATCH_SIZE=5
ETH_RPC_PACE_MS=300
```

### Sweeper & Alerting

| Variable | Default | Purpose |
|---|---|---|
| `ALERT_WEBHOOK_URL` | — | Slack/Discord webhook for `AlertService` (log always, external only if set) |
| `ALERT_COOLDOWN_MS` | 900000 (15m) | Per-key dedup |
| `SWEEP_BACKLOG_ALERT_THRESHOLD` | 50 | `confirmed` not swept gauge |
| `SEEDING_GAS_STUCK_THRESHOLD_MS` | 900000 | `seeding_gas` stuck → revert to `confirmed` |
| `TOKEN_CONFIG_SYNC_INTERVAL_MS` | 300000 (5m) | Scanner `AssetConfig` refresh |

## Monitoring

`monitoring/` holds `prometheus.yml`, `alerts.yml`, `alertmanager.yml.example`, `metrics_token` (gitignored). Run:

```bash
cd monitoring && docker-compose up -d
# Prometheus http://localhost:9090 (Status→Targets)
# Grafana http://localhost:3001 admin / $GRAFANA_ADMIN_PASSWORD (admin default)
# Connect Grafana → http://prometheus:9090, import dashboard: scanner_lag/status, deposits, webhooks, sweeps, backlog gauges
```

`/metrics` on both processes requires `METRICS_ACCESS_TOKEN`. Prometheus `scrape_config` uses `authorization.credentials_file: /etc/prometheus/metrics_token`.

## Health Checks

* `GET /health` (no auth) — API `200 {status:success, process:api}` always; Worker `200` if all scanners `running` else `503 degraded` with `scanners:[{blockchain,status}]` (`src/scannerWorker.ts:217`). Scanner status via `scanner_status` gauge.
* `GET /metrics` — bearer auth, `200` Prometheus text.

Probe recommendation: liveness `GET /health`, readiness `GET /metrics` scrape success.

## Persistence & Resilience

* **Cursors:** `CursorStore` (`src/services/scanners/cursorStore.ts:1`) stores `scanner:last_block:<chain>` and `scanner:last_lt:<chain>:<addr>` + `scanner:last_sig:solana:<addr>` in **Redis + Mongo fallback** (`src/models/ScannerCursor.ts:1` upsert, no TTL). Redis miss falls back to Mongo and warms Redis. DB fallback survives total Redis loss.
* **Address cache:** `scanner:addresses:<chain>` `Set` warmed at boot from `Wallet`+`SolanaPool` (`src/scannerWorker.ts:37` `seedRedisAddressCache`), updated on `WalletService.getOrCreateAddress`.
* **Graceful shutdown:** `SIGTERM`/`SIGINT` 15s drain: close HTTP, stop `ConfirmationTracker`/`SweepScheduler`/scanners, `webhookWorker.close()`, `mongoose.close()`, `redis.quit()` (`src/apiServer.ts:78`, `src/scannerWorker.ts:71`), `uncaughtException`/`unhandledRejection` also drain.
* **Distributed locks:** `confirmation:lock` (`src/services/confirmationTracker.ts:75`) and `sweep:scheduler:lock` (`src/services/sweepScheduler.ts:51`) via Redis `NX EX` + token-owned `del` — safe to run multiple workers (one acquires, others skip cycle).
* **Idempotency:** `Transaction {txHash,address,logIndex,memo}` unique, `{userId,blockchain}` unique; webhook `jobId= status-blockchain-asset-txHash-address-logIndex` scoped per status.

## Scaling

* Scale `apiServer` horizontally (stateless, rate limiter shared via `REDIS_URL`).
* Scale `scannerWorker` to ≥2 — locks prevent duplicate scans/sweeps; throughput scales by sharding chains via per-process `*_RPC_URL` env. For >10k wallets, move Solana/TON from per-address polling to push model (`docs/roadmap.md:65`).

## Secrets

### Production: Vault injects all secrets

In production, `.env` contains **non-secret config only**. All sensitive values come from HashiCorp Vault via Vault Agent sidecar injection. The app never calls Vault directly — it reads `process.env`, which is populated by both the orchestrator (for non-secrets) and Vault Agent (for secrets).

```
┌─────────────────────────────────────────┐
│  .env (non-secrets, in orchestrator)    │
│  PORT, LOG_LEVEL, ENABLE_SCANNERS,     │
│  *_SCAN_BATCH_SIZE, *_RPC_PACE_MS, ... │
└──────────────────┬──────────────────────┘
                   ↓
┌─────────────────────────────────────────┐
│  process.env = orchestrator + Vault     │
│  App reads process.env (indifferent     │
│  to which source each var came from)    │
└──────────────────┬──────────────────────┘
                   ↑
┌─────────────────────────────────────────┐
│  Vault Agent sidecar                    │
│  Injects: INTERNAL_API_SECRET,          │
│  WEBHOOK_SECRET, METRICS_ACCESS_TOKEN,  │
│  *_RPC_URL, *_XPUB, HOT_WALLET_*, ...  │
└─────────────────────────────────────────┘
```

**What goes in Vault (secrets):**
- `INTERNAL_API_SECRET`, `WEBHOOK_SECRET`, `METRICS_ACCESS_TOKEN`
- `*_RPC_URL` (per-chain endpoints)
- `*_XPUB` / `TON_MASTER_ADDRESS` (HD derivation keys)
- `HOT_WALLET_ADDRESS_*` (sweep destinations)
- `TONCENTER_API_KEY`

**What stays in `.env` (non-secrets):**
- `NODE_ENV`, `PORT`, `WORKER_METRICS_PORT`
- `LOG_LEVEL`
- `ENABLE_SCANNERS`, `ENABLE_SWEEPERS`, `SWEEPER_MODE`
- `*_SCAN_BATCH_SIZE`, `*_RPC_PACE_MS`, `*_LOGS_RANGE_LIMIT`
- `SWEEP_INTERVAL_MS`, `SWEEP_CATCHUP_INTERVAL_MS`
- `ALERT_WEBHOOK_URL`, `ALERT_COOLDOWN_MS`
- `ALLOWED_EXCHANGE_IPS`, `TRUST_PROXY`

`.env` stays gitignored. `gitleaks` runs in CI (`.github/workflows/ci.yml:60`, `.gitleaks.toml:1`).

### HashiCorp Vault (Production)

**Architecture:**
```
Vault Server (KV v2)
  └── secret/data/wallet-service
      ├── INTERNAL_API_SECRET
      ├── WEBHOOK_SECRET
      ├── METRICS_ACCESS_TOKEN
      ├── ETH_RPC_URL, BSC_RPC_URL, ...
      ├── ETHEREUM_XPUB, BSC_XPUB, ...
      └── HOT_WALLET_ADDRESS_*, ...

Vault Agent (sidecar) → AppRole auth → renders secrets.tpl → injects as env vars
App container → reads process.env (no direct Vault calls)
```

**Production setup (manual, one-time):**

```bash
# 1. Enable KV v2 and AppRole auth
vault secrets enable -path=secret kv-v2
vault auth enable approle

# 2. Create policy granting read access to the secret path
vault policy write wallet-service - <<EOF
path "secret/data/wallet-service" {
  capabilities = ["read"]
}
EOF

# 3. Create AppRole role linked to the policy
vault write auth/approle/role/wallet-service \
  secret_id_ttl=0 \
  token_num_uses=0 \
  token_ttl=20m \
  token_max_ttl=30m \
  secret_id_num_uses=40 \
  policies=wallet-service

# 4. Get AppRole credentials
vault read auth/approle/role/wallet-service/role-id
vault write -f auth/approle/role/wallet-service/secret-id

# 5. Store credentials (gitignored)
mkdir -p vault/credentials
echo '<role_id>' > vault/credentials/role_id
echo '<secret_id>' > vault/credentials/secret_id

# 6. Seed secrets into Vault
vault kv put secret/data/wallet-service \
  INTERNAL_API_SECRET=your-secret-here \
  WEBHOOK_SECRET=your-webhook-secret \
  METRICS_ACCESS_TOKEN=your-metrics-token \
  ETH_RPC_URL=https://eth-mainnet.g.alchemy.com/v2/YOUR_KEY \
  BSC_RPC_URL=https://bnb-mainnet.g.alchemy.com/v2/YOUR_KEY \
  ETHEREUM_XPUB=xpub6... \
  HOT_WALLET_ADDRESS_ETHEREUM=0x...

# 7. Start the stack
docker compose up -d
```

**Dev/test migration (optional):**

`vault/vault-setup.sh` migrates `.env.vault` → Vault KV v2. This is a convenience script for local dev — not intended for production use. In production, seed secrets directly via `vault kv put` or your infrastructure-as-code pipeline.

**How it works:**
1. Vault Agent authenticates via AppRole, gets a token
2. Agent renders `secrets.tpl` → reads `secret/data/wallet-service` → writes env file
3. `api` and `worker` containers read the injected env file at startup
4. Agent renews token and re-fetches secrets on rotation

**Files:**
- `vault/agent.hcl` — Vault Agent config (AppRole auth, template rendering)
- `vault/templates/secrets.tpl` — Dynamic secret-to-env-var template (iterates all KV pairs)
- `vault/vault-setup.sh` — Dev/test migration script (`.env.vault` → Vault)
- `vault/credentials/` — AppRole role_id + secret_id (gitignored)

## Data Seeding

```bash
npm run build && node dist/scripts/seedAssets.js   # or src/scripts/seedAssets.ts
# via admin API (no restart needed, 5m sync):
POST /api/v1/assets  {symbol, blockchain, type, contractAddress, decimals, minSweepThreshold, estimatedGasLimit}
```

## Build & CI

```bash
npm ci && npm run lint && npx tsc --noEmit && npm run test:coverage && npm run build
```

CI (`.github/workflows/ci.yml:1`) runs `lint`, `typecheck`, `test`, `gitleaks`, `build` in parallel with concurrency cancel.

## Troubleshooting

### `TON_RPC_URL` must include `/api/v2`

TonCenter requires the full path. Wrong: `https://toncenter.com`. Correct: `https://toncenter.com/api/v2`. The env validator catches this at boot (`src/config/env.ts:273`), but the resulting error in scanner logs is a silent 404 — no crash, just no TON deposits detected.

### `REDIS_URL` and `REDIS_HOST` are not interchangeable

They configure **two separate Redis connections**:
- `REDIS_URL` — app shared client (rate limiter, address cache, cursor store)
- `REDIS_HOST`/`REDIS_PORT`/`REDIS_PASSWORD` — BullMQ queue/worker connection

Setting one without the other boots fine but the unset side silently falls back to `localhost`. If your Redis is remote, both must be configured. Env validation catches this at boot.

### `VAULT_SERVICE_URL` ≠ HashiCorp Vault

- `VAULT_SERVICE_URL` — external transaction-signing service (HSM/Signer) for Solana pool replenish and sweep signing. Required when Solana is enabled + sweepers are on.
- HashiCorp Vault (via Vault Agent) — secrets injection. Independent of `VAULT_SERVICE_URL`.

These are two completely different services. Don't confuse them.

### Solana requires `SOLANA_RPC_URL` for pool + sweep

Address generation uses a pre-generated pool (`SolanaPool`). Without `SOLANA_RPC_URL`, the pool can't replenish and sweeping can't build transactions. The scanner also won't detect Solana deposits. Env validation requires this when Solana is enabled.

### `NODE_ENV=production` required in prod

`NODE_ENV=development` bypasses IP whitelist enforcement and enables verbose error responses. Must be `production` (or anything other than `development`) for real deployments.

### `TRUST_PROXY` behind a reverse proxy

If the service sits behind an ALB/nginx and you don't set `TRUST_PROXY`, `req.ip` returns the proxy's IP — not the client's. The IP whitelist sees the proxy, not the exchange. Set `TRUST_PROXY=1` behind a single trusted proxy. Wrong value is a security regression either way (see `security.md`). Leave unset for direct connections.

### Scanner shows `running` but no deposits detected

Check that `ENABLE_SCANNERS=true` in the worker's env. Scanners are only built for chains with a `*_RPC_URL` set. If `ETH_RPC_URL` is missing, the ETH scanner simply isn't instantiated — no error, just silence.

### Sweep stuck at `seeding_gas`

`SweepScheduler` reverts `seeding_gas` transactions back to `confirmed` on the next pass if the sweeper hasn't picked them up. If it stays stuck, check `VAULT_SERVICE_URL` is reachable and `ENABLE_SWEEPERS=true`. The sweeper logs `ENABLE_SWEEPERS is not true` if disabled.

### Webhook never fires

Verify `EXCHANGE_WEBHOOK_URL` is set in the worker env. Webhooks are delivered via BullMQ — check Redis connectivity (`REDIS_HOST`/`REDIS_PORT`). The webhook worker logs delivery attempts. Replay available via `POST /api/v1/webhooks/replay/:txHash`.
