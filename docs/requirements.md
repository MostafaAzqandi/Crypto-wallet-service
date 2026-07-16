# Requirements Specification

**Status:** Source of truth for scope. Treat this as authoritative; if the implementation diverges, that's a gap to track in [`status.md`](./status.md), not a reason to edit this file.

---

## 1. Goal

We need an independent **Wallet Management Service** that connects to our existing exchange backend through APIs.

The exchange backend is built with Node.js, and the wallet service should preferably be implemented using **Node.js and TypeScript**.

The primary objective is to generate a unique deposit address for each exchange user on every supported blockchain network. When a user deposits funds, the service must detect the transaction, validate it, and notify or update the main exchange backend through an API.

## 2. Supported Networks (Phase 1)

- TRON / TRC20 (USDT)
- TRX
- Ethereum / ERC20
- BNB Smart Chain (BSC) / BEP20
- Bitcoin
- TON
- Solana (SOL)

## 3. Required Features

- Generate a dedicated deposit address for each user using HD Wallets.
- Support the standard derivation path for each blockchain.
- Securely store generated addresses, derivation paths, and user identifiers.
- Monitor blockchains and detect incoming deposits.
- Verify the required number of blockchain confirmations before marking a transaction as confirmed.
- Prevent duplicate transaction processing.
- Provide an API for retrieving each user's deposit address.
- Provide an API or Webhook to notify the main backend when a deposit is successfully confirmed.
- Maintain comprehensive logs of transactions, statuses, and errors.
- Support periodic sweeping of user balances from deposit addresses to a centralized Hot Wallet.
- Design the architecture to allow easy integration of additional blockchain networks in the future.
- Provide complete API documentation and deployment instructions.

## 4. Critical Security Requirements

- Seed phrases and private keys must never be stored in the main exchange backend.
- The address generation service should preferably operate using extended public keys (xPub) or public keys only.
- Transaction signing must be performed by a separate, secure signing service.
- Access to private keys must be strictly restricted, encrypted, and never exposed in logs.
- All APIs must implement:
  - Authentication
  - IP whitelisting
  - Rate limiting
- All sensitive information must be encrypted.
- No private keys, seed phrases, API tokens, or other confidential data may ever be stored in Git repositories, logs, or publicly accessible files.
- The codebase must be designed to support comprehensive security reviews and audits.
- All transaction processing must implement idempotency to prevent duplicate processing.
- Robust error handling, retry mechanisms, and queue-based transaction processing must be incorporated throughout the system.
