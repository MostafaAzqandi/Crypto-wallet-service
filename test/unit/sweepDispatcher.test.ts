import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/services/sweeperEngine.js", () => ({
  SweeperEngine: {
    sweepEthereumDeposit: vi.fn(),
    sweepBscDeposit: vi.fn(),
    sweepTronDeposit: vi.fn(),
    sweepErc20Deposit: vi.fn(),
    sweepTrc20Deposit: vi.fn(),
    sweepBitcoinDeposit: vi.fn(),
    sweepSolanaDeposit: vi.fn(),
    sweepTonDeposit: vi.fn(),
  },
}));
vi.mock("../../src/models/AssetConfig.js", () => ({
  AssetConfig: { findOne: vi.fn() },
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
  sweepAttemptsTotal: { inc: vi.fn() },
}));

import type { Blockchain } from "../../src/types/index.js";
import { SweepDispatcher } from "../../src/services/sweepDispatcher.js";
import { SweeperEngine } from "../../src/services/sweeperEngine.js";
import { AssetConfig } from "../../src/models/AssetConfig.js";
import { sweepAttemptsTotal } from "../../src/config/metrics.js";

function makeWallet(blockchain: Blockchain) {
  return { _id: "wallet123", blockchain };
}

describe("SweepDispatcher.sweep - kill switch", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    delete process.env.ENABLE_SWEEPERS;
  });

  it("does nothing and records a 'skipped' metric when ENABLE_SWEEPERS is not 'true'", async () => {
    delete process.env.ENABLE_SWEEPERS;
    await SweepDispatcher.sweep({
      wallet: makeWallet("ETHEREUM"),
      blockchain: "ETHEREUM",
      asset: "ETH",
    });

    expect(SweeperEngine.sweepEthereumDeposit).not.toHaveBeenCalled();
    expect(sweepAttemptsTotal.inc).toHaveBeenCalledWith({
      blockchain: "ETHEREUM",
      result: "skipped",
    });
  });

  it("also skips when ENABLE_SWEEPERS is any value other than the literal string 'true'", async () => {
    process.env.ENABLE_SWEEPERS = "1"; // truthy-looking but not the exact match required
    await SweepDispatcher.sweep({
      wallet: makeWallet("ETHEREUM"),
      blockchain: "ETHEREUM",
      asset: "ETH",
    });

    expect(SweeperEngine.sweepEthereumDeposit).not.toHaveBeenCalled();
  });
});

describe("SweepDispatcher.sweep - minSweepThreshold gate (event mode only, amount provided)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ENABLE_SWEEPERS = "true";
  });
  afterEach(() => {
    delete process.env.ENABLE_SWEEPERS;
  });

  it("skips the sweep when amount is below the configured minSweepThreshold", async () => {
    (AssetConfig.findOne as any).mockResolvedValueOnce({
      minSweepThreshold: "0.01",
    });

    await SweepDispatcher.sweep({
      wallet: makeWallet("ETHEREUM"),
      blockchain: "ETHEREUM",
      asset: "ETH",
      amount: 0.001,
    });

    expect(SweeperEngine.sweepEthereumDeposit).not.toHaveBeenCalled();
    expect(sweepAttemptsTotal.inc).toHaveBeenCalledWith({
      blockchain: "ETHEREUM",
      result: "skipped",
    });
  });

  it("proceeds with the sweep (no threshold gate applied) when no AssetConfig exists for the asset", async () => {
    (AssetConfig.findOne as any).mockResolvedValueOnce(null);
    (SweeperEngine.sweepEthereumDeposit as any).mockResolvedValueOnce(
      undefined,
    );

    await SweepDispatcher.sweep({
      wallet: makeWallet("ETHEREUM"),
      blockchain: "ETHEREUM",
      asset: "ETH",
      amount: 0.0000001,
    });

    expect(SweeperEngine.sweepEthereumDeposit).toHaveBeenCalledWith(
      "wallet123",
    );
  });

  it("proceeds when amount meets or exceeds the threshold", async () => {
    (AssetConfig.findOne as any).mockResolvedValueOnce({
      minSweepThreshold: "0.01",
    });
    (SweeperEngine.sweepEthereumDeposit as any).mockResolvedValueOnce(
      undefined,
    );

    await SweepDispatcher.sweep({
      wallet: makeWallet("ETHEREUM"),
      blockchain: "ETHEREUM",
      asset: "ETH",
      amount: 0.5,
    });

    expect(SweeperEngine.sweepEthereumDeposit).toHaveBeenCalledWith(
      "wallet123",
    );
  });

  it("proceeds when amount exactly equals the threshold (strict less-than, not less-or-equal)", async () => {
    (AssetConfig.findOne as any).mockResolvedValueOnce({
      minSweepThreshold: "0.01",
    });
    (SweeperEngine.sweepEthereumDeposit as any).mockResolvedValueOnce(
      undefined,
    );

    await SweepDispatcher.sweep({
      wallet: makeWallet("ETHEREUM"),
      blockchain: "ETHEREUM",
      asset: "ETH",
      amount: 0.01,
    });

    expect(SweeperEngine.sweepEthereumDeposit).toHaveBeenCalledWith(
      "wallet123",
    );
  });

  it("does not apply the threshold gate at all when amount is undefined (scheduled mode)", async () => {
    (SweeperEngine.sweepEthereumDeposit as any).mockResolvedValueOnce(
      undefined,
    );

    await SweepDispatcher.sweep({
      wallet: makeWallet("ETHEREUM"),
      blockchain: "ETHEREUM",
      asset: "ETH",
    }); // no `amount`

    expect(AssetConfig.findOne).not.toHaveBeenCalled();
    expect(SweeperEngine.sweepEthereumDeposit).toHaveBeenCalledWith(
      "wallet123",
    );
  });
});

