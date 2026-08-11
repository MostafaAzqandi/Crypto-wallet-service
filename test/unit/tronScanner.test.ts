import { describe, it, expect, vi, beforeEach } from "vitest";

// In-memory fakes for redis and the two Mongoose models this scanner
// touches - registered before any imports so Vitest's hoisting applies
// them before tronScanner.ts (or its dependencies) ever load.
const redisSets = new Map<string, Set<string>>();
vi.mock("../../src/config/redis.js", () => ({
  redisClient: {
    sAdd: vi.fn(async (key: string, value: string) => {
      if (!redisSets.has(key)) redisSets.set(key, new Set());
      redisSets.get(key)!.add(value);
    }),
    sIsMember: vi.fn(
      async (key: string, value: string) =>
        redisSets.get(key)?.has(value) ?? false,
    ),
    get: vi.fn(async () => null),
    set: vi.fn(async () => {}),
  },
}));
vi.mock("../../src/models/AssetConfig.js", () => ({
  AssetConfig: { findOne: vi.fn(), find: vi.fn().mockResolvedValue([]) },
}));
vi.mock("../../src/config/logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
  },
}));
vi.mock("../../src/config/metrics.js", () => ({
  scannerLagBlocks: { set: vi.fn() },
  scannerStatus: { set: vi.fn() },
}));
vi.mock("../../src/services/depositService.js", () => ({
  DepositService: { processDeposit: vi.fn() },
}));

import { TronScanner } from "../../src/services/scanners/tronScanner.js";
import { AssetConfig } from "../../src/models/AssetConfig.js";
import { DepositService } from "../../src/services/depositService.js";

function makeTransferTx(
  overrides: {
    contractRet?: string;
    toAddress?: string;
    ownerAddress?: string;
    amount?: number;
  } = {},
) {
  return {
    txID: "abc123",
    ret: overrides.contractRet
      ? [{ contractRet: overrides.contractRet }]
      : [{ contractRet: "SUCCESS" }],
    raw_data: {
      contract: [
        {
          type: "TransferContract",
          parameter: {
            value: {
              owner_address: overrides.ownerAddress ?? "41" + "11".repeat(20),
              to_address: overrides.toAddress ?? "41" + "22".repeat(20),
              amount: overrides.amount ?? 1_000_000,
            },
          },
        },
      ],
    },
  };
}

function makeTriggerSmartContractTx(
  overrides: {
    contractRet?: string;
    targetAddress?: string; // hex, no "41" prefix - matches how the scanner slices it out of calldata
    contractAddress?: string;
    rawAmountHex?: string;
  } = {},
) {
  const targetHex = overrides.targetAddress ?? "22".repeat(20);
  const amountHex = (
    overrides.rawAmountHex ?? (5_000_000).toString(16)
  ).padStart(64, "0");
  return {
    txID: "trc20abc",
    ret: [{ contractRet: overrides.contractRet ?? "SUCCESS" }],
    raw_data: {
      contract: [
        {
          type: "TriggerSmartContract",
          parameter: {
            value: {
              contract_address:
                overrides.contractAddress ?? "41" + "33".repeat(20),
              // a9059cbb = transfer(address,uint256) selector; 24 hex chars of
              // padding, then the 20-byte target address, then the amount word
              data: "a9059cbb" + "0".repeat(24) + targetHex + amountHex,
            },
          },
        },
      ],
    },
  };
}

