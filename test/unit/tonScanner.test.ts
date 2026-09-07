import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/config/redis.js", () => ({
  redisClient: {
    sAdd: vi.fn(),
    sIsMember: vi.fn(),
    sMembers: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn(),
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
  scannerStatus: { set: vi.fn() },
}));
vi.mock("../../src/services/depositService.js", () => ({
  DepositService: { processDeposit: vi.fn() },
}));

import { TonScanner } from "../../src/services/scanners/tonScanner.js";
import { DepositService } from "../../src/services/depositService.js";

const JETTON_WALLET = "EQJettonWalletAddress";
const USER_ADDRESS = "EQUserMasterSharedAddress";

function encodeComment(text: string): string {
  const opcode = Buffer.alloc(4);
  const body = Buffer.from(text, "utf-8");
  return Buffer.concat([opcode, body]).toString("base64");
}

function encodeJettonNotification(amount: bigint, memoText?: string): string {
  const JETTON_NOTIFICATION_OPCODE = 0x7362d09c;
  const header = Buffer.alloc(4);
  header.writeUInt32BE(JETTON_NOTIFICATION_OPCODE, 0);

  // uint128 big-endian
  const amountBuf = Buffer.alloc(16);
  for (let i = 15; i >= 0; i--) {
    amountBuf[i] = Number(amount & 0xffn);
    amount >>= 8n;
  }

  const parts: Buffer[] = [header, amountBuf];
  if (memoText) {
    const memoOpcode = Buffer.alloc(4); // 0x00000000 = text comment
    parts.push(memoOpcode);
    parts.push(Buffer.from(memoText, "utf-8"));
  }
  return Buffer.concat(parts).toString("base64");
}

describe("TonScanner - Jetton memo extraction (audit bug #11)", () => {
  const scanner = new TonScanner("http://fake-ton-api");

  beforeEach(() => {
    vi.clearAllMocks();
    (scanner as any).supportedTokens = new Map([
      [JETTON_WALLET, { symbol: "USDT", decimals: 6 }],
    ]);
  });

  it("ingests a Jetton deposit from in_msg notification with real comment", async () => {
    const tonTx = {
      transaction_id: { hash: "txhash1" },
      in_msg: {
        source: JETTON_WALLET,
        destination: USER_ADDRESS,
        value: "100000",
        body: encodeJettonNotification(5000000n, "482013"),
        msg_data: {},
      },
      out_msgs: [],
    };

    await (scanner as any).parseJettonTransfersIfPresent(
      USER_ADDRESS,
      tonTx,
      "txhash1",
      undefined,
    );

    expect(DepositService.processDeposit).toHaveBeenCalledTimes(1);
    expect(DepositService.processDeposit).toHaveBeenCalledWith(
      "TON",
      USER_ADDRESS,
      "txhash1",
      "5",
      "USDT",
      0,
      undefined,
      "482013",
    );
  });

  it("skips when in_msg source is not a configured Jetton wallet", async () => {
    const tonTx = {
      transaction_id: { hash: "txhash2" },
      in_msg: {
        source: "EQSomeUnrelatedContract",
        destination: USER_ADDRESS,
        value: "1000000",
        body: encodeJettonNotification(1000000n, "123456"),
        msg_data: {},
      },
      out_msgs: [],
    };

    await (scanner as any).parseJettonTransfersIfPresent(
      USER_ADDRESS,
      tonTx,
      "txhash2",
      undefined,
    );

    expect(DepositService.processDeposit).not.toHaveBeenCalled();
  });

  it("skips when the in_msg has no memo and no envelopeMemo", async () => {
    const tonTx = {
      transaction_id: { hash: "txhash3" },
      in_msg: {
        source: JETTON_WALLET,
        destination: USER_ADDRESS,
        value: "100000",
        body: encodeJettonNotification(1000000n),
        msg_data: {},
      },
      out_msgs: [],
    };

    await (scanner as any).parseJettonTransfersIfPresent(
      USER_ADDRESS,
      tonTx,
      "txhash3",
      undefined,
    );

    expect(DepositService.processDeposit).not.toHaveBeenCalled();
  });

  it("falls back to envelopeMemo when the notification body has no comment", async () => {
    const tonTx = {
      transaction_id: { hash: "txhash4" },
      in_msg: {
        source: JETTON_WALLET,
        destination: USER_ADDRESS,
        value: "100000",
        body: encodeJettonNotification(3000000n),
        msg_data: {},
      },
      out_msgs: [],
    };

    await (scanner as any).parseJettonTransfersIfPresent(
      USER_ADDRESS,
      tonTx,
      "txhash4",
      "482013",
    );

    expect(DepositService.processDeposit).toHaveBeenCalledWith(
      "TON",
      USER_ADDRESS,
      "txhash4",
      "3",
      "USDT",
      0,
      undefined,
      "482013",
    );
  });

  it("skips when the notification body is too short", async () => {
    const tonTx = {
      transaction_id: { hash: "txhash5" },
      in_msg: {
        source: JETTON_WALLET,
        destination: USER_ADDRESS,
        value: "100000",
        body: Buffer.from([0x00, 0x01]).toString("base64"), // too short
        msg_data: {},
      },
      out_msgs: [],
    };

    await (scanner as any).parseJettonTransfersIfPresent(
      USER_ADDRESS,
      tonTx,
      "txhash5",
      "482013",
    );

    expect(DepositService.processDeposit).not.toHaveBeenCalled();
  });

  it("extractMemoFromMessage decodes a real comment and returns undefined for an empty one", () => {
    const withComment = { msg_data: { text: encodeComment("hello") } };
    const withoutComment = { msg_data: { text: "" } };
    const missingField = { msg_data: {} };

    expect((scanner as any).extractMemoFromMessage(withComment)).toBe("hello");
    expect(
      (scanner as any).extractMemoFromMessage(withoutComment),
    ).toBeUndefined();
    expect(
      (scanner as any).extractMemoFromMessage(missingField),
    ).toBeUndefined();
  });
});
