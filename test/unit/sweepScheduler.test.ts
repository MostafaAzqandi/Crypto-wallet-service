import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/models/Wallet.js", () => ({ Wallet: { findOne: vi.fn() } }));
vi.mock("../../src/models/SolanaPool.js", () => ({
  SolanaPool: { find: vi.fn() },
}));
vi.mock("../../src/models/Transaction.js", () => ({
  Transaction: { find: vi.fn(), updateMany: vi.fn() },
}));
vi.mock("../../src/models/AssetConfig.js", () => ({
  AssetConfig: { findOne: vi.fn() },
}));
vi.mock("../../src/services/sweepDispatcher.js", () => ({
  SweepDispatcher: { sweep: vi.fn() },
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
  confirmedNotSweptGauge: { set: vi.fn() },
  seedingGasStuckGauge: { set: vi.fn() },
}));

import { SweepScheduler } from "../../src/services/sweepScheduler.js";
import { Wallet } from "../../src/models/Wallet.js";
import { SolanaPool } from "../../src/models/SolanaPool.js";
import { Transaction } from "../../src/models/Transaction.js";
import { AssetConfig } from "../../src/models/AssetConfig.js";
import { SweepDispatcher } from "../../src/services/sweepDispatcher.js";
import { AlertService } from "../../src/services/alertService.js";
import {
  confirmedNotSweptGauge,
  seedingGasStuckGauge,
} from "../../src/config/metrics.js";

function mockTransactionFind(resolved: unknown[]) {
  const limit = vi.fn().mockResolvedValue(resolved);
  const sort = vi.fn().mockReturnValue({ limit });
  (Transaction.find as any).mockReturnValue({ sort, limit });
}
function mockSolanaPoolFind(resolved: unknown[]) {
  const limit = vi.fn().mockResolvedValue(resolved);
  (SolanaPool.find as any).mockReturnValue({ limit });
}

function makeTx(overrides: Record<string, unknown> = {}) {
  return {
    blockchain: "ETHEREUM",
    address: "0xabc",
    asset: "ETH",
    amount: "1.0",
    status: "confirmed",
    ...overrides,
  };
}

