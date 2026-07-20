# Implementation Status

Requirement-by-requirement gap analysis against [`requirements.md`](./requirements.md), based on the codebase as of this review, updated after a full round of testnet end-to-end testing across all six chains. Legend: ✅ Done · ⚠️ Partial / buggy · ❌ Not implemented.

## Networks (Phase 1)

| Network | Address generation | Deposit detection | Notes |
|---|---|---|---|
| Bitcoin | ✅ BIP84 (`bc1...`) | ✅ Confirmed end-to-end on regtest | No confirmation tracking yet |
| Ethereum / ERC20 | ✅ BIP44 | ✅ Confirmed end-to-end on Sepolia | Shared scanner class with BSC; no confirmation tracking yet |
| BSC / BEP20 | ✅ BIP44 (shared path with ETH) | ✅ Confirmed end-to-end on testnet (native + BEP20 token, via official faucet-issued token) | Same as above |
| TRON / TRC20 | ✅ EVM-math + Base58 | ✅ Confirmed end-to-end on Nile testnet (native + TRC20, via faucet-issued token) | Manually reimplements Base58Check encoding rather than reusing the TronWeb helper already used elsewhere — worth consolidating |
| TON | ✅ shared master wallet + numeric memo | ✅ Confirmed end-to-end on testnet, including memo-based user attribution | Only one deposit address exists on-chain (the master wallet); users are disambiguated by memo. `TON_RPC_URL` must include the `/api/v2` path segment or the scanner's `getTransactions` call silently 404s — a real, non-obvious setup trap worth flagging in `deployment.md`. |
| Solana | ✅ pre-generated pool allocation | ✅ Confirmed end-to-end on devnet | Was completely non-functional prior to this round of testing — see "Known bugs" #5 |

## Required Features

