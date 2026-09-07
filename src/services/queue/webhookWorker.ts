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
    const targetUrl = process.env.EXCHANGE_WEBHOOK_URL;
    const secret = process.env.WEBHOOK_SECRET;

    if (!targetUrl || !secret) {
      throw new AppError(
        "EXCHANGE_WEBHOOK_URL or WEBHOOK_SECRET not configured",
        500,
      );
    }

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
        const status = response.status;
        // 4xx = permanent failure (bad payload, wrong auth) — don't retry
        if (status >= 400 && status < 500) {
          logger.error(
            { eventId: data.eventId, status, jobId: job.id },
            "Webhook delivery permanent failure (4xx) - will not retry",
          );
          webhookDeliveryTotal.inc({ status: data.status, result: "failure" });
          return; // Exit without throwing — BullMQ won't retry
        }
        throw new AppError(
          `Target returned non-2xx status code`,
          status,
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
