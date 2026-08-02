// scripts/generate-test-keys-tron.mjs
import { Mnemonic, HDNodeWallet, randomBytes } from "ethers";

const mnemonic = Mnemonic.fromEntropy(randomBytes(16));
const seedHex = mnemonic.computeSeed();

const root = HDNodeWallet.fromSeed(seedHex);
const account = root.derivePath("44'/195'/0'");

console.log("Mnemonic (throwaway, testnet-only):");
console.log(mnemonic.phrase);
console.log("\nAccount xpub (TRON_XPUB / TEST_XPUB_TRON):");
console.log(account.neuter().extendedKey); // ethers: .neuter() + .extendedKey property, not .neutered().toBase58()