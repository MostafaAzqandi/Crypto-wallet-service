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

// scripts/generate-test-keys.mjs — corrected
import {ethers, Mnemonic, HDNodeWallet } from "ethers";

const mnemonic = Mnemonic.fromEntropy(ethers.randomBytes(16)); // fresh 12-word mnemonic
const root = HDNodeWallet.fromSeed(mnemonic.computeSeed());     // TRUE root, no default path applied
const account = root.derivePath("44'/60'/0'");                  // single, correct derivation

console.log("Mnemonic (Vault-mock only):");
console.log(mnemonic.phrase);
console.log("\nAccount xpub (main app's ETHEREUM_XPUB):");
console.log(account.neuter().extendedKey);