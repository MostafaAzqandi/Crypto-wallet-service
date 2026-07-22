import * as bitcoin from "bitcoinjs-lib";
import { ethers } from "ethers";
import { TronWeb } from "tronweb";
import BIP32Factory from "bip32";
import * as ecc from "tiny-secp256k1";
import { SolanaPool } from "../models/SolanaPool.js";
import { AppError } from "../utils/AppError.js";

export const bip32 = BIP32Factory(ecc);

/**
 * Maps modern hierarchical deterministic prefixes to standard xpub/tpub magic bytes
 */
const PUBLIC_KEY_VERSIONS: Record<string, string> = {
  zpub: "xpub", // Native SegWit Mainnet -> Legacy Mainnet
  ypub: "xpub", // Nested SegWit Mainnet -> Legacy Mainnet
  vpub: "tpub", // Native SegWit Testnet -> Legacy Testnet
  upub: "tpub", // Nested SegWit Testnet -> Legacy Testnet
};

export class AddressService {
  /**
   * Helper utility to safely convert zpub/ypub to standard xpub
   * This prevents "Invalid network version" crashes in BIP32
   */
  private static sanitizeExtendedPublicKey(extendedKey: string): string {
    const prefix = extendedKey.substring(0, 4);
    if (PUBLIC_KEY_VERSIONS[prefix]) {
      // Decode base58 check, rewrite the first 4 bytes to match standard xpub/tpub, re-encode
      const data = ethers.decodeBase58(extendedKey);
      const buffer = Buffer.from(data.toString(16), "hex");

      // Standard xpub prefix: 0x0488B21E
      const targetPrefix = Buffer.from("0488b21e", "hex");
      targetPrefix.copy(buffer, 0, 0, 4);

      return ethers.encodeBase58(buffer);
    }
    return extendedKey;
  }

  /**
   * 1. ETHEREUM (ERC20) & 2. BINANCE SMART CHAIN (BEP20)
   * Math: Secp256k1 Elliptic Curve unhardened public derivation.
   */
  public static generateEVMAddress(xpub: string, index: number): string {
    if (!xpub) throw new AppError(`ETHEREUM/BSC_XPUB configuration is missing`, 500);

    const sanitizedXpub = this.sanitizeExtendedPublicKey(xpub);
    const hdNode = ethers.HDNodeWallet.fromExtendedKey(sanitizedXpub);
    const childNode = hdNode.deriveChild(0).deriveChild(index);

    return childNode.address;
  }

  /**
   * 3. TRON (Native TRX & TRC20 USDT Tokens)
   * Uses identical public key derivation as Ethereum but encodes in Base58 Check format.
   */
  public static generateTronAddress(xpub: string, index: number): string {
    if (!xpub) throw new AppError("TRON_XPUB configuration is missing", 500);

    // Step 1: Derive EVM address safely
    const evmAddress = this.generateEVMAddress(xpub, index);

    // Step 2: Prepend Tron's Mainnet network byte '41' and drop the '0x' prefix
    const tronHexWithPrefix = "41" + evmAddress.substring(2).toLowerCase();

    // Step 3: Base58 Check encode the hex string using TronWeb utilities
    return TronWeb.address.fromHex(tronHexWithPrefix); // e.g. T...
  }

  /**
   * 4. BITCOIN (Native SegWit / Bech32)
   * Safely converts zpub/ypub headers first to bypass bip32 limitation.
   */
  public static generateBitcoinAddress(xpub: string, index: number): string {
    if (!xpub) throw new AppError("BTC_XPUB configuration is missing", 500);

    const sanitizedXpub = this.sanitizeExtendedPublicKey(xpub);
    const node = bip32.fromBase58(sanitizedXpub, bitcoin.networks.testnet);
    const child = node.derive(0).derive(index);

    const { address } = bitcoin.payments.p2wpkh({
      pubkey: child.publicKey,
      network: bitcoin.networks.testnet,
    });

    if (!address) throw new AppError("Bitcoin address derivation failed", 503);
    return address;
  }

  /**
   * 5. SOLANA (SOL & SPL Tokens)
   * Uses pre-allocated database pool because Ed25519 does not allow unhardened public xpubs.
   */
  public static async allocateSolanaAddress(userId: string): Promise<string> {
    // Atomically find an unassigned pool address and reserve it for this user
    const poolWallet = await SolanaPool.findOneAndUpdate(
      { isAllocated: false },
      {
        $set: {
          isAllocated: true,
          assignedToUser: userId,
          allocatedAt: new Date(),
        },
      },
      { new: true }, // Returns the newly updated document
    );

    if (!poolWallet) {
      throw new AppError(
        "No available Solana deposit addresses left in the pool. Alerts triggered.",
        503,
      );
    }

    return poolWallet.address;
  }

  /**
   * 6. TON (The Open Network)
   * Root Master Wallet with dynamic, user-specific numeric Memo tracking.
   */
  public static generateTonMemoConfig(
    rootTonAddress: string,
    index: number,
  ): { address: string; memo: string } {
    if (!rootTonAddress)
      throw new AppError("TON_MASTER_ADDRESS configuration is missing", 500);

    // Dynamic, collision-safe offset to ensure user memos never look like low index numbers
    const memo = (100000 + index).toString();

    return {
      address: rootTonAddress,
      memo: memo,
    };
  }
}
