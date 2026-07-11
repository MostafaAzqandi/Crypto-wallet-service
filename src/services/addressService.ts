import * as bitcoin from "bitcoinjs-lib";
import { ethers } from "ethers";
// @ts-ignore
import { TronWeb } from "tronweb";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import BIP32Factory from "bip32";
import * as ecc from "tiny-secp256k1";

// Initialize the BIP32 factory required for Bitcoin hierarchical deterministic math
const bip32 = BIP32Factory(ecc);

/**
 * AddressService
 *
 * Handles deterministic public-only address generation for Phase 1 networks.
 * 🔒 SECURITY ARCHITECTURE: This class operates entirely on PUBLIC keys (xPubs / Wallet Strings).
 * Private keys are strictly banned from this environment to keep the public API hacker-proof.
 */
export class AddressService {
  /**
   * 1. ETHEREUM (ERC20) & 2. BINANCE SMART CHAIN (BEP20)
   * Math: Secp256k1 Elliptic Curve unhardened public derivation.
   * Note: Ethereum and BSC share identical derivation math and address structures.
   * A single derived hex address naturally acts as both an ERC20 and BEP20 destination.
   */
  public static generateEVMAddress(xpub: string, index: number): string {
    if (!xpub) throw new Error("EVM_XPUB configuration is missing");

    // Parse the extended public key and descend down the standard BIP44 external chain line (m/0/index)
    const hdNode = ethers.HDNodeWallet.fromExtendedKey(xpub);
    const childNode = hdNode.deriveChild(0).deriveChild(index);

    return childNode.address; // Returns standard 40-character hex string starting with 0x
  }

  /**
   * 3. TRON (Native TRX & TRC20 USDT Tokens)
   * Math: Secp256k1 Elliptic Curve.
   * Note: TRON utilizes the identical underlying cryptographic public keys as Ethereum,
   * but formats the string differently. It prefixes the raw hex address with an internal
   * network byte ('41' for Mainnet) and encodes the complete value into Base58 format.
   */
  public static generateTronAddress(xpub: string, index: number): string {
    if (!xpub) throw new Error("TRON_XPUB configuration is missing");

    // Step 1: Derive the base EVM-compatible node using standard unhardened math
    const hdNode = ethers.HDNodeWallet.fromExtendedKey(xpub);
    const childNode = hdNode.deriveChild(0).deriveChild(index);
    const evmAddress = childNode.address;

    // Step 2: Strip '0x' and prepend '41' (The TRON application network identifier prefix)
    const tronHexWithPrefix = "41" + evmAddress.substring(2).toLowerCase();

    // Step 3: Use TronWeb's static library encoder to convert the 41-hex string into a Base58 address
    const tronAddress = TronWeb.address.fromHex(tronHexWithPrefix);

    return tronAddress; // Returns a standard TRON string starting with 'T'
  }

  /**
   * 4. BITCOIN (Native SegWit / Bech32)
   * Math: Secp256k1 Elliptic Curve.
   * Note: Generates modern Native SegWit (P2WPKH) addresses starting with 'bc1'.
   * This format offers lower blockchain network transaction fees during the sweeping phase.
   */
  public static generateBitcoinAddress(xpub: string, index: number): string {
    if (!xpub) throw new Error("BTC_XPUB configuration is missing");

    // Parse the standard base58 xpub string and derive the unhardened child (m/0/index)
    const node = bip32.fromBase58(xpub);
    const child = node.derive(0).derive(index);

    // Generate the final bech32 encoded string using the native public key bytes
    const { address } = bitcoin.payments.p2wpkh({
      pubkey: child.publicKey,
      network: bitcoin.networks.bitcoin,
    });

    if (!address) throw new Error("Bitcoin address derivation failed");
    return address;
  }

  /**
   * 5. SOLANA (Native SOL & SPL Tokens)
   * Math: Ed25519 Elliptic Curve.
   * Crucial Constraint: Ed25519 does NOT mathematically support public-only hierarchical derivation (xPub).
   * Solution: We use Solana's built-in deterministic Program Derived Address (PDA) system.
   * By combining a safe master public wallet with a unique user database string seed,
   * we generate infinite separate deposit addresses safely without loading any private keys.
   */
  public static async generateSolanaAddress(
    rootPublicKeyString: string,
    index: number,
  ): Promise<string> {
    if (!rootPublicKeyString)
      throw new Error("SOLANA_PUBLIC_ROOT configuration is missing");

    const basePublicKey = new PublicKey(rootPublicKeyString);
    const programId = SystemProgram.programId; // Bound the address assignment strictly to the system run layer
    const seed = `user_deposit_${index}`; // Unique, trace-friendly seed mapping to the DB index

    // Compute the deterministic address asynchronously via internal sha256 curve operations
    const derivedAddress = await PublicKey.createWithSeed(
      basePublicKey,
      seed,
      programId,
    );

    return derivedAddress.toBase58(); // Returns standard base58 Solana address string
  }

  /**
   * 6. TON (The Open Network - Telegram)
   * Math: Ed25519 Elliptic Curve.
   * Constraint: Like Solana, TON addresses are actually smart contracts and do not support xPub tracking.
   * Solution: "Master Wallet + Memo ID" architecture (the same system used by global exchanges like Binance).
   * All users send deposits directly to one master institutional company wallet address.
   * To identify who paid, the user MUST append a unique numerical 'Memo / Message' string to the transfer.
   */
  public static generateTonMemoConfig(
    rootTonAddress: string,
    index: number,
  ): { address: string; memo: string } {
    if (!rootTonAddress)
      throw new Error("TON_MASTER_ADDRESS configuration is missing");

    // Generate a deterministic, non-zero numeric identifier string matching the database user index
    const memo = (100000 + index).toString();

    return {
      address: rootTonAddress, // The collective company deposit hub wallet string
      memo: memo, // The unique identifying tracking number the user must submit
    };
  }
}
