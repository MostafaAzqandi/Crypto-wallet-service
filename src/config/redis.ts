import { createClient } from "redis";
import { logger } from "./logger.js";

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

// Resolves once redisClient.connect() has actually completed. Exists
// because some consumers issue a command the instant they're imported -
// e.g. rate-limit-redis's store, which loads its Lua script synchronously
// at module-load time, well before connectRedis() runs in bootstrap.
// node-redis v4 throws ClientClosedError (not queue-and-wait) for any
// command sent before .connect() resolves, so anything in that position
// needs to await this rather than assume the client is already live.
let resolveRedisReady: () => void;
export const redisReady: Promise<void> = new Promise((resolve) => {
  resolveRedisReady = resolve;
});

export const connectRedis = async (): Promise<void> => {
  try {
    await redisClient.connect();
    resolveRedisReady();
  } catch (error) {
    logger.fatal({ err: error }, "Failed to connect to Redis engine");
    process.exit(1);
  }
};
