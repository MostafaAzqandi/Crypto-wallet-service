import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// vi.mock() factories are hoisted above everything else in the file, so
// any variable they reference must be declared via vi.hoisted() first.
const { mockJsonRpcProvider, mockTransactionFrom } = vi.hoisted(() => ({
  mockJsonRpcProvider: vi.fn(),
  mockTransactionFrom: vi.fn(),
}));
vi.mock("ethers", () => ({
  ethers: {
    JsonRpcProvider: mockJsonRpcProvider,
    Transaction: { from: mockTransactionFrom },
    Contract: class {},
    parseUnits: vi.fn((value: string) =>
      BigInt(Math.round(parseFloat(value) * 1e9)),
    ),
  },
}));
vi.mock("tronweb", () => ({ TronWeb: class {} }));
vi.mock("bitcoinjs-lib", () => ({
  networks: { testnet: {} },
  Psbt: class {
    addInput() {}
    addOutput() {}
    toBase64() {
      return "";
    }
  },
  address: { toOutputScript: vi.fn() },
}));
vi.mock("@solana/web3.js", () => ({
  Connection: class {},
  PublicKey: class {
    constructor(public value: string) {}
  },
  SystemProgram: { transfer: vi.fn() },
  Transaction: class {
    add() {
      return this;
    }
    compileMessage() {
      return { serialize: () => Buffer.from("") };
    }
    addSignature() {}
    serialize() {
      return Buffer.from("");
    }
  },
}));

vi.mock("../../src/models/Wallet.js", () => ({
  Wallet: { findById: vi.fn() },
}));
vi.mock("../../src/models/Transaction.js", () => ({
  Transaction: { find: vi.fn(), updateMany: vi.fn() },
}));
vi.mock("../../src/models/AssetConfig.js", () => ({
  AssetConfig: { findOne: vi.fn() },
}));
vi.mock("../../src/services/notificationService.js", () => ({
  NotificationService: { notifyStatusChange: vi.fn() },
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
vi.mock("../../src/config/redis.js", () => ({
  redisClient: {
    set: vi.fn().mockResolvedValue("OK"),
    del: vi.fn().mockResolvedValue(1),
    get: vi.fn().mockResolvedValue(null),
    exists: vi.fn().mockResolvedValue(0),
  },
}));

import { SweeperEngine } from "../../src/services/sweeperEngine.js";
import { Wallet as WalletModel } from "../../src/models/Wallet.js";
import { Transaction as TransactionModel } from "../../src/models/Transaction.js";
import { NotificationService } from "../../src/services/notificationService.js";

describe("SweeperEngine.sweepTonDeposit (no chain library involved - pure bookkeeping)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("throws when the wallet doesn't exist", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce(null);
    await expect(SweeperEngine.sweepTonDeposit("w1")).rejects.toThrow(
      "Wallet not found",
    );
  });

  it("throws when the wallet is on a different chain", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({
      blockchain: "ETHEREUM",
    });
    await expect(SweeperEngine.sweepTonDeposit("w1")).rejects.toThrow(
      "sweepTonDeposit only handles TON wallets",
    );
  });

  it("does nothing when there are no confirmed TON deposits", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({
      blockchain: "TON",
      address: "EQabc",
    });
    (TransactionModel.find as any).mockResolvedValueOnce([]);

    await SweeperEngine.sweepTonDeposit("w1");

    expect(TransactionModel.updateMany).not.toHaveBeenCalled();
    expect(NotificationService.notifyStatusChange).not.toHaveBeenCalled();
  });

  it("marks every eligible deposit 'completed' and notifies for each, with no on-chain transfer at all", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({
      blockchain: "TON",
      address: "EQabc",
    });
    const deposits = [
      { _id: "d1", status: "confirmed" },
      { _id: "d2", status: "confirmed" },
    ];
    (TransactionModel.find as any).mockResolvedValueOnce(deposits);
    (TransactionModel.updateMany as any).mockResolvedValueOnce(undefined);

    await SweeperEngine.sweepTonDeposit("w1");

    expect(TransactionModel.updateMany).toHaveBeenCalledWith(
      { _id: { $in: ["d1", "d2"] } },
      { $set: { status: "completed", notifiedAt: null } },
    );
    expect(NotificationService.notifyStatusChange).toHaveBeenCalledTimes(2);
    expect(deposits[0].status).toBe("completed");
    expect(deposits[1].status).toBe("completed");
  });
});

