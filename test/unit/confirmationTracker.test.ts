import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Bare-specifier mocks for the three chain SDKs ConfirmationTracker imports
// at the top level. Only ethers and Bitcoin's plain-fetch path are actually
// exercised by the tests below; @solana/web3.js and tronweb just need to
// resolve so the module loads at all - neither package is installed here.
// vi.mock() factories are hoisted above everything else in the file, so any
// variable they reference must be declared via vi.hoisted() - a plain const
// here would throw "Cannot access before initialization".
const { mockJsonRpcProvider, mockCallWithFailover } = vi.hoisted(() => ({
  mockJsonRpcProvider: vi.fn(),
  mockCallWithFailover: vi.fn(),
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
vi.mock("../../src/config/rpcResilience.js", () => ({
  callWithFailover: mockCallWithFailover,
  parseRpcUrls: (raw: string) => raw.split(",").map((s: string) => s.trim()),
}));

import { ConfirmationTracker } from "../../src/services/confirmationTracker.js";
import { Wallet } from "../../src/models/Wallet.js";
import { NotificationService } from "../../src/services/notificationService.js";
import { SweepDispatcher } from "../../src/services/sweepDispatcher.js";

// Default: callWithFailover invokes the callback (so EVM tests work via the provider mock).
// TRON/Solana/TON tests override this to return controlled values.
mockCallWithFailover.mockImplementation(
  async (_chain: string, _urls: string[], fn: (url: string) => Promise<unknown>) => fn(_urls[0]),
);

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

// ---------------------------------------------------------------------------
// TRON confirmation checks
// ---------------------------------------------------------------------------

describe("ConfirmationTracker.checkTronConfirmations", () => {
  const tracker = new ConfirmationTracker();

  beforeEach(() => {
    vi.clearAllMocks();
    mockCallWithFailover.mockReset();
    // Default: callWithFailover invokes the callback
    mockCallWithFailover.mockImplementation(
      async (_chain: string, _urls: string[], fn: (url: string) => Promise<unknown>) => fn(_urls[0]),
    );
    process.env.TRON_RPC_URL = "http://fake-tron-rpc";
  });
  afterEach(() => delete process.env.TRON_RPC_URL);

  it("leaves a transaction as 'detected' when confirmation depth hasn't been reached", async () => {
    // currentBlock 105, tx at 100 → 6 confirmations < 19 required
    mockCallWithFailover.mockResolvedValueOnce({ block_header: { raw_data: { number: 105 } } });
    const tx = makeTx({ blockchain: "TRON", blockNumber: 100 });

    await (tracker as any).checkTronConfirmations([tx]);

    expect(tx.save).not.toHaveBeenCalled();
  });

  it("marks a TRON deposit 'confirmed' once depth is reached and txInfo reports success", async () => {
    // currentBlock 120, tx at 100 → 21 >= 19 required
    mockCallWithFailover
      .mockResolvedValueOnce({ block_header: { raw_data: { number: 120 } } }) // getCurrentBlock
      .mockResolvedValueOnce({ result: "SUCCESS" }); // getTransactionInfo
    const tx = makeTx({ blockchain: "TRON", blockNumber: 100 });

    await (tracker as any).checkTronConfirmations([tx]);

    expect(tx.status).toBe("confirmed");
    expect(tx.save).toHaveBeenCalledTimes(1);
    expect(NotificationService.notifyStatusChange).toHaveBeenCalledWith(tx);
  });

  it("marks a TRON deposit 'failed' when txInfo reports FAILED", async () => {
    mockCallWithFailover
      .mockResolvedValueOnce({ block_header: { raw_data: { number: 120 } } })
      .mockResolvedValueOnce({ result: "FAILED" });
    const tx = makeTx({ blockchain: "TRON", blockNumber: 100 });

    await (tracker as any).checkTronConfirmations([tx]);

    expect(tx.status).toBe("failed");
    expect(tx.save).toHaveBeenCalledTimes(1);
  });

  it("marks a TRON deposit 'failed' when txInfo is null (replaced/dropped)", async () => {
    mockCallWithFailover
      .mockResolvedValueOnce({ block_header: { raw_data: { number: 120 } } })
      .mockResolvedValueOnce(null);
    const tx = makeTx({ blockchain: "TRON", blockNumber: 100 });

    await (tracker as any).checkTronConfirmations([tx]);

    expect(tx.status).toBe("failed");
    expect(tx.save).toHaveBeenCalledTimes(1);
  });

  it("does nothing when TRON_RPC_URL is not configured", async () => {
    delete process.env.TRON_RPC_URL;
    const tx = makeTx({ blockchain: "TRON", blockNumber: 100 });

    await (tracker as any).checkTronConfirmations([tx]);

    expect(tx.save).not.toHaveBeenCalled();
    expect(mockCallWithFailover).not.toHaveBeenCalled();
  });

  it("skips a transaction with no blockNumber", async () => {
    mockCallWithFailover.mockResolvedValueOnce({ block_header: { raw_data: { number: 120 } } });
    const tx = makeTx({ blockchain: "TRON", blockNumber: undefined });

    await (tracker as any).checkTronConfirmations([tx]);

    expect(tx.save).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Solana confirmation checks
// ---------------------------------------------------------------------------

describe("ConfirmationTracker.checkSolanaConfirmations", () => {
  const tracker = new ConfirmationTracker();

  beforeEach(() => {
    vi.clearAllMocks();
    mockCallWithFailover.mockReset();
    mockCallWithFailover.mockImplementation(
      async (_chain: string, _urls: string[], fn: (url: string) => Promise<unknown>) => fn(_urls[0]),
    );
    process.env.SOLANA_RPC_URL = "http://fake-solana-rpc";
  });
  afterEach(() => delete process.env.SOLANA_RPC_URL);

  // A plausible-looking Solana base58 signature (>=80 chars, base58 charset)
  const VALID_SIG = "5VERv8NMhMPrGZXkVhCzMRCqLRoALBn6TkXRAzMzBQWdHVzW3aWfGhqRoB".padEnd(88, "A");

  it("marks a Solana deposit 'confirmed' when finalized", async () => {
    mockCallWithFailover.mockResolvedValueOnce({
      value: [{ confirmationStatus: "finalized", err: null }],
    });
    const tx = makeTx({ blockchain: "SOLANA", txHash: VALID_SIG });

    await (tracker as any).checkSolanaConfirmations([tx]);

    expect(tx.status).toBe("confirmed");
    expect(tx.save).toHaveBeenCalledTimes(1);
    expect(NotificationService.notifyStatusChange).toHaveBeenCalledWith(tx);
  });

  it("marks a Solana deposit 'failed' when on-chain reports an error", async () => {
    mockCallWithFailover.mockResolvedValueOnce({
      value: [{ confirmationStatus: "finalized", err: { InstructionError: [0, "Custom"] } }],
    });
    const tx = makeTx({ blockchain: "SOLANA", txHash: VALID_SIG });

    await (tracker as any).checkSolanaConfirmations([tx]);

    expect(tx.status).toBe("failed");
    expect(tx.save).toHaveBeenCalledTimes(1);
  });

  it("leaves a Solana transaction as 'detected' when not yet finalized", async () => {
    mockCallWithFailover.mockResolvedValueOnce({
      value: [{ confirmationStatus: "confirmed", err: null }],
    });
    const tx = makeTx({ blockchain: "SOLANA", txHash: VALID_SIG });

    await (tracker as any).checkSolanaConfirmations([tx]);

    expect(tx.save).not.toHaveBeenCalled();
  });

  it("marks a Solana deposit 'failed' when signature status is null and tx is older than 30 minutes", async () => {
    mockCallWithFailover.mockResolvedValueOnce({ value: [null] });
    const oldDate = new Date(Date.now() - 31 * 60 * 1000);
    const tx = makeTx({ blockchain: "SOLANA", txHash: VALID_SIG, createdAt: oldDate });

    await (tracker as any).checkSolanaConfirmations([tx]);

    expect(tx.status).toBe("failed");
    expect(tx.save).toHaveBeenCalledTimes(1);
  });

  it("leaves a Solana transaction as 'detected' when signature status is null but tx is less than 30 minutes old", async () => {
    mockCallWithFailover.mockResolvedValueOnce({ value: [null] });
    const recentDate = new Date(Date.now() - 5 * 60 * 1000);
    const tx = makeTx({ blockchain: "SOLANA", txHash: VALID_SIG, createdAt: recentDate });

    await (tracker as any).checkSolanaConfirmations([tx]);

    expect(tx.save).not.toHaveBeenCalled();
  });

  it("does nothing when SOLANA_RPC_URL is not configured", async () => {
    delete process.env.SOLANA_RPC_URL;
    const tx = makeTx({ blockchain: "SOLANA", txHash: VALID_SIG });

    await (tracker as any).checkSolanaConfirmations([tx]);

    expect(tx.save).not.toHaveBeenCalled();
    expect(mockCallWithFailover).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// TON confirmation checks
// ---------------------------------------------------------------------------

describe("ConfirmationTracker.checkTonConfirmations", () => {
  const tracker = new ConfirmationTracker();
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TON_RPC_URL = "http://fake-ton-api";
  });
  afterEach(() => {
    delete process.env.TON_RPC_URL;
    global.fetch = originalFetch;
  });

  it("marks a TON deposit 'confirmed' when the tx_hash is found in recent transactions", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      json: async () => ({
        ok: true,
        result: [
          { tx_hash: "txhash1", utime: 1000 },
          { tx_hash: "txhash2", utime: 999 },
        ],
      }),
    }) as any;
    const tx = makeTx({ blockchain: "TON", txHash: "txhash1" });

    await (tracker as any).checkTonConfirmations([tx]);

    expect(tx.status).toBe("confirmed");
    expect(tx.save).toHaveBeenCalledTimes(1);
    expect(NotificationService.notifyStatusChange).toHaveBeenCalledWith(tx);
  });

  it("marks a TON deposit 'failed' when the tx_hash is not found in recent transactions", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      json: async () => ({
        ok: true,
        result: [
          { tx_hash: "other_hash", utime: 1000 },
        ],
      }),
    }) as any;
    const tx = makeTx({ blockchain: "TON", txHash: "txhash1" });

    await (tracker as any).checkTonConfirmations([tx]);

    expect(tx.status).toBe("failed");
    expect(tx.save).toHaveBeenCalledTimes(1);
  });

  it("leaves a TON transaction as 'detected' when the address has 50+ transactions (may be older)", async () => {
    const results = Array.from({ length: 50 }, (_, i) => ({ tx_hash: `hash_${i}`, utime: 1000 + i }));
    global.fetch = vi.fn().mockResolvedValue({
      json: async () => ({ ok: true, result: results }),
    }) as any;
    const tx = makeTx({ blockchain: "TON", txHash: "txhash1" });

    await (tracker as any).checkTonConfirmations([tx]);

    expect(tx.save).not.toHaveBeenCalled();
  });

  it("does nothing when TON_RPC_URL is not configured", async () => {
    delete process.env.TON_RPC_URL;
    const tx = makeTx({ blockchain: "TON", txHash: "txhash1" });

    await (tracker as any).checkTonConfirmations([tx]);

    expect(tx.save).not.toHaveBeenCalled();
  });
});
