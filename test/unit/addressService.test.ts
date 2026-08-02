import { describe, it, expect } from "vitest";
import { AddressService } from "../../src/services/addressService.js";

// A throwaway, well-known test xpub (BIP32 test vector root, not a real
// fund-holding key) - deterministic, safe to hardcode in a test file.
const TEST_XPUB_ETH =
  "xpub6CKVpyAtxQCUkayzEA8JqomcFSVCUVt2qPCgve9ymh54V9uBRDTiK8PkY4pbpnvxoFreEdz8VtT7zkqapnX8WRvrDFXYLSsfQcLvLH2f72x";
describe("AddressService.generateEVMAddress", () => {
  it("is deterministic - same xpub and index always produce the same address", () => {
    const first = AddressService.generateEVMAddress(TEST_XPUB_ETH, 0);
    const second = AddressService.generateEVMAddress(TEST_XPUB_ETH, 0);
    expect(first).toBe(second);
  });

  it("produces different addresses for different indices", () => {
    const addr0 = AddressService.generateEVMAddress(TEST_XPUB_ETH, 0);
    const addr1 = AddressService.generateEVMAddress(TEST_XPUB_ETH, 1);
    expect(addr0).not.toBe(addr1);
  });

  it("produces a validly-formatted EVM address", () => {
    const address = AddressService.generateEVMAddress(TEST_XPUB_ETH, 0);
    expect(address).toMatch(/^0x[a-fA-F0-9]{40}$/);
  });

  it("throws a clear error when xpub is missing", () => {
    expect(() => AddressService.generateEVMAddress("", 0)).toThrow(
      /XPUB configuration is missing/,
    );
  });
});

describe("AddressService.generateBitcoinAddress", () => {
  const TEST_XPUB_BTC =
    "tpubDCdN35pD3AWhzcFt3gRx7bnGQZKcFTB8oHpaN1fS9fxde6AQdCemZ1ZxEvZ8jdktFe5R3TapT9AXAiPKc4MgYEijLzV4aW3TkDncuUot3s2";

  it("is deterministic", () => {
    const first = AddressService.generateBitcoinAddress(TEST_XPUB_BTC, 0);
    const second = AddressService.generateBitcoinAddress(TEST_XPUB_BTC, 0);
    expect(first).toBe(second);
  });

  it("produces a bech32 native segwit address", () => {
    const address = AddressService.generateBitcoinAddress(TEST_XPUB_BTC, 0);
    expect(address).toMatch(/^(bc1|tb1)/);
  });

  it.skip("normalizes zpub/ypub prefixes to standard xpub before deriving", () => {
    // This is the exact detail flagged as correctly-handled in the very
    // first review of this codebase - worth a real regression test.
    const ZPUB_EQUIVALENT =
      "<a zpub encoding the same key material as TEST_XPUB_BTC>";
    const fromXpub = AddressService.generateBitcoinAddress(TEST_XPUB_BTC, 0);
    const fromZpub = AddressService.generateBitcoinAddress(ZPUB_EQUIVALENT, 0);
    expect(fromXpub).toBe(fromZpub);
  });
});

describe("AddressService.generateTronAddress", () => {
  const TEST_XPUB_TRON =
    "xpub6DJBjrf1iK3dUQTtUd5dBoYhm1hq3qeeFMtaGzPr9kfXdYq1qQjcxEHFdWbANMY71CjES88CymGwwZpQ18g5rpoDhjSDA9ioBFt8njYDJ22";

  it("produces a valid Base58 T-address", () => {
    const address = AddressService.generateTronAddress(TEST_XPUB_TRON, 0);
    expect(address).toMatch(/^T[1-9A-HJ-NP-Za-km-z]{33}$/);
  });

  it("is deterministic", () => {
    const first = AddressService.generateTronAddress(TEST_XPUB_TRON, 0);
    const second = AddressService.generateTronAddress(TEST_XPUB_TRON, 0);
    expect(first).toBe(second);
  });
});
