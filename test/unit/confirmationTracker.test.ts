import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Bare-specifier mocks for the three chain SDKs ConfirmationTracker imports
// at the top level. Only ethers and Bitcoin's plain-fetch path are actually
// exercised by the tests below; @solana/web3.js and tronweb just need to
// resolve so the module loads at all - neither package is installed here.
// vi.mock() factories are hoisted above everything else in the file, so any
// variable they reference must be declared via vi.hoisted() - a plain const
// here would throw "Cannot access before initialization".
const { mockJsonRpcProvider } = vi.hoisted(() => ({
  mockJsonRpcProvider: vi.fn(),
}));
vi.mock("ethers", () => ({
  ethers: {
    JsonRpcProvider: mockJsonRpcProvider,
  },
}));
vi.mock("@solana/web3.js", () => ({
  Connection: class {},
}));
vi.mock("tronweb", () => ({
  TronWeb: class {},
}));

vi.mock("../../src/models/Wallet.js", () => ({ Wallet: { findOne: vi.fn() } }));
vi.mock("../../src/models/Transaction.js", () => ({
  Transaction: { find: vi.fn() },
}));
vi.mock("../../src/services/notificationService.js", () => ({
  NotificationService: {
    notifyStatusChange: vi.fn(),
    retryMissedNotifications: vi.fn(),
  },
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

import { ConfirmationTracker } from "../../src/services/confirmationTracker.js";
import { Wallet } from "../../src/models/Wallet.js";
import { NotificationService } from "../../src/services/notificationService.js";
import { SweepDispatcher } from "../../src/services/sweepDispatcher.js";

function makeTx(overrides: Record<string, unknown> = {}) {
  return {
    txHash: "0xhash",
    blockchain: "ETHEREUM",
    address: "0xabc",
    asset: "ETH",
    amount: "1.0",
    status: "detected",
    blockNumber: 100,
    save: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe("ConfirmationTracker.checkEvmConfirmations", () => {
  const tracker = new ConfirmationTracker();

  beforeEach(() => {
    vi.clearAllMocks();
    (ConfirmationTracker as any).providerCache?.clear();
    process.env.ETH_RPC_URL = "http://fake-eth-rpc";
  });
  afterEach(() => {
    delete process.env.ETH_RPC_URL;
    delete process.env.SWEEPER_MODE;
  });

  it("leaves a transaction as 'detected' (no save) when confirmation depth hasn't been reached yet", async () => {
    mockJsonRpcProvider.mockImplementation(function () {
      return {
        getBlockNumber: vi.fn().mockResolvedValue(105), // only 6 confirmations; ETHEREUM requires 12
      };
    });
    const tx = makeTx({ blockNumber: 100 });

    await (tracker as any).checkEvmConfirmations("ETHEREUM", [tx]);

    expect(tx.save).not.toHaveBeenCalled();
    expect(NotificationService.notifyStatusChange).not.toHaveBeenCalled();
  });

  it("marks a transaction 'confirmed' once depth is reached and the receipt reports success", async () => {
    mockJsonRpcProvider.mockImplementation(function () {
      return {
        getBlockNumber: vi.fn().mockResolvedValue(200),
        getTransactionReceipt: vi.fn().mockResolvedValue({ status: 1 }),
      };
    });
    const tx = makeTx({ blockNumber: 100 });

    await (tracker as any).checkEvmConfirmations("ETHEREUM", [tx]);

    expect(tx.status).toBe("confirmed");
    expect(tx.save).toHaveBeenCalledTimes(1);
    expect(NotificationService.notifyStatusChange).toHaveBeenCalledWith(tx);
  });

  it("marks a transaction 'failed' - basic reorg protection - when depth is reached but the receipt is missing or unsuccessful", async () => {
    mockJsonRpcProvider.mockImplementation(function () {
      return {
        getBlockNumber: vi.fn().mockResolvedValue(200),
        getTransactionReceipt: vi.fn().mockResolvedValue(null), // reorged out - no receipt at all anymore
      };
    });
    const tx = makeTx({ blockNumber: 100 });

    await (tracker as any).checkEvmConfirmations("ETHEREUM", [tx]);

    expect(tx.status).toBe("failed");
    expect(tx.save).toHaveBeenCalledTimes(1);
  });

  it("triggers an event-mode sweep when the deposit confirms and SWEEPER_MODE=event, given a matching Wallet", async () => {
    process.env.SWEEPER_MODE = "event";
    mockJsonRpcProvider.mockImplementation(function () {
      return {
        getBlockNumber: vi.fn().mockResolvedValue(200),
        getTransactionReceipt: vi.fn().mockResolvedValue({ status: 1 }),
      };
    });
    const tx = makeTx({ blockNumber: 100 });
    (Wallet.findOne as any).mockResolvedValueOnce({
      _id: "w1",
      blockchain: "ETHEREUM",
      address: "0xabc",
    });

    await (tracker as any).checkEvmConfirmations("ETHEREUM", [tx]);

    expect(SweepDispatcher.sweep).toHaveBeenCalledWith(
      expect.objectContaining({
        blockchain: "ETHEREUM",
        asset: "ETH",
        amount: 1.0,
      }),
    );
  });

  it("does NOT trigger a sweep on confirmation when SWEEPER_MODE is not 'event' (scheduled mode relies on SweepScheduler instead)", async () => {
    process.env.SWEEPER_MODE = "scheduled";
    mockJsonRpcProvider.mockImplementation(function () {
      return {
        getBlockNumber: vi.fn().mockResolvedValue(200),
        getTransactionReceipt: vi.fn().mockResolvedValue({ status: 1 }),
      };
    });
    const tx = makeTx({ blockNumber: 100 });

    await (tracker as any).checkEvmConfirmations("ETHEREUM", [tx]);

    expect(SweepDispatcher.sweep).not.toHaveBeenCalled();
  });

  it("skips a transaction with no blockNumber recorded (shouldn't happen for EVM, but must not crash)", async () => {
    mockJsonRpcProvider.mockImplementation(function () {
      return { getBlockNumber: vi.fn().mockResolvedValue(200) };
    });
    const tx = makeTx({ blockNumber: undefined });

    await (tracker as any).checkEvmConfirmations("ETHEREUM", [tx]);

    expect(tx.save).not.toHaveBeenCalled();
  });

  it("does nothing when ETH_RPC_URL is not configured", async () => {
    delete process.env.ETH_RPC_URL;
    const tx = makeTx({ blockNumber: 100 });

    await (tracker as any).checkEvmConfirmations("ETHEREUM", [tx]);

    expect(tx.save).not.toHaveBeenCalled();
    expect(mockJsonRpcProvider).not.toHaveBeenCalled();
  });

  it("processes each transaction in the batch independently - one eligible, one not yet", async () => {
    mockJsonRpcProvider.mockImplementation(function () {
      return {
        getBlockNumber: vi.fn().mockResolvedValue(200),
        getTransactionReceipt: vi.fn().mockResolvedValue({ status: 1 }),
      };
    });
    const eligibleTx = makeTx({ txHash: "0xeligible", blockNumber: 100 }); // 101 confirmations, past the 12 required
    const notYetTx = makeTx({ txHash: "0xnotyet", blockNumber: 195 }); // 6 confirmations, still short

    await (tracker as any).checkEvmConfirmations("ETHEREUM", [
      eligibleTx,
      notYetTx,
    ]);

    expect(eligibleTx.save).toHaveBeenCalledTimes(1);
    expect(eligibleTx.status).toBe("confirmed");
    expect(notYetTx.save).not.toHaveBeenCalled();
  });
});

describe("ConfirmationTracker.checkBitcoinConfirmations (plain fetch, no SDK)", () => {
  const tracker = new ConfirmationTracker();
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BTC_RPC_URL = "http://fake-btc-rpc";
  });
  afterEach(() => {
    delete process.env.BTC_RPC_URL;
    global.fetch = originalFetch;
  });

  function mockBitcoinRpc(
    handlers: Record<string, (params: unknown[]) => unknown>,
  ) {
    global.fetch = vi.fn(async (_url, options: any) => {
      const body = JSON.parse(options.body);
      const result = handlers[body.method]?.(body.params);
      return { json: async () => ({ result }) } as any;
    });
  }

  it("marks a BTC deposit 'confirmed' once depth is reached and the UTXO is still unspent", async () => {
    mockBitcoinRpc({
      getblockchaininfo: () => ({ blocks: 105 }), // BITCOIN requires 2 confirmations; 100 -> 105 is plenty
      gettxout: () => ({ value: 0.5 }), // still unspent
    });
    const tx = makeTx({ blockchain: "BITCOIN", blockNumber: 100, logIndex: 0 });

    await (tracker as any).checkBitcoinConfirmations([tx]);

    expect(tx.status).toBe("confirmed");
    expect(NotificationService.notifyStatusChange).toHaveBeenCalledWith(tx);
  });

  it("marks a BTC deposit 'failed' when the UTXO is no longer unspent at confirmation-check time", async () => {
    mockBitcoinRpc({
      getblockchaininfo: () => ({ blocks: 105 }),
      gettxout: () => null, // spent, or never existed
    });
    const tx = makeTx({ blockchain: "BITCOIN", blockNumber: 100, logIndex: 0 });

    await (tracker as any).checkBitcoinConfirmations([tx]);

    expect(tx.status).toBe("failed");
    expect(NotificationService.notifyStatusChange).toHaveBeenCalledWith(tx);
  });

  it("leaves the transaction untouched when confirmation depth hasn't been reached", async () => {
    mockBitcoinRpc({ getblockchaininfo: () => ({ blocks: 100 }) }); // 100 -> 100 is only 1 confirmation; needs 2
    const tx = makeTx({ blockchain: "BITCOIN", blockNumber: 100, logIndex: 0 });

    await (tracker as any).checkBitcoinConfirmations([tx]);

    expect(tx.save).not.toHaveBeenCalled();
  });

  it("does nothing when BTC_RPC_URL is not configured", async () => {
    delete process.env.BTC_RPC_URL;
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy as any;
    const tx = makeTx({ blockchain: "BITCOIN", blockNumber: 100, logIndex: 0 });

    await (tracker as any).checkBitcoinConfirmations([tx]);

    expect(tx.save).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