describe("SweepScheduler - runSweepPass grouping and thresholds", () => {
  const scheduler = new SweepScheduler(999999); // long interval - never actually fires the loop in tests

  beforeEach(() => vi.resetAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("does nothing when there are no confirmed or stuck-seeding-gas transactions", async () => {
    mockTransactionFind([]);

    await (scheduler as any).runSweepPass();

    expect(SweepDispatcher.sweep).not.toHaveBeenCalled();
  });

  it("groups multiple confirmed transactions for the same wallet+asset and sweeps once with the accumulated total gated against minSweepThreshold", async () => {
    const txs = [makeTx({ amount: "0.3" }), makeTx({ amount: "0.4" })]; // 0.7 total
    mockTransactionFind(txs);
    (AssetConfig.findOne as any).mockResolvedValueOnce({
      minSweepThreshold: "0.5",
    });
    (Wallet.findOne as any).mockResolvedValueOnce({
      _id: "w1",
      blockchain: "ETHEREUM",
      address: "0xabc",
    });

    await (scheduler as any).runSweepPass();

    expect(SweepDispatcher.sweep).toHaveBeenCalledTimes(1);
    expect(SweepDispatcher.sweep).toHaveBeenCalledWith(
      expect.objectContaining({ blockchain: "ETHEREUM", asset: "ETH" }),
    );
  });

  it("sweeps each distinct wallet+asset group independently in the same pass", async () => {
    const txs = [
      makeTx({ address: "0xa", amount: "1.0" }), // above threshold
      makeTx({ address: "0xb", amount: "0.1" }), // below threshold
    ];
    mockTransactionFind(txs);
    (AssetConfig.findOne as any).mockResolvedValue({
      minSweepThreshold: "0.5",
    });
    (Wallet.findOne as any).mockResolvedValueOnce({
      _id: "wa",
      blockchain: "ETHEREUM",
      address: "0xa",
    });

    await (scheduler as any).runSweepPass();

    expect(SweepDispatcher.sweep).toHaveBeenCalledTimes(1);
    expect(SweepDispatcher.sweep).toHaveBeenCalledWith(
      expect.objectContaining({
        wallet: expect.objectContaining({ address: "0xa" }),
      }),
    );
  });

  it("does NOT sweep when the accumulated total is still below minSweepThreshold", async () => {
    const txs = [makeTx({ amount: "0.1" }), makeTx({ amount: "0.1" })]; // 0.2 total
    mockTransactionFind(txs);
    (AssetConfig.findOne as any).mockResolvedValueOnce({
      minSweepThreshold: "0.5",
    });

    await (scheduler as any).runSweepPass();

    expect(SweepDispatcher.sweep).not.toHaveBeenCalled();
  });

  it("skips a group if no matching Wallet document is found", async () => {
    mockTransactionFind([makeTx({ amount: "10" })]);
    (AssetConfig.findOne as any).mockResolvedValueOnce({
      minSweepThreshold: "0.5",
    });
    (Wallet.findOne as any).mockResolvedValueOnce(null);

    await (scheduler as any).runSweepPass();

    expect(SweepDispatcher.sweep).not.toHaveBeenCalled();
  });

  it("sets the confirmed-not-swept and seeding-gas-stuck gauges correctly", async () => {
    const stuckTx = makeTx({
      status: "seeding_gas",
      updatedAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    const confirmedTx = makeTx({ address: "0xdef" });
    mockTransactionFind([stuckTx, confirmedTx]);
    (AssetConfig.findOne as any).mockResolvedValue({
      minSweepThreshold: "999999",
    }); // isolate from sweep/wallet calls
    vi.spyOn(AlertService, "fire").mockResolvedValue();

    await (scheduler as any).runSweepPass();

    expect(seedingGasStuckGauge.set).toHaveBeenCalledWith(1);
    expect(confirmedNotSweptGauge.set).toHaveBeenCalledWith(1); // 2 total - 1 stuck
  });

  it("fires the sweep_backlog alert once the confirmed count exceeds SWEEP_BACKLOG_ALERT_THRESHOLD", async () => {
    process.env.SWEEP_BACKLOG_ALERT_THRESHOLD = "1";
    const txs = [makeTx({ address: "0xa" }), makeTx({ address: "0xb" })]; // 2 distinct wallets, 2 confirmed
    mockTransactionFind(txs);
    // .mockResolvedValue (not Once) is deliberate here - the loop below
    // calls AssetConfig.findOne once per distinct group (2 groups in this
    // test), and both need the same huge threshold to isolate the alert
    // assertion from ever reaching SweepDispatcher.sweep.
    (AssetConfig.findOne as any).mockResolvedValue({
      minSweepThreshold: "999999",
    });
    const fireSpy = vi.spyOn(AlertService, "fire").mockResolvedValueOnce();

    await (scheduler as any).runSweepPass();

    expect(fireSpy).toHaveBeenCalledWith(
      "sweep_backlog",
      expect.stringContaining("2 confirmed deposits"),
      expect.objectContaining({ confirmedBacklog: 2, threshold: 1 }),
    );

    delete process.env.SWEEP_BACKLOG_ALERT_THRESHOLD;
  });

  it("fires the seeding_gas_stuck alert for stuck seeding_gas records and retries them alongside confirmed ones", async () => {
    const stuckTx = makeTx({
      status: "seeding_gas",
      updatedAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    mockTransactionFind([stuckTx]);
    (AssetConfig.findOne as any).mockResolvedValueOnce({
      minSweepThreshold: "0.5",
    });
    (Wallet.findOne as any).mockResolvedValueOnce({
      _id: "w1",
      blockchain: "ETHEREUM",
      address: "0xabc",
    });
    const fireSpy = vi.spyOn(AlertService, "fire").mockResolvedValueOnce();

    await (scheduler as any).runSweepPass();

    expect(fireSpy).toHaveBeenCalledWith(
      "seeding_gas_stuck",
      expect.stringContaining("1 deposit(s) stuck"),
      expect.objectContaining({ stuckCount: 1 }),
    );
    expect(SweepDispatcher.sweep).toHaveBeenCalledWith(
      expect.objectContaining({
        blockchain: "ETHEREUM",
        asset: "ETH",
        wallet: expect.objectContaining({ address: "0xabc" }),
      }),
    );
  });

  it("reverts stuck seeding_gas deposits back to confirmed before dispatching", async () => {
    const stuckTx = makeTx({
      _id: "stuck1",
      status: "seeding_gas",
      updatedAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    const confirmedTx = makeTx({
      _id: "conf1",
      address: "0xdef",
      status: "confirmed",
    });
    mockTransactionFind([stuckTx, confirmedTx]);
    (AssetConfig.findOne as any).mockResolvedValue({
      minSweepThreshold: "0.5",
    });
    (Wallet.findOne as any).mockResolvedValueOnce({
      _id: "w1",
      blockchain: "ETHEREUM",
      address: "0xabc",
    });
    (Wallet.findOne as any).mockResolvedValueOnce({
      _id: "w2",
      blockchain: "ETHEREUM",
      address: "0xdef",
    });
    vi.spyOn(AlertService, "fire").mockResolvedValue();

    await (scheduler as any).runSweepPass();

    // The stuck tx should have been reverted to confirmed before sweep
    expect(Transaction.updateMany).toHaveBeenCalledWith(
      { _id: { $in: ["stuck1"] } },
      { $set: { status: "confirmed" } },
    );
  });
});

describe("SweepScheduler - reclaimOrphanedSolanaPoolRows", () => {
  const scheduler = new SweepScheduler(999999);

  beforeEach(() => vi.resetAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("resets an allocated pool row with no matching Wallet back to unallocated", async () => {
    const row = {
      address: "SolAddr1",
      isAllocated: true,
      assignedToUser: "user1",
      allocatedAt: new Date(Date.now() - 120_000), // allocated 2 min ago — past grace period
      save: vi.fn().mockResolvedValue(undefined),
    };
    mockSolanaPoolFind([row]);
    (Wallet.findOne as any).mockResolvedValueOnce(null); // no matching Wallet - orphaned

    await (scheduler as any).reclaimOrphanedSolanaPoolRows();

    expect(row.isAllocated).toBe(false);
    expect(row.assignedToUser).toBeNull();
    expect(row.allocatedAt).toBeNull();
    expect(row.save).toHaveBeenCalledTimes(1);
  });

  it("skips a recently-allocated row (< 60s) even without a matching Wallet, to avoid the TOCTOU race with allocateSolanaFromPool", async () => {
    const row = {
      address: "SolAddr-new",
      isAllocated: true,
      assignedToUser: "user-new",
      allocatedAt: new Date(Date.now() - 5_000), // allocated 5s ago — within grace period
      save: vi.fn().mockResolvedValue(undefined),
    };
    mockSolanaPoolFind([row]);

    await (scheduler as any).reclaimOrphanedSolanaPoolRows();

    expect(row.isAllocated).toBe(true);
    expect(row.save).not.toHaveBeenCalled();
    expect(Wallet.findOne).not.toHaveBeenCalled();
  });

  it("leaves an allocated pool row alone when a matching Wallet exists", async () => {
    const row = {
      address: "SolAddr2",
      isAllocated: true,
      assignedToUser: "user2",
      allocatedAt: new Date(Date.now() - 120_000), // past grace period, but Wallet exists
      save: vi.fn().mockResolvedValue(undefined),
    };
    mockSolanaPoolFind([row]);
    (Wallet.findOne as any).mockResolvedValueOnce({ address: "SolAddr2" }); // matching Wallet found

    await (scheduler as any).reclaimOrphanedSolanaPoolRows();

    expect(row.isAllocated).toBe(true);
    expect(row.save).not.toHaveBeenCalled();
  });

  it("does nothing when there are no allocated rows at all", async () => {
    mockSolanaPoolFind([]);

    await expect(
      (scheduler as any).reclaimOrphanedSolanaPoolRows(),
    ).resolves.toBeUndefined();
    expect(Wallet.findOne).not.toHaveBeenCalled();
  });
});
