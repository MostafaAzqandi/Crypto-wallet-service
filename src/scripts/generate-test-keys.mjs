// // derive-check.mjs
// import { HDNodeWallet } from "ethers";
// import dotenv from "dotenv";
// dotenv.config({ path: ".env.vault" });
// const m = process.env.VAULT_MNEMONIC;
// console.log("Full mnemonic:", JSON.stringify(m));
// console.log("Word count:", m?.trim().split(/\s+/).length);
// const derivationIndex = 3;
// const wallet = HDNodeWallet.fromPhrase(process.env.VAULT_MNEMONIC);
// const account = wallet.derivePath("44'/60'/0'");
// const child = account.deriveChild(0).deriveChild(derivationIndex);

// console.log("Address at index 3, from current mnemonic:", child.address);

// import {ethers, Mnemonic, HDNodeWallet } from "ethers";

// const mnemonic = Mnemonic.fromEntropy(ethers.randomBytes(16)); // fresh 12-word mnemonic
// const root = HDNodeWallet.fromSeed(mnemonic.computeSeed());     // TRUE root, no default path applied
// const account = root.derivePath("44'/60'/0'");                  // single, correct derivation

// console.log("Mnemonic (Vault-mock only):");
// console.log(mnemonic.phrase);
// console.log("\nAccount xpub (main app's ETHEREUM_XPUB):");
// console.log(account.neuter().extendedKey);

// scripts/generate-test-keys.mjs - same fromSeed-based fix as before, TRON's account path this time
// import { Mnemonic, HDNodeWallet, randomBytes } from "ethers";

// const mnemonic = "abuse thumb blush beyond three bright arrow upgrade smile crowd leg run";
// const root = HDNodeWallet.fromSeed(mnemonic.computeSeed());
// const account = root.derivePath("44'/195'/0'"); // TRON's BIP44 coin type: 195

// console.log("Mnemonic (Vault-mock only):");
// console.log(mnemonic.phrase);
// console.log("\nAccount xpub (main app's TRON_XPUB):");
// console.log(account.neuter().extendedKey);

// import { HDNodeWallet, Mnemonic } from "ethers";
// import dotenv from "dotenv";
// dotenv.config({ path: ".env.vault" });
// dotenv.config(); // loads main .env too

// const root = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(process.env.VAULT_MNEMONIC_TRON).computeSeed());
// const account = root.derivePath("44'/195'/0'");
// const regeneratedXpub = account.neuter().extendedKey;

// console.log("xpub currently in .env:       ", process.env.TRON_XPUB);
// console.log("xpub regenerated from mnemonic:", regeneratedXpub);
// console.log("MATCH:", process.env.TRON_XPUB === regeneratedXpub);
// tron-derive-check.mjs
// import { HDNodeWallet, Mnemonic } from "ethers";
// import {TronWeb} from "tronweb"; // adjust to { TronWeb } named import per your v6 fix
// import dotenv from "dotenv";
// dotenv.config({ path: ".env.vault" });

// const derivationIndex = 3; /* the real index for TLtLnEcptzFPJr3ZGvrs53NeWq2A1zbBbw from Mongo */

// const root = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(process.env.VAULT_MNEMONIC_TRON).computeSeed());
// const account = root.derivePath("44'/195'/0'");
// const child = account.deriveChild(0).deriveChild(derivationIndex);

// console.log("Private key derived:", child.privateKey);
// console.log("Corresponding TRON address:", TronWeb.address.fromPrivateKey(child.privateKey.slice(2)));
// scripts/generate-test-keys-btc.mjs
import { Mnemonic, HDNodeWallet, randomBytes } from "ethers";
import { BIP32Factory } from "bip32";
import * as ecc from "tiny-secp256k1";
import * as bitcoin from "bitcoinjs-lib";

const bip32 = BIP32Factory(ecc);
const network = bitcoin.networks.regtest; // swap to bitcoin.networks.testnet if you move off regtest

// Generate mnemonic + seed via ethers (same fromSeed-safe approach as the other chains,
// avoids the default-path compounding bug from earlier)
const mnemonic = Mnemonic.fromEntropy(randomBytes(16));
const seedHex = mnemonic.computeSeed(); // 0x-prefixed hex string
const seedBuffer = Buffer.from(seedHex.slice(2), "hex");

// bip32 (not ethers' HDNodeWallet) for the BTC-specific derivation, since that's
// what AddressService/the Vault mock's BTC signing branch use
const root = bip32.fromSeed(seedBuffer, network);

// BIP84 (native segwit), coin type 1' for testnet/regtest - 0' is mainnet only
const account = root.derivePath("84'/1'/0'");

console.log("Mnemonic (Vault-mock only - NEVER put this in the main app's .env):");
console.log(mnemonic.phrase);
console.log("\nAccount xpub (goes in main app's BITCOIN_XPUB):");
console.log(account.neuterPubOnly ? account.neuterPubOnly().toBase58() : account.neutered().toBase58());