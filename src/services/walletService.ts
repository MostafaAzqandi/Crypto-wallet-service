import { Wallet } from "../models/Wallet.js";
import { SolanaPool } from "../models/SolanaPool.js";
import { AddressService } from "./addressService.js";
import { redisClient } from "../config/redis.js";
import type { Blockchain } from "../types/index.js"; // Importing your centralized type!
import { AppError } from "../utils/AppError.js";
import { logger } from "../config/logger.js";
import crypto from "crypto";

export interface IDepositAddress {
  address: string;
  memo: string | null;
}

export class WalletService {
  /**
   * Safe helper to normalize address casing for Redis sets based on the network type
   */
  public static formatScannerAddress(
    address: string,
    blockchain: Blockchain,
  ): string {
    if (blockchain === "ETHEREUM" || blockchain === "BSC") {
      return address.toLowerCase();
    }
    return address; // Keep original case for BTC, SOL, TON, TRON
  }

  /**
   * Retrieves an existing deposit address configuration for a user or
   * allocates a fresh one safely, keeping the high-speed Redis scanner cache warm.
   *
   * Always returns the same shape - `{ address, memo }` - regardless of
   * chain, with `memo: null` for every chain that doesn't use one. TON used
   * to be special-cased to return `{ address, memo }` while every other
   * chain returned a bare string; that inconsistency forced integrators to
   * special-case TON on every call. See `roadmap.md` item 13 / `api.md`.
   */
  public static async getOrCreateAddress(
    userId: string,
    blockchain: Blockchain, // Explicitly typed with your core Blockchain type!
  ): Promise<IDepositAddress> {
    const MAX_LOCK_RETRIES = 5;
    const LOCK_RETRY_DELAY_MS = 200;

    for (let attempt = 0; attempt <= MAX_LOCK_RETRIES; attempt++) {
      logger.debug({ blockchain, attempt }, "Attempting to acquire index lock for address derivation");
      // 1. Check database for an existing wallet mapping
      const existingWallet = await Wallet.findOne({ userId, blockchain });
      if (existingWallet) {
        if (blockchain === "TON") {
          const tonConfig = AddressService.generateTonMemoConfig(
            existingWallet.address,
            existingWallet.derivationIndex,
          );
          return { address: tonConfig.address, memo: tonConfig.memo };
        }
        return { address: existingWallet.address, memo: null };
      }

      // 2. Route Solana explicitly to the pre-generated pool allocation pipeline
      if (blockchain === "SOLANA") {
        const address = await this.allocateSolanaFromPool(userId);
        return { address, memo: null };
      }

      // 3. Race-Condition Proof Index Synchronization
      const indexKey = `wallet:next_index:${blockchain}`;
      const lockKey = `wallet:lock:${blockchain}`;
      const lockToken = crypto.randomUUID();

      // Try to acquire lock directly - if it fails, wait and retry
      const acquiredLock = await redisClient.set(lockKey, lockToken, {
        NX: true,
        EX: 30,
      });
      if (!acquiredLock) {
        if (attempt < MAX_LOCK_RETRIES) {
          await new Promise((resolve) =>
            setTimeout(resolve, LOCK_RETRY_DELAY_MS),
          );
          continue;
        }
        throw new AppError(
          `Failed to acquire index lock for ${blockchain} after ${MAX_LOCK_RETRIES} retries`,
          503,
        );
      }

      // Lock acquired - check and initialize index if needed, then increment
      try {
        const exists = await redisClient.exists(indexKey);
        if (!exists) {
          const highestWallet = await Wallet.findOne({ blockchain }).sort({
            derivationIndex: -1,
          });
          const startIndex = highestWallet
            ? highestWallet.derivationIndex + 1
            : 0;
          // Use NX to ensure only one concurrent initializer wins
          await redisClient.set(indexKey, startIndex, { NX: true });
          logger.debug({ blockchain, startIndex }, "Initialized Redis derivation index");
        }

        const rawNextIndex = await redisClient.incr(indexKey);
        const nextIndex = rawNextIndex - 1; // Convert to 0-based index

        // 4. Cryptographic Derivation Routing
        let derivedAddress = "";
        let memo: string | undefined = undefined;
        const xpub = process.env[`${blockchain}_XPUB`];
        const tonMasterAddress = process.env.TON_MASTER_ADDRESS;

        if (blockchain !== "TON" && !xpub) {
          throw new AppError(
            `${blockchain}_XPUB environment variable is not configured`,
            500,
          );
        }
        if (blockchain === "TON" && !tonMasterAddress) {
          throw new AppError(
            "TON_MASTER_ADDRESS environment variable is not configured",
            500,
          );
        }

        switch (blockchain) {
          case "ETHEREUM":
          case "BSC":
            derivedAddress = AddressService.generateEVMAddress(xpub!, nextIndex);
            break;
          case "TRON":
            derivedAddress = AddressService.generateTronAddress(xpub!, nextIndex);
            break;
          case "BITCOIN":
            derivedAddress = AddressService.generateBitcoinAddress(
              xpub!,
              nextIndex,
            );
            break;
          case "TON":
            derivedAddress = tonMasterAddress!;
            const tonConfig = AddressService.generateTonMemoConfig(
              derivedAddress,
              nextIndex,
            );
            memo = tonConfig.memo;
            break;
          default:
            throw new AppError(
              `Unsupported blockchain routing path: ${blockchain}`,
              400,
            );
        }

        logger.debug({ blockchain, nextIndex, derivedAddress }, "Address derived via HD path");

        // 5. Atomic Storage & Redis Warmup Integration
        try {
          await Wallet.create({
            userId,
            blockchain,
            address: derivedAddress,
            derivationIndex: nextIndex,
            memo: memo,
          });

          const cacheKey = `scanner:addresses:${blockchain.toLowerCase()}`;
          const formattedAddressForCache = this.formatScannerAddress(
            derivedAddress,
            blockchain,
          );
          // Best-effort cache warmup — Redis failure must not crash wallet creation
          await redisClient.sAdd(cacheKey, formattedAddressForCache).catch((err) => {
            logger.warn({ err, blockchain }, "Failed to warm scanner address cache — scanner will pick it up on next scan");
          });
        } catch (dbError: any) {
          if (dbError.code === 11000) {
            // Index was already incremented but this user already has a wallet
            // for this chain. Do NOT decrement — the gap is harmless and
            // decrementing under concurrent load can cause index reuse.
            const fallbackWallet = await Wallet.findOne({ userId, blockchain });
            if (fallbackWallet) {
              if (blockchain === "TON") {
                const tonConfig = AddressService.generateTonMemoConfig(
                  fallbackWallet.address,
                  fallbackWallet.derivationIndex,
                );
                return { address: tonConfig.address, memo: tonConfig.memo };
              }
              return { address: fallbackWallet.address, memo: null };
            }
          }
          throw dbError;
        }

        if (blockchain === "TON") {
          return { address: derivedAddress, memo: memo! };
        }

        return { address: derivedAddress, memo: null };
      } finally {
        // Only delete if we still own the lock (prevents deleting a new holder's lock after TTL expiry)
        const currentVal = await redisClient.get(lockKey);
        if (currentVal === lockToken) {
          await redisClient.del(lockKey);
        }
      }
    }

    throw new AppError(
      `Failed to acquire index lock for ${blockchain} after ${MAX_LOCK_RETRIES} retries`,
      503,
    );
  }

