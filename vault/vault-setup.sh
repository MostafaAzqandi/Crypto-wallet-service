#!/usr/bin/env bash
set -euo pipefail

# vault-setup.sh — One-time migration: .env.vault → HashiCorp Vault KV v2
#
# Prerequisites:
#   - Vault server running and accessible at $VAULT_ADDR (default: http://localhost:8200)
#   - VAULT_TOKEN set (or VAULT_DEV_ROOT_TOKEN_ID for dev mode)
#   - jq installed
#
# Usage:
#   ./vault/vault-setup.sh

VAULT_ADDR="${VAULT_ADDR:-http://localhost:8200}"
VAULT_TOKEN="${VAULT_TOKEN:-${VAULT_DEV_ROOT_TOKEN_ID:-}}"
SECRET_PATH="secret/data/wallet-service"
ENV_VAULT_FILE=".env.vault"

if [[ -z "$VAULT_TOKEN" ]]; then
  echo "ERROR: Set VAULT_TOKEN or VAULT_DEV_ROOT_TOKEN_ID before running this script." >&2
  exit 1
fi

if [[ ! -f "$ENV_VAULT_FILE" ]]; then
  echo "ERROR: $ENV_VAULT_FILE not found." >&2
  exit 1
fi

echo "==> Enabling KV v2 secrets engine at secret/ (if not already enabled)..."
vault secrets enable -path=secret kv-v2 2>/dev/null || true

echo "==> Reading $ENV_VAULT_FILE and writing to Vault at $SECRET_PATH..."

# Build JSON payload from .env.vault (one key=value per line)
PAYLOAD=$(jq -n --rawfile env_file "$ENV_VAULT_FILE" '
  reduce ($env_file | split("\n")[] | select(length > 0) | split("=") | {(.[0]): (.[1:] | join("="))}) as $item ({}; . + $item)
')

vault kv put "$SECRET_PATH" $(
  echo "$PAYLOAD" | jq -r 'to_entries[] | "\(.key)=\(.value)"'
)

echo "==> Verifying secrets..."
vault kv get "$SECRET_PATH"

echo ""
echo "==> Done. Secrets migrated to Vault."
echo ""
echo "Next steps:"
echo "  1. Create an AppRole auth method:"
echo "     vault auth enable approle"
echo "     vault write auth/approle/role/wallet-service \\"
echo "       secret_id_ttl=0 \\"
echo "       token_num_uses=0 \\"
echo "       token_ttl=20m \\"
echo "       token_max_ttl=30m \\"
echo "       secret_id_num_uses=40"
echo ""
echo "  2. Get role_id and secret_id:"
echo "     vault read auth/approle/role/wallet-service/role-id"
echo "     vault write -f auth/approle/role/wallet-service/secret-id"
echo ""
echo "  3. Place credentials in vault/credentials/:"
echo "     echo '<role_id>' > vault/credentials/role_id"
echo "     echo '<secret_id>' > vault/credentials/secret_id"
echo ""
echo "  4. Start the stack:"
echo "     docker compose up -d"
