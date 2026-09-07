import * as bitcoin from "bitcoinjs-lib";
import { ethers } from "ethers";
import { TronWeb } from "tronweb";
import BIP32Factory from "bip32";
import * as ecc from "tiny-secp256k1";
import bs58 from "bs58";
import crypto from "crypto";
import { AppError } from "../utils/AppError.js";

export const bip32 = BIP32Factory(ecc);

/**
 * Maps modern hierarchical deterministic prefixes to the standard xpub/tpub
 * version-byte sequence (hex) they should be rewritten to. These are the
 * literal 4-byte version fields defined by SLIP-132 / BIP32, not the
 * "xpub"/"tpub" strings themselves - rewriting version bytes correctly is
 * what makes the checksum recomputation below meaningful.
 */
const PUBLIC_KEY_VERSIONS: Record<string, string> = {
  zpub: "0488b21e", // Native SegWit Mainnet -> Legacy Mainnet (xpub)
  ypub: "0488b21e", // Nested SegWit Mainnet -> Legacy Mainnet (xpub)
  vpub: "043587cf", // Native SegWit Testnet -> Legacy Testnet (tpub)
  upub: "043587cf", // Nested SegWit Testnet -> Legacy Testnet (tpub)
};

const EXTENDED_KEY_DECODED_LENGTH = 82; // 78-byte payload + 4-byte checksum

export class AddressService {
  /**
   * Safely converts zpub/ypub/vpub/upub to standard xpub/tpub.
   *
   * This performs a full Base58Check round-trip: decode the original key,
   * verify its existing checksum (so a corrupt/mistyped key fails loudly
   * here rather than producing a wrong address later), rewrite only the
   * 4-byte version prefix, then recompute a fresh checksum over the
   * rewritten payload before re-encoding.
   *
   * Previous implementation decoded via `ethers.decodeBase58` (which
   * returns a BigInt and loses leading zero bytes on `.toString(16)`,
   * silently shifting every byte in the buffer) and re-encoded with plain
   * Base58 (no checksum at all), which either corrupted the key outright
   * or left a checksum that no longer matched the rewritten bytes -
   * `bip32.fromBase58()` would throw "Invalid checksum" on the result.
   */
  private static sanitizeExtendedPublicKey(extendedKey: string): string {
    const prefix = extendedKey.substring(0, 4);
    const targetVersionHex = PUBLIC_KEY_VERSIONS[prefix];
    if (!targetVersionHex) {
      return extendedKey; // already a standard xpub/tpub - nothing to do
    }

    const decoded = Buffer.from(bs58.decode(extendedKey));
    if (decoded.length !== EXTENDED_KEY_DECODED_LENGTH) {
      throw new AppError(
        `Malformed extended public key: expected ${EXTENDED_KEY_DECODED_LENGTH} decoded bytes, got ${decoded.length}`,
        500,
      );
    }

    const payload = decoded.subarray(0, decoded.length - 4);
    const providedChecksum = decoded.subarray(decoded.length - 4);

    // Verify the checksum on the *original* key before trusting it at all -
    // catches a mistyped/truncated xpub with a clear error instead of
    // silently deriving wrong addresses from garbage input.
    if (!this.doubleSha256Checksum(payload).equals(providedChecksum)) {
      throw new AppError(
        "Extended public key failed Base58Check checksum validation",
        500,
      );
    }

    const rewritten = Buffer.from(payload);
    Buffer.from(targetVersionHex, "hex").copy(rewritten, 0, 0, 4);

    const newChecksum = this.doubleSha256Checksum(rewritten);
    return bs58.encode(Buffer.concat([rewritten, newChecksum]));
  }

  private static doubleSha256Checksum(payload: Buffer): Buffer {
    const hash1 = crypto.createHash("sha256").update(payload).digest();
    const hash2 = crypto.createHash("sha256").update(hash1).digest();
    return hash2.subarray(0, 4);
  }

  /**
   * ETHEREUM (ERC20) & 2. BINANCE SMART CHAIN (BEP20)
   * Math: Secp256k1 Elliptic Curve unhardened public derivation.
   */
  public static generateEVMAddress(xpub: string, index: number): string {
    if (!xpub)
      throw new AppError(`ETHEREUM/BSC_XPUB configuration is missing`, 500);

    const sanitizedXpub = this.sanitizeExtendedPublicKey(xpub);
    const hdNode = ethers.HDNodeWallet.fromExtendedKey(sanitizedXpub);
    const childNode = hdNode.deriveChild(0).deriveChild(index);

    return childNode.address;
  }

  /**
   * TRON (Native TRX & TRC20 USDT Tokens)
   * Uses identical public key derivation as Ethereum but encodes in Base58 Check format.
   */
  public static generateTronAddress(xpub: string, index: number): string {
    if (!xpub) throw new AppError("TRON_XPUB configuration is missing", 500);

    // Step 1: Derive EVM address safely
    const evmAddress = this.generateEVMAddress(xpub, index);

    // Step 2: Prepend Tron's network byte and drop the '0x' prefix
    const networkByte = process.env.TRON_NETWORK === "testnet" ? "a7" : "41";
    const tronHexWithPrefix = networkByte + evmAddress.substring(2).toLowerCase();

    // Step 3: Base58 Check encode the hex string using TronWeb utilities
    return TronWeb.address.fromHex(tronHexWithPrefix); // e.g. T...
  }

  /**
   * BITCOIN (Native SegWit / Bech32)
   * Safely converts zpub/ypub headers first to bypass bip32 limitation.
   */
  public static generateBitcoinAddress(xpub: string, index: number): string {
    if (!xpub) throw new AppError("BTC_XPUB configuration is missing", 500);

    const network = process.env.BITCOIN_NETWORK === "mainnet"
      ? bitcoin.networks.bitcoin
      : bitcoin.networks.testnet;

    const sanitizedXpub = this.sanitizeExtendedPublicKey(xpub);
    const node = bip32.fromBase58(sanitizedXpub, network);
    const child = node.derive(0).derive(index);

    const { address } = bitcoin.payments.p2wpkh({
      pubkey: child.publicKey,
      network,
    });

    if (!address) throw new AppError("Bitcoin address derivation failed", 503);
    return address;
  }
  /**
   * TON (The Open Network)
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
