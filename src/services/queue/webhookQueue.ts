import { Queue } from "bullmq";
import { IWebhookPayload } from "../../types/index.js";

const bullMqConnectionOptions = {
  host: process.env.REDIS_HOST || "127.0.0.1",
  port: parseInt(process.env.REDIS_PORT || "6379", 10),
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: null,
};

export const webhookQueue = new Queue<IWebhookPayload>("wallet-webhooks", {
  connection: bullMqConnectionOptions,
  defaultJobOptions: {
    attempts: 5,
    backoff: {
      type: "exponential",
      delay: 5000,
    },
    removeOnComplete: { age: 3600 },
    removeOnFail: { age: 86400 },
  },
});

export async function queueDepositWebhook(
  payload: IWebhookPayload,
): Promise<void> {
  // Deduplicates multiple delivery attempts of the exact same deposit
  const jobName =`${payload.status}-${payload.blockchain}-${payload.txHash}-${payload.address}` // `deposit-${payload.blockchain}-${payload.txHash}-${payload.address}`;
  await webhookQueue.add(jobName, payload, { jobId: jobName });
}
