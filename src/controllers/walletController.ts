import type { Request, Response } from "express";
import { WalletService } from "../services/walletService.js";
import { Wallet } from "../models/Wallet.js";

export const getOrCreateAddress = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { userId, blockchain } = req.body;

  const { address, memo } = await WalletService.getOrCreateAddress(
    userId,
    blockchain,
  );

  res.status(200).json({
    userId: userId,
    blockchain: blockchain,
    address: address,
    memo: memo,
  });
};

export async function listUserWallets(
  req: Request,
  res: Response,
): Promise<void> {
  const { userId } = req.params;

  const wallets = await Wallet.find(
    { userId },
    { address: 1, blockchain: 1, memo: 1, createdAt: 1, _id: 0 },
  );

  res.status(200).json({
    userId,
    wallets: wallets.map((w) => ({
      blockchain: w.blockchain,
      address: w.address,
      // Always present now, null when not applicable - was previously a
      // conditional spread (`...(w.memo && { memo: w.memo })`), meaning the
      // field's very presence in the JSON varied per row/chain. Same
      // normalization as the deposit-address endpoint - see roadmap.md #13.
      memo: w.memo ?? null,
      createdAt: w.createdAt,
    })),
  });
}
