import { Worker, Job } from "bullmq";
import { IWebhookPayload } from "./webhookQueue.js";

const bullMqWorkerConnectionOptions = {
  host: process.env.REDIS_HOST || "127.0.0.1",
  port: parseInt(process.env.REDIS_PORT || "6379", 10),
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: null,
};

const webhookWorker = new Worker(
  "wallet-webhooks",
  async (job: Job<IWebhookPayload>) => {
    const { data } = job;
    console.log(
      `[Webhook Worker] Processing job ${job.id} for user ${data.userId}`,
    );

    const targetUrl = process.env.EXCHANGE_WEBHOOK_URL!;
    const secretSignature = process.env.WEBHOOK_SECRET!;

    // Create an AbortController to cleanly enforce an 8-second execution limit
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
        body: JSON.stringify(data),
        signal: controller.signal, // Link the abort signal here
      });

      // Clear the timeout safety net once the request finishes successfully
      clearTimeout(timeoutId);

      if (!response.ok) {
        throw new Error(
          `Target returned non-2xx status code: ${response.status}`,
        );
      }

      console.log(
        `[Webhook Worker] Successfully delivered webhook payload for transaction ${data.txHash}`,
      );
      return { success: true };
    } catch (error: any) {
      clearTimeout(timeoutId);
      if (error.name === "AbortError") {
        throw new Error(
          "Webhook delivery failed: Request timed out after 8000ms",
        );
      }
      throw error;
    }
  },
  {
    connection: bullMqWorkerConnectionOptions, // Pass options directly
    concurrency: 10,
  },
);

webhookWorker.on("failed", (job, err) => {
  console.error(
    `[Webhook Worker] Job ${job?.id} failed definitively: ${err.message}`,
  );
});