| Requirement | Status | Notes |
|---|---|---|
| Generate a dedicated deposit address per user via HD wallets | ✅ | For BTC/ETH/BSC/TRON. Solana uses a pre-generated pool (unhardened Ed25519 derivation isn't possible from a public key alone, so pooling is the correct alternative). TON uses a shared address + memo (also a deliberate, correct alternative for a chain without native HD deposit-address support). |
| Standard derivation path per blockchain | ✅ | BIP84 (BTC), BIP44 (ETH/BSC/TRON) |
| Securely store addresses, derivation paths, user IDs | ✅ | Stored in MongoDB (`Wallet` model); no private key material stored anywhere |
| Monitor blockchains and detect deposits | ✅ | All six scanners validated end-to-end on real testnets (see table above) |
| Verify confirmation depth before marking confirmed | ❌ | Not implemented. Deposits are recorded as `detected` on first sighting; nothing advances them to `confirmed`, and there is no reorg handling |
| Prevent duplicate transaction processing | ✅ | DB compound unique indexes now correctly enforced at both levels: `{txHash, address, logIndex, memo}` on `Transaction`, and `{userId, blockchain}` on `Wallet` (previously missing `unique: true` — fixed). Idempotent webhook job IDs cover the delivery side. |
| API to retrieve a user's deposit address | ⚠️ | Exists as `POST /deposit-address` (creates-or-returns); there is no dedicated read-only `GET` endpoint, and no endpoint to list a user's addresses across all chains at once |
| API/Webhook to notify exchange backend on confirmed deposit | ⚠️ | A webhook fires on *detection*, not on confirmation (since confirmation tracking doesn't exist yet). The delivery mechanism itself — HMAC-signed, retried, idempotent — is solid and validated on all six chains |
| Comprehensive logs of transactions, statuses, errors | ⚠️ | Structured logging (Pino, with redaction) is in place across the codebase, and ingestion errors are no longer silently discarded. Still open: no log of transaction status transitions beyond what's in MongoDB (confirmation tracking doesn't exist yet to produce those transitions) |
| Periodic sweeping to a centralized hot wallet | ⚠️ | Core Ethereum sweep path proven end-to-end on Sepolia (unsigned tx → Vault signs → broadcast → funds move), but the current implementation sources the sweep amount from **live on-chain balance**, not from this system's own `Transaction` records — see "Known bugs" #7. **Must not be enabled in any automated/scheduled workflow until that's fixed and confirmation-depth tracking (Phase 1) exists.** Sweepers for BSC/TRON/Bitcoin/Solana/TON not yet built. |
| Architecture allows easy addition of new networks | ✅ | New chains implement `IBlockchainScanner` and plug into the scanner registry in `server.ts`; address derivation is isolated in `AddressService`; deposit ingestion is centralized in `DepositService`. This part of the design goal is met |
| Complete API documentation | ⚠️ | Started in `api.md` |
| Deployment instructions | ⚠️ | Started in `deployment.md` |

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
| Idempotent transaction processing | ✅ | The webhook queue is idempotent (deterministic job IDs), and deposit-recording is now correctly protected by DB-level unique constraints: `{txHash, address, logIndex, memo}` prevents duplicate transaction inserts, and `{userId, blockchain}` prevents a user ever being issued two addresses on the same chain |
| Robust error handling, retries, queue-based processing | ✅ | BullMQ retry/backoff correctly configured for webhooks, validated on all six chains. Scanner-level error handling now logs structurally instead of swallowing (see resolved bugs below); each scanner recovers from transient RPC failures via its own retry-after-delay loop. |

## Known bugs (blocking full compliance with the requirements above)

1. **~~Two chains were silently losing deposits.~~ — Resolved.** The `Transaction` schema requires `blockNumber`; `DepositService` now only includes it when defined, and no longer swallows unexpected errors during ingestion (logs via Pino and re-throws anything that isn't the expected duplicate-key error).
2. **~~Wallet address uniqueness wasn't enforced at the database level.~~ — Resolved.** `WalletSchema` now has a unique index on `{userId, blockchain}`, closing the race where two concurrent first-time requests could issue two different addresses to the same user.
3. **~~Deposit-ingestion logic was duplicated across all five scanners.~~ — Resolved.** Persisting the `Transaction` record and enqueuing the webhook job is now centralized in a shared `DepositService` that all scanners call — see `architecture.md`.
4. **~~Scanner restart lost state.~~ — Resolved.** Block-based scanners (BTC/ETH/BSC/TRON) now persist a cursor via `CursorStore` (`scanner:last_block:{chain}`), resuming from where they left off instead of the current chain tip. TON now persists a per-address logical-time cursor (`scanner:last_lt:{chain}:{address}`), matching Solana's pre-existing per-address signature cursor. Validated: restarting mid-scan resumes correctly rather than skipping activity.
5. **~~Solana deposits were permanently unrecoverable.~~ — Resolved.** `WalletService.getOrCreateAddress`'s Solana branch (`allocateSolanaFromPool`) returned an address without ever creating a `Wallet` document — every other chain's flow does this, Solana's pool-allocation path didn't. Since `DepositService` looks up deposits by querying `Wallet`, this meant every Solana deposit, in any environment, would have silently matched no wallet and been dropped — a pre-existing gap, not something introduced this session, found via end-to-end devnet testing. Fixed: `allocateSolanaFromPool` now mirrors its allocation into `Wallet` after claiming a `SolanaPool` row. **Known follow-up, not yet fixed:** two concurrent first-time Solana requests can still leave one `SolanaPool` row permanently allocated-but-orphaned (the user still gets a correct, unique address, protected by the `{userId,blockchain}` unique index — this only wastes pool capacity, it doesn't cause incorrect behavior). Tracked in `roadmap.md`.
6. **~~TON deposits could be attributed to the wrong user.~~ — Resolved.** Every TON user shares the same on-chain master address; `memo` is the only disambiguator. `DepositService.processDeposit` previously looked up `Wallet.findOne({ address, blockchain })` with no `memo` in the filter, meaning a TON deposit could match an arbitrary wallet on that address rather than the correct one once more than one TON wallet existed. Fixed: `processDeposit` now accepts an optional `memo` parameter and includes it in the lookup filter when present; `TonScanner` now decodes the on-chain comment (base64, TON's 4-byte-opcode-prefixed text convention) and passes it through. A native or Jetton TON deposit with no memo is now explicitly logged and skipped, rather than silently misattributed.
7. **`SweeperEngine` currently sources sweep amounts from live on-chain balance, not from recorded `Transaction` documents — not yet fixed.** During manual testing, a deposit was successfully swept *before* the scanner had reached the block containing it — the sweep read the deposit address's real balance directly via `provider.getBalance()`, with no check that this system had actually detected/recorded the deposit first. This works (funds genuinely move), but breaks the audit trail (a fund movement occurs with no corresponding `Transaction` record at the time it happens) and completely bypasses the eventual confirmation-depth check, since it never consults this system's own state at all. **The sweeper must be changed to source eligibility from `Transaction` records in a known-good status (e.g. `confirmed`), never from live chain balance directly, before it's used in any automated or scheduled workflow.** See `roadmap.md` item 10.

Also worth noting, found and fixed along the way but not architecturally significant enough for the numbered list above: three independent copies of "lowercase this address only for EVM chains" logic (`Wallet.ts`, `DepositService`, `AssetConfig.ts`) were each buggy or inconsistent at different points and are now consolidated behind a single `EVM_CHAINS` constant; four scanner call sites (`EvmScanner`'s token-transfer branch, `TronScanner`'s native and TRC20 branches) were found missing the `blockNumber` argument to `DepositService.processDeposit` and have been fixed.

See [`roadmap.md`](./roadmap.md) for the prioritized plan to close the remaining gaps.
