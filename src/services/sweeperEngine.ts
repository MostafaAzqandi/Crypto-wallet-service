import { ethers } from "ethers";
import { Wallet as WalletModel } from "../models/Wallet.js";
import { Transaction as TransactionModel } from "../models/Transaction.js";
import { logger } from "../config/logger.js";
import { AppError } from "../utils/AppError.js";

export class SweeperEngine {
  public static async sweepEthereumDeposit(walletId: string): Promise<void> {
    const wallet = await WalletModel.findById(walletId);
    if (!wallet) throw new AppError("Wallet not found", 404);

    // Only sweep against deposits this system has actually detected and recorded —
    // never trust live chain balance alone.
    const eligibleDeposits = await TransactionModel.find({
      address: wallet.address,
      blockchain: "ETHEREUM",
      status: "detected", // or "confirmed", once confirmation tracking exists
    });

    if (eligibleDeposits.length === 0) {
      logger.info(
        { address: wallet.address },
        "No recorded deposits eligible to sweep — skipping",
      );
      return;
    }
    if (wallet.blockchain !== "ETHEREUM") {
      throw new AppError(
        "sweepEthereumDeposit only handles ETHEREUM wallets",
        400,
      );
    }

    const hotWalletAddress = process.env.HOT_WALLET_ADDRESS_ETHEREUM;
    if (!hotWalletAddress) {
      throw new AppError("HOT_WALLET_ADDRESS_ETHEREUM is not configured", 500);
    }

    const provider = new ethers.JsonRpcProvider(process.env.ETH_RPC_URL);
    const balance = await provider.getBalance(wallet.address);

    if (balance === 0n) {
      logger.info(
        { address: wallet.address },
        "Nothing to sweep — zero balance",
      );
      return;
    }

    const feeData = await provider.getFeeData();
    const gasLimit = 21000n;
    const maxFeePerGas =
      feeData.maxFeePerGas ?? ethers.parseUnits("20", "gwei");
    const maxPriorityFeePerGas =
      feeData.maxPriorityFeePerGas ?? ethers.parseUnits("1.5", "gwei");
    const estimatedFee = gasLimit * maxFeePerGas;

    if (balance <= estimatedFee) {
      logger.warn(
        {
          address: wallet.address,
          balance: balance.toString(),
          estimatedFee: estimatedFee.toString(),
        },
        "Balance too low to cover gas — needs seeding first (not yet implemented)",
      );
      return;
    }

    const sweepAmount = balance - estimatedFee;
    const nonce = await provider.getTransactionCount(wallet.address, "pending");
    const network = await provider.getNetwork();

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
      { address: wallet.address, sweepAmount: sweepAmount.toString() },
      "Requesting Vault signature for sweep",
    );
    logger.info(
      {
        derivationIndex: wallet.derivationIndex,
        blockchain: wallet.blockchain,
      },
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
      { expectedAddress: wallet.address, recoveredSender },
      "Verifying signed transaction sender matches the deposit address",
    );

    if (recoveredSender?.toLowerCase() !== wallet.address.toLowerCase()) {
      throw new AppError(
        `Signature mismatch: expected ${wallet.address}, signed transaction recovers to ${recoveredSender}`,
        500,
      );
    }
    const broadcastResult = await provider.broadcastTransaction(signedTx);

    logger.info(
      { address: wallet.address, sweepTxHash: broadcastResult.hash },
      "Sweep transaction broadcast",
    );

    await TransactionModel.updateMany(
      { address: wallet.address, blockchain: "ETHEREUM", status: "detected" },
      { $set: { status: "completed" } },
    );
  }
}
