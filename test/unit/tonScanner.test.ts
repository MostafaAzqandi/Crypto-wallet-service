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

function encodeComment(text: string): string {
  const opcode = Buffer.alloc(4);
  const body = Buffer.from(text, "utf-8");
  return Buffer.concat([opcode, body]).toString("base64");
}

const JETTON_MASTER = "EQJettonMasterAddress";
const USER_ADDRESS = "EQUserMasterSharedAddress";

describe("TonScanner - Jetton memo extraction (audit bug #11)", () => {
  const scanner = new TonScanner("http://fake-ton-api");

  beforeEach(() => {
    vi.clearAllMocks();
    (scanner as any).supportedTokens = new Map([
      [JETTON_MASTER, { symbol: "USDT", decimals: 6 }],
    ]);
  });

  it("ingests a Jetton deposit whose out_msg carries a real comment", async () => {
    const tonTx = {
      transaction_id: { hash: "txhash1" },
      in_msg: { value: "0", msg_data: { text: "" } },
      out_msgs: [
        {
          source: JETTON_MASTER,
          destination: USER_ADDRESS,
          value: "5000000",
          msg_data: { text: encodeComment("482013") },
        },
      ],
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

  it("skips (does not ingest) a Jetton transfer with no comment anywhere", async () => {
    const tonTx = {
      transaction_id: { hash: "txhash2" },
      in_msg: { value: "0", msg_data: { text: "" } },
      out_msgs: [
        {
          source: JETTON_MASTER,
          destination: USER_ADDRESS,
          value: "1000000",
          msg_data: { text: "" },
        },
      ],
    };

    await (scanner as any).parseJettonTransfersIfPresent(
      USER_ADDRESS,
      tonTx,
      "txhash2",
      undefined,
    );

    expect(DepositService.processDeposit).not.toHaveBeenCalled();
  });

  it("ignores an out_msg from a source that isn't a configured Jetton contract", async () => {
    const tonTx = {
      transaction_id: { hash: "txhash3" },
      in_msg: { value: "0", msg_data: { text: "" } },
      out_msgs: [
        {
          source: "EQSomeUnrelatedContract",
          destination: USER_ADDRESS,
          value: "1000000",
          msg_data: { text: encodeComment("123456") },
        },
      ],
    };

    await (scanner as any).parseJettonTransfersIfPresent(
      USER_ADDRESS,
      tonTx,
      "txhash3",
      undefined,
    );

    expect(DepositService.processDeposit).not.toHaveBeenCalled();
  });

  it("assigns logIndex from the out_msg's position when multiple transfers land in one tx", async () => {
    const tonTx = {
      transaction_id: { hash: "txhash4" },
      in_msg: { value: "0", msg_data: { text: "" } },
      out_msgs: [
        {
          source: "EQSomeUnrelatedContract", // index 0 - filtered out, doesn't consume a processDeposit call
          destination: USER_ADDRESS,
          value: "1000000",
          msg_data: { text: encodeComment("999999") },
        },
        {
          source: JETTON_MASTER, // index 1 - the real deposit
          destination: USER_ADDRESS,
          value: "2000000",
          msg_data: { text: encodeComment("482013") },
        },
      ],
    };

    await (scanner as any).parseJettonTransfersIfPresent(
      USER_ADDRESS,
      tonTx,
      "txhash4",
      undefined,
    );

    expect(DepositService.processDeposit).toHaveBeenCalledTimes(1);
    expect(DepositService.processDeposit).toHaveBeenCalledWith(
      "TON",
      USER_ADDRESS,
      "txhash4",
      "2",
      "USDT",
      1,
      undefined,
      "482013",
    );
  });

  it("falls back to envelopeMemo when the out_msg itself has no comment", async () => {
    const tonTx = {
      transaction_id: { hash: "txhash5" },
      in_msg: { value: "0", msg_data: { text: "" } },
      out_msgs: [
        {
          source: JETTON_MASTER,
          destination: USER_ADDRESS,
          value: "3000000",
          msg_data: { text: "" },
        },
      ],
    };

    await (scanner as any).parseJettonTransfersIfPresent(
      USER_ADDRESS,
      tonTx,
      "txhash5",
      "482013",
    );

    expect(DepositService.processDeposit).toHaveBeenCalledWith(
      "TON",
      USER_ADDRESS,
      "txhash5",
      "3",
      "USDT",
      0,
      undefined,
      "482013",
    );
  });

  it("does not ingest a zero-value out_msg even when other fields look valid", async () => {
    const tonTx = {
      transaction_id: { hash: "txhash6" },
      in_msg: { value: "0", msg_data: { text: "" } },
      out_msgs: [
        {
          source: JETTON_MASTER,
          destination: USER_ADDRESS,
          value: "0", // TonCenter returns amounts as strings - "0" is truthy in JS
          msg_data: { text: encodeComment("482013") },
        },
      ],
    };

    await (scanner as any).parseJettonTransfersIfPresent(
      USER_ADDRESS,
      tonTx,
      "txhash6",
      undefined,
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
