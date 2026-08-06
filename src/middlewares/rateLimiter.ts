import rateLimit from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";
import { redisClient, redisReady } from "../config/redis.js";

export const apiRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  store: new RedisStore({
    // node-redis v4's client exposes sendCommand directly - this is the
    // exact adapter shape rate-limit-redis expects, no wrapper needed.
    sendCommand: async (...args: string[]) => {
      await redisReady;
      return redisClient.sendCommand(args);
    },
    prefix: "rl:",
  }),
});
