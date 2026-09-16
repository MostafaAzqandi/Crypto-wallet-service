# API Documentation

**Base URL:** `/api/v1`

**Processes:** `apiServer.ts` (port `5000`) serves all HTTP routes. `scannerWorker.ts` (port `5001`) serves `/health` and `/metrics` only — no trading routes.

## Authentication & Common Behavior

All trading routes require:

```
x-api-key: <INTERNAL_API_SECRET>
```

* Secret compared with `crypto.timingSafeEqual` with length-padded buffers (`src/middlewares/auth.ts:6`).
* Caller IP must be in `ALLOWED_EXCHANGE_IPS` (comma-separated, normalized via `ipaddr.js` for `::ffff:` mapped IPv4). Bypassed only when `NODE_ENV=development`. If IP cannot be determined, request is rejected `403` fail-closed.
* Rate limited: `express-rate-limit` + `rate-limit-redis` shared via `REDIS_URL`, key prefix `rl:`, **100 req / 15 min per IP** (`src/middlewares/rateLimiter.ts:1`). 429 on exceed.

**TRUST_PROXY** — `app.set("trust proxy", TRUST_PROXY)` is required when behind a reverse proxy/ALB, otherwise `req.ip` is spoofable. See `deployment.md` and `src/apiServer.ts:42`. Do not set speculatively.

**Validation:** All bodies/params/queries validated by Zod via `src/middlewares/validate.ts:1`. Malformed input → `400` with field-level errors before any DB query (closes NoSQL injection).

**Error envelope:**

```json
// operational (AppError)
{ "status": "fail", "message": "reason" }
// unexpected
{ "status": "error", "message": "A critical backend event occurred. System administrators have been notified." }
```

Handled by `src/middlewares/errorHandler.ts:1` (generic in production, stack in dev).

---

## Wallets

### `POST /api/v1/wallets/deposit-address`

Create or return a deposit address for a user on a chain. Idempotent — repeated call returns same address.

**Auth:** `x-api-key` + IP whitelist + rate limiter

**Body** (`src/validators/walletValidators.ts:1`):

```json
{ "userId": "user-123", "blockchain": "ETHEREUM" }
```

`blockchain` ∈ `ETHEREUM | BSC | TRON | BITCOIN | SOLANA | TON` (`src/types/index.ts:6`)

**200 Response:**

```json
{ "userId": "user-123", "blockchain": "ETHEREUM", "address": "0xabc...", "memo": null }
```

```json
{ "userId": "user-123", "blockchain": "TON", "address": "EQC...", "memo": "482013" }
```

`memo` is stable on every chain — `null` except `TON` (shared master address `TON_MASTER_ADDRESS`, disambiguated by memo). `address` is always a flat string (normalized TON object previously). Uses Redis lock `wallet:lock:<chain>` + token-owned release `src/services/walletService.ts:69` to prevent index reuse.

### `GET /api/v1/wallets/:userId`

List all deposit addresses for a user.

**Params:** `userId` `^[a-zA-Z0-9_-]+$` `1..128`

**200 Response:**

```json
{
  "userId": "user-123",
  "wallets": [
    { "blockchain": "ETHEREUM", "address": "0x...", "memo": null, "createdAt": "2026-07-15T00:00:00.000Z" },
    { "blockchain": "TON", "address": "EQC...", "memo": "482013", "createdAt": "2026-07-16T00:00:00.000Z" }
  ]
}
```

---

## Transactions

### `GET /api/v1/transactions/:userId`

Paginated history, newest first. Scoped to `userId`.

**Params:** `userId` as above

**Query** (`src/validators/walletValidators.ts:35`):

```
page: int 1..10000 default 1
limit: int 1..100 default 20
blockchain: enum optional
status: detected | confirmed | seeding_gas | completed | failed optional
```

**200 Response:**

```json
{
  "userId": "user-123",
  "page": 1, "limit": 20, "total": 47, "totalPages": 3,
  "transactions": [
    { "txHash": "0x...", "blockchain": "ETHEREUM", "address": "0x...", "amount": "0.05", "asset": "ETH", "status": "completed", "blockNumber": 11360600, "createdAt": "2026-07-15T00:00:00.000Z" }
  ]
}
```

`totalPages = ceil(total/limit)`. Controller `src/controllers/transactionController.ts:5`.

### `GET /api/v1/transactions/tx/:txHash`

Lookup single transaction. **Requires `userId` query parameter** (IDOR closed — `src/controllers/transactionController.ts:48`, `src/routes/transactionRoutes.ts:18`).

**Params:** `txHash` `^[a-zA-Z0-9]+$` `1..128`

**Query (required):** `userId` `^[a-zA-Z0-9_-]+$`

```
GET /api/v1/transactions/tx/0xabc...?userId=user-123
```

**200 Response:** single entry plus `userId`, `logIndex`:

```json
{ "txHash": "0x...", "blockchain": "ETHEREUM", "address": "0x...", "userId": "user-123", "amount": "0.05", "asset": "ETH", "status": "completed", "logIndex": 0, "blockNumber": 12345, "createdAt": "..." }
```

