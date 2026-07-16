import { createClient } from "redis";
import { logger } from "./logger";

const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";

export const redisClient = createClient({
  url: redisUrl,
});

redisClient.on("error", (error) =>
  logger.error({ err: error }, "Redis Client Client Runtime Error"),
);
redisClient.on("connect", () =>
  logger.info("Redis client initiating handshake"),
);
redisClient.on("ready", () =>
  logger.info("Redis client connected and memory engine is ready"),
);

export const connectRedis = async (): Promise<void> => {
  try {
    await redisClient.connect();
  } catch (error) {
    logger.fatal({ err: error }, "Failed to connect to Redis engine");
    process.exit(1);
  }
};
