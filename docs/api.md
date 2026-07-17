# API Documentation

Base path: `/api/v1/wallets`

All endpoints require:
- Header `x-api-key: <INTERNAL_API_SECRET>`
- Caller IP present in `ALLOWED_EXCHANGE_IPS` (bypassed only when `NODE_ENV=development`)
- Subject to rate limiting (100 requests / 15 minutes per IP, by default)

Unauthenticated or non-whitelisted requests receive `401`/`403` with a JSON error body; rate-limited requests receive `429`.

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
  "address": "0x..."
}
```

> **Known inconsistency:** for `blockchain: "TON"`, `address` is currently returned as an object (`{ "address": "...", "memo": "..." }`) instead of a string, because TON deposits are disambiguated by memo rather than by a unique address. Integrators need to special-case TON today. This is flagged in `status.md` as something to normalize (e.g., always returning `{ address, memo: null }` for non-memo chains) before this is finalized as a stable contract.

**Error responses** follow the shape:
```json
{ "status": "fail", "message": "..." }
```
for expected/operational errors, or
```json
{ "status": "error", "message": "A critical backend event occurred. System administrators have been notified." }
```
for unexpected failures (message intentionally generic in production).

> **Note:** input validation is not yet implemented on this endpoint — see `security.md`. Until it is, callers should not rely on malformed requests being rejected cleanly.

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

## Webhook (outbound: this service → exchange backend)

On deposit detection, this service POSTs to `EXCHANGE_WEBHOOK_URL`.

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
  "blockNumber": 12345
}
```
> `blockNumber` is absent for account-polling chains (Solana, TON), which don't have an equivalent concept. Consumers should treat this field as optional.

**Verification:** the exchange backend should recompute `HMAC-SHA256(rawBody, WEBHOOK_SECRET)` and compare it to `X-Wallet-Signature` (constant-time comparison) before trusting the payload. Verify against the *raw* request body bytes, not a re-serialized version, since JSON key ordering isn't guaranteed to round-trip identically.

**Delivery semantics:** at-least-once, with up to 5 retry attempts using exponential backoff (starting at 5s). The exchange backend's webhook handler must be idempotent on `eventId` (or on `blockchain + txHash + logIndex + address`), since the same deposit can be delivered more than once.

> **Current limitation:** this webhook fires on deposit *detection*, not on confirmation, because confirmation-depth tracking isn't implemented yet (see `status.md`). Until that's built, treat this webhook as "a deposit was seen," not "a deposit is final" — do not credit user balances irreversibly off the back of it alone.

---

## Planned (not yet implemented)

These are called out because they're required by `requirements.md` but don't exist in the API yet. Tracked in `roadmap.md`.

- `GET /api/v1/wallets/:userId` — list all of a user's deposit addresses across chains.
- `GET /api/v1/transactions/:userId` — paginated transaction history for a user.
- `GET /api/v1/transactions/:txHash` — look up a specific transaction's status.
- `POST /api/v1/webhooks/replay/:eventId` — manually re-trigger a webhook delivery (operational tool for recovering from an exchange-side outage).
- A "confirmed" webhook event (or a `status` field distinguishing detected vs. confirmed deliveries), once confirmation tracking exists.