describe("TronScanner - execution-result gate (audit bug #12)", () => {
  const scanner = new TronScanner("http://fake-rpc");

  beforeEach(() => {
    vi.clearAllMocks();
    redisSets.clear();
  });

  describe("TransferContract (native TRX)", () => {
    it("skips ingestion for a transaction that reverted (contractRet !== SUCCESS)", async () => {
      const tx = makeTransferTx({ contractRet: "REVERT" });

      await (scanner as any).processTronTransaction(tx, 0, 100);

      expect(DepositService.processDeposit).not.toHaveBeenCalled();
    });

    it("skips ingestion for an OUT_OF_ENERGY transaction", async () => {
      const tx = makeTransferTx({ contractRet: "OUT_OF_ENERGY" });

      await (scanner as any).processTronTransaction(tx, 0, 100);

      expect(DepositService.processDeposit).not.toHaveBeenCalled();
    });

    it("still processes a transaction whose execution actually succeeded", async () => {
      const tx = makeTransferTx({ contractRet: "SUCCESS", amount: 5_000_000 });
      const toAddressHex = (tx as any).raw_data.contract[0].parameter.value
        .to_address;
      const toAddressBase58 = (scanner as any).convertHexToBase58(toAddressHex);

      const redisModule = await import("../../src/config/redis.js");
      await redisModule.redisClient.sAdd(
        "scanner:addresses:tron",
        toAddressBase58,
      );

      (AssetConfig.findOne as any).mockResolvedValueOnce({
        symbol: "TRX",
        decimals: 6,
      });

      await (scanner as any).processTronTransaction(tx, 0, 100);

      expect(DepositService.processDeposit).toHaveBeenCalledTimes(1);
      expect(DepositService.processDeposit).toHaveBeenCalledWith(
        "TRON",
        toAddressBase58,
        "abc123",
        "5",
        "TRX",
        0,
        100,
      );
    });

    it("treats a transaction with no `ret` field at all as unverified and skips it", async () => {
      const tx = makeTransferTx();
      delete (tx as any).ret;

      await (scanner as any).processTronTransaction(tx, 0, 100);

      expect(DepositService.processDeposit).not.toHaveBeenCalled();
    });
  });

  describe("TriggerSmartContract (TRC20) - the primary bug #12 scenario", () => {
    it("skips a reverted TRC20 transfer", async () => {
      const tx = makeTriggerSmartContractTx({ contractRet: "REVERT" });

      await (scanner as any).processTronTransaction(tx, 0, 100);

      expect(DepositService.processDeposit).not.toHaveBeenCalled();
    });

    it("skips an OUT_OF_ENERGY TRC20 transfer", async () => {
      const tx = makeTriggerSmartContractTx({ contractRet: "OUT_OF_ENERGY" });

      await (scanner as any).processTronTransaction(tx, 0, 100);

      expect(DepositService.processDeposit).not.toHaveBeenCalled();
    });

    it("still processes a TRC20 transfer whose execution succeeded", async () => {
      const tx = makeTriggerSmartContractTx({ contractRet: "SUCCESS" });
      const contractAddressHex = (tx as any).raw_data.contract[0].parameter
        .value.contract_address;
      const contractAddressBase58 = (scanner as any).convertHexToBase58(
        contractAddressHex,
      );
      const dataHex = (tx as any).raw_data.contract[0].parameter.value.data;
      const targetAddressHex = "41" + dataHex.slice(32, 72);
      const targetAddressBase58 = (scanner as any).convertHexToBase58(
        targetAddressHex,
      );

      const redisModule = await import("../../src/config/redis.js");
      await redisModule.redisClient.sAdd(
        "scanner:addresses:tron",
        targetAddressBase58,
      );
      (scanner as any).supportedTokens.set(contractAddressBase58, {
        symbol: "USDT",
        decimals: 6,
      }); // fixed key

      await (scanner as any).processTronTransaction(tx, 0, 100);

      expect(DepositService.processDeposit).toHaveBeenCalledTimes(1);
      expect(DepositService.processDeposit).toHaveBeenCalledWith(
        "TRON",
        targetAddressBase58,
        "trc20abc",
        "5",
        "USDT",
        0,
        100,
      );
    });

    it("skips a TRC20 transfer for a contract not in supportedTokens, even on success", async () => {
      const tx = makeTriggerSmartContractTx({ contractRet: "SUCCESS" });
      // supportedTokens deliberately left empty - unconfigured token contract

      await (scanner as any).processTronTransaction(tx, 0, 100);

      expect(DepositService.processDeposit).not.toHaveBeenCalled();
    });
  });
});
