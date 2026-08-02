import { Mnemonic, HDNodeWallet, randomBytes } from "ethers";

const mnemonic = Mnemonic.fromEntropy(randomBytes(16));
const seedHex = mnemonic.computeSeed();

const root = HDNodeWallet.fromSeed(seedHex); // true root - no default-path compounding
const account = root.derivePath("44'/60'/0'"); // BIP44, Ethereum's coin type

console.log("Mnemonic (throwaway, testnet-only):");
console.log(mnemonic.phrase);
console.log("\nAccount xpub (ETHEREUM_XPUB / TEST_XPUB_ETH):");
console.log(account.neuter().extendedKey);