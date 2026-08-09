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

  it("normalizes vpub prefixes to standard tpub before deriving, and produces the same address as the equivalent tpub", () => {
    // Same key material as TEST_XPUB_BTC above, re-encoded with vpub's
    // (Native SegWit Testnet) version bytes instead of tpub's - generated
    // and independently cross-checked via a standalone Base58Check
    // decode/rewrite/re-encode (not reusing AddressService's own logic),
    // so this test doesn't just check the implementation against itself.
    const VPUB_EQUIVALENT =
      "vpub5YbCuWeh2XUJ2DgnvmscVWFtjVw4Nph5RSBqSfpX3kSynbsF3fUZASaqxUZBDKVoeTJtvvspzidNhxfamogR4KuEYiLuj9kFcp4vNJzytNS";

    const fromTpub = AddressService.generateBitcoinAddress(TEST_XPUB_BTC, 0);
    const fromVpub = AddressService.generateBitcoinAddress(VPUB_EQUIVALENT, 0);

    expect(fromVpub).toBe(fromTpub);
  });

  it("rejects an extended public key with an invalid checksum, rather than silently deriving from corrupted key material", () => {
    // Same VPUB_EQUIVALENT as above with one character flipped inside the
    // payload - decodes to a *different* byte sequence, so its embedded
    // checksum no longer matches. This is the exact failure mode bug #9
    // covered: a mistyped/corrupted extended key should fail loudly at the
    // checksum-verification step, not derive a wrong address silently.
    const CORRUPTED_VPUB =
      "vpub5YbCuWeh2XUJ2DgnvmscVWFtjVw4Nph5RSBqSfpX3kSynbsF3fUZASaqxUZBDKVoeTJtvvspzidNhxfamogR4KuEYiLuj9kFcp4vNJzytNT";

    expect(() =>
      AddressService.generateBitcoinAddress(CORRUPTED_VPUB, 0),
    ).toThrow(/checksum/i);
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
