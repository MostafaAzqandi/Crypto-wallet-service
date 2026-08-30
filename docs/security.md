# Security

This is the security posture checklist for the service, mirroring the "Critical Security Requirements" in [`requirements.md`](./requirements.md). See [`status.md`](./status.md) for the same information in the broader requirements-gap context.

## Key custody

- ✅ This service never generates, stores, or transmits private keys or seed phrases. Address derivation is done entirely from extended public keys (xPub/tPub) or, for chains that don't support public-key-only HD derivation (Solana, TON), via a pre-generated pool or a shared address + memo scheme.
- ✅ (by design) Transaction signing is delegated to a separate, external signing/Vault service. This repo should never gain a dependency that requires a private key or mnemonic.
- **Action item:** once the sweeper is implemented, its integration with the Vault must be reviewed specifically for this boundary — the sweeper builds *unsigned* transactions and hands them off; it must never receive signed material back that it then re-broadcasts with embedded key material, and must never receive a private key itself.

## API protections

| Control | Status | Detail |
|---|---|---|
| Authentication | ✅ | API-key header (`x-api-key`) checked against a server-side secret |
| IP whitelisting | ⚠️ | Implemented, but uses `req.ip` directly without configuring Express `trust proxy`. **Deliberately left unresolved** - the correct `trust proxy` value depends entirely on the exchange's actual deployment topology (whether this sits behind a load balancer/reverse proxy, and which one), which is outside this repo's control. A `TRUST_PROXY` env var is the mechanism to set it (`app.set("trust proxy", process.env.TRUST_PROXY)`) whenever that topology is known - do not set it speculatively, since an incorrect value is a security regression in either direction (rejecting legitimate traffic, or making `X-Forwarded-For` spoofable). |
| Constant-time secret comparison | ✅ | `validateExchangeAccess` now uses `crypto.timingSafeEqual` (with a length check first, since `timingSafeEqual` throws on mismatched lengths) instead of a plain `!==` comparison. Found and fixed along the way: a leftover duplicate key-check block (the original, unsafe `!==` comparison) was still present and executing right after the new check, silently undoing it, and using a separate `res.json()` response shape instead of routing through `globalErrorHandler` like the rest of the app. Both issues are resolved - one consolidated check, one consistent error path. |
| Rate limiting | ✅ | `express-rate-limit` now backed by `rate-limit-redis`, sharing the existing `redisClient` (node-redis's `sendCommand` passed through directly, no separate connection). Keys are namespaced under `rl:` and expire on a fixed 15-minute window per IP - state is now shared correctly across multiple instances of the service, closing the gap noted below the table. Uses the standard fixed-window algorithm (not sliding-window), which has a known boundary-burst characteristic (a client can send up to 2x the limit across a window boundary) - an accepted trade-off for an internal service-to-service API, not considered worth the added Redis operations of a sliding window here. |
| Input validation | ✅ | Zod schema validation added on the deposit-address endpoint and the three read endpoints (`blockchain` strict enum, `userId` bounded/character-restricted string, pagination/query params), applied via a reusable `validate` middleware that supports body, params, and query sources. Confirmed closing the NoSQL-injection surface - `{"userId":{"$ne":null}}` is now rejected before reaching `Wallet.findOne`. **Found and fixed along the way:** `globalErrorHandler` was written early in the session but never actually mounted on the Express app (`app.use(globalErrorHandler)` was missing entirely, then briefly misplaced inside the `/health` route's callback) - every error response until then was silently falling through to Express's default HTML error page instead of the custom JSON handler. |
| `/metrics` endpoint auth | ✅ | Gated by `validateMetricsAccess` - a separate bearer token (`METRICS_ACCESS_TOKEN`, distinct from `INTERNAL_API_SECRET` so rotating one never affects the other), compared with the same constant-time check as the main API. Prometheus's scrape config sends it via `authorization.credentials_file`, keeping the real token out of the committed `prometheus.yml` (the file itself stays committed; the token lives in a gitignored `monitoring/metrics_token`, mounted into the Prometheus container). |

## Secrets management

- ⚠️ Secrets (API keys, webhook HMAC secret, RPC URLs, xPubs) currently flow through plain environment variables with no evidence of a secrets manager, KMS, or encryption-at-rest for the `.env` file itself. This is normal for local development but should not be the production story — recommend a secrets manager (cloud KMS, HashiCorp Vault, or at minimum SOPS-encrypted env files) before deploying with real customer funds in scope.
- ✅ No secrets, keys, or tokens were found embedded in the reviewed source code.
- **Standing rule, not a one-time check:** `.env` must stay in `.gitignore`; consider adding a secret-scanning step (e.g., gitleaks) to CI so this can't regress silently.

## Logging

- ⚠️ Current logging is `console.log`/`console.error` only. Two concerns specific to the security requirements:
  1. Nothing in the codebase currently logs a secret or key (good), but there's also no structured logger enforcing that discipline going forward — worth adopting a logger with automatic redaction rules for known-sensitive field names (`secret`, `apiKey`, `xpub`, `token`, etc.) as a safety net.
  2. At least one code path (scanner ingestion) currently discards errors silently rather than logging them — this works *against* the "comprehensive logs of transactions, statuses, and errors" requirement. See `status.md`.

## Idempotency & duplicate processing

- ✅ Webhook delivery is idempotent by design: job IDs are deterministic (`deposit-{chain}-{txHash}-{address}`), so re-enqueuing the same detected deposit is a no-op.
- ⚠️ Deposit-record idempotency depends on a MongoDB compound unique index (`txHash + address + logIndex + memo`), which is a sound approach, but it sits alongside a separate, unrelated bug in the wallet-uniqueness index (see `status.md`) that should be fixed in the same pass, since both are "prevent duplicates via DB constraints" work.

## Auditability

- The codebase is reasonably modular (clear separation between address derivation, wallet orchestration, scanning, and delivery), which helps a reviewer reason about it.
- Gaps that make a formal security audit harder today: no test suite, inconsistent error typing (making it hard to distinguish "expected business error" from "unexpected failure" by grep alone), and no CI/lint gate to enforce baseline hygiene going forward.

## Pre-production checklist

Before this service handles real user funds in production, the following should all be true (cross-referenced to `roadmap.md` phases):

- [x] Input validation on all endpoints (Zod/Joi schema)
- [x] Constant-time API key comparison
- [ ] `trust proxy` configured correctly for the actual deployment topology
- [x] Rate limiting backed by a shared store (Redis)
- [x] Startup environment-variable validation (`src/config/env.ts`) - see `roadmap.md` item 17
- [ ] Secrets management decision made and implemented (not bare env vars in production)
- [ ] Structured logging with redaction rules
- [ ] Wallet uniqueness bug fixed and covered by a regression test
- [ ] Confirmation-depth tracking implemented (a deposit shouldn't be treated as final on first sight)
- [ ] Sweeper implemented and its Vault integration specifically reviewed for key-custody boundaries
- [ ] CI with lint/typecheck/test/secret-scan gating merges (lint + typecheck + tests configured locally via `npm run lint`, `npx tsc --noEmit`, `npm test`; CI pipeline not yet stood up)
- [ ] Upgrade TypeScript back to 7.x once `typescript-eslint` adds support (currently pinned to `6.0.3`, see roadmap 29b)