describe("SweepDispatcher.sweep - chain/asset routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ENABLE_SWEEPERS = "true";
  });
  afterEach(() => {
    delete process.env.ENABLE_SWEEPERS;
  });

  it("routes ETHEREUM native (ETH) to sweepEthereumDeposit", async () => {
    await SweepDispatcher.sweep({
      wallet: makeWallet("ETHEREUM"),
      blockchain: "ETHEREUM",
      asset: "ETH",
    });
    expect(SweeperEngine.sweepEthereumDeposit).toHaveBeenCalledWith(
      "wallet123",
    );
  });

  it("routes ETHEREUM token (USDT) to sweepErc20Deposit with the right chain arg", async () => {
    await SweepDispatcher.sweep({
      wallet: makeWallet("ETHEREUM"),
      blockchain: "ETHEREUM",
      asset: "USDT",
    });
    expect(SweeperEngine.sweepErc20Deposit).toHaveBeenCalledWith(
      "wallet123",
      "ETHEREUM",
      "USDT",
    );
  });

  it("routes BSC native (BNB) to sweepBscDeposit", async () => {
    await SweepDispatcher.sweep({
      wallet: makeWallet("BSC"),
      blockchain: "BSC",
      asset: "BNB",
    });
    expect(SweeperEngine.sweepBscDeposit).toHaveBeenCalledWith("wallet123");
  });

  it("routes BSC token (USDT) to sweepErc20Deposit with BSC as the chain arg", async () => {
    await SweepDispatcher.sweep({
      wallet: makeWallet("BSC"),
      blockchain: "BSC",
      asset: "USDT",
    });
    expect(SweeperEngine.sweepErc20Deposit).toHaveBeenCalledWith(
      "wallet123",
      "BSC",
      "USDT",
    );
  });

  it("routes TRON native (TRX) to sweepTronDeposit", async () => {
    await SweepDispatcher.sweep({
      wallet: makeWallet("TRON"),
      blockchain: "TRON",
      asset: "TRX",
    });
    expect(SweeperEngine.sweepTronDeposit).toHaveBeenCalledWith("wallet123");
  });

  it("routes TRON token (USDT) to sweepTrc20Deposit", async () => {
    await SweepDispatcher.sweep({
      wallet: makeWallet("TRON"),
      blockchain: "TRON",
      asset: "USDT",
    });
    expect(SweeperEngine.sweepTrc20Deposit).toHaveBeenCalledWith(
      "wallet123",
      "USDT",
    );
  });

  it("routes BITCOIN to sweepBitcoinDeposit regardless of asset symbol", async () => {
    await SweepDispatcher.sweep({
      wallet: makeWallet("BITCOIN"),
      blockchain: "BITCOIN",
      asset: "BTC",
    });
    expect(SweeperEngine.sweepBitcoinDeposit).toHaveBeenCalledWith("wallet123");
  });

  it("routes SOLANA to sweepSolanaDeposit regardless of asset symbol", async () => {
    await SweepDispatcher.sweep({
      wallet: makeWallet("SOLANA"),
      blockchain: "SOLANA",
      asset: "SOL",
    });
    expect(SweeperEngine.sweepSolanaDeposit).toHaveBeenCalledWith("wallet123");
  });

  it("routes TON to sweepTonDeposit regardless of asset symbol", async () => {
    await SweepDispatcher.sweep({
      wallet: makeWallet("TON"),
      blockchain: "TON",
      asset: "TON",
    });
    expect(SweeperEngine.sweepTonDeposit).toHaveBeenCalledWith("wallet123");
  });
});

describe("SweepDispatcher.sweep - error handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ENABLE_SWEEPERS = "true";
  });
  afterEach(() => {
    delete process.env.ENABLE_SWEEPERS;
  });

  it("catches an error thrown by the underlying sweep method, records a 'failure' metric, and does not re-throw", async () => {
    (SweeperEngine.sweepEthereumDeposit as any).mockRejectedValueOnce(
      new Error("vault unreachable"),
    );

    await expect(
      SweepDispatcher.sweep({
        wallet: makeWallet("ETHEREUM"),
        blockchain: "ETHEREUM",
        asset: "ETH",
      }),
    ).resolves.toBeUndefined();

    expect(sweepAttemptsTotal.inc).toHaveBeenCalledWith({
      blockchain: "ETHEREUM",
      result: "failure",
    });
  });

  it("records a 'success' metric when the underlying sweep method resolves cleanly", async () => {
    (SweeperEngine.sweepTonDeposit as any).mockResolvedValueOnce(undefined);

    await SweepDispatcher.sweep({
      wallet: makeWallet("TON"),
      blockchain: "TON",
      asset: "TON",
    });

    expect(sweepAttemptsTotal.inc).toHaveBeenCalledWith({
      blockchain: "TON",
      result: "success",
    });
  });
});