describe("SweeperEngine.sweepEthereumDeposit - eligibility gate (bug #7 regression coverage)", () => {
  const WALLET_ADDRESS = "0xdeadbeef00000000000000000000000000000001";

  beforeEach(() => {
    vi.clearAllMocks();
    SweeperEngine.providerCache.clear();
    SweeperEngine.connectionCache.clear();
    SweeperEngine.tronWebCache.clear();
    process.env.ETH_RPC_URL = "http://fake-eth-rpc";
    process.env.HOT_WALLET_ADDRESS_ETHEREUM = "0xHOTWALLET";
    process.env.VAULT_SERVICE_URL = "http://fake-vault";
    process.env.INTERNAL_API_SECRET = "fake-secret";
  });
  afterEach(() => {
    delete process.env.ETH_RPC_URL;
    delete process.env.HOT_WALLET_ADDRESS_ETHEREUM;
    delete process.env.VAULT_SERVICE_URL;
    delete process.env.INTERNAL_API_SECRET;
  });

  it("throws when the wallet doesn't exist", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce(null);
    await expect(SweeperEngine.sweepEthereumDeposit("w1")).rejects.toThrow(
      "Wallet not found",
    );
  });

  it("throws when the wallet is on a different chain than the method expects", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({
      blockchain: "BSC",
      address: "0xabc",
    });
    await expect(SweeperEngine.sweepEthereumDeposit("w1")).rejects.toThrow(
      /ETHEREUM.*called with a BSC wallet/,
    );
  });

  it("never even constructs a provider - skips entirely - when there is no recorded 'confirmed' Transaction for this address (the exact bug #7 scenario: sweeping must never be driven by live balance alone)", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({
      blockchain: "ETHEREUM",
      address: "0xabc",
    });
    (TransactionModel.find as any).mockResolvedValueOnce([]); // nothing recorded as confirmed

    await SweeperEngine.sweepEthereumDeposit("w1");

    expect(mockJsonRpcProvider).not.toHaveBeenCalled();
  });

  it("skips when the on-chain balance is zero, even with an eligible recorded deposit", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({
      blockchain: "ETHEREUM",
      address: "0xabc",
    });
    (TransactionModel.find as any).mockResolvedValueOnce([{ _id: "d1" }]);
    mockJsonRpcProvider.mockImplementation(function () {
      return { getBalance: vi.fn().mockResolvedValue(0n) };
    });

    await SweeperEngine.sweepEthereumDeposit("w1");

    expect(TransactionModel.updateMany).not.toHaveBeenCalled();
  });

  it("skips (needs gas seeding) when the balance can't cover the estimated fee", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({
      blockchain: "ETHEREUM",
      address: WALLET_ADDRESS,
      derivationIndex: 3,
    });
    // First find: eligibility check. Second find: re-query after broadcast
    const depositRecord = { _id: "d1" };
    (TransactionModel.find as any).mockResolvedValue([depositRecord]);
    mockJsonRpcProvider.mockImplementation(function () {
      return {
        getBalance: vi.fn().mockResolvedValue(1000n), // dust - far below any realistic gas fee
        getFeeData: vi
          .fn()
          .mockResolvedValue({
            maxFeePerGas: 50_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
          }),
      };
    });

    await SweeperEngine.sweepEthereumDeposit("w1");

    expect(TransactionModel.updateMany).not.toHaveBeenCalled();
  });

  it("proceeds through signing/broadcast and marks deposits completed when balance comfortably covers the fee", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({
      blockchain: "ETHEREUM",
      address: WALLET_ADDRESS,
      derivationIndex: 3,
    });
    (TransactionModel.find as any).mockResolvedValueOnce([{ _id: "d1" }]);
    (TransactionModel.updateMany as any).mockResolvedValueOnce(undefined);

    const mockBroadcastTransaction = vi
      .fn()
      .mockResolvedValue({ hash: "0xswept", wait: vi.fn().mockResolvedValue(undefined) });
    mockJsonRpcProvider.mockImplementation(function () {
      return {
        getBalance: vi.fn().mockResolvedValue(10_000_000_000_000_000n), // 0.01 ETH - plenty
        getFeeData: vi
          .fn()
          .mockResolvedValue({
            maxFeePerGas: 50_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
          }),
        getTransactionCount: vi.fn().mockResolvedValue(5),
        getNetwork: vi.fn().mockResolvedValue({ chainId: 11155111n }),
        broadcastTransaction: mockBroadcastTransaction,
      };
    });

    // ethers.Transaction.from is called twice in the real flow: once to
    // build the unsigned tx (given an object -> needs .unsignedSerialized),
    // once to parse the vault's returned signed tx string (given a string
    // -> needs .from to recover the signer for the assertion check).
    mockTransactionFrom.mockImplementation((arg: unknown) => {
      if (typeof arg === "string") return { from: WALLET_ADDRESS };
      return { unsignedSerialized: "0xUNSIGNED" };
    });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ signedTx: "0xSIGNED" }),
    }) as any;

    await SweeperEngine.sweepEthereumDeposit("w1");

    // Vault request itself: URL, auth, and the exact unsigned payload sent for
    // signing - the actual custody boundary, not just "a fetch happened".
    expect(global.fetch).toHaveBeenCalledWith(
      "http://fake-vault/sign-transaction",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer fake-secret",
        }),
        body: JSON.stringify({
          blockchain: "ETHEREUM",
          derivationIndex: 3,
          unsignedTx: "0xUNSIGNED",
        }),
      }),
    );

    // sweepAmount math: 0.01 ETH balance minus (21000 gas * 50 gwei fee) = 0.00895 ETH.
    // Capture what was actually handed to Transaction.from() for the unsigned tx.
    const unsignedTxCall = mockTransactionFrom.mock.calls.find(
      (call) => typeof call[0] === "object",
    );
    expect(unsignedTxCall![0]).toMatchObject({
      to: "0xHOTWALLET",
      value: 8_950_000_000_000_000n,
      gasLimit: 21000n,
    });

    expect(mockBroadcastTransaction).toHaveBeenCalledWith("0xSIGNED");
    expect(TransactionModel.updateMany).toHaveBeenCalledWith(
      { _id: { $in: ["d1"] } },
      { $set: { status: "completed", notifiedAt: null } },
    );
    expect(NotificationService.notifyStatusChange).toHaveBeenCalledTimes(1);
  });

  it("throws when the vault rejects the signing request", async () => {
    const WALLET_ADDRESS = "0xdeadbeef00000000000000000000000000000001";
    (WalletModel.findById as any).mockResolvedValueOnce({
      blockchain: "ETHEREUM",
      address: WALLET_ADDRESS,
      derivationIndex: 3,
    });
    (TransactionModel.find as any).mockResolvedValueOnce([{ _id: "d1" }]);
    mockJsonRpcProvider.mockImplementation(function () {
      return {
        getBalance: vi.fn().mockResolvedValue(10_000_000_000_000_000n),
        getFeeData: vi
          .fn()
          .mockResolvedValue({
            maxFeePerGas: 50_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
          }),
        getTransactionCount: vi.fn().mockResolvedValue(5),
        getNetwork: vi.fn().mockResolvedValue({ chainId: 11155111n }),
      };
    });
    mockTransactionFrom.mockReturnValue({ unsignedSerialized: "0xUNSIGNED" });
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 503 }) as any;

    await expect(SweeperEngine.sweepEthereumDeposit("w1")).rejects.toThrow(
      /Vault signing request failed: 503/,
    );
    expect(TransactionModel.updateMany).not.toHaveBeenCalled();
  });

  it("throws a signature-mismatch error and does NOT broadcast if the vault's signed tx recovers to the wrong address", async () => {
    const WALLET_ADDRESS = "0xdeadbeef00000000000000000000000000000001";
    const WRONG_ADDRESS = "0xwrong000000000000000000000000000000wrong";
    (WalletModel.findById as any).mockResolvedValueOnce({
      blockchain: "ETHEREUM",
      address: WALLET_ADDRESS,
      derivationIndex: 3,
    });
    (TransactionModel.find as any).mockResolvedValueOnce([{ _id: "d1" }]);

    const mockBroadcastTransaction = vi.fn();
    mockJsonRpcProvider.mockImplementation(function () {
      return {
        getBalance: vi.fn().mockResolvedValue(10_000_000_000_000_000n),
        getFeeData: vi
          .fn()
          .mockResolvedValue({
            maxFeePerGas: 50_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
          }),
        getTransactionCount: vi.fn().mockResolvedValue(5),
        getNetwork: vi.fn().mockResolvedValue({ chainId: 11155111n }),
        broadcastTransaction: mockBroadcastTransaction,
      };
    });

    mockTransactionFrom.mockImplementation((arg: unknown) => {
      if (typeof arg === "string") return { from: WRONG_ADDRESS }; // <- signed by the wrong key
      return { unsignedSerialized: "0xUNSIGNED" };
    });

    global.fetch = vi
      .fn()
      .mockResolvedValue({
        ok: true,
        json: async () => ({ signedTx: "0xSIGNED" }),
      }) as any;

    await expect(SweeperEngine.sweepEthereumDeposit("w1")).rejects.toThrow(
      /Signature mismatch/,
    );
    expect(mockBroadcastTransaction).not.toHaveBeenCalled();
    expect(TransactionModel.updateMany).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// sweepBscDeposit — shares sweepEvmNativeDeposit with ETHEREUM
// ---------------------------------------------------------------------------

describe("SweeperEngine.sweepBscDeposit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    SweeperEngine.providerCache.clear();
    process.env.BSC_RPC_URL = "http://fake-bsc-rpc";
    process.env.HOT_WALLET_ADDRESS_BSC = "0xBSCWALLET";
    process.env.VAULT_SERVICE_URL = "http://fake-vault";
    process.env.INTERNAL_API_SECRET = "fake-secret";
  });
  afterEach(() => {
    delete process.env.BSC_RPC_URL;
    delete process.env.HOT_WALLET_ADDRESS_BSC;
    delete process.env.VAULT_SERVICE_URL;
    delete process.env.INTERNAL_API_SECRET;
  });

  it("throws when the wallet doesn't exist", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce(null);
    await expect(SweeperEngine.sweepBscDeposit("w1")).rejects.toThrow("Wallet not found");
  });

  it("throws when the wallet is on a different chain", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({ blockchain: "ETHEREUM", address: "0xabc" });
    await expect(SweeperEngine.sweepBscDeposit("w1")).rejects.toThrow(/BSC.*called with a ETHEREUM wallet/);
  });

  it("skips when there are no confirmed BSC deposits", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({ blockchain: "BSC", address: "0xabc" });
    (TransactionModel.find as any).mockResolvedValueOnce([]);
    await SweeperEngine.sweepBscDeposit("w1");
    expect(TransactionModel.updateMany).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// sweepTronDeposit — native TRON sweep
// ---------------------------------------------------------------------------

describe("SweeperEngine.sweepTronDeposit", () => {
  const WALLET_ADDRESS = "TTestTronAddress123456789012345";

  beforeEach(() => {
    vi.clearAllMocks();
    SweeperEngine.tronWebCache.clear();
    process.env.TRON_RPC_URL = "http://fake-tron-rpc";
    process.env.HOT_WALLET_ADDRESS_TRON = "TTestHotWallet1234567890123456";
    process.env.VAULT_SERVICE_URL = "http://fake-vault";
    process.env.INTERNAL_API_SECRET = "fake-secret";
  });
  afterEach(() => {
    delete process.env.TRON_RPC_URL;
    delete process.env.HOT_WALLET_ADDRESS_TRON;
    delete process.env.VAULT_SERVICE_URL;
    delete process.env.INTERNAL_API_SECRET;
  });

  it("throws when the wallet doesn't exist", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce(null);
    await expect(SweeperEngine.sweepTronDeposit("w1")).rejects.toThrow("Wallet not found");
  });

  it("throws when the wallet is on a different chain", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({ blockchain: "ETHEREUM", address: "0xabc" });
    await expect(SweeperEngine.sweepTronDeposit("w1")).rejects.toThrow("sweepTronDeposit only handles TRON wallets");
  });

  it("skips when there are no confirmed TRON deposits", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({ blockchain: "TRON", address: WALLET_ADDRESS });
    (TransactionModel.find as any).mockResolvedValueOnce([]);
    await SweeperEngine.sweepTronDeposit("w1");
    expect(TransactionModel.updateMany).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// sweepTrc20Deposit — TRC20 token sweep
// ---------------------------------------------------------------------------

describe("SweeperEngine.sweepTrc20Deposit", () => {
  const WALLET_ADDRESS = "TTestTronAddress123456789012345";

  beforeEach(() => {
    vi.clearAllMocks();
    SweeperEngine.tronWebCache.clear();
    process.env.TRON_RPC_URL = "http://fake-tron-rpc";
    process.env.HOT_WALLET_ADDRESS_TRON = "TTestHotWallet1234567890123456";
    process.env.VAULT_SERVICE_URL = "http://fake-vault";
    process.env.INTERNAL_API_SECRET = "fake-secret";
  });
  afterEach(() => {
    delete process.env.TRON_RPC_URL;
    delete process.env.HOT_WALLET_ADDRESS_TRON;
    delete process.env.VAULT_SERVICE_URL;
    delete process.env.INTERNAL_API_SECRET;
  });

  it("throws when the wallet doesn't exist", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce(null);
    await expect(SweeperEngine.sweepTrc20Deposit("w1", "USDT")).rejects.toThrow("Wallet not found");
  });

  it("throws when the wallet is on a different chain", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({ blockchain: "ETHEREUM", address: "0xabc" });
    await expect(SweeperEngine.sweepTrc20Deposit("w1", "USDT")).rejects.toThrow("sweepTrc20Deposit only handles TRON wallets");
  });

  it("skips when there are no confirmed TRC20 deposits for the given token", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({ blockchain: "TRON", address: WALLET_ADDRESS });
    (TransactionModel.find as any).mockResolvedValueOnce([]);
    await SweeperEngine.sweepTrc20Deposit("w1", "USDT");
    expect(TransactionModel.updateMany).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// sweepErc20Deposit — ERC20 token sweep (ETH/BSC)
// ---------------------------------------------------------------------------

describe("SweeperEngine.sweepErc20Deposit", () => {
  const WALLET_ADDRESS = "0xdeadbeef00000000000000000000000000000001";

  beforeEach(() => {
    vi.clearAllMocks();
    SweeperEngine.providerCache.clear();
    process.env.ETH_RPC_URL = "http://fake-eth-rpc";
    process.env.HOT_WALLET_ADDRESS_ETHEREUM = "0xHOTWALLET";
    process.env.VAULT_SERVICE_URL = "http://fake-vault";
    process.env.INTERNAL_API_SECRET = "fake-secret";
  });
  afterEach(() => {
    delete process.env.ETH_RPC_URL;
    delete process.env.HOT_WALLET_ADDRESS_ETHEREUM;
    delete process.env.VAULT_SERVICE_URL;
    delete process.env.INTERNAL_API_SECRET;
  });

  it("throws when the wallet doesn't exist", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce(null);
    await expect(SweeperEngine.sweepErc20Deposit("w1", "ETHEREUM", "USDT")).rejects.toThrow("Wallet not found");
  });

  it("throws when the wallet is on a different chain", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({ blockchain: "BSC", address: "0xabc" });
    await expect(SweeperEngine.sweepErc20Deposit("w1", "ETHEREUM", "USDT")).rejects.toThrow("Wallet is on BSC, not ETHEREUM");
  });

  it("skips when there are no confirmed ERC20 deposits for the given token", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({ blockchain: "ETHEREUM", address: WALLET_ADDRESS });
    (TransactionModel.find as any).mockResolvedValueOnce([]);
    await SweeperEngine.sweepErc20Deposit("w1", "ETHEREUM", "USDT");
    expect(TransactionModel.updateMany).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// sweepBitcoinDeposit — BTC sweep
// ---------------------------------------------------------------------------

describe("SweeperEngine.sweepBitcoinDeposit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BTC_RPC_URL = "http://fake-btc-rpc";
    process.env.HOT_WALLET_ADDRESS_BITCOIN = "bc1qTestHotWallet";
    process.env.VAULT_SERVICE_URL = "http://fake-vault";
    process.env.INTERNAL_API_SECRET = "fake-secret";
  });
  afterEach(() => {
    delete process.env.BTC_RPC_URL;
    delete process.env.HOT_WALLET_ADDRESS_BITCOIN;
    delete process.env.VAULT_SERVICE_URL;
    delete process.env.INTERNAL_API_SECRET;
  });

  it("throws when the wallet doesn't exist", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce(null);
    await expect(SweeperEngine.sweepBitcoinDeposit("w1")).rejects.toThrow("Wallet not found");
  });

  it("throws when the wallet is on a different chain", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({ blockchain: "ETHEREUM", address: "0xabc" });
    await expect(SweeperEngine.sweepBitcoinDeposit("w1")).rejects.toThrow("sweepBitcoinDeposit only handles BITCOIN wallets");
  });

  it("skips when there are no confirmed BTC deposits", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({ blockchain: "BITCOIN", address: "bc1qtest" });
    (TransactionModel.find as any).mockResolvedValueOnce([]);
    await SweeperEngine.sweepBitcoinDeposit("w1");
    expect(TransactionModel.updateMany).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// sweepSolanaDeposit — SOL sweep
// ---------------------------------------------------------------------------

describe("SweeperEngine.sweepSolanaDeposit", () => {
  const WALLET_ADDRESS = "SolanaTestAddress123456789012345678901234567890";

  beforeEach(() => {
    vi.clearAllMocks();
    SweeperEngine.connectionCache.clear();
    process.env.SOLANA_RPC_URL = "http://fake-solana-rpc";
    process.env.HOT_WALLET_ADDRESS_SOLANA = "SolanaHotWallet12345678901234567890123456789";
    process.env.VAULT_SERVICE_URL = "http://fake-vault";
    process.env.INTERNAL_API_SECRET = "fake-secret";
  });
  afterEach(() => {
    delete process.env.SOLANA_RPC_URL;
    delete process.env.HOT_WALLET_ADDRESS_SOLANA;
    delete process.env.VAULT_SERVICE_URL;
    delete process.env.INTERNAL_API_SECRET;
  });

  it("throws when the wallet doesn't exist", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce(null);
    await expect(SweeperEngine.sweepSolanaDeposit("w1")).rejects.toThrow("Wallet not found");
  });

  it("throws when the wallet is on a different chain", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({ blockchain: "ETHEREUM", address: "0xabc" });
    await expect(SweeperEngine.sweepSolanaDeposit("w1")).rejects.toThrow("sweepSolanaDeposit only handles SOLANA wallets");
  });

  it("skips when there are no confirmed Solana deposits", async () => {
    (WalletModel.findById as any).mockResolvedValueOnce({ blockchain: "SOLANA", address: WALLET_ADDRESS });
    (TransactionModel.find as any).mockResolvedValueOnce([]);
    await SweeperEngine.sweepSolanaDeposit("w1");
    expect(TransactionModel.updateMany).not.toHaveBeenCalled();
  });
});
