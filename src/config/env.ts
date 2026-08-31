import { z } from "zod";
import { logger } from "./logger.js";

/**
 * Centralized environment-variable validation, run once at process startup
 * (see `validateEnvironment` calls in `apiServer.ts` and `scannerWorker.ts`).
 *
 * Previously the app read `process.env` directly, scattered across dozens
 * of call sites, with no validation layer - a missing or malformed value
 * typically surfaced as a runtime error the first time it was needed
 * (mid-request, or mid-scan), not as a clean boot-time failure. This
 * would have caught, at boot instead of mid-session, both a misconfigured
 * `SOLANA_RPC_URL` and a `TON_RPC_URL` missing its required `/api/v2` path
 * segment - see `status.md`/`roadmap.md` item 17.
 *
 * Scope deliberately kept tight: this module only gates startup with a
 * clear pass/fail plus a full list of problems. It does not introduce a
 * typed, validated env object for the rest of the codebase to consume -
 * that would be a much larger refactor than "stop failing silently at
 * boot," and is left as a separate future step if wanted.
 *
 * Design note: field-level checks (presence, format) and cross-field
 * conditional checks (e.g. "ETHEREUM_XPUB is required if ETH_RPC_URL is
 * set") are run as two independent passes and their results merged,
 * rather than chaining the conditional checks onto the schema via
 * `.superRefine()`. Zod does not run `.superRefine()` once the base
 * object schema already has field-level errors - confirmed directly
 * against the Zod version this repo uses - which would have meant a
 * deploy with several problems at once only ever saw the field-level
 * ones on the first run, then the conditional ones only after fixing
 * those and re-deploying. Running both passes unconditionally and always
 * merging is what actually delivers "see every problem in one shot."
 */

interface EnvIssue {
  path: string;
  message: string;
}

const REDIS_PORT_PATTERN = /^\d+$/;
const MONGO_URI_PATTERN = /^mongodb(\+srv)?:\/\/.+/;

function isValidUrl(str: string): boolean {
  try {
    new URL(str);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates a comma-separated list of RPC URLs. Each segment is trimmed
 * and checked independently. Returns an error message if any segment is
 * invalid, or null if all are valid (or the field is empty/optional).
 */
function validateUrlList(raw: string | undefined, fieldName: string): string | null {
  if (!raw || raw.trim().length === 0) return null;
  const segments = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  if (segments.length === 0) return null;

  for (let i = 0; i < segments.length; i++) {
    if (!isValidUrl(segments[i])) {
      return `${fieldName} segment ${i + 1} ("${segments[i]}") is not a valid URL`;
    }
  }
  return null;
}

/**
 * Field-level checks only: presence and format. No cross-field logic here
 * - that lives in `runConditionalChecks` below, deliberately kept separate
 * (see the design note above).
 */
const coreFieldSchema = z.object({
  NODE_ENV: z
    .string()
    .min(
      1,
      "NODE_ENV is required - must be set to something other than 'development' in production, since 'development' bypasses the IP whitelist check",
    ),
  MONGO_URI: z
    .string()
    .regex(
      MONGO_URI_PATTERN,
      "MONGO_URI must start with mongodb:// or mongodb+srv://",
    ),
  REDIS_URL: z
    .string()
    .url("REDIS_URL must be a valid URL (e.g. redis://host:port)")
    .optional(),
  REDIS_HOST: z.string().min(1).optional(),
  REDIS_PORT: z
    .string()
    .regex(REDIS_PORT_PATTERN, "REDIS_PORT must be numeric")
    .optional(),
  REDIS_PASSWORD: z.string().optional(),
  METRICS_ACCESS_TOKEN: z
    .string()
    .min(
      1,
      "METRICS_ACCESS_TOKEN is required - validateMetricsAccess fails every /metrics request without it, breaking Prometheus scraping silently in both processes.",
    ),
});

const apiFieldSchema = coreFieldSchema.extend({
  INTERNAL_API_SECRET: z
    .string()
    .min(
      16,
      "INTERNAL_API_SECRET should be at least 16 characters - this is the shared secret authenticating every inbound exchange request",
    ),
  ALLOWED_EXCHANGE_IPS: z.string().min(1).optional(),
});

const workerFieldSchema = coreFieldSchema.extend({
  INTERNAL_API_SECRET: z
    .string()
    .min(
      16,
      "INTERNAL_API_SECRET should be at least 16 characters - the worker also sends this as the Vault service's bearer token",
    ),
  EXCHANGE_WEBHOOK_URL: z
    .string()
    .url("EXCHANGE_WEBHOOK_URL must be a valid URL"),
  WEBHOOK_SECRET: z
    .string()
    .min(
      16,
      "WEBHOOK_SECRET should be at least 16 characters - a weak secret undermines the outbound webhook's HMAC signature",
    ),
  ENABLE_SCANNERS: z.string().optional(),
  ENABLE_SWEEPERS: z.string().optional(),
  SWEEPER_MODE: z.enum(["event", "scheduled"]).optional(),
  VAULT_SERVICE_URL: z
    .string()
    .url("VAULT_SERVICE_URL must be a valid URL")
    .optional(),

  ETH_RPC_URL: z.string().optional(),
  ETHEREUM_XPUB: z.string().min(1).optional(),
  HOT_WALLET_ADDRESS_ETHEREUM: z.string().min(1).optional(),

  BSC_RPC_URL: z.string().optional(),
  BSC_XPUB: z.string().min(1).optional(),
  HOT_WALLET_ADDRESS_BSC: z.string().min(1).optional(),

  TRON_RPC_URL: z.string().url("TRON_RPC_URL must be a valid URL").optional(),
  TRON_XPUB: z.string().min(1).optional(),
  HOT_WALLET_ADDRESS_TRON: z.string().min(1).optional(),

  BTC_RPC_URL: z.string().url("BTC_RPC_URL must be a valid URL").optional(),
  BITCOIN_XPUB: z.string().min(1).optional(),
  HOT_WALLET_ADDRESS_BITCOIN: z.string().min(1).optional(),

  SOLANA_RPC_URL: z
    .string()
    .url("SOLANA_RPC_URL must be a valid URL")
    .optional(),
  HOT_WALLET_ADDRESS_SOLANA: z.string().min(1).optional(),

  TON_RPC_URL: z.string().url("TON_RPC_URL must be a valid URL").optional(),
  TON_MASTER_ADDRESS: z.string().min(1).optional(),
  TONCENTER_API_KEY: z.string().optional(),
});

export type ProcessKind = "api" | "worker";

/**
 * Cross-field conditional requirements - deliberately operates on raw
 * `process.env` (strings-or-undefined), not a Zod-parsed object, so this
 * always runs in full regardless of whatever field-level issues also
 * exist. See the design note at the top of this file.
 */
function runConditionalChecks(
  env: NodeJS.ProcessEnv,
  processKind: ProcessKind,
): EnvIssue[] {
  const issues: EnvIssue[] = [];

  // REDIS_URL and REDIS_HOST/REDIS_PORT are NOT interchangeable, despite
  // both being "Redis config" - they drive two entirely separate client
  // connections. config/redis.ts's shared redisClient (rate limiter,
  // address cache, cursor store, everything else) reads ONLY REDIS_URL
  // and silently falls back to localhost if unset. webhookQueue.ts /
  // webhookWorker.ts's BullMQ connection reads ONLY REDIS_HOST/
  // REDIS_PORT/REDIS_PASSWORD and silently falls back to
  // 127.0.0.1:6379 if unset. Setting one does not cover the other -
  // both must be required independently, or a deployment can boot
  // "successfully" while BullMQ quietly talks to the wrong Redis.
  if (!env.REDIS_URL) {
    issues.push({
      path: "REDIS_URL",
      message:
        "REDIS_URL must be set explicitly - config/redis.ts silently falls back to localhost if unset, which is fine for local dev and a real risk anywhere else.",
    });
  }
  if (!env.REDIS_HOST || !env.REDIS_PORT) {
    issues.push({
      path: "REDIS_HOST",
      message:
        "REDIS_HOST and REDIS_PORT must both be set explicitly - the BullMQ webhook queue/worker connection is entirely separate from REDIS_URL and silently falls back to 127.0.0.1:6379 if unset.",
    });
  }

  if (processKind !== "worker") {
    return issues;
  }

  // RPC URL list validation — each comma-separated segment must be a valid URL.
  // This catches malformed URLs at boot instead of deferring to first use.
  const rpcUrlFields = [
    { env: env.ETH_RPC_URL, name: "ETH_RPC_URL" },
    { env: env.BSC_RPC_URL, name: "BSC_RPC_URL" },
    { env: env.TRON_RPC_URL, name: "TRON_RPC_URL" },
    { env: env.BTC_RPC_URL, name: "BTC_RPC_URL" },
    { env: env.SOLANA_RPC_URL, name: "SOLANA_RPC_URL" },
    { env: env.TON_RPC_URL, name: "TON_RPC_URL" },
  ];
  for (const { env: urlRaw, name } of rpcUrlFields) {
    const err = validateUrlList(urlRaw, name);
    if (err) {
      issues.push({ path: name, message: err });
    }
  }

  // Per-chain xpub/master-address pairing - a scanner is only ever
  // constructed in scannerWorker.ts when its *_RPC_URL is set, so the
  // matching key material is only required in that same case.
  if (env.ETH_RPC_URL && !env.ETHEREUM_XPUB) {
    issues.push({
      path: "ETHEREUM_XPUB",
      message:
        "ETHEREUM_XPUB is required when ETH_RPC_URL is set - EvmScanner needs it to derive deposit addresses.",
    });
  }
  if (env.BSC_RPC_URL && !env.BSC_XPUB) {
    issues.push({
      path: "BSC_XPUB",
      message:
        "BSC_XPUB is required when BSC_RPC_URL is set - EvmScanner needs it to derive deposit addresses.",
    });
  }
  if (env.TRON_RPC_URL && !env.TRON_XPUB) {
    issues.push({
      path: "TRON_XPUB",
      message:
        "TRON_XPUB is required when TRON_RPC_URL is set - TronScanner needs it to derive deposit addresses.",
    });
  }
  if (env.BTC_RPC_URL && !env.BITCOIN_XPUB) {
    issues.push({
      path: "BITCOIN_XPUB",
      message:
        "BITCOIN_XPUB is required when BTC_RPC_URL is set - BtcScanner needs it to derive deposit addresses.",
    });
  }
  if (env.SOLANA_RPC_URL && !env.VAULT_SERVICE_URL) {
    issues.push({
      path: "VAULT_SERVICE_URL",
      message:
        "VAULT_SERVICE_URL is required when SOLANA_RPC_URL is set - Solana has no xpub-based derivation; the pool is replenished from the Vault instead.",
    });
  }
  if (env.TON_RPC_URL) {
    if (!env.TON_MASTER_ADDRESS) {
      issues.push({
        path: "TON_MASTER_ADDRESS",
        message:
          "TON_MASTER_ADDRESS is required when TON_RPC_URL is set - TON has no per-user HD derivation; every deposit shares this one address.",
      });
    }
    if (!env.TON_RPC_URL.includes("/api/v2")) {
      issues.push({
        path: "TON_RPC_URL",
        message:
          "TON_RPC_URL should include the /api/v2 path segment (a TonCenter-compatible API base). Omitting it causes TonScanner's getTransactions call to silently 404 - a known, non-obvious setup trap. See deployment.md.",
      });
    }
  }

  // Sweeper hot-wallet requirements - only meaningful once ENABLE_SWEEPERS
  // is actually on, and only for chains that are also actually enabled
  // (via their *_RPC_URL). TON needs no separate hot-wallet var:
  // TON_MASTER_ADDRESS already serves that role (see SweeperEngine's
  // sweepTonDeposit - a purely bookkeeping "sweep").
  if (env.ENABLE_SWEEPERS === "true") {
    if (env.ETH_RPC_URL && !env.HOT_WALLET_ADDRESS_ETHEREUM) {
      issues.push({
        path: "HOT_WALLET_ADDRESS_ETHEREUM",
        message:
          "HOT_WALLET_ADDRESS_ETHEREUM is required when ENABLE_SWEEPERS=true and ETH_RPC_URL is set.",
      });
    }
    if (env.BSC_RPC_URL && !env.HOT_WALLET_ADDRESS_BSC) {
      issues.push({
        path: "HOT_WALLET_ADDRESS_BSC",
        message:
          "HOT_WALLET_ADDRESS_BSC is required when ENABLE_SWEEPERS=true and BSC_RPC_URL is set.",
      });
    }
    if (env.TRON_RPC_URL && !env.HOT_WALLET_ADDRESS_TRON) {
      issues.push({
        path: "HOT_WALLET_ADDRESS_TRON",
        message:
          "HOT_WALLET_ADDRESS_TRON is required when ENABLE_SWEEPERS=true and TRON_RPC_URL is set.",
      });
    }
    if (env.BTC_RPC_URL && !env.HOT_WALLET_ADDRESS_BITCOIN) {
      issues.push({
        path: "HOT_WALLET_ADDRESS_BITCOIN",
        message:
          "HOT_WALLET_ADDRESS_BITCOIN is required when ENABLE_SWEEPERS=true and BTC_RPC_URL is set.",
      });
    }
    if (env.SOLANA_RPC_URL && !env.HOT_WALLET_ADDRESS_SOLANA) {
      issues.push({
        path: "HOT_WALLET_ADDRESS_SOLANA",
        message:
          "HOT_WALLET_ADDRESS_SOLANA is required when ENABLE_SWEEPERS=true and SOLANA_RPC_URL is set.",
      });
    }
  }

  return issues;
}

/**
 * Validates `process.env` against the schema for the given process kind,
 * collecting every problem - field-level AND cross-field conditional - in
 * one pass. On failure, logs the complete list via `logger.fatal` and
 * calls `process.exit(1)`, matching the existing fail-fast pattern in
 * `config/database.ts` for a missing `MONGO_URI`, just centralized and
 * applied consistently up front instead of scattered and reactive.
 */
export function validateEnvironment(processKind: ProcessKind): void {
  const fieldSchema =
    processKind === "api" ? apiFieldSchema : workerFieldSchema;
  const fieldResult = fieldSchema.safeParse(process.env);

  const fieldIssues: EnvIssue[] = fieldResult.success
    ? []
    : fieldResult.error.issues.map((issue) => ({
        path: issue.path.join(".") || "(root)",
        message: issue.message,
      }));

  const conditionalIssues = runConditionalChecks(process.env, processKind);
  const allIssues = [...fieldIssues, ...conditionalIssues];

  if (allIssues.length > 0) {
    logger.fatal(
      { process: processKind, issueCount: allIssues.length, issues: allIssues },
      `Environment validation failed for the "${processKind}" process - refusing to start`,
    );
    process.exit(1);
  }

  logger.info({ process: processKind }, "Environment validation passed");
}
