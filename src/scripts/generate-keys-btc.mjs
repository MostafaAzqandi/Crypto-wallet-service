// scripts/generate-test-keys-btc.mjs
import { Mnemonic, HDNodeWallet, randomBytes } from "ethers";
import { BIP32Factory } from "bip32";
import * as ecc from "tiny-secp256k1";
import * as bitcoin from "bitcoinjs-lib";

const bip32 = BIP32Factory(ecc);
const network = bitcoin.networks.testnet; // coin type 1' - matches public testnet, not regtest

const mnemonic = Mnemonic.fromEntropy(randomBytes(16));
const seedHex = mnemonic.computeSeed();
const seedBuffer = Buffer.from(seedHex.slice(2), "hex");

const root = bip32.fromSeed(seedBuffer, network);
const account = root.derivePath("84'/1'/0'"); // BIP84, testnet coin type

console.log("Mnemonic (throwaway, testnet-only):");
console.log(mnemonic.phrase);
console.log("\nAccount xpub (BITCOIN_XPUB / TEST_XPUB_BTC):");
console.log(account.neutered().toBase58());