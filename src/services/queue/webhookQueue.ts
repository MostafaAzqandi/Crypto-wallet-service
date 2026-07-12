import { Queue } from "bullmq";

const bullMqConnectionOptions = {
  host: process.env.REDIS_HOST || "127.0.0.1",
  port: parseInt(process.env.REDIS_PORT || "6379", 10),
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: null, // Required by BullMQ architecture
};

export const webhookQueue = new Queue("wallet-webhooks", {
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

export interface IWebhookPayload {
  eventId: string;
  userId: string;
  blockchain: string;
  address: string;
  txHash: string;
  amount: string;
  asset: "NATIVE" | "TOKEN";
  tokenContract?: string;
  memo?: string;
}

export async function queueDepositWebhook(
  payload: IWebhookPayload,
): Promise<void> {
  const jobName = `deposit-${payload.blockchain}-${payload.txHash}-${payload.address}`;

  await webhookQueue.add(jobName, payload, { jobId: jobName });
}
