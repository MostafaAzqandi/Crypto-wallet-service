import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/services/queue/webhookQueue.js", () => ({
  queueDepositWebhook: vi.fn(),
}));
vi.mock("../../src/models/Transaction.js", () => ({
  Transaction: { find: vi.fn() },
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
  webhookDeliveryTotal: { inc: vi.fn() },
}));

import { NotificationService } from "../../src/services/notificationService.js";
import { queueDepositWebhook } from "../../src/services/queue/webhookQueue.js";
import { Transaction } from "../../src/models/Transaction.js";
import { AlertService } from "../../src/services/alertService.js";

function makeTx(overrides: Record<string, unknown> = {}) {
  return {
    userId: "user1",
    blockchain: "ETHEREUM",
    address: "0xabc",
    txHash: "0xhash",
    logIndex: 0,
    amount: "1.0",
    asset: "ETH",
    blockNumber: 100,
    status: "detected",
    notifiedAt: null,
    save: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe("NotificationService.notifyStatusChange", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resets notifiedAt to null before attempting, then sets it on successful enqueue", async () => {
    (queueDepositWebhook as any).mockResolvedValueOnce(undefined);
    const tx = makeTx({ notifiedAt: new Date("2020-01-01") }); // simulate a prior successful notification

    await NotificationService.notifyStatusChange(tx as any);

    expect(tx.save).toHaveBeenCalledTimes(2); // reset save + final save
    expect(tx.notifiedAt).toBeInstanceOf(Date);
    expect(queueDepositWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ status: tx.status, txHash: tx.txHash }),
    );
  });

  it("leaves notifiedAt null (reset persisted, final set skipped) when the enqueue call throws", async () => {
    (queueDepositWebhook as any).mockRejectedValueOnce(
      new Error("queue unavailable"),
    );
    const tx = makeTx({ notifiedAt: new Date("2020-01-01") });

    await expect(
      NotificationService.notifyStatusChange(tx as any),
    ).resolves.toBeUndefined();

    expect(tx.save).toHaveBeenCalledTimes(1); // only the reset save
    expect(tx.notifiedAt).toBeNull();
  });

  it("never attempts the enqueue if the reset save itself throws", async () => {
    const tx = makeTx();
    tx.save = vi.fn().mockRejectedValueOnce(new Error("mongo unavailable"));

    await expect(
      NotificationService.notifyStatusChange(tx as any),
    ).resolves.toBeUndefined();

    expect(queueDepositWebhook).not.toHaveBeenCalled();
    expect(tx.notifiedAt).toBeNull(); // in-memory assignment happened even though the save failed
  });
});

describe("NotificationService.retryMissedNotifications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("queries for any status with notifiedAt still null", async () => {
    (Transaction.find as any).mockResolvedValueOnce([]);

    await NotificationService.retryMissedNotifications();

    expect(Transaction.find).toHaveBeenCalledWith({
      status: { $in: ["detected", "confirmed", "failed", "completed"] },
      notifiedAt: null,
    });
  });

  it("resolves the notification_backlog alert and does nothing when nothing is missed", async () => {
    (Transaction.find as any).mockResolvedValueOnce([]);
    const resolveSpy = vi.spyOn(AlertService, "resolve");

    await NotificationService.retryMissedNotifications();

    expect(resolveSpy).toHaveBeenCalledWith("notification_backlog");
  });

  it("retries every record with notifiedAt still null", async () => {
    const tx1 = makeTx({ txHash: "0xhash1" });
    const tx2 = makeTx({ txHash: "0xhash2" });
    (Transaction.find as any).mockResolvedValueOnce([tx1, tx2]);
    (queueDepositWebhook as any).mockResolvedValue(undefined);

    await NotificationService.retryMissedNotifications();

    expect(tx1.save).toHaveBeenCalledTimes(2); // reset + success, per record
    expect(tx2.save).toHaveBeenCalledTimes(2);
  });

  it("fires the notification_backlog alert once the missed count exceeds the threshold", async () => {
    process.env.NOTIFICATION_BACKLOG_ALERT_THRESHOLD = "1";
    const missed = [
      makeTx({ txHash: "a" }),
      makeTx({ txHash: "b" }),
      makeTx({ txHash: "c" }),
    ];
    (Transaction.find as any).mockResolvedValueOnce(missed);
    (queueDepositWebhook as any).mockResolvedValue(undefined);
    const fireSpy = vi.spyOn(AlertService, "fire").mockResolvedValueOnce();

    await NotificationService.retryMissedNotifications();

    expect(fireSpy).toHaveBeenCalledWith(
      "notification_backlog",
      expect.stringContaining("3 status changes"),
      expect.objectContaining({ count: 3, threshold: 1 }),
    );

    delete process.env.NOTIFICATION_BACKLOG_ALERT_THRESHOLD;
  });
});
