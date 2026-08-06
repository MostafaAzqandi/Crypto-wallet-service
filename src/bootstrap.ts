import { connectDatabase } from "./config/database.js";
import { connectRedis } from "./config/redis.js";
import { logger } from "./config/logger.js";
import dotenv from "dotenv";
dotenv.config();

export async function bootstrapInfrastructure(): Promise<void> {
  await connectDatabase();
  await connectRedis();
  logger.info("Data layers initialized successfully");
}
