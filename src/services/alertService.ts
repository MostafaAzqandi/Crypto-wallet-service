import { logger } from "../config/logger.js";

export class AlertService {
  // NOTE: Cooldown is in-memory and resets on process restart. This is
  // intentional - after a restart you want to know if the underlying
  // problem is still occurring.
  private static lastAlertedAt = new Map<string, number>();
  private static readonly COOLDOWN_MS = Number(process.env.ALERT_COOLDOWN_MS) || 15 * 60 * 1000;

  /**
   * Fires an alert, deduplicated by `key` within COOLDOWN_MS - prevents a
   * persistent problem (a scanner stuck erroring every retry cycle) from
   * spamming the alert channel once per cycle forever.
   */
  public static async fire(key: string, message: string, context: Record<string, unknown> = {}): Promise<void> {
    const now = Date.now();
    const last = this.lastAlertedAt.get(key) ?? 0;
    if (now - last < this.COOLDOWN_MS) return;

    this.lastAlertedAt.set(key, now);
    logger.error({ alertKey: key, ...context }, `ALERT: ${message}`);

    const webhookUrl = process.env.ALERT_WEBHOOK_URL;
    if (!webhookUrl) return; // logging above still happened - alerting is additive, not required

    try {
      await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `\u{1F6A8} ${message}\n${JSON.stringify(context, null, 2)}` }),
      });
    } catch (err) {
      logger.error({ err, alertKey: key }, "Failed to deliver alert webhook");
    }
  }

  /**
   * Clears the cooldown for a key - call this once a condition resolves
   * (e.g., a scanner recovers), so the *next* time it breaks, it alerts
   * again immediately rather than waiting out a cooldown that started
   * during the previous, now-resolved incident.
   */
  public static resolve(key: string): void {
    this.lastAlertedAt.delete(key);
  }
}