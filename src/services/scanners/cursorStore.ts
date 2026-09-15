import { redisClient } from "../../config/redis.js";
import { logger } from "../../config/logger.js";
import type { Blockchain } from "../../types/index.js";
import { ScannerCursor } from "../../models/ScannerCursor.js";

export class CursorStore {
  private static keyFor(blockchain: Blockchain): string {
    return `scanner:last_block:${blockchain}`;
  }

  public static async load(blockchain: Blockchain): Promise<number | null> {
    const key = this.keyFor(blockchain);
    const stored = await redisClient.get(key);
    if (stored !== null) {
      const parsed = parseInt(stored, 10);
      if (!Number.isNaN(parsed)) return parsed;
    }
    // Redis miss — fallback to Mongo (survives total Redis loss)
    try {
      const doc = await ScannerCursor.findOne({ key });
      if (doc) {
        const parsed = parseInt(doc.value, 10);
        if (!Number.isNaN(parsed)) {
          // Warm Redis for next call
          await redisClient.set(key, parsed.toString()).catch(() => {});
          return parsed;
        }
      }
    } catch {}
    return null;
  }

  public static async save(
    blockchain: Blockchain,
    block: number,
  ): Promise<void> {
    const key = this.keyFor(blockchain);
    const value = block.toString();
    await redisClient.set(key, value);
    // Durable fallback — best-effort, never throw on Mongo failure
    ScannerCursor.updateOne({ key }, { $set: { value } }, { upsert: true }).catch((err) =>
      logger.warn({ err, key }, "Failed to persist cursor to Mongo fallback"),
    );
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
    const key = this.addressKeyFor(blockchain, address);
    const stored = await redisClient.get(key);
    if (stored !== null) return stored;
    try {
      const doc = await ScannerCursor.findOne({ key });
      if (doc) {
        await redisClient.set(key, doc.value).catch(() => {});
        return doc.value;
      }
    } catch {}
    return null;
  }

  public static async saveAddressCursor(
    blockchain: Blockchain,
    address: string,
    lt: string,
  ): Promise<void> {
    const key = this.addressKeyFor(blockchain, address);
    await redisClient.set(key, lt);
    ScannerCursor.updateOne({ key }, { $set: { value: lt } }, { upsert: true }).catch((err) =>
      logger.warn({ err, key }, "Failed to persist address cursor to Mongo"),
    );
    logger.debug({ blockchain, address, lt }, "Saved address cursor to Redis");
  }

  // Solana per-address signature cursor — unified through CursorStore so all
  // chains share the same persistence model (no TTL, no namespace split).
  private static solanaKeyFor(address: string): string {
    return `scanner:last_sig:solana:${address}`;
  }

  public static async loadSolanaCursor(address: string): Promise<string | null> {
    const key = this.solanaKeyFor(address);
    const stored = await redisClient.get(key);
    if (stored !== null) return stored;
    try {
      const doc = await ScannerCursor.findOne({ key });
      if (doc) {
        await redisClient.set(key, doc.value).catch(() => {});
        return doc.value;
      }
    } catch {}
    return null;
  }

  public static async saveSolanaCursor(address: string, signature: string): Promise<void> {
    const key = this.solanaKeyFor(address);
    await redisClient.set(key, signature);
    ScannerCursor.updateOne({ key }, { $set: { value: signature } }, { upsert: true }).catch((err) =>
      logger.warn({ err, key }, "Failed to persist Solana cursor to Mongo"),
    );
    logger.debug({ address, signature }, "Saved Solana cursor to Redis");
  }
}