  /**
   * Secure Solana Allocation Strategy
   */
  private static async allocateSolanaFromPool(userId: string): Promise<string> {
    let poolWallet = await SolanaPool.findOneAndUpdate(
      { isAllocated: false },
      {
        $set: {
          isAllocated: true,
          assignedToUser: userId,
          allocatedAt: new Date(),
        },
      },
      { returnDocument: "after", sort: { derivationIndex: 1 } },
    );

    if (!poolWallet) {
      poolWallet = await this.replenishAndAllocate(userId);
    }

    // Mirror the allocation into Wallet - this is what DepositService and
    // every read-endpoint query against, not SolanaPool directly.
    try {
      await Wallet.create({
        userId,
        blockchain: "SOLANA",
        address: poolWallet.address,
        derivationIndex: poolWallet.derivationIndex,
      });
    } catch (dbError: any) {
      if (dbError.code === 11000) {
        // A Wallet already exists for this user+chain (race with another
        // concurrent request) - the SolanaPool row we just claimed is now
        // orphaned as allocated-but-unlinked. Not ideal, but safe: return
        // the existing wallet's address rather than the one we just claimed.
        const existing = await Wallet.findOne({ userId, blockchain: "SOLANA" });
        if (existing) {
          logger.debug({ userId, address: existing.address, blockchain: "SOLANA" }, "Solana pool allocation race - falling back to existing wallet");
          // Release the orphaned pool row since we're returning the existing wallet
          await SolanaPool.updateOne(
            { address: poolWallet.address },
            { $set: { isAllocated: false }, $unset: { assignedToUser: "", allocatedAt: "" } },
          );
          const cacheKey = "scanner:addresses:solana";
          await redisClient.sAdd(
            cacheKey,
            this.formatScannerAddress(existing.address, "SOLANA"),
          );
          return existing.address;
        }
      }
      // Non-duplicate write failure (network timeout, disk full, etc.)
      // Roll back the pool allocation so the row isn't orphaned.
      await SolanaPool.updateOne(
        { address: poolWallet.address },
        { $set: { isAllocated: false }, $unset: { assignedToUser: "", allocatedAt: "" } },
      );
      throw dbError;
    }

    const cacheKey = "scanner:addresses:solana";
    const formattedAddressForCache = this.formatScannerAddress(
      poolWallet.address,
      "SOLANA",
    );
    await redisClient.sAdd(cacheKey, formattedAddressForCache);

    return poolWallet.address;
  }

  private static async replenishAndAllocate(userId: string) {
    const lockKey = "wallet:lock:solana-replenish";
    const lockToken = crypto.randomUUID();
    const lockAcquired = await redisClient.set(lockKey, lockToken, {
      NX: true,
      EX: 30, // safety TTL in case the holder crashes mid-replenish
    });
    logger.debug({ userId, lockAcquired, lockKey }, "Solana pool replenish lock attempt");

    if (!lockAcquired) {
      // Someone else is already replenishing - wait briefly and retry the allocation
      // instead of also calling the Vault ourselves.
      await new Promise((r) => setTimeout(r, 2000));
      const poolWallet = await SolanaPool.findOneAndUpdate(
        { isAllocated: false },
        {
          $set: {
            isAllocated: true,
            assignedToUser: userId,
            allocatedAt: new Date(),
          },
        },
        { returnDocument: "after", sort: { derivationIndex: 1 } },
      );

      if (!poolWallet) {
        throw new AppError(
          "Solana pool still empty after waiting for a concurrent replenishment.",
          503,
        );
      }
      return poolWallet;
    }

    try {
      logger.warn("Solana pool empty! Triggering auto-replenish");

      const controller = new AbortController();
      const vaultTimeout = setTimeout(() => controller.abort(), 15_000);
      let response: Response;
      try {
        response = await fetch(
          `${process.env.VAULT_SERVICE_URL}/replenish-solana`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${process.env.INTERNAL_API_SECRET}`,
            },
            body: JSON.stringify({ batchSize: 5000 }),
            signal: controller.signal,
          },
        );
      } finally {
        clearTimeout(vaultTimeout);
      }

      logger.debug({ responseOk: response.ok, responseStatus: response.status, blockchain: "SOLANA" }, "Vault replenish-solana API response received");

      if (!response.ok) {
        throw new AppError(
          "Failed to communicate with Vault during pool exhaustion event.",
          response.status,
        );
      }

      const { addresses } = (await response.json()) as {
        addresses: { address: string; derivationIndex: number }[];
      };

      if (!addresses || addresses.length === 0) {
        throw new AppError(
          "Vault returned no addresses to replenish pool.",
          502,
        );
      }

      await SolanaPool.insertMany(
        addresses.map((a) => ({
          address: a.address,
          derivationIndex: a.derivationIndex,
          isAllocated: false,
        })),
        { ordered: false }, // one duplicate-index failure shouldn't block the rest of the batch
      );

      logger.info(
        { count: addresses.length },
        "Solana pool replenished from Vault",
      );

      const poolWallet = await SolanaPool.findOneAndUpdate(
        { isAllocated: false },
        {
          $set: {
            isAllocated: true,
            assignedToUser: userId,
            allocatedAt: new Date(),
          },
        },
        { returnDocument: "after", sort: { derivationIndex: 1 } },
      );

      if (!poolWallet) {
        throw new AppError(
          "Solana pool allocation failed even after successful vault replenishment.",
          404,
        );
      }

      return poolWallet;
    } finally {
      const currentVal = await redisClient.get(lockKey);
      if (currentVal === lockToken) {
        await redisClient.del(lockKey);
      }
    }
  }
}
