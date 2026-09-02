import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/models/Wallet.js", () => ({
  Wallet: { findOne: vi.fn() },
}));
vi.mock("../../src/models/Transaction.js", () => ({
  Transaction: { create: vi.fn(), find: vi.fn() },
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
  depositsDetectedTotal: { inc: vi.fn() },
  webhookDeliveryTotal: { inc: vi.fn() },
}));
vi.mock("../../src/services/notificationService.js", () => ({
  NotificationService: { notifyStatusChange: vi.fn() },
}));

import { DepositService } from "../../src/services/depositService.js";
import { Wallet } from "../../src/models/Wallet.js";
import { Transaction } from "../../src/models/Transaction.js";
import { NotificationService } from "../../src/services/notificationService.js";

describe("DepositService.processDeposit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does nothing when no wallet matches the address/blockchain", async () => {
    (Wallet.findOne as any).mockResolvedValueOnce(null);

    await DepositService.processDeposit(
      "ETHEREUM",
      "0xabc",
      "0xhash1",
      "1.5",
      "ETH",
      0,
      100,
    );

    expect(Transaction.create).not.toHaveBeenCalled();
  });

  it("lowercases the address for EVM chains before querying and persisting", async () => {
    (Wallet.findOne as any).mockResolvedValueOnce({ userId: "user1" });
    (Transaction.create as any).mockResolvedValueOnce({
      txHash: "0xHASH",
      status: "detected",
    });

    await DepositService.processDeposit(
      "ETHEREUM",
      "0xABCDEF",
      "0xHASH",
      "1.5",
      "ETH",
      0,
      100,
    );

    expect(Wallet.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ address: "0xabcdef" }),
    );
    expect(Transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({ address: "0xabcdef" }),
    );
  });

  it("does NOT lowercase the address for non-EVM chains (e.g. TRON, case-sensitive Base58)", async () => {
    (Wallet.findOne as any).mockResolvedValueOnce({ userId: "user1" });
    (Transaction.create as any).mockResolvedValueOnce({
      txHash: "abc",
      status: "detected",
    });

    const tronAddress = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
    await DepositService.processDeposit(
      "TRON",
      tronAddress,
      "abc",
      "10",
      "TRX",
      0,
      100,
    );

    expect(Wallet.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ address: tronAddress }),
    );
  });

  it("includes memo in the wallet lookup filter when provided (TON attribution)", async () => {
    (Wallet.findOne as any).mockResolvedValueOnce({ userId: "user1" });
    (Transaction.create as any).mockResolvedValueOnce({
      txHash: "t1",
      status: "detected",
    });

    await DepositService.processDeposit(
      "TON",
      "EQMasterAddress",
      "t1",
      "5",
      "TON",
      0,
      undefined,
      "482013",
    );

    expect(Wallet.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ address: "EQMasterAddress", memo: "482013" }),
    );
  });
  it("on success: persists the full transaction shape and notifies the exchange", async () => {
    (Wallet.findOne as any).mockResolvedValueOnce({ userId: "user1" });
    const created = { txHash: "0xHASH", status: "detected" };
    (Transaction.create as any).mockResolvedValueOnce(created);

    await DepositService.processDeposit(
      "ETHEREUM",
      "0xABC",
      "0xHASH",
      "1.5",
      "ETH",
      2,
      100,
      undefined,
    );

    expect(Transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        txHash: "0xHASH",
        address: "0xabc",
        blockchain: "ETHEREUM",
        amount: "1.5",
        userId: "user1",
        status: "detected",
        asset: "ETH",
        logIndex: 2,
        blockNumber: 100,
      }),
    );
    expect(NotificationService.notifyStatusChange).toHaveBeenCalledWith(
      created,
    );
    expect(NotificationService.notifyStatusChange).toHaveBeenCalledTimes(1);
  });
  it("omits blockNumber from the persisted record when undefined (Solana/TON have no block-height concept)", async () => {
    (Wallet.findOne as any).mockResolvedValueOnce({ userId: "user1" });
    (Transaction.create as any).mockResolvedValueOnce({
      txHash: "sig1",
      status: "detected",
    });

    await DepositService.processDeposit(
      "SOLANA",
      "SomeSolanaAddress",
      "sig1",
      "0.5",
      "SOL",
      0,
      undefined,
    );

    const persistedDoc = (Transaction.create as any).mock.calls[0][0];
    expect("blockNumber" in persistedDoc).toBe(false);
  });

  it("swallows a duplicate-key (11000) error silently - expected idempotency path", async () => {
    (Wallet.findOne as any).mockResolvedValueOnce({ userId: "user1" });
    (Transaction.create as any).mockRejectedValueOnce({
      code: 11000,
      keyPattern: { txHash: 1 },
    });

    await expect(
      DepositService.processDeposit(
        "ETHEREUM",
        "0xabc",
        "0xhash",
        "1",
        "ETH",
        0,
        1,
      ),
    ).resolves.toBeUndefined();
  });

  it("re-throws any error that is NOT a duplicate-key error, rather than swallowing it", async () => {
    (Wallet.findOne as any).mockResolvedValueOnce({ userId: "user1" });
    (Transaction.create as any).mockRejectedValueOnce(
      new Error("connection reset"),
    );

    await expect(
      DepositService.processDeposit(
        "ETHEREUM",
        "0xabc",
        "0xhash",
        "1",
        "ETH",
        0,
        1,
      ),
    ).rejects.toThrow("connection reset");
  });
});
