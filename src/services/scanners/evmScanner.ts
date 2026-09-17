import type { TransactionResponse } from "ethers";
import { ethers } from "ethers";
import { redisClient } from "../../config/redis.js";
import { DepositService } from "../depositService.js";
import type { IBlockchainScanner, Blockchain } from "../../types/index.js";
import { AssetConfig } from "../../models/AssetConfig.js";
import { logger } from "../../config/logger.js";
import { CursorStore } from "./cursorStore.js";
import { scannerLagBlocks, scannerStatus } from "../../config/metrics.js";
import { AlertService } from "../alertService.js";
import { callWithFailover, CircuitOpenError } from "../../config/rpcResilience.js";

const ERC20_TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)");
const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 60_000;

export class EvmScanner implements IBlockchainScanner {
  public blockchain: Blockchain;
  private rpcUrls: string[];
  private providers = new Map<string, ethers.JsonRpcProvider>();
  private isRunning: boolean = false;
  private hasError: boolean = false;
  private currentBlock: number = 0;
  private errorCount: number = 0;
  private lastTokenSyncAt = 0;
  private readonly TOKEN_SYNC_INTERVAL_MS =
    Number(process.env.TOKEN_CONFIG_SYNC_INTERVAL_MS) || 5 * 60 * 1000;

  // Dynamic memory cache for supported tokens
  private supportedTokens: Map<string, { symbol: string; decimals: number }> =
    new Map();

  constructor(rpcUrls: string[], blockchain: "ETHEREUM" | "BSC") {
    this.rpcUrls = rpcUrls;
    this.blockchain = blockchain;
  }

  private getProvider(url: string): ethers.JsonRpcProvider {
    let provider = this.providers.get(url);
    if (!provider) {
      provider = new ethers.JsonRpcProvider(url);
      this.providers.set(url, provider);
    }
    return provider;
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.hasError = false;

    try {
      // Warm up supported tokens for this network from the database
      await this.syncSupportedTokens();
      this.lastTokenSyncAt = Date.now();

      // Resume from a persisted cursor if one exists; otherwise start at the chain tip
      const savedCursor = await CursorStore.load(this.blockchain);
      const latest = await callWithFailover(
        this.blockchain,
        this.rpcUrls,
        (url) => this.getProvider(url).getBlockNumber(),
        { timeoutMs: 10_000 },
      );
      this.currentBlock = savedCursor ?? latest;
      scannerLagBlocks.set(
        { blockchain: this.blockchain },
        Math.max(0, latest - this.currentBlock),
      );

      logger.info(
        {
          blockchain: this.blockchain,
          startBlock: this.currentBlock,
          resumed: savedCursor !== null,
          rpcUrls: this.rpcUrls.length,
        },
        "Scanner starting",
      );

      scannerStatus.set({ blockchain: this.blockchain }, 1);

      // Kick off processing loop in background
      this.loop().catch((err) => logger.error({ err, blockchain: this.blockchain }, "Scanner loop crashed"));
    } catch (err) {
      logger.error(
        { err, blockchain: this.blockchain },
        "initialize startup sequence failed",
      );
      this.isRunning = false;
      this.hasError = true;
      scannerStatus.set({ blockchain: this.blockchain }, -1);
      throw err;
    }
  }

  public async stop(): Promise<void> {
    this.isRunning = false;
    scannerStatus.set({ blockchain: this.blockchain }, 0);
  }

  public status(): "running" | "stopped" | "error" {
    if (this.hasError) return "error";
    return this.isRunning ? "running" : "stopped";
  }

  private async syncSupportedTokens(): Promise<void> {
    const tokens = await AssetConfig.find({
      blockchain: this.blockchain,
      type: "TOKEN",
    });

    const newMap = new Map<string, { symbol: string; decimals: number }>();
    for (const token of tokens) {
      if (token.contractAddress) {
        newMap.set(token.contractAddress.toLowerCase(), {
          symbol: token.symbol,
          decimals: token.decimals,
        });
      }
    }
    this.supportedTokens = newMap;
  }

  private async loop(): Promise<void> {
    const abiCoder = ethers.AbiCoder.defaultAbiCoder();
    const batchSize =
      Number(process.env[`${this.blockchain}_SCAN_BATCH_SIZE`]) || 10;
    const paceDelayMs =
      Number(process.env[`${this.blockchain}_RPC_PACE_MS`]) || 200;

    while (this.isRunning) {
      try {
        if (Date.now() - this.lastTokenSyncAt > this.TOKEN_SYNC_INTERVAL_MS) {
          await this.syncSupportedTokens();
          this.lastTokenSyncAt = Date.now();
        }

        const latest = await callWithFailover(
          this.blockchain,
          this.rpcUrls,
          (url) => this.getProvider(url).getBlockNumber(),
          { timeoutMs: 10_000 },
        );

        if (this.currentBlock > latest) {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }

        const toBlock = Math.min(this.currentBlock + batchSize - 1, latest);
        scannerLagBlocks.set(
          { blockchain: this.blockchain },
          Math.max(0, latest - this.currentBlock),
        );

        // Fetch blocks sequentially with pacing to stay within RPC rate limits.
        // Promise.all fired N requests simultaneously which blew compute-unit
        // quotas on free-tier providers (e.g. Alchemy 10 CUPS).
        const blockNumbers = Array.from(
          { length: toBlock - this.currentBlock + 1 },
          (_, i) => this.currentBlock + i,
        );
        const blocks: (Awaited<ReturnType<ethers.JsonRpcProvider["getBlock"]>> | null)[] = [];
        for (let i = 0; i < blockNumbers.length; i++) {
          if (i > 0) await new Promise((r) => setTimeout(r, paceDelayMs));
          blocks.push(
            await callWithFailover(
              this.blockchain,
              this.rpcUrls,
              (url) => this.getProvider(url).getBlock(blockNumbers[i], true),
              { timeoutMs: 10_000 },
            ),
          );
        }

        // Verify parent hash chain integrity after concurrent block fetch
        let reorgDetected = false;
        for (let i = 1; i < blocks.length; i++) {
          const prev = blocks[i - 1];
          const curr = blocks[i];
          if (prev && curr && prev.hash && curr.parentHash && prev.hash !== curr.parentHash) {
            logger.warn(
              { blockchain: this.blockchain, fromBlock: blockNumbers[0], toBlock: blockNumbers[blockNumbers.length - 1] },
              "Detected parentHash mismatch after concurrent block fetch - rolling back to reorg height",
            );
            reorgDetected = true;
            break;
          }
        }

        if (reorgDetected) {
          // Rewind cursor to before this batch; next scan will re-fetch from a lower height
          this.currentBlock = Math.max(0, blockNumbers[0] - batchSize);
          await CursorStore.save(this.blockchain, this.currentBlock);
          continue;
        }

        for (const block of blocks) {
          if (!block?.prefetchedTransactions) continue;
          for (const rawTx of block.prefetchedTransactions) {
            if (rawTx && typeof rawTx !== "string") {
              await this.checkNativeDeposit(rawTx as TransactionResponse);
            }
          }
        }

        logger.trace({ blockchain: this.blockchain, fromBlock: this.currentBlock - batchSize, toBlock: this.currentBlock - 1, batchSize }, "EVM block batch processed");

        // One ranged getLogs call covers the whole batch's token transfers
        await this.checkTokenDepositsRanged(
          this.currentBlock,
          toBlock,
          abiCoder,
        );

        this.currentBlock = toBlock + 1;
        await CursorStore.save(this.blockchain, this.currentBlock);

        if (this.hasError) {
          logger.info(
            { blockchain: this.blockchain, blockNumber: this.currentBlock },
            "Scanner recovered - back to healthy",
          );
          AlertService.resolve(`scanner_error_${this.blockchain}`);
        }
        this.hasError = false;
        this.errorCount = 0;
        scannerStatus.set({ blockchain: this.blockchain }, 1);
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          logger.warn({ chain: err.chain }, "Circuit breaker OPEN - skipping cycle");
          await new Promise((r) => setTimeout(r, 5_000));
          continue;
        }
        logger.error(
          { err, blockchain: this.blockchain, blockNumber: this.currentBlock },
          "Scanner error processing block",
        );
        this.hasError = true;
        scannerStatus.set({ blockchain: this.blockchain }, -1);

        await AlertService.fire(
          `scanner_error_${this.blockchain}`,
          `${this.blockchain} scanner is erroring`,
          {
            blockchain: this.blockchain,
            blockNumber: this.currentBlock,
            err: err instanceof Error ? err.message : String(err),
          },
        );

        const delay = Math.min(BASE_DELAY_MS * 2 ** this.errorCount, MAX_DELAY_MS);
        const jitter = delay * 0.1 * Math.random();
        await new Promise((r) => setTimeout(r, delay + jitter));
        this.errorCount++;
      }
    }
  }

  private async checkNativeDeposit(tx: TransactionResponse): Promise<void> {
    if (!tx.to || tx.value === 0n) return;

    // Internal gas-seeding transfer from our own hot wallet - not a
    // customer deposit, must never be ingested as one.
    const hotWalletEnvVar =
      this.blockchain === "BSC"
        ? "HOT_WALLET_ADDRESS_BSC"
        : "HOT_WALLET_ADDRESS_ETHEREUM";
    const hotWalletAddress = process.env[hotWalletEnvVar]?.toLowerCase();
    if (hotWalletAddress && tx.from?.toLowerCase() === hotWalletAddress) {
      return;
    }

    const addressLower = tx.to.toLowerCase();
    const redisKey = `scanner:addresses:${this.blockchain.toLowerCase()}`;

    const isUserWallet = await redisClient.sIsMember(redisKey, addressLower);

    if (!isUserWallet) return;

    // A plain value transfer was included in this block, but inclusion
    // alone doesn't guarantee it succeeded - verify against the receipt
    // rather than trusting `getBlock` alone.
    const receipt = await callWithFailover(
      this.blockchain,
      this.rpcUrls,
      (url) => this.getProvider(url).getTransactionReceipt(tx.hash),
      { timeoutMs: 5_000 },
    );
    if (!receipt || receipt.status !== 1) {
      logger.warn(
        { txHash: tx.hash, blockchain: this.blockchain },
        "Native transfer did not succeed on-chain - skipping ingestion",
      );
      return;
    }

    // Fetch dynamic native configuration to pull the correct asset symbol (ETH or BNB)
    const nativeConfig = await AssetConfig.findOne({
      blockchain: this.blockchain,
      type: "NATIVE",
    });
    const symbol =
      nativeConfig?.symbol || (this.blockchain === "BSC" ? "BNB" : "ETH");

    // Pipe the processed native block details over to DepositService
    await DepositService.processDeposit(
      this.blockchain,
      addressLower,
      tx.hash,
      ethers.formatEther(tx.value),
      symbol,
      -1, // Native transactions have no logIndex; use -1 to avoid collision with ERC20 log index 0
      tx.blockNumber ?? this.currentBlock,
    );
  }

  private async checkTokenDepositsRanged(
    fromBlock: number,
    toBlock: number,
    abiCoder: ethers.AbiCoder,
  ): Promise<void> {
    // Free-tier RPC providers commonly cap eth_getLogs to a small block
    // range (10 is a frequent limit) even when they're fine with a much
    // larger getBlock batch - so this is deliberately a separate knob from
    // {CHAIN}_SCAN_BATCH_SIZE, not reused from it.
    const maxLogsRange =
      Number(process.env[`${this.blockchain}_LOGS_RANGE_LIMIT`]) || 10;
    const paceDelayMs =
      Number(process.env[`${this.blockchain}_RPC_PACE_MS`]) || 200;

    let firstChunk = true;
    for (
      let chunkStart = fromBlock;
      chunkStart <= toBlock;
      chunkStart += maxLogsRange
    ) {
      if (!firstChunk) await new Promise((r) => setTimeout(r, paceDelayMs));
      firstChunk = false;
      const chunkEnd = Math.min(chunkStart + maxLogsRange - 1, toBlock);
      await this.fetchAndProcessTokenLogs(chunkStart, chunkEnd, abiCoder);
    }
  }

  private async fetchAndProcessTokenLogs(
    fromBlock: number,
    toBlock: number,
    abiCoder: ethers.AbiCoder,
  ): Promise<void> {
    // Retry with halving: some providers (e.g. Alchemy free tier) reject
    // eth_getLogs with "Internal error" when the block range is too wide.
    // Instead of failing the entire scan, halve the range and retry.
    let range = toBlock - fromBlock + 1;
    let currentStart = fromBlock;

    while (currentStart <= toBlock) {
      const currentEnd = Math.min(currentStart + range - 1, toBlock);
      try {
        const logs = await callWithFailover(
          this.blockchain,
          this.rpcUrls,
          (url) =>
            this.getProvider(url).getLogs({
              fromBlock: currentStart,
              toBlock: currentEnd,
              topics: [ERC20_TRANSFER_TOPIC],
            }),
          {
            timeoutMs: 10_000,
            // "Internal error" on eth_getLogs means block range too wide —
            // we retry with halving, so don't count it as a circuit breaker failure.
            isRetryable: (err) => (err.message ?? "").includes("Internal error"),
          },
        );
        logger.trace({ blockchain: this.blockchain, fromBlock: currentStart, toBlock: currentEnd, logsFound: logs.length }, "ERC20 transfer logs chunk fetched");

        for (const log of logs) {
          if (!log.topics[1] || !log.topics[2]) continue;

          const contractLower = log.address.toLowerCase();
          const tokenConfig = this.supportedTokens.get(contractLower);
          if (!tokenConfig) continue;

          // Extract raw target recipient layout from topic
          const cleanAddress = "0x" + log.topics[2].slice(26);
          const addressLower = cleanAddress.toLowerCase();

          const redisKey = `scanner:addresses:${this.blockchain.toLowerCase()}`;
          const isUserWallet = await redisClient.sIsMember(redisKey, addressLower);

          if (isUserWallet) {
            const decoded = abiCoder.decode(["uint256"], log.data);
            const rawValue: bigint = decoded[0];
            const amount = ethers.formatUnits(rawValue, tokenConfig.decimals);

            // Pipe token logs straight to the shared execution layer
            await DepositService.processDeposit(
              this.blockchain,
              addressLower,
              log.transactionHash,
              amount,
              tokenConfig.symbol,
              log.index,
              log.blockNumber,
            );
          }
        }

        // Success — advance past the processed range
        currentStart = currentEnd + 1;
        range = toBlock - fromBlock + 1; // reset to original for next chunk
      } catch (err: any) {
        const msg = err?.message ?? String(err);
        if (msg.includes("Internal error") && range > 1) {
          range = Math.max(1, Math.floor(range / 2));
          logger.warn(
            { blockchain: this.blockchain, fromBlock: currentStart, toBlock: currentEnd, newRange: range },
            "eth_getLogs rejected block range (Internal error) - halving range and retrying",
          );
          // Don't advance currentStart — retry same block with smaller range
        } else {
          throw err;
        }
      }
    }
  }
}
