import { Wallet } from "../../models/Wallet.js";
import { SolanaPool } from "../../models/SolanaPool.js";
import { AddressService } from "./addressService.js";
import { redisClient } from "../../config/redis.js";

type BlockchainType =
  | "TRON"
  | "ETHEREUM"
  | "BSC"
  | "BITCOIN"
  | "TON"
  | "SOLANA";

export class WalletService {
  /**
   * Retrieves an existing deposit address configuration for a user or
   * allocates a fresh one safely, keeping the high-speed Redis scanner cache warm.
   */
  public static async getOrCreateAddress(
    userId: string,
    blockchain: BlockchainType,
  ): Promise<string | { address: string; memo: string }> {
    // 1. Check database for an existing wallet mapping
    const existingWallet = await Wallet.findOne({ userId, blockchain });
    if (existingWallet) {
      if (blockchain === "TON") {
        return AddressService.generateTonMemoConfig(
          existingWallet.address,
          existingWallet.derivationIndex,
        );
      }
      return existingWallet.address;
    }

    // 2. Route Solana explicitly to the pre-generated pool allocation pipeline
    if (blockchain === "SOLANA") {
      return await this.allocateSolanaFromPool(userId);
    }

    // 3. Race-Condition Protection: Use Redis to track dynamic derivation indexes atomically
    const indexKey = `wallet:next_index:${blockchain}`;
    let nextIndex = await redisClient.incr(indexKey);

    if (nextIndex === 1) {
      // If Redis key was empty, find the highest existing index in MongoDB to sync up
      const highestWallet = await Wallet.findOne({ blockchain }).sort({
        derivationIndex: -1,
      });
      if (highestWallet) {
        nextIndex = highestWallet.derivationIndex + 1;
        await redisClient.set(indexKey, nextIndex);
      } else {
        nextIndex = 0; // First address on this network line
      }
    } else {
      nextIndex = nextIndex - 1; // Convert 1-based INCR return to 0-based derivation index
    }

    // 4. Cryptographic Derivation Routing
    let derivedAddress = "";
    const xpub = process.env[`${blockchain}_XPUB`];
    const tonMasterAddress = process.env.TON_MASTER_ADDRESS;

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
        derivedAddress = tonMasterAddress!; // TON maps everyone to the central master company wallet
        break;
      default:
        throw new Error(`Unsupported blockchain routing path: ${blockchain}`);
    }

    // 5. Atomic Storage & Redis Warmup Integration
    try {
      await Wallet.create({
        userId,
        blockchain,
        address: derivedAddress,
        derivationIndex: nextIndex,
      });

      // PUSH TO SCANNER CACHE: Add to the Redis Set tracking active deposit destinations
      const cacheKey = `scanner:addresses:${blockchain.toLowerCase()}`;
      await redisClient.sAdd(cacheKey, derivedAddress.toLowerCase());
    } catch (dbError: any) {
      // Handle rare edge-case duplicate calls gracefully
      if (dbError.code === 11000) {
        const fallbackWallet = await Wallet.findOne({ userId, blockchain });
        if (fallbackWallet) return fallbackWallet.address;
      }
      throw dbError;
    }

    if (blockchain === "TON") {
      return AddressService.generateTonMemoConfig(derivedAddress, nextIndex);
    }

    return derivedAddress;
  }

  /**
   * Secure Solana Allocation Strategy
   * Pulls an unallocated independent keypair from the pre-generated pool atomically.
   */
  private static async allocateSolanaFromPool(userId: string): Promise<string> {
    // 1. Attempt to grab an address
    let poolWallet = await SolanaPool.findOneAndUpdate(
      { isAllocated: false },
      {
        $set: {
          isAllocated: true,
          assignedToUser: userId,
          allocatedAt: new Date(),
        },
      },
      { new: true, sort: { derivationIndex: 1 } },
    );

    // 2. CRITICAL FALLBACK: If pool is empty, trigger an auto-replenish from the vault
    if (!poolWallet) {
      console.warn(
        "Solana pool empty! Triggering synchronous auto-replenish from secure vault...",
      );

      const response = await fetch(
        `${process.env.VAULT_SERVICE_URL}/replenish-solana`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${process.env.INTERNAL_API_SECRET}`,
          },
          body: JSON.stringify({ batchSize: 5000 }), // Ask for 5,000 addresses
        },
      );

      if (!response.ok)
        throw new Error(
          "Failed to communicate with Vault during pool exhaustion event.",
        );

      // Retry the lookup now that the vault has freshly populated the SolanaPool collection
      poolWallet = await SolanaPool.findOneAndUpdate(
        { isAllocated: false },
        {
          $set: {
            isAllocated: true,
            assignedToUser: userId,
            allocatedAt: new Date(),
          },
        },
        { new: true, sort: { derivationIndex: 1 } },
      );

      if (!poolWallet)
        throw new Error(
          "Solana pool allocation failed even after successful vault replenishment.",
        );
    }

    // 3. Keep the high-speed scanner warm
    await redisClient.sAdd(
      "scanner:addresses:solana",
      poolWallet.address.toLowerCase(),
    );

    return poolWallet.address;
  }
}