**404** if `{txHash, userId}` not found. **400** if `userId` missing/invalid.

---

## Webhooks

### Outbound `POST <EXCHANGE_WEBHOOK_URL>` (this service → exchange)

Fires at every transition: `detected` (first seen), `confirmed`/`failed` (after `ConfirmationTracker` depth check), `completed` (after `SweeperEngine` hot-wallet sweep). Via `src/services/notificationService.ts:1` → `src/services/queue/webhookQueue.ts:1` (BullMQ, 5 attempts exponential 5s, `jobId= status-blockchain-asset-txHash-address-logIndex`) → `src/services/queue/webhookWorker.ts:1` (10 concurrency, 8s abort).

**Headers:**

```
Content-Type: application/json
X-Wallet-Signature: <hex HMAC-SHA256(rawBody, WEBHOOK_SECRET)>
X-Event-Id: <uuid>
```

**Body** (`src/types/index.ts:35`):

```json
{
  "eventId": "uuid",
  "userId": "user-123",
  "blockchain": "ETHEREUM",
  "address": "0x...",
  "txHash": "0x...",
  "logIndex": 0,
  "amount": "12.5",
  "asset": "USDT",
  "blockNumber": 12345,
  "status": "detected"
}
```

`blockNumber` absent for Solana/TON (account-polling). Verify `HMAC(rawBody, WEBHOOK_SECRET)` with constant-time compare on **raw bytes** (not re-serialized JSON). Delivery is at-least-once — handler must be idempotent on `eventId`. Credit balances on `confirmed`, not `detected` or `completed` (`docs/api.md:176`).

4xx responses are considered permanent (no retry); transient 5xx/timeout is retried.

### `POST /api/v1/webhooks/replay/:txHash`

Operational recovery — re-enqueue notification for a known transaction.

**Auth:** `x-api-key` + IP whitelist + rate limiter

**Params:** `txHash` as above

**Query (required):** `userId` as above (`src/controllers/webhookController.ts:6`, `src/routes/webhookRoutes.ts:12`)

**200 Response:**

```json
{ "status": "success", "message": "Webhook replay enqueued", "txHash": "0x...", "currentStatus": "confirmed" }
```

**404** if `{txHash, userId}` not found.

---

## Assets

### `GET /api/v1/assets`

List `AssetConfig` (`src/models/AssetConfig.ts:1`). EVM `contractAddress` lowercased.

**Query:** `blockchain` enum optional (`src/validators/commonValidators.ts:5`)

**200 Response:**

```json
{ "assets": [ { "symbol": "USDT", "blockchain": "ETHEREUM", "type": "TOKEN", "contractAddress": "0x...", "decimals": 6, "minSweepThreshold": "10.0", "estimatedGasLimit": 65000 } ] }
```

### `POST /api/v1/assets`

Create/update keyed by `{symbol, blockchain}`. Picked up within `TOKEN_CONFIG_SYNC_INTERVAL_MS` (5m default) without restart. EVM lowercasing done explicitly in controller (Mongoose setter not triggered on `findOneAndUpdate`).

**Body** (`src/validators/assetConfigValidators.ts:1`):

```json
{ "symbol": "USDT", "blockchain": "ETHEREUM", "type": "TOKEN", "contractAddress": "0x...", "decimals": 6, "minSweepThreshold": "10.0", "estimatedGasLimit": 65000 }
```

`contractAddress` `null`/omit for `NATIVE`. `minSweepThreshold` numeric string, `estimatedGasLimit >=1`.

**200** returns saved doc. No `DELETE` — direct DB operation.

---

## Health & Metrics

### `GET /health`

Unauthenticated.

* **API** (`src/apiServer.ts:57`): always `200` `{ status:"success", process:"api", timestamp }`
* **Worker** (`src/scannerWorker.ts:217`): `200` if all scanners `running`, `503` if any `stopped`/`error`, includes `scanners:[{blockchain,status}]`

Suitable for liveness/readiness probes. Scrape via Prometheus uses `/metrics`, not `/health`.

### `GET /metrics`

Prometheus exposition. **Bearer** `Authorization: Bearer <METRICS_ACCESS_TOKEN>` validated via constant-time padded compare (`src/middlewares/validateMetricsAccess.ts:5`). Registry `src/config/metrics.ts:1` includes `collectDefaultMetrics` + `scanner_lag_blocks`, `scanner_status`, `deposits_detected_total`, `webhook_delivery_total`, `sweep_attempts_total`, `deposits_confirmed_not_swept`, `deposits_seeding_gas_stuck`, `rpc_circuit_breaker_state`.

---

## Rate Limiting & Validation Summary

* Fixed window `100/15m` per IP, Redis-backed `rl:` namespace, shared across replicas.
* All routes: `apiRateLimiter → validateExchangeAccess → validate(schema)`. Order prevents auth-bypass DoS.
* Zod rejects `{"userId":{"$ne":null}}` before `Wallet.findOne` (NoSQL injection closed).
