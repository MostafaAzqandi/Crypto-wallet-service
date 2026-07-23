export const REQUIRED_CONFIRMATIONS: Record<string, number> = {
  BITCOIN: 2,
  ETHEREUM: 12,
  BSC: 15,
  TRON: 19,
  SOLANA: 32, // Solana uses commitment levels in practice; kept here for reference/fallback
  TON: 1, // TON has fast finality — mostly a sanity re-check, not a real block-depth wait
};