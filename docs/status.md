# Implementation Status

Requirement-by-requirement gap analysis against [`requirements.md`](./requirements.md), based on the codebase as of this review. Legend: ✅ Done · ⚠️ Partial / buggy · ❌ Not implemented.

## Networks (Phase 1)

| Network | Address generation | Deposit detection | Notes |
|---|---|---|---|
| Bitcoin | ✅ BIP84 (`bc1...`) | ✅ block-polling scanner | No confirmation tracking |
| Ethereum / ERC20 | ✅ BIP44 | ✅ block-polling scanner | Shared scanner class with BSC; no confirmation tracking |
| BSC / BEP20 | ✅ BIP44 (shared path with ETH) | ✅ block-polling scanner | Same as above |
| TRON / TRC20 | ✅ EVM-math + Base58 | ✅ block-polling scanner | Manually reimplements Base58Check encoding rather than reusing the TronWeb helper already used elsewhere — worth consolidating |
| TON | ✅ shared master wallet + numeric memo | ✅ polling scanner | Only one deposit address exists on-chain (the master wallet); users are disambiguated by memo, per design |
| Solana | ✅ pre-generated pool allocation | ⚠️ polling scanner, currently broken | Deposits are not being persisted — see "Known bugs" below |

## Required Features

| Requirement | Status | Notes |
|---|---|---|
| Generate a dedicated deposit address per user via HD wallets | ✅ | For BTC/ETH/BSC/TRON. Solana uses a pre-generated pool (unhardened Ed25519 derivation isn't possible from a public key alone, so pooling is the correct alternative). TON uses a shared address + memo (also a deliberate, correct alternative for a chain without native HD deposit-address support). |
| Standard derivation path per blockchain | ✅ | BIP84 (BTC), BIP44 (ETH/BSC/TRON) |
| Securely store addresses, derivation paths, user IDs | ✅ | Stored in MongoDB (`Wallet` model); no private key material stored anywhere |
| Monitor blockchains and detect deposits | ✅ | End-to-end validated on testnets: Bitcoin (regtest), Ethereum (Sepolia), BSC (testnet), TRON (Nile), Solana (devnet) — full detection → ingestion → webhook pipeline confirmed working on each. TON not yet validated end-to-end. |
| Verify confirmation depth before marking confirmed | ❌ | Not implemented. Deposits are recorded as `detected` on first sighting; nothing advances them to `confirmed`, and there is no reorg handling |
| Prevent duplicate transaction processing | ✅ | Deposit-record idempotency and error handling are now solid |
| API to retrieve a user's deposit address | ⚠️ | Exists as `POST /deposit-address` (creates-or-returns); there is no dedicated read-only `GET` endpoint, and no endpoint to list a user's addresses across all chains at once |
| API/Webhook to notify exchange backend on confirmed deposit | ⚠️ | A webhook fires on *detection*, not on confirmation (since confirmation tracking doesn't exist yet). The delivery mechanism itself — HMAC-signed, retried, idempotent — is solid |
| Comprehensive logs of transactions, statuses, errors | ⚠️ | Structured logging (Pino) is in place, and ingestion errors are no longer silently discarded. Still open: no log of transaction status transitions beyond what's in MongoDB (confirmation tracking doesn't exist yet to produce those transitions) |
| Periodic sweeping to a centralized hot wallet | ❌ | Not implemented — the sweeper module is an empty file |
| Architecture allows easy addition of new networks | ✅ | New chains implement `IBlockchainScanner` and plug into the scanner registry in `server.ts`; address derivation is isolated in `AddressService`. This part of the design goal is met |
| Complete API documentation | ⚠️ | Now started in `api.md`; previously did not exist |
| Deployment instructions | ⚠️ | Now started in `deployment.md`; previously did not exist |

## Critical Security Requirements

| Requirement | Status | Notes |
|---|---|---|
| No seed phrases/private keys in the exchange backend | ✅ | Architecturally enforced — this service never receives or generates private key material |
| Address generation uses xPub/public keys only | ✅ | Confirmed for BTC/ETH/BSC/TRON; Solana/TON use alternative strategies that also never touch private keys |
| Signing performed by a separate secure signing service | ✅ (by design) | The Vault/signer is out of scope of this repo. Contract clarified this session: the Vault returns newly generated addresses in its HTTP response body; it does not have direct database write access to this service's MongoDB — `WalletService` performs the inserts itself after receiving the Vault's response. |
| Private key access strictly restricted/encrypted/never logged | N/A here | No private key access occurs in this service at all |
| APIs implement authentication | ✅ | API-key header check on the one existing endpoint |
| APIs implement IP whitelisting | ⚠️ | Implemented, but relies on `req.ip` without configuring Express's trust-proxy setting — will misbehave if deployed behind a load balancer/reverse proxy, which is the expected production topology |
| APIs implement rate limiting | ⚠️ | Implemented via `express-rate-limit`, but using its default in-memory store, which does not share state across multiple instances of the service |
| Sensitive information encrypted | ❌ | Secrets currently flow through plain environment variables with no evidence of a secrets manager or field-level encryption. Acceptable for local/dev; needs a decision (Vault/KMS/SOPS/etc.) before production |
| No keys/secrets/tokens in Git, logs, or public files | ✅ (currently) | Nothing in the reviewed codebase embeds secrets; this needs to remain a standing rule (`.gitignore` for `.env`, secret scanning in CI) rather than a one-time check |
| Codebase supports security review/audit | ⚠️ | Reasonably modular and typed, which helps, but no test suite and inconsistent error handling make an audit harder than it should be |
| Idempotent transaction processing | ✅ | The webhook queue is idempotent (deterministic job IDs), and deposit-recording is now correctly protected by DB-level unique constraints: `{txHash, address, logIndex, memo}` prevents duplicate transaction inserts, and `{userId, blockchain}` prevents a user ever being issued two addresses on the same chain (fixed — see `roadmap.md` Phase 0) | |
| Robust error handling, retries, queue-based processing | ⚠️ | BullMQ retry/backoff is correctly configured for webhooks. Error handling elsewhere (scanners, the one API route) is inconsistent — see "Known bugs" |

## Known bugs (blocking full compliance with the requirements above)

1. **~~Two chains are silently losing deposits.~~ — Resolved.** `DepositService` now only includes `blockNumber` in `Transaction.create` when it's defined, and no longer swallows unexpected errors (see #3). *(Confirm the `Transaction` schema's `blockNumber` field was updated to `required: false` — if it wasn't, this still relies on Mongoose not validating an omitted field, which is technically correct but worth a deliberate schema check rather than an implicit assumption.)*
2. **~~Wallet address uniqueness isn't enforced at the database level.~~ — Resolved.** `WalletSchema` now has a unique index on `{userId, blockchain}`. Combined with the earlier fix to bugs #1/#3, the concurrent-first-request race that could issue two addresses to one user is closed.
3. **~~Deposit-ingestion logic was duplicated across all five scanners~~ — Resolved.** Persisting the `Transaction` record and enqueuing the webhook job used to be copy-pasted near-identically into every scanner. This is now centralized in a shared `DepositService` that all scanners call — see `architecture.md`. As part of this refactor, the error-swallowing from bug #1 was also fixed: unexpected errors are now logged (via Pino, with `err` properly attributed) and re-thrown rather than discarded.
4. **Scanner restart loses state.** Block-scan cursors live only in process memory; a restart resumes scanning from the current chain tip, silently skipping whatever blocks were produced during downtime — a gap against "detect incoming deposits" as a *reliability* requirement, not just a feature requirement.
5. **~~Solana deposits were permanently unrecoverable.~~ — Resolved.** `WalletService.getOrCreateAddress`'s Solana branch (`allocateSolanaFromPool`) returned an address without ever creating a `Wallet` document — every other chain's flow does this, Solana's pool-allocation path didn't. Since `DepositService` looks up deposits by querying `Wallet`, this meant **every Solana deposit, on any environment, would have silently matched no wallet and been silently dropped** — a pre-existing gap, not something introduced this session, found via end-to-end devnet testing. Fixed: `allocateSolanaFromPool` now mirrors its allocation into `Wallet` after claiming a `SolanaPool` row. Known follow-up: this reopens a narrow race where two concurrent first-time Solana requests can leave one `SolanaPool` row permanently allocated-but-orphaned (protected against a *wrong* address being issued by the `{userId,blockchain}` unique index, but the orphaned pool row itself isn't reclaimed) — tracked in `roadmap.md`.

See [`roadmap.md`](./roadmap.md) for the prioritized plan to close these gaps, and the standalone architecture review for full technical detail on each.
