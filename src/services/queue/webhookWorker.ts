import type { Job } from "bullmq";
import { Worker } from "bullmq";
import type { IWebhookPayload } from "../../types/index.js";
import crypto from "crypto";
import { AppError } from "../../utils/AppError.js";
import { logger } from "../../config/logger.js";
import { webhookDeliveryTotal } from "../../config/metrics.js";

const bullMqWorkerConnectionOptions = {
  host: process.env.REDIS_HOST || "127.0.0.1",
  port: parseInt(process.env.REDIS_PORT || "6379", 10),
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: null,
};

const webhookWorker = new Worker<IWebhookPayload>(
  "wallet-webhooks",
  async (job: Job<IWebhookPayload>) => {
    const { data } = job;
    const targetUrl = process.env.EXCHANGE_WEBHOOK_URL!;
    const secret = process.env.WEBHOOK_SECRET!;

    // 1. Serialize the payload once to guarantee signature integrity
    const payloadString = JSON.stringify(data);

    // 2. Generate HMAC using the exact string transmitted in the body
    const secretSignature = crypto
      .createHmac("sha256", secret)
      .update(payloadString)
      .digest("hex");

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    try {
      const response = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Wallet-Signature": secretSignature,
          "X-Event-Id": data.eventId,
        },
        body: payloadString, // Send the exact string that was signed
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        throw new AppError(
          `Target returned non-2xx status code`,
          response.status,
        );
      }

      webhookDeliveryTotal.inc({ status: data.status, result: "success" });

      logger.info(
        { eventId: data.eventId, jobId: job.id, attempt: job.attemptsMade + 1 },
        "webhook delivered",
      );
    } catch (error) {
      clearTimeout(timeoutId);

      webhookDeliveryTotal.inc({ status: data.status, result: "failure" });

      throw error;
    }
  },
  {
    connection: bullMqWorkerConnectionOptions,
    concurrency: 10,
  },
);

webhookWorker.on("failed", (job, err) => {
  logger.error(
    {
      err,
      jobId: job?.id,
      eventId: job?.data?.eventId,
      attemptsMade: job?.attemptsMade,
    },
    "Webhook delivery failed definitively",
  );
});

export default webhookWorker;
