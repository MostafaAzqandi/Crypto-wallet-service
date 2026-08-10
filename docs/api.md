# API Documentation

Base path: `/api/v1/wallets` and `/api/v1/transactions`

All endpoints require:
- Header `x-api-key: <INTERNAL_API_SECRET>`
- Caller IP present in `ALLOWED_EXCHANGE_IPS` (bypassed only when `NODE_ENV=development`)
- Subject to rate limiting (100 requests / 15 minutes per IP, by default)

Unauthenticated or non-whitelisted requests receive `401`/`403` with a JSON error body; rate-limited requests receive `429`. All request bodies, params, and query strings are validated with Zod - malformed input receives a clean `400` naming the specific field and reason, before reaching any database query.

---

## Implemented

### `POST /api/v1/wallets/deposit-address`

Creates a deposit address for a user on a given blockchain if one doesn't already exist, or returns the existing one.

**Request body**
```json
{
  "userId": "string",
  "blockchain": "ETHEREUM" | "BSC" | "TRON" | "BITCOIN" | "SOLANA" | "TON"
}
```

**Response `200`**
```json
{
  "userId": "string",
  "blockchain": "ETHEREUM",
  "address": "0x...",
  "memo": null
}
```

`memo` is a stable field on every response, on every chain - `null` for chains that don't use one (everything except TON today), and the disambiguating memo string for TON:
```json
{
  "userId": "string",
  "blockchain": "TON",
  "address": "EQC...",
  "memo": "482013"
}
```

`address` is always a plain string on every chain, including TON. (Previously TON returned `address` as a nested object - `{ "address": "...", "memo": "..." }` - while every other chain returned a bare string, forcing integrators to special-case TON. Both are now normalized to the flat shape above.)

**Error responses** follow the shape:
```json
{ "status": "fail", "message": "..." }
```
for expected/operational errors, or
```json
{ "status": "error", "message": "A critical backend event occurred. System administrators have been notified." }
```
for unexpected failures (message intentionally generic in production).

---

### `GET /api/v1/wallets/:userId`

Lists all of a user's deposit addresses across every chain they have one on.

**Response `200`**
```json
{
  "userId": "string",
  "wallets": [
    { "blockchain": "ETHEREUM", "address": "0x...", "memo": null, "createdAt": "2026-07-15T00:00:00.000Z" },
    { "blockchain": "TON", "address": "EQC...", "memo": "482013", "createdAt": "2026-07-16T00:00:00.000Z" }
  ]
}
```
`memo` is always present, `null` when the chain doesn't use one - same normalization as the deposit-address endpoint above.

---

### `GET /api/v1/transactions/:userId`

Paginated transaction history for a user, newest first.

**Query params** (all optional except none - all have defaults)
```
page: number, default 1
limit: number, default 20, max 100
blockchain: one of the six supported chains
status: "detected" | "confirmed" | "seeding_gas" | "completed" | "failed"
```

**Response `200`**
```json
{
  "userId": "string",
  "page": 1,
  "limit": 20,
  "total": 47,
  "totalPages": 3,
  "transactions": [
    {
      "txHash": "0x...",
      "blockchain": "ETHEREUM",
      "address": "0x...",
      "amount": "0.05",
      "asset": "ETH",
      "status": "completed",
      "blockNumber": 11360600,
      "createdAt": "2026-07-15T00:00:00.000Z"
    }
  ]
}
```

---

### `GET /api/v1/transactions/tx/:txHash`

Looks up a single transaction by its on-chain hash.

**Response `200`** - same shape as one entry in the list above, plus `userId` and `logIndex`.

**Response `404`** if no transaction with that hash exists.

---

## `GET /health`

Not authenticated. Returns per-chain scanner status.

**Response `200` (healthy) / `503` (degraded)**
```json
{
  "status": "success" | "degraded",
  "scanners": [
    { "blockchain": "ETHEREUM", "status": "running" | "stopped" | "error" }
  ],
  "timestamp": "2026-07-15T00:00:00.000Z"
}
```

---

## Webhook (outbound: this service -> exchange backend)

Fires at every status transition for a deposit: `detected` (scanner first sees it), `confirmed`/`failed` (after confirmation-depth tracking re-verifies it on-chain), and `completed` (after the sweeper moves it to the hot wallet). POSTs to `EXCHANGE_WEBHOOK_URL`.

**Headers**
```
Content-Type: application/json
X-Wallet-Signature: <hex HMAC-SHA256 of the raw request body, using WEBHOOK_SECRET>
X-Event-Id: <uuid>
```

**Body**
```json
{
  "eventId": "uuid",
  "userId": "string",
  "blockchain": "ETHEREUM",
  "address": "0x...",
  "txHash": "0x...",
  "logIndex": 0,
  "amount": "12.5",
  "asset": "USDT",
  "blockNumber": 12345,
  "status": "detected" | "confirmed" | "failed" | "completed"
}
```
`blockNumber` is absent for account-polling chains (Solana, TON), which don't have an equivalent concept. Consumers should treat this field as optional.

**Verification:** the exchange backend should recompute `HMAC-SHA256(rawBody, WEBHOOK_SECRET)` and compare it to `X-Wallet-Signature` (constant-time comparison) before trusting the payload. Verify against the *raw* request body bytes, not a re-serialized version, since JSON key ordering isn't guaranteed to round-trip identically.

**Delivery semantics:** at-least-once, with up to 5 retry attempts using exponential backoff (starting at 5s). Job IDs are scoped by `status`, `blockchain`, `asset`, `txHash`, `address`, and `logIndex`, so the multiple events for one deposit's lifecycle don't collide as duplicates with each other - but any single event can still be delivered more than once. The exchange backend's webhook handler must be idempotent on `eventId` (or on the same field combination), and should key its own status logic off the `status` field, not assume every delivery is a first-time detection.

**Exchange-side guidance:** balance-crediting should key off `status: "confirmed"` - that's the point this system considers a deposit genuinely final and safe to act on. `status: "completed"` is this system's own internal bookkeeping (funds moved to the hot wallet) and shouldn't gate anything on the exchange's side; `status: "detected"` means "seen, not yet verified" and should not be treated as final.

---

### `POST /api/v1/webhooks/replay/:txHash`

Manually re-triggers a webhook delivery for a known transaction - operational recovery tool for when the exchange missed a notification or its endpoint was down.

**Response `200`**
```json
{ "status": "success", "message": "Webhook replay enqueued", "txHash": "0x...", "currentStatus": "confirmed" }
```
**Response `404`** if no transaction with that hash exists.

---

### `GET /api/v1/assets`

Lists configured assets, optionally filtered by `blockchain`.

**Query params**
```
blockchain: one of the six supported chains (optional)
```

**Response `200`**
```json
{
  "assets": [
    { "symbol": "USDT", "blockchain": "ETHEREUM", "type": "TOKEN", "contractAddress": "0x...", "decimals": 6, "minSweepThreshold": "10.0", "estimatedGasLimit": 65000 }
  ]
}
```

---

### `POST /api/v1/assets`

Creates or updates an asset configuration, keyed by `{symbol, blockchain}`. Picked up by running scanners automatically within `TOKEN_CONFIG_SYNC_INTERVAL_MS` (default 5 min) - no restart required.

**Request body**
```json
{
  "symbol": "USDT",
  "blockchain": "ETHEREUM",
  "type": "NATIVE" | "TOKEN",
  "contractAddress": "0x...",
  "decimals": 6,
  "minSweepThreshold": "10.0",
  "estimatedGasLimit": 65000
}
```
`contractAddress` must be `null`/omitted for `NATIVE` assets and set for `TOKEN` assets.

**Response `200`** - the saved config, same shape as one entry in the list above.

No delete endpoint yet - removing an asset a scanner is actively watching mid-operation is a riskier operation than adding one, left as a direct database operation for now.

---

## Planned (not yet implemented)

Tracked in `roadmap.md`.

- Nothing currently tracked as planned-but-unbuilt in this file - see `roadmap.md` for open items beyond the API surface (test coverage, secrets management, scale-out).