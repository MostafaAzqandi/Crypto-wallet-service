import { ethers } from "ethers";
import { TronWeb } from "tronweb";
import * as bitcoin from "bitcoinjs-lib";
import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction as SolanaTransaction,
} from "@solana/web3.js";
import { NotificationService } from "./notificationService.js";
import { Wallet as WalletModel } from "../models/Wallet.js";
import { Transaction as TransactionModel } from "../models/Transaction.js";
import { logger } from "../config/logger.js";
import { AppError } from "../utils/AppError.js";
import { AssetConfig } from "../models/AssetConfig.js";
import { callWithResilience } from "../config/rpcResilience.js";

const ERC20_ABI = [
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
];

const EVM_NATIVE_CONFIG: Record<
  "ETHEREUM" | "BSC",
  { rpcEnvVar: string; hotWalletEnvVar: string }
> = {
  ETHEREUM: {
    rpcEnvVar: "ETH_RPC_URL",
    hotWalletEnvVar: "HOT_WALLET_ADDRESS_ETHEREUM",
  },
  BSC: {
    rpcEnvVar: "BSC_RPC_URL",
    hotWalletEnvVar: "HOT_WALLET_ADDRESS_BSC",
  },
};

export class SweeperEngine {
  public static async sweepEthereumDeposit(walletId: string): Promise<void> {
    return this.sweepEvmNativeDeposit(walletId, "ETHEREUM");
  }

  public static async sweepBscDeposit(walletId: string): Promise<void> {
    return this.sweepEvmNativeDeposit(walletId, "BSC");
  }

  private static async sweepEvmNativeDeposit(
    walletId: string,
    blockchain: "ETHEREUM" | "BSC",
  ): Promise<void> {
    const wallet = await WalletModel.findById(walletId);
    if (!wallet) throw new AppError("Wallet not found", 404);
    if (wallet.blockchain !== blockchain) {
      throw new AppError(
        `sweepEvmNativeDeposit(${blockchain}) called with a ${wallet.blockchain} wallet`,
        400,
      );
    }

    // Gate everything on this system having actually recorded at least one
    // deposit for this address - never sweep purely off live chain balance.
    const eligibleDeposits = await TransactionModel.find({
      address: wallet.address,
      blockchain,
      status: "confirmed",
    });

    if (eligibleDeposits.length === 0) {
      logger.info(
        { address: wallet.address, blockchain },
        "No recorded deposits eligible to sweep - skipping",
      );
      return;
    }

    const { rpcEnvVar, hotWalletEnvVar } = EVM_NATIVE_CONFIG[blockchain];
    const rpcUrl = process.env[rpcEnvVar];
    const hotWalletAddress = process.env[hotWalletEnvVar];

    if (!rpcUrl) throw new AppError(`${rpcEnvVar} is not configured`, 500);
    if (!hotWalletAddress)
      throw new AppError(`${hotWalletEnvVar} is not configured`, 500);

    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const balance = await callWithResilience(
      blockchain,
      () => provider.getBalance(wallet.address),
      { timeoutMs: 10_000 },
    );

    if (balance === 0n) {
      logger.info(
        { address: wallet.address, blockchain },
        "Nothing to sweep - zero balance",
      );
      return;
    }

    const feeData = await callWithResilience(
      blockchain,
      () => provider.getFeeData(),
      { timeoutMs: 10_000 },
    );
    const gasLimit = 21000n;
    const maxFeePerGas = feeData.maxFeePerGas ?? ethers.parseUnits("5", "gwei");
    const maxPriorityFeePerGas =
      feeData.maxPriorityFeePerGas ?? ethers.parseUnits("1", "gwei");
    const estimatedFee = gasLimit * maxFeePerGas;

    if (balance <= estimatedFee) {
      logger.warn(
        {
          address: wallet.address,
          blockchain,
          balance: balance.toString(),
          estimatedFee: estimatedFee.toString(),
        },
        "Balance too low to cover gas - needs seeding first!",
      );
      return;
    }

    const sweepAmount = balance - estimatedFee;
    logger.debug({ address: wallet.address, blockchain, balance: balance.toString(), gasLimit: gasLimit.toString(), maxFeePerGas: maxFeePerGas.toString(), sweepAmount: sweepAmount.toString() }, "EVM sweep fee calculation");
    const nonce = await callWithResilience(
      blockchain,
      () => provider.getTransactionCount(wallet.address, "pending"),
      { timeoutMs: 10_000 },
    );
    const network = await callWithResilience(
      blockchain,
      () => provider.getNetwork(),
      { timeoutMs: 10_000 },
    );

    const unsignedTx = ethers.Transaction.from({
      to: hotWalletAddress,
      value: sweepAmount,
      gasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas,
      nonce,
      chainId: network.chainId,
      type: 2,
    });

    logger.info(
      {
        address: wallet.address,
        blockchain,
        sweepAmount: sweepAmount.toString(),
        eligibleDepositCount: eligibleDeposits.length,
      },
      "Requesting Vault signature for sweep",
    );
    logger.info(
      { derivationIndex: wallet.derivationIndex, blockchain },
      "Sending to Vault for signing",
    );

    const response = await fetch(
      `${process.env.VAULT_SERVICE_URL}/sign-transaction`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.INTERNAL_API_SECRET}`,
        },
        body: JSON.stringify({
          blockchain: wallet.blockchain,
          derivationIndex: wallet.derivationIndex,
          unsignedTx: unsignedTx.unsignedSerialized,
        }),
      },
    );

    if (!response.ok) {
      throw new AppError(
        `Vault signing request failed: ${response.status}`,
        response.status,
      );
    }

    const { signedTx } = (await response.json()) as { signedTx: string };

    const recoveredSender = ethers.Transaction.from(signedTx).from;
    logger.info(
      { expectedAddress: wallet.address, recoveredSender, blockchain },
      "Verifying signed transaction sender matches the deposit address",
    );

    if (recoveredSender?.toLowerCase() !== wallet.address.toLowerCase()) {
      throw new AppError(
        `Signature mismatch: expected ${wallet.address}, signed transaction recovers to ${recoveredSender}`,
        500,
      );
    }

    const broadcastResult = await callWithResilience(
      blockchain,
      () => provider.broadcastTransaction(signedTx),
      { timeoutMs: 10_000 },
    );

    logger.info(
      {
        address: wallet.address,
        blockchain,
        sweepTxHash: broadcastResult.hash,
      },
      "Sweep transaction broadcast",
    );

    logger.info(
      { address: wallet.address, sweepTxHash: broadcastResult.hash },
      "Waiting for on-chain confirmation (ETH)",
    );
    const waitPromise = broadcastResult.wait();
    await Promise.race([
      waitPromise,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("broadcastResult.wait() timed out after 60s")),
          60_000,
        ),
      ),
    ]).catch((err) => {
      waitPromise.catch(() => {});
      throw err;
    });
    logger.info(
      { address: wallet.address, sweepTxHash: broadcastResult.hash },
      "On-chain confirmation received (ETH)",
    );

    await TransactionModel.updateMany(
      { _id: { $in: eligibleDeposits.map((d) => d._id) } },
      { $set: { status: "completed" } },
    );
    for (const deposit of eligibleDeposits) {
      deposit.status = "completed";
      await NotificationService.notifyStatusChange(deposit);
    }
  }

  public static async sweepTronDeposit(walletId: string): Promise<void> {
    const wallet = await WalletModel.findById(walletId);
    if (!wallet) throw new AppError("Wallet not found", 404);
    if (wallet.blockchain !== "TRON") {
      throw new AppError("sweepTronDeposit only handles TRON wallets", 400);
    }

    const eligibleDeposits = await TransactionModel.find({
      address: wallet.address,
      blockchain: "TRON",
      status: "confirmed",
    });

    if (eligibleDeposits.length === 0) {
      logger.info(
        { address: wallet.address },
        "No recorded TRON deposits eligible to sweep",
      );
      return;
    }

    const hotWalletAddress = process.env.HOT_WALLET_ADDRESS_TRON;
    if (!hotWalletAddress) {
      throw new AppError("HOT_WALLET_ADDRESS_TRON is not configured", 500);
    }

    const tronWeb = new TronWeb({ fullHost: process.env.TRON_RPC_URL });

    const balanceSun = await callWithResilience("TRON", () => tronWeb.trx.getBalance(wallet.address), { timeoutMs: 15_000 });
    if (balanceSun === 0) {
      logger.info(
        { address: wallet.address },
        "Nothing to sweep - zero TRX balance",
      );
      return;
    }

    // TRON's account-level fee is bandwidth-based, not fixed like EVM gas.
    // A safe fixed buffer avoids needing to model bandwidth precisely for
    // a first pass - revisit with real bandwidth estimation if this proves
    // too conservative or transactions start failing for insufficient fee.
    const feeBufferSun = 1_000_000; // 1 TRX, comfortably covers a simple transfer
    if (balanceSun <= feeBufferSun) {
      logger.warn(
        { address: wallet.address, balanceSun },
        "Balance too low to cover TRON fee buffer",
      );
      return;
    }

    const sweepAmountSun = balanceSun - feeBufferSun;

    // Build the unsigned transaction via TRON's own RPC - there's no
    // client-side tx-building library the way ethers builds EVM txs.
    const unsignedTx = await callWithResilience(
      "TRON",
      () => tronWeb.transactionBuilder.sendTrx(hotWalletAddress, sweepAmountSun, wallet.address),
      { timeoutMs: 15_000 },
    );

    logger.info(
      {
        address: wallet.address,
        sweepAmountSun,
        eligibleDepositCount: eligibleDeposits.length,
      },
      "Requesting Vault signature for TRON sweep",
    );

    const response = await fetch(
      `${process.env.VAULT_SERVICE_URL}/sign-transaction`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.INTERNAL_API_SECRET}`,
        },
        body: JSON.stringify({
          blockchain: "TRON",
          derivationIndex: wallet.derivationIndex,
          unsignedTx: JSON.stringify(unsignedTx),
        }),
      },
    );

    if (!response.ok) {
      throw new AppError(
        `Vault signing request failed: ${response.status}`,
        response.status,
      );
    }

    const { signedTx } = (await response.json()) as { signedTx: string };
    const parsedSignedTx = JSON.parse(signedTx);

    const broadcastResult =
      await callWithResilience("TRON", () => tronWeb.trx.sendRawTransaction(parsedSignedTx), { timeoutMs: 15_000 });

    if (!broadcastResult.result) {
      throw new AppError(
        `TRON broadcast failed: ${JSON.stringify(broadcastResult)}`,
        500,
      );
    }

    logger.info(
      { address: wallet.address, sweepTxHash: broadcastResult.txid },
      "TRON sweep transaction broadcast",
    );

    logger.info(
      { address: wallet.address, sweepTxHash: broadcastResult.txid },
      "Waiting for on-chain confirmation (TRON)",
    );
    // TronWeb's getConfirmedTransaction has no built-in timeout and can hang
    // indefinitely if the RPC node stops responding. callWithResilience wraps
    // it with a 15s timeout via Promise.race. Note: this does NOT cancel the
    // underlying HTTP request (TronWeb doesn't accept AbortSignal), but it
    // unblocks the sweeper loop — the orphaned request will eventually time
    // out or complete in the background.
    await callWithResilience("TRON", () => tronWeb.trx.getConfirmedTransaction(broadcastResult.txid), { timeoutMs: 15_000 });
    logger.info(
      { address: wallet.address, sweepTxHash: broadcastResult.txid },
      "On-chain confirmation received (TRON)",
    );

    await TransactionModel.updateMany(
      { _id: { $in: eligibleDeposits.map((d) => d._id) } },
      { $set: { status: "completed" } },
    );

    for (const deposit of eligibleDeposits) {
      deposit.status = "completed";
      await NotificationService.notifyStatusChange(deposit);
    }
  }

  public static async sweepBitcoinDeposit(walletId: string): Promise<void> {
    const wallet = await WalletModel.findById(walletId);
    if (!wallet) throw new AppError("Wallet not found", 404);
    if (wallet.blockchain !== "BITCOIN") {
      throw new AppError(
        "sweepBitcoinDeposit only handles BITCOIN wallets",
        400,
      );
    }

    // Gate everything on this system having actually recorded deposits for
    // this address - never discover funds purely from chain state.
    const eligibleDeposits = await TransactionModel.find({
      address: wallet.address,
      blockchain: "BITCOIN",
      status: "confirmed",
    });

    if (eligibleDeposits.length === 0) {
      logger.info(
        { address: wallet.address },
        "No recorded BTC deposits eligible to sweep",
      );
      return;
    }

    const hotWalletAddress = process.env.HOT_WALLET_ADDRESS_BITCOIN;
    if (!hotWalletAddress) {
      throw new AppError("HOT_WALLET_ADDRESS_BITCOIN is not configured", 500);
    }

    // Verify each recorded deposit is still an unspent output - Alchemy's
    // Bitcoin API has no scantxoutset/address-index, so we check exactly the
    // outputs our own records point to, rather than discovering UTXOs blind.
    const utxos: { txid: string; vout: number; valueSats: number }[] = [];

    for (const deposit of eligibleDeposits) {
      const txout = await this.bitcoinRpcCall("gettxout", [
        deposit.txHash,
        deposit.logIndex,
        true,
      ]);

      if (!txout) {
        logger.warn(
          { txHash: deposit.txHash, logIndex: deposit.logIndex },
          "Recorded deposit's UTXO is already spent - skipping",
        );
        continue;
      }

      utxos.push({
        txid: deposit.txHash,
        vout: deposit.logIndex,
        valueSats: Math.round(txout.value * 1e8),
      });
    }

    if (utxos.length === 0) {
      logger.info(
        { address: wallet.address },
        "No unspent UTXOs among eligible deposits",
      );
      return;
    }

    const network = bitcoin.networks.testnet; // matches BITCOIN_XPUB's coin type (1') - see generate-test-keys-btc.mjs
    const psbt = new bitcoin.Psbt({ network });

    let totalInputSats = 0n;
    for (const utxo of utxos) {
      totalInputSats += BigInt(utxo.valueSats);
      psbt.addInput({
        hash: utxo.txid,
        index: utxo.vout,
        witnessUtxo: {
          script: bitcoin.address.toOutputScript(wallet.address, network),
          value: BigInt(utxo.valueSats),
        },
      });
    }

    // Rough fee estimate - swap for a real estimatesmartfee call before
    // trusting this beyond testnet.
    // TODO: Use estimatesmartfee RPC when available
    const feeRateSatPerVByte = 10n;
    const estimatedVBytes = BigInt(110 + (utxos.length - 1) * 68);
    const estimatedFeeSats = feeRateSatPerVByte * estimatedVBytes;

    if (totalInputSats <= estimatedFeeSats) {
      logger.warn(
        {
          address: wallet.address,
          totalInputSats: totalInputSats.toString(),
          estimatedFeeSats: estimatedFeeSats.toString(),
        },
        "UTXO total too small to cover fee",
      );
      return;
    }

    const sweepAmountSats = totalInputSats - estimatedFeeSats;
    psbt.addOutput({ address: hotWalletAddress, value: sweepAmountSats });

    logger.info(
      {
        address: wallet.address,
        sweepAmountSats: sweepAmountSats.toString(),
        utxoCount: utxos.length,
        eligibleDepositCount: eligibleDeposits.length,
      },
      "Requesting Vault signature for BTC sweep",
    );

    const response = await fetch(
      `${process.env.VAULT_SERVICE_URL}/sign-transaction`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.INTERNAL_API_SECRET}`,
        },
        body: JSON.stringify({
          blockchain: "BITCOIN",
          derivationIndex: wallet.derivationIndex,
          unsignedTx: psbt.toBase64(),
        }),
      },
    );

    if (!response.ok) {
      throw new AppError(
        `Vault signing request failed: ${response.status}`,
        response.status,
      );
    }

    const { signedTx } = (await response.json()) as { signedTx: string }; // finalized raw tx hex

    const broadcastResult = await this.bitcoinRpcCall("sendrawtransaction", [
      signedTx,
    ]);

    logger.info(
      { address: wallet.address, sweepTxHash: broadcastResult },
      "BTC sweep transaction broadcast",
    );

    await this.awaitBitcoinConfirmation(broadcastResult);

    // Scoped to exactly the deposits that authorized this sweep.
    await TransactionModel.updateMany(
      { _id: { $in: eligibleDeposits.map((d) => d._id) } },
      { $set: { status: "completed" } },
    );

    for (const deposit of eligibleDeposits) {
      deposit.status = "completed";
      await NotificationService.notifyStatusChange(deposit);
    }
  }

  private static async bitcoinRpcCall(
    method: string,
    params: unknown[],
  ): Promise<any> {
    return callWithResilience("BITCOIN", async () => {
      const res = await fetch(process.env.BTC_RPC_URL!, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "sweeper", method, params }),
      });
      const data: any = await res.json();
      if (data.error)
        throw new AppError(`BTC RPC error: ${JSON.stringify(data.error)}`, 400);
      return data.result;
    }, { timeoutMs: 15_000 });
  }

  private static async awaitBitcoinConfirmation(
    txid: string,
  ): Promise<void> {
    const maxAttempts = 60; // 10 minutes (60 * 10s)
    const pollIntervalMs = 10_000;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const tx = await this.bitcoinRpcCall("gettransaction", [txid]);
      if (tx.confirmations > 0) {
        logger.info(
          { txid, confirmations: tx.confirmations },
          "BTC sweep transaction confirmed",
        );
        return;
      }
      logger.debug(
        { txid, attempt, confirmations: tx.confirmations },
        "BTC sweep tx not yet confirmed - waiting",
      );
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    throw new AppError(
      `BTC sweep tx ${txid} did not confirm within ${maxAttempts * pollIntervalMs / 1000}s`,
      504,
    );
  }

  public static async sweepTonDeposit(walletId: string): Promise<void> {
    const wallet = await WalletModel.findById(walletId);
    if (!wallet) throw new AppError("Wallet not found", 404);
    if (wallet.blockchain !== "TON") {
      throw new AppError("sweepTonDeposit only handles TON wallets", 400);
    }

    const eligibleDeposits = await TransactionModel.find({
      address: wallet.address,
      blockchain: "TON",
      status: "confirmed",
    });

    if (eligibleDeposits.length === 0) {
      logger.info(
        { address: wallet.address },
        "No confirmed TON deposits eligible to sweep",
      );
      return;
    }

    // No on-chain transfer: TON_MASTER_ADDRESS already IS the hot wallet for
    // this chain - every user deposits directly into it via memo. "Sweeping"
    // here is purely the bookkeeping transition to completed, so TON behaves
    // consistently with every other chain's status lifecycle rather than
    // staying stuck at "confirmed" forever.
    //
    // If TON_MASTER_ADDRESS and the real hot/cold wallet are ever split, the
    // real transfer (build unsigned tx, Vault signs, broadcast) belongs here,
    // gated the same way as every other chain.

    logger.info(
      { address: wallet.address, memoCount: eligibleDeposits.length },
      "Marking TON deposits completed (no on-chain transfer - master address is the hot wallet)",
    );

    await TransactionModel.updateMany(
      { _id: { $in: eligibleDeposits.map((d) => d._id) } },
      { $set: { status: "completed" } },
    );

    for (const deposit of eligibleDeposits) {
      deposit.status = "completed";
      await NotificationService.notifyStatusChange(deposit);
    }
  }

  public static async sweepSolanaDeposit(walletId: string): Promise<void> {
    const wallet = await WalletModel.findById(walletId);
    if (!wallet) throw new AppError("Wallet not found", 404);
    if (wallet.blockchain !== "SOLANA") {
      throw new AppError("sweepSolanaDeposit only handles SOLANA wallets", 400);
    }

    const eligibleDeposits = await TransactionModel.find({
      address: wallet.address,
      blockchain: "SOLANA",
      status: "confirmed",
    });

    if (eligibleDeposits.length === 0) {
      logger.info(
        { address: wallet.address },
        "No recorded Solana deposits eligible to sweep",
      );
      return;
    }

    const hotWalletAddress = process.env.HOT_WALLET_ADDRESS_SOLANA;
    if (!hotWalletAddress) {
      throw new AppError("HOT_WALLET_ADDRESS_SOLANA is not configured", 500);
    }

    const connection = new Connection(process.env.SOLANA_RPC_URL!, "confirmed");
    const depositPubkey = new PublicKey(wallet.address);
    const hotWalletPubkey = new PublicKey(hotWalletAddress);

    const balanceLamports = await callWithResilience(
      "SOLANA",
      () => connection.getBalance(depositPubkey),
      { timeoutMs: 20_000 },
    );
    if (balanceLamports === 0) {
      logger.info(
        { address: wallet.address },
        "Nothing to sweep - zero balance",
      );
      return;
    }

    // No gas-seeding needed - the hot wallet pays the fee as feePayer,
    // the deposit address only authorizes the transfer of its own balance.
    // Sweep the full balance; rent-exemption isn't a concern here since a
    // plain system account is allowed to go to exactly 0.
    const { blockhash } = await callWithResilience(
      "SOLANA",
      () => connection.getLatestBlockhash(),
      { timeoutMs: 20_000 },
    );
    const transaction = new SolanaTransaction({
      feePayer: hotWalletPubkey,
      recentBlockhash: blockhash,
    }).add(
      SystemProgram.transfer({
        fromPubkey: depositPubkey,
        toPubkey: hotWalletPubkey,
        lamports: balanceLamports,
      }),
    );

    const messageBytes = transaction.compileMessage().serialize();
    const messageBase64 = messageBytes.toString("base64");

    logger.info(
      {
        address: wallet.address,
        sweepAmountLamports: balanceLamports,
        eligibleDepositCount: eligibleDeposits.length,
      },
      "Requesting Vault signatures for Solana sweep",
    );

    const depositSignature = await this.requestSolanaSignature(
      wallet.address,
      messageBase64,
    );
    const hotWalletSignature = await this.requestSolanaSignature(
      hotWalletAddress,
      messageBase64,
    );

    transaction.addSignature(
      depositPubkey,
      Buffer.from(depositSignature, "base64"),
    );
    transaction.addSignature(
      hotWalletPubkey,
      Buffer.from(hotWalletSignature, "base64"),
    );

    const rawTx = transaction.serialize();
    const txHash = await callWithResilience(
      "SOLANA",
      () => connection.sendRawTransaction(rawTx),
      { timeoutMs: 20_000 },
    );

    logger.info(
      { address: wallet.address, sweepTxHash: txHash },
      "Solana sweep transaction broadcast",
    );

    logger.info(
      { address: wallet.address, sweepTxHash: txHash },
      "Waiting for on-chain confirmation (Solana)",
    );
    await callWithResilience(
      "SOLANA",
      () => connection.confirmTransaction(txHash, "confirmed"),
      { timeoutMs: 20_000 },
    );
    logger.info(
      { address: wallet.address, sweepTxHash: txHash },
      "On-chain confirmation received (Solana)",
    );

    await TransactionModel.updateMany(
      { _id: { $in: eligibleDeposits.map((d) => d._id) } },
      { $set: { status: "completed" } },
    );

    for (const deposit of eligibleDeposits) {
      deposit.status = "completed";
      await NotificationService.notifyStatusChange(deposit);
    }
  }

  private static async requestSolanaSignature(
    address: string,
    messageBase64: string,
  ): Promise<string> {
    const response = await fetch(
      `${process.env.VAULT_SERVICE_URL}/sign-solana-transaction`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.INTERNAL_API_SECRET}`,
        },
        body: JSON.stringify({ address, message: messageBase64 }),
      },
    );

    if (!response.ok) {
      const errorBody = await response.text();
      throw new AppError(
        `Vault Solana signing failed for ${address}: ${errorBody}`,
        response.status,
      );
    }

    const { signature } = (await response.json()) as { signature: string };
    return signature;
  }

  public static async sweepTrc20Deposit(
    walletId: string,
    tokenSymbol: string,
  ): Promise<void> {
    const wallet = await WalletModel.findById(walletId);
    if (!wallet) throw new AppError("Wallet not found", 404);
    if (wallet.blockchain !== "TRON") {
      throw new AppError("sweepTrc20Deposit only handles TRON wallets", 400);
    }

    const eligibleDeposits = await TransactionModel.find({
      address: wallet.address,
      blockchain: "TRON",
      asset: tokenSymbol,
      status: "confirmed",
    });

    if (eligibleDeposits.length === 0) {
      logger.info(
        { address: wallet.address, tokenSymbol },
        "No confirmed TRC20 deposits eligible to sweep",
      );
      return;
    }

    const tokenConfig = await AssetConfig.findOne({
      blockchain: "TRON",
      symbol: tokenSymbol,
      type: "TOKEN",
    });
    if (!tokenConfig?.contractAddress) {
      throw new AppError(
        `No AssetConfig found for ${tokenSymbol} on TRON`,
        404,
      );
    }

    const hotWalletAddress = process.env.HOT_WALLET_ADDRESS_TRON;
    if (!hotWalletAddress)
      throw new AppError("HOT_WALLET_ADDRESS_TRON is not configured", 500);

    const tronWeb = new TronWeb({ fullHost: process.env.TRON_RPC_URL });
    const contract = await callWithResilience(
      "TRON",
      () => tronWeb.contract().at(tokenConfig.contractAddress!),
      { timeoutMs: 15_000 },
    );
    const tokenBalance: bigint = await callWithResilience(
      "TRON",
      () => contract.balanceOf(wallet.address).call({ from: wallet.address }),
      { timeoutMs: 15_000 },
    );
    if (tokenBalance === 0n) {
      logger.info(
        { address: wallet.address, tokenSymbol },
        "Nothing to sweep - zero TRC20 balance",
      );
      return;
    }

    // TRC20 transfers consume energy, not bandwidth alone. A deposit
    // address with no delegated/staked energy pays for it in burned TRX
    // instead - checking real energy availability requires
    // getAccountResources; for a first pass, seed a flat TRX buffer
    // whenever the account has none, rather than modeling exact energy
    // cost precisely.
    const energyBufferSun = 15_000_000; // ~15 TRX, comfortably covers one TRC20 transfer burned as bandwidth/energy fallback
    const trxBalance = await callWithResilience("TRON", () => tronWeb.trx.getBalance(wallet.address), { timeoutMs: 15_000 });

    if (trxBalance < energyBufferSun) {
      await TransactionModel.updateMany(
        { _id: { $in: eligibleDeposits.map((d) => d._id) } },
        { $set: { status: "seeding_gas" } },
      );

      logger.info(
        { address: wallet.address, trxBalance },
        "Seeding TRX before TRC20 sweep (covers energy/bandwidth fallback cost)",
      );
      await this.seedTronNative(
        wallet.address,
        energyBufferSun - trxBalance,
        tronWeb,
        hotWalletAddress,
      );

      // Seeding succeeded - revert to confirmed so the eligibility query for
      // the actual TRC20 transfer that follows still finds these records.
      await TransactionModel.updateMany(
        { _id: { $in: eligibleDeposits.map((d) => d._id) } },
        { $set: { status: "confirmed" } },
      );
    }

    const unsignedTx = await callWithResilience(
      "TRON",
      () => tronWeb.transactionBuilder.triggerSmartContract(
        tokenConfig.contractAddress!,
        "transfer(address,uint256)",
        {},
        [
          { type: "address", value: hotWalletAddress },
          { type: "uint256", value: tokenBalance.toString() },
        ],
        wallet.address,
      ),
      { timeoutMs: 15_000 },
    );

    logger.info(
      {
        address: wallet.address,
        tokenSymbol,
        tokenBalance: tokenBalance.toString(),
        eligibleDepositCount: eligibleDeposits.length,
      },
      "Requesting Vault signature for TRC20 sweep",
    );

    const response = await fetch(
      `${process.env.VAULT_SERVICE_URL}/sign-transaction`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.INTERNAL_API_SECRET}`,
        },
        body: JSON.stringify({
          blockchain: "TRON",
          derivationIndex: wallet.derivationIndex,
          unsignedTx: JSON.stringify(unsignedTx.transaction),
        }),
      },
    );

    if (!response.ok)
      throw new AppError(
        `Vault signing request failed: ${response.status}`,
        response.status,
      );
    const { signedTx } = (await response.json()) as { signedTx: string };
    const parsedSignedTx = JSON.parse(signedTx);

    const broadcastResult =
      await callWithResilience("TRON", () => tronWeb.trx.sendRawTransaction(parsedSignedTx), { timeoutMs: 15_000 });
    if (!broadcastResult.result) {
      throw new AppError(
        `TRC20 broadcast failed: ${JSON.stringify(broadcastResult)}`,
        500,
      );
    }

    logger.info(
      { address: wallet.address, sweepTxHash: broadcastResult.txid },
      "TRC20 sweep transaction broadcast",
    );

    logger.info(
      { address: wallet.address, sweepTxHash: broadcastResult.txid },
      "Waiting for on-chain confirmation (TRC20)",
    );
    await callWithResilience("TRON", () => tronWeb.trx.getConfirmedTransaction(broadcastResult.txid), { timeoutMs: 15_000 });
    logger.info(
      { address: wallet.address, sweepTxHash: broadcastResult.txid },
      "On-chain confirmation received (TRC20)",
    );

    await TransactionModel.updateMany(
      { _id: { $in: eligibleDeposits.map((d) => d._id) } },
      { $set: { status: "completed" } },
    );

    for (const deposit of eligibleDeposits) {
      deposit.status = "completed";
      await NotificationService.notifyStatusChange(deposit);
    }
  }

  private static async seedTronNative(
    depositAddress: string,
    amountSun: number,
    tronWeb: InstanceType<typeof TronWeb>,
    hotWalletAddress: string,
  ): Promise<void> {
    const unsignedTx = await callWithResilience(
      "TRON",
      () => tronWeb.transactionBuilder.sendTrx(depositAddress, amountSun, hotWalletAddress),
      { timeoutMs: 15_000 },
    );

    const response = await fetch(
      `${process.env.VAULT_SERVICE_URL}/sign-transaction`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.INTERNAL_API_SECRET}`,
        },
        body: JSON.stringify({
          blockchain: "TRON",
          derivationIndex: -1,
          unsignedTx: JSON.stringify(unsignedTx),
        }),
      },
    );

    if (!response.ok)
      throw new AppError(
        `Vault signing request failed: ${response.status}`,
        response.status,
      );
    const { signedTx } = (await response.json()) as { signedTx: string };

    const broadcastResult = await callWithResilience(
      "TRON",
      () => tronWeb.trx.sendRawTransaction(JSON.parse(signedTx)),
      { timeoutMs: 15_000 },
    );
    if (!broadcastResult.result) {
      throw new AppError(
        `TRX seeding broadcast failed: ${JSON.stringify(broadcastResult)}`,
        500,
      );
    }
    logger.info(
      { depositAddress, seedTxHash: broadcastResult.txid },
      "TRX seeding transaction broadcast",
    );

    logger.info(
      { depositAddress, sweepTxHash: broadcastResult.txid },
      "Waiting for on-chain confirmation (TRX seeding)",
    );
    await callWithResilience("TRON", () => tronWeb.trx.getConfirmedTransaction(broadcastResult.txid), { timeoutMs: 15_000 });
    logger.info(
      { depositAddress, sweepTxHash: broadcastResult.txid },
      "On-chain confirmation received (TRX seeding)",
    );
  }

  public static async sweepErc20Deposit(
    walletId: string,
    blockchain: "ETHEREUM" | "BSC",
    tokenSymbol: string,
  ): Promise<void> {
    const wallet = await WalletModel.findById(walletId);
    if (!wallet) throw new AppError("Wallet not found", 404);
    if (wallet.blockchain !== blockchain) {
      throw new AppError(
        `Wallet is on ${wallet.blockchain}, not ${blockchain}`,
        400,
      );
    }

    const eligibleDeposits = await TransactionModel.find({
      address: wallet.address,
      blockchain,
      asset: tokenSymbol,
      status: "confirmed",
    });

    if (eligibleDeposits.length === 0) {
      logger.info(
        { address: wallet.address, tokenSymbol },
        "No confirmed token deposits eligible to sweep",
      );
      return;
    }

    const tokenConfig = await AssetConfig.findOne({
      blockchain,
      symbol: tokenSymbol,
      type: "TOKEN",
    });
    if (!tokenConfig?.contractAddress) {
      throw new AppError(
        `No AssetConfig found for ${tokenSymbol} on ${blockchain}`,
        404,
      );
    }

    const { rpcEnvVar, hotWalletEnvVar } = EVM_NATIVE_CONFIG[blockchain];
    const rpcUrl = process.env[rpcEnvVar];
    const hotWalletAddress = process.env[hotWalletEnvVar];
    if (!rpcUrl) throw new AppError(`${rpcEnvVar} is not configured`, 500);
    if (!hotWalletAddress)
      throw new AppError(`${hotWalletEnvVar} is not configured`, 500);

    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const tokenContract = new ethers.Contract(
      tokenConfig.contractAddress,
      ERC20_ABI,
      provider,
    );

    const tokenBalance: bigint = await callWithResilience(
      blockchain,
      () => tokenContract.balanceOf(wallet.address),
      { timeoutMs: 10_000 },
    );
    if (tokenBalance === 0n) {
      logger.info(
        { address: wallet.address, tokenSymbol },
        "Nothing to sweep - zero token balance",
      );
      return;
    }

    const feeData = await callWithResilience(
      blockchain,
      () => provider.getFeeData(),
      { timeoutMs: 10_000 },
    );
    const maxFeePerGas =
      feeData.maxFeePerGas ?? ethers.parseUnits("20", "gwei");
    const maxPriorityFeePerGas =
      feeData.maxPriorityFeePerGas ?? ethers.parseUnits("1.5", "gwei");
    const transferGasLimit = tokenConfig.estimatedGasLimit
      ? BigInt(tokenConfig.estimatedGasLimit)
      : 65000n;
    const requiredNativeForGas = transferGasLimit * maxFeePerGas;

    const nativeBalance = await callWithResilience(
      blockchain,
      () => provider.getBalance(wallet.address),
      { timeoutMs: 10_000 },
    );
    if (nativeBalance < requiredNativeForGas) {
      await TransactionModel.updateMany(
        { _id: { $in: eligibleDeposits.map((d) => d._id) } },
        { $set: { status: "seeding_gas" } },
      );

      logger.info(
        {
          address: wallet.address,
          nativeBalance: nativeBalance.toString(),
          requiredNativeForGas: requiredNativeForGas.toString(),
        },
        "Seeding gas before token sweep",
      );
      await this.seedEvmNativeGas(
        blockchain,
        wallet.address,
        requiredNativeForGas - nativeBalance,
        provider,
        hotWalletAddress,
      );

      // Seeding succeeded - revert to confirmed so the eligibility query below
      // (which filters on "confirmed") still finds these records for the
      // actual token transfer that follows.
      await TransactionModel.updateMany(
        { _id: { $in: eligibleDeposits.map((d) => d._id) } },
        { $set: { status: "confirmed" } },
      );
    }
    const nonce = await callWithResilience(
      blockchain,
      () => provider.getTransactionCount(wallet.address, "pending"),
      { timeoutMs: 10_000 },
    );
    const network = await callWithResilience(
      blockchain,
      () => provider.getNetwork(),
      { timeoutMs: 10_000 },
    );
    const transferData = tokenContract.interface.encodeFunctionData(
      "transfer",
      [hotWalletAddress, tokenBalance],
    );

    const unsignedTx = ethers.Transaction.from({
      to: tokenConfig.contractAddress,
      data: transferData,
      value: 0n,
      gasLimit: transferGasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas,
      nonce,
      chainId: network.chainId,
      type: 2,
    });

    logger.info(
      {
        address: wallet.address,
        blockchain,
        tokenSymbol,
        tokenBalance: tokenBalance.toString(),
        eligibleDepositCount: eligibleDeposits.length,
      },
      "Requesting Vault signature for token sweep",
    );

    const signedTx = await this.requestEvmVaultSignature(
      blockchain,
      wallet.derivationIndex,
      unsignedTx.unsignedSerialized,
    );
    this.assertEvmSignerMatches(signedTx, wallet.address);

    const broadcastResult = await callWithResilience(
      blockchain,
      () => provider.broadcastTransaction(signedTx),
      { timeoutMs: 10_000 },
    );
    logger.info(
      {
        address: wallet.address,
        tokenSymbol,
        sweepTxHash: broadcastResult.hash,
      },
      "Token sweep transaction broadcast",
    );
    logger.info(
      { address: wallet.address, sweepTxHash: broadcastResult.hash },
      "Waiting for on-chain confirmation (ERC20)",
    );
    const waitPromise = broadcastResult.wait();
    await Promise.race([
      waitPromise,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("broadcastResult.wait() timed out after 60s")),
          60_000,
        ),
      ),
    ]).catch((err) => {
      waitPromise.catch(() => {});
      throw err;
    });
    logger.info(
      { address: wallet.address, sweepTxHash: broadcastResult.hash },
      "On-chain confirmation received (ERC20)",
    );

    await TransactionModel.updateMany(
      { _id: { $in: eligibleDeposits.map((d) => d._id) } },
      { $set: { status: "completed" } },
    );

    for (const deposit of eligibleDeposits) {
      deposit.status = "completed";
      await NotificationService.notifyStatusChange(deposit);
    }
  }
  public static async sweepBep20Deposit(
    walletId: string,
    tokenSymbol: string,
  ): Promise<void> {
    return this.sweepErc20Deposit(walletId, "BSC", tokenSymbol);
  }
  private static async seedEvmNativeGas(
    blockchain: "ETHEREUM" | "BSC",
    depositAddress: string,
    amount: bigint,
    provider: ethers.JsonRpcProvider,
    hotWalletAddress: string,
  ): Promise<void> {
    const feeData = await callWithResilience(
      blockchain,
      () => provider.getFeeData(),
      { timeoutMs: 10_000 },
    );
    const gasLimit = 21000n;
    const maxFeePerGas =
      feeData.maxFeePerGas ?? ethers.parseUnits("20", "gwei");
    const maxPriorityFeePerGas =
      feeData.maxPriorityFeePerGas ?? ethers.parseUnits("1.5", "gwei");

    const nonce = await callWithResilience(
      blockchain,
      () => provider.getTransactionCount(hotWalletAddress, "pending"),
      { timeoutMs: 10_000 },
    );
    const network = await callWithResilience(
      blockchain,
      () => provider.getNetwork(),
      { timeoutMs: 10_000 },
    );

    const unsignedTx = ethers.Transaction.from({
      to: depositAddress,
      value: amount,
      gasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas,
      nonce,
      chainId: network.chainId,
      type: 2,
    });

    const signedTx = await this.requestEvmVaultSignature(
      blockchain,
      -1,
      unsignedTx.unsignedSerialized,
    );
    this.assertEvmSignerMatches(signedTx, hotWalletAddress);

    const broadcastResult = await callWithResilience(
      blockchain,
      () => provider.broadcastTransaction(signedTx),
      { timeoutMs: 10_000 },
    );
    logger.info(
      { depositAddress, blockchain, seedTxHash: broadcastResult.hash },
      "Gas seeding transaction broadcast",
    );
    logger.info(
      { depositAddress, sweepTxHash: broadcastResult.hash },
      "Waiting for on-chain confirmation (gas seeding)",
    );
    const waitPromise = broadcastResult.wait();
    await Promise.race([
      waitPromise,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("broadcastResult.wait() timed out after 60s")),
          60_000,
        ),
      ),
    ]).catch((err) => {
      waitPromise.catch(() => {});
      throw err;
    });
    logger.info(
      { depositAddress, sweepTxHash: broadcastResult.hash },
      "On-chain confirmation received (gas seeding)",
    );
  }

  private static async requestEvmVaultSignature(
    blockchain: string,
    derivationIndex: number,
    unsignedTx: string,
  ): Promise<string> {
    const response = await fetch(
      `${process.env.VAULT_SERVICE_URL}/sign-transaction`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.INTERNAL_API_SECRET}`,
        },
        body: JSON.stringify({ blockchain, derivationIndex, unsignedTx }),
      },
    );
    if (!response.ok)
      throw new AppError(
        `Vault signing request failed: ${response.status}`,
        response.status,
      );
    const { signedTx } = (await response.json()) as { signedTx: string };
    logger.debug({ blockchain, derivationIndex, signedTxLength: signedTx.length }, "Vault signing response received");
    return signedTx;
  }

  private static assertEvmSignerMatches(
    signedTx: string,
    expectedAddress: string,
  ): void {
    const recoveredSender = ethers.Transaction.from(signedTx).from;
    if (recoveredSender?.toLowerCase() !== expectedAddress.toLowerCase()) {
      throw new AppError(
        `Signature mismatch: expected ${expectedAddress}, got ${recoveredSender}`,
        500,
      );
    }
  }
}
