import { redisClient } from "../../config/redis.js";
import { logger } from "../../config/logger.js";
import type { Blockchain } from "../../types/index.js";

export class CursorStore {
  private static keyFor(blockchain: Blockchain): string {
    return `scanner:last_block:${blockchain}`;
  }

  public static async load(blockchain: Blockchain): Promise<number | null> {
    const stored = await redisClient.get(this.keyFor(blockchain));
    if (stored === null) return null;
    const parsed = parseInt(stored, 10);
    if (Number.isNaN(parsed)) return null;
    return parsed;
  }

  public static async save(
    blockchain: Blockchain,
    block: number,
  ): Promise<void> {
    await redisClient.set(this.keyFor(blockchain), block.toString(), { EX: 60 * 60 * 24 * 30 });
    logger.debug({ blockchain, block }, "Saved scanner cursor to Redis");
  }
  private static addressKeyFor(
    blockchain: Blockchain,
    address: string,
  ): string {
    return `scanner:last_lt:${blockchain}:${address}`;
  }

  public static async loadAddressCursor(
    blockchain: Blockchain,
    address: string,
  ): Promise<string | null> {
    return redisClient.get(this.addressKeyFor(blockchain, address));
  }

  public static async saveAddressCursor(
    blockchain: Blockchain,
    address: string,
    lt: string,
  ): Promise<void> {
    await redisClient.set(this.addressKeyFor(blockchain, address), lt, { EX: 60 * 60 * 24 * 30 });
    logger.debug({ blockchain, address, lt }, "Saved address cursor to Redis");
  }
}
