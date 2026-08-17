import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/config/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { validateEnvironment } from "../../src/config/env.js";
import { logger } from "../../src/config/logger.js";

// Snapshot/restore process.env around every test so tests can't leak env
// vars into each other, and so this doesn't depend on (or corrupt) the
// sandbox's real environment.
const ORIGINAL_ENV = { ...process.env };

function setEnv(vars: Record<string, string | undefined>) {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  process.env = { ...ORIGINAL_ENV };
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function getFatalIssuePaths(): string[] {
  const call = (logger.fatal as any).mock.calls[0];
  const [payload] = call;
  return payload.issues.map((i: { path: string }) => i.path);
}

// Both Redis vars are independently required now (see env.ts's comment on
// runConditionalChecks) - REDIS_URL drives config/redis.ts's shared client,
// REDIS_HOST/REDIS_PORT drive the entirely separate BullMQ connection.
// Every "valid config" fixture below needs both, plus METRICS_ACCESS_TOKEN,
// which both processes' /metrics endpoint requires unconditionally.
const VALID_REDIS_ENV = {
  REDIS_URL: "redis://localhost:6379",
  REDIS_HOST: "127.0.0.1",
  REDIS_PORT: "6379",
};

describe("validateEnvironment('api')", () => {
  let exitSpy: any;

  beforeEach(() => {
    vi.clearAllMocks();
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit called");
    }) as any);
  });
  afterEach(() => {
    exitSpy.mockRestore();
    setEnv({});
  });

  it("passes with a minimal valid API config", () => {
    setEnv({
      NODE_ENV: "production",
      MONGO_URI: "mongodb://localhost:27017/wallet",
      ...VALID_REDIS_ENV,
      INTERNAL_API_SECRET: "a".repeat(32),
      METRICS_ACCESS_TOKEN: "c".repeat(32),
    });

    expect(() => validateEnvironment("api")).not.toThrow();
    expect(logger.fatal).not.toHaveBeenCalled();
    expect(process.exit).not.toHaveBeenCalled();
  });

  it("fails when REDIS_HOST/REDIS_PORT are set but REDIS_URL is missing - they are NOT substitutes for each other", () => {
    setEnv({
      NODE_ENV: "production",
      MONGO_URI: "mongodb://localhost:27017/wallet",
      REDIS_HOST: "127.0.0.1",
      REDIS_PORT: "6379",
      // REDIS_URL deliberately omitted
      INTERNAL_API_SECRET: "a".repeat(32),
      METRICS_ACCESS_TOKEN: "c".repeat(32),
    });

    expect(() => validateEnvironment("api")).toThrow();
    expect(getFatalIssuePaths()).toContain("REDIS_URL");
  });

  it("fails when REDIS_URL is set but REDIS_HOST/REDIS_PORT are missing - BullMQ reads only REDIS_HOST/PORT, never REDIS_URL", () => {
    setEnv({
      NODE_ENV: "production",
      MONGO_URI: "mongodb://localhost:27017/wallet",
      REDIS_URL: "redis://localhost:6379",
      // REDIS_HOST/REDIS_PORT deliberately omitted
      INTERNAL_API_SECRET: "a".repeat(32),
      METRICS_ACCESS_TOKEN: "c".repeat(32),
    });

    expect(() => validateEnvironment("api")).toThrow();
    expect(getFatalIssuePaths()).toContain("REDIS_HOST");
  });

  it("fails when METRICS_ACCESS_TOKEN is missing - /metrics fails every request without it, in both processes", () => {
    setEnv({
      NODE_ENV: "production",
      MONGO_URI: "mongodb://localhost:27017/wallet",
      ...VALID_REDIS_ENV,
      INTERNAL_API_SECRET: "a".repeat(32),
      // METRICS_ACCESS_TOKEN deliberately omitted
    });

    expect(() => validateEnvironment("api")).toThrow();
    expect(getFatalIssuePaths()).toContain("METRICS_ACCESS_TOKEN");
  });

  it("fails when MONGO_URI is missing entirely", () => {
    setEnv({
      NODE_ENV: "production",
      ...VALID_REDIS_ENV,
      INTERNAL_API_SECRET: "a".repeat(32),
      METRICS_ACCESS_TOKEN: "c".repeat(32),
    });

    expect(() => validateEnvironment("api")).toThrow("process.exit called");
    expect(getFatalIssuePaths()).toContain("MONGO_URI");
  });

  it("fails when MONGO_URI doesn't start with mongodb:// or mongodb+srv://", () => {
    setEnv({
      NODE_ENV: "production",
      MONGO_URI: "postgres://localhost/wallet",
      ...VALID_REDIS_ENV,
      INTERNAL_API_SECRET: "a".repeat(32),
      METRICS_ACCESS_TOKEN: "c".repeat(32),
    });

    expect(() => validateEnvironment("api")).toThrow();
    expect(getFatalIssuePaths()).toContain("MONGO_URI");
  });

  it("fails when neither REDIS_URL nor REDIS_HOST+REDIS_PORT is set", () => {
    setEnv({
      NODE_ENV: "production",
      MONGO_URI: "mongodb://localhost:27017/wallet",
      INTERNAL_API_SECRET: "a".repeat(32),
      METRICS_ACCESS_TOKEN: "c".repeat(32),
    });

    expect(() => validateEnvironment("api")).toThrow();
    const paths = getFatalIssuePaths();
    expect(paths).toContain("REDIS_URL");
    expect(paths).toContain("REDIS_HOST");
  });

  it("fails when only one of REDIS_HOST/REDIS_PORT is set", () => {
    setEnv({
      NODE_ENV: "production",
      MONGO_URI: "mongodb://localhost:27017/wallet",
      REDIS_URL: "redis://localhost:6379",
      REDIS_HOST: "127.0.0.1", // REDIS_PORT missing
      INTERNAL_API_SECRET: "a".repeat(32),
      METRICS_ACCESS_TOKEN: "c".repeat(32),
    });

    expect(() => validateEnvironment("api")).toThrow();
    expect(getFatalIssuePaths()).toContain("REDIS_HOST");
  });

  it("fails when INTERNAL_API_SECRET is too short", () => {
    setEnv({
      NODE_ENV: "production",
      MONGO_URI: "mongodb://localhost:27017/wallet",
      ...VALID_REDIS_ENV,
      INTERNAL_API_SECRET: "short",
      METRICS_ACCESS_TOKEN: "c".repeat(32),
    });

    expect(() => validateEnvironment("api")).toThrow();
    expect(getFatalIssuePaths()).toContain("INTERNAL_API_SECRET");
  });

  it("fails when NODE_ENV is entirely unset", () => {
    setEnv({
      MONGO_URI: "mongodb://localhost:27017/wallet",
      ...VALID_REDIS_ENV,
      INTERNAL_API_SECRET: "a".repeat(32),
      METRICS_ACCESS_TOKEN: "c".repeat(32),
      NODE_ENV: undefined,
    });

    expect(() => validateEnvironment("api")).toThrow();
    expect(getFatalIssuePaths()).toContain("NODE_ENV");
  });

  it("collects ALL problems in a single pass, not just the first one found", () => {
    setEnv({
      NODE_ENV: undefined,
      MONGO_URI: undefined,
      REDIS_URL: undefined,
      REDIS_HOST: undefined,
      METRICS_ACCESS_TOKEN: undefined,
      INTERNAL_API_SECRET: "short",
    });

    expect(() => validateEnvironment("api")).toThrow();
    const paths = getFatalIssuePaths();
    expect(paths).toContain("NODE_ENV");
    expect(paths).toContain("MONGO_URI");
    expect(paths).toContain("REDIS_URL");
    expect(paths).toContain("REDIS_HOST");
    expect(paths).toContain("METRICS_ACCESS_TOKEN");
    expect(paths).toContain("INTERNAL_API_SECRET");
    expect(paths.length).toBeGreaterThanOrEqual(6);
  });

  it("does not require any per-chain vars at all (those only apply to the worker schema)", () => {
    setEnv({
      NODE_ENV: "production",
      MONGO_URI: "mongodb://localhost:27017/wallet",
      ...VALID_REDIS_ENV,
      INTERNAL_API_SECRET: "a".repeat(32),
      METRICS_ACCESS_TOKEN: "c".repeat(32),
      // deliberately no ETH_RPC_URL, ETHEREUM_XPUB, etc.
    });

    expect(() => validateEnvironment("api")).not.toThrow();
  });
});

