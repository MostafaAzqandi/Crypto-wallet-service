# Security

This is the security posture checklist for the service, mirroring the "Critical Security Requirements" in [`requirements.md`](./requirements.md). See [`status.md`](./status.md) for the same information in the broader requirements-gap context.

## Key custody

- ✅ This service never generates, stores, or transmits private keys or seed phrases. Address derivation is done entirely from extended public keys (xPub/tPub) or, for chains that don't support public-key-only HD derivation (Solana, TON), via a pre-generated pool or a shared address + memo scheme.
- ✅ (by design) Transaction signing is delegated to a separate, external signing/Vault service. This repo should never gain a dependency that requires a private key or mnemonic.
- **Action item:** once the sweeper is implemented, its integration with the Vault must be reviewed specifically for this boundary — the sweeper builds _unsigned_ transactions and hands them off; it must never receive signed material back that it then re-broadcasts with embedded key material, and must never receive a private key itself.

## API protections

| Control                         | Status | Detail                                                                                                                                                                                                                                              |
| ------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication                  | ✅     | API-key header (`x-api-key`) checked against a server-side secret                                                                                                                                                                                   |
| IP whitelisting                 | ⚠️     | Implemented, but uses `req.ip` directly without configuring Express `trust proxy`. Needs to be revisited for whatever reverse-proxy/load-balancer topology this is deployed behind, or it will either reject legitimate traffic or become spoofable |
| Rate limiting                   | ⚠️     | Implemented via `express-rate-limit` with the default in-memory store. Needs a shared store (Redis-backed) before running more than one instance of the service                                                                                     |
| Input validation                | ❌     | No schema validation on request bodies today. This is a real gap — unvalidated fields passed into Mongoose queries are a NoSQL-injection risk and should be closed before this handles production traffic                                           |
| Constant-time secret comparison | ❌     | The API-key check uses a plain `!==` comparison; should use `crypto.timingSafeEqual`                                                                                                                                                                |

## Secrets management

- ⚠️ Secrets (API keys, webhook HMAC secret, RPC URLs, xPubs) currently flow through plain environment variables with no evidence of a secrets manager, KMS, or encryption-at-rest for the `.env` file itself. This is normal for local development but should not be the production story — recommend a secrets manager (cloud KMS, HashiCorp Vault, or at minimum SOPS-encrypted env files) before deploying with real customer funds in scope.
- ✅ No secrets, keys, or tokens were found embedded in the reviewed source code.
- **Standing rule, not a one-time check:** `.env` must stay in `.gitignore`; consider adding a secret-scanning step (e.g., gitleaks) to CI so this can't regress silently.

## Logging

- - ✅ Structured logging is now in place via Pino (`src/config/logger.ts`), replacing `console.log`/`console.error` across the codebase. Redaction is configured for known-sensitive fields (e.g. `*.apiKey`, `*.xpub`, `*.secret`, `req.headers.x-api-key`) so they're masked automatically rather than relying on every call site remembering to sanitize.

## Idempotency & duplicate processing

- ✅ Webhook delivery is idempotent by design: job IDs are deterministic (`deposit-{chain}-{txHash}-{address}`), so re-enqueuing the same detected deposit is a no-op.
- ⚠️ Deposit-record idempotency depends on a MongoDB compound unique index (`txHash + address + logIndex + memo`), which is a sound approach, but it sits alongside a separate, unrelated bug in the wallet-uniqueness index (see `status.md`) that should be fixed in the same pass, since both are "prevent duplicates via DB constraints" work.

## Auditability

- The codebase is reasonably modular (clear separation between address derivation, wallet orchestration, scanning, and delivery), which helps a reviewer reason about it.
- Gaps that make a formal security audit harder today: no test suite, inconsistent error typing (making it hard to distinguish "expected business error" from "unexpected failure" by grep alone), and no CI/lint gate to enforce baseline hygiene going forward.

## Pre-production checklist

Before this service handles real user funds in production, the following should all be true (cross-referenced to `roadmap.md` phases):

- [ ] Input validation on all endpoints (Zod/Joi schema)
- [ ] Constant-time API key comparison
- [ ] `trust proxy` configured correctly for the actual deployment topology
- [ ] Rate limiting backed by a shared store (Redis)
- [ ] Secrets management decision made and implemented (not bare env vars in production)
- [x] Structured logging with redaction rules
- [ ] Wallet uniqueness bug fixed and covered by a regression test
- [ ] Confirmation-depth tracking implemented (a deposit shouldn't be treated as final on first sight)
- [ ] Sweeper implemented and its Vault integration specifically reviewed for key-custody boundaries
- [ ] CI with lint/typecheck/test/secret-scan gating merges