describe("validateEnvironment('worker') - core + worker-specific requirements", () => {
  let exitSpy: any;
  const BASE_VALID_WORKER_ENV = {
    NODE_ENV: "production",
    MONGO_URI: "mongodb://localhost:27017/wallet",
    ...VALID_REDIS_ENV,
    METRICS_ACCESS_TOKEN: "c".repeat(32),
    INTERNAL_API_SECRET: "a".repeat(32),
    EXCHANGE_WEBHOOK_URL: "https://exchange.example.com/webhooks/wallet",
    WEBHOOK_SECRET: "b".repeat(32),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit called");
    }) as any);
  });
  afterEach(() => {
    exitSpy.mockRestore();
    setEnv({});
  });

  it("passes with the minimal valid worker config and zero chains enabled", () => {
    setEnv(BASE_VALID_WORKER_ENV);
    expect(() => validateEnvironment("worker")).not.toThrow();
    expect(logger.fatal).not.toHaveBeenCalled();
  });

  it("fails when METRICS_ACCESS_TOKEN is missing", () => {
    setEnv({ ...BASE_VALID_WORKER_ENV, METRICS_ACCESS_TOKEN: undefined });
    expect(() => validateEnvironment("worker")).toThrow();
    expect(getFatalIssuePaths()).toContain("METRICS_ACCESS_TOKEN");
  });

  it("fails when EXCHANGE_WEBHOOK_URL is missing", () => {
    setEnv({ ...BASE_VALID_WORKER_ENV, EXCHANGE_WEBHOOK_URL: undefined });
    expect(() => validateEnvironment("worker")).toThrow();
    expect(getFatalIssuePaths()).toContain("EXCHANGE_WEBHOOK_URL");
  });

  it("fails when WEBHOOK_SECRET is too short", () => {
    setEnv({ ...BASE_VALID_WORKER_ENV, WEBHOOK_SECRET: "tiny" });
    expect(() => validateEnvironment("worker")).toThrow();
    expect(getFatalIssuePaths()).toContain("WEBHOOK_SECRET");
  });

  describe("per-chain conditional requirements", () => {
    it("requires ETHEREUM_XPUB when ETH_RPC_URL is set", () => {
      setEnv({
        ...BASE_VALID_WORKER_ENV,
        ETH_RPC_URL: "https://eth-rpc.example.com",
      });
      expect(() => validateEnvironment("worker")).toThrow();
      expect(getFatalIssuePaths()).toContain("ETHEREUM_XPUB");
    });

    it("passes when ETH_RPC_URL and ETHEREUM_XPUB are both set together", () => {
      setEnv({
        ...BASE_VALID_WORKER_ENV,
        ETH_RPC_URL: "https://eth-rpc.example.com",
        ETHEREUM_XPUB: "xpub6xyz",
      });
      expect(() => validateEnvironment("worker")).not.toThrow();
    });

    it("requires TRON_XPUB when TRON_RPC_URL is set, independently of ETH", () => {
      setEnv({
        ...BASE_VALID_WORKER_ENV,
        TRON_RPC_URL: "https://tron-rpc.example.com",
      });
      expect(() => validateEnvironment("worker")).toThrow();
      expect(getFatalIssuePaths()).toContain("TRON_XPUB");
    });

    it("requires VAULT_SERVICE_URL when SOLANA_RPC_URL is set (Solana has no xpub)", () => {
      setEnv({
        ...BASE_VALID_WORKER_ENV,
        SOLANA_RPC_URL: "https://solana-rpc.example.com",
      });
      expect(() => validateEnvironment("worker")).toThrow();
      expect(getFatalIssuePaths()).toContain("VAULT_SERVICE_URL");
    });

    it("requires TON_MASTER_ADDRESS when TON_RPC_URL is set", () => {
      setEnv({
        ...BASE_VALID_WORKER_ENV,
        TON_RPC_URL: "https://toncenter.example.com/api/v2",
      });
      expect(() => validateEnvironment("worker")).toThrow();
      expect(getFatalIssuePaths()).toContain("TON_MASTER_ADDRESS");
    });

    it("flags a TON_RPC_URL missing the documented /api/v2 path segment - the exact known trap from status.md", () => {
      setEnv({
        ...BASE_VALID_WORKER_ENV,
        TON_RPC_URL: "https://toncenter.example.com", // missing /api/v2
        TON_MASTER_ADDRESS: "EQabc123",
      });
      expect(() => validateEnvironment("worker")).toThrow();
      expect(getFatalIssuePaths()).toContain("TON_RPC_URL");
    });

    it("passes with a correctly-formed TON_RPC_URL including /api/v2", () => {
      setEnv({
        ...BASE_VALID_WORKER_ENV,
        TON_RPC_URL: "https://toncenter.example.com/api/v2",
        TON_MASTER_ADDRESS: "EQabc123",
      });
      expect(() => validateEnvironment("worker")).not.toThrow();
    });
  });

  describe("sweeper hot-wallet conditional requirements", () => {
    it("does not require any HOT_WALLET_ADDRESS_* vars when ENABLE_SWEEPERS is not 'true'", () => {
      setEnv({
        ...BASE_VALID_WORKER_ENV,
        ETH_RPC_URL: "https://eth-rpc.example.com",
        ETHEREUM_XPUB: "xpub6xyz",
        // ENABLE_SWEEPERS deliberately unset
      });
      expect(() => validateEnvironment("worker")).not.toThrow();
    });

    it("requires HOT_WALLET_ADDRESS_ETHEREUM when ENABLE_SWEEPERS=true and ETH_RPC_URL is set", () => {
      setEnv({
        ...BASE_VALID_WORKER_ENV,
        ETH_RPC_URL: "https://eth-rpc.example.com",
        ETHEREUM_XPUB: "xpub6xyz",
        ENABLE_SWEEPERS: "true",
      });
      expect(() => validateEnvironment("worker")).toThrow();
      expect(getFatalIssuePaths()).toContain("HOT_WALLET_ADDRESS_ETHEREUM");
    });

    it("does NOT require a hot wallet var for TON specifically, even with sweepers on (TON_MASTER_ADDRESS already serves that role)", () => {
      setEnv({
        ...BASE_VALID_WORKER_ENV,
        TON_RPC_URL: "https://toncenter.example.com/api/v2",
        TON_MASTER_ADDRESS: "EQabc123",
        ENABLE_SWEEPERS: "true",
      });
      expect(() => validateEnvironment("worker")).not.toThrow();
    });

    it("passes a fully-configured multi-chain, sweepers-enabled worker config", () => {
      setEnv({
        ...BASE_VALID_WORKER_ENV,
        ETH_RPC_URL: "https://eth-rpc.example.com",
        ETHEREUM_XPUB: "xpub6xyz",
        HOT_WALLET_ADDRESS_ETHEREUM: "0xhotwallet",
        TRON_RPC_URL: "https://tron-rpc.example.com",
        TRON_XPUB: "xpub6tron",
        HOT_WALLET_ADDRESS_TRON: "Thotwallet",
        SOLANA_RPC_URL: "https://solana-rpc.example.com",
        VAULT_SERVICE_URL: "https://vault.example.com",
        HOT_WALLET_ADDRESS_SOLANA: "SoLHotWallet",
        TON_RPC_URL: "https://toncenter.example.com/api/v2",
        TON_MASTER_ADDRESS: "EQabc123",
        ENABLE_SWEEPERS: "true",
        SWEEPER_MODE: "event",
      });
      expect(() => validateEnvironment("worker")).not.toThrow();
      expect(logger.fatal).not.toHaveBeenCalled();
    });
  });

  it("rejects an invalid SWEEPER_MODE value", () => {
    setEnv({ ...BASE_VALID_WORKER_ENV, SWEEPER_MODE: "sometimes" });
    expect(() => validateEnvironment("worker")).toThrow();
  });
});
