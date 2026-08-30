import { describe, it, expect } from "vitest";
import { paginateSignaturesUntilCursor } from "../../src/services/scanners/solanaSignaturePaginator.js";

function makeSignatureChain(count: number): { signature: string }[] {
  return Array.from({ length: count }, (_, i) => ({
    signature: `sig-${count - i}`,
  }));
}

function fakePagedSource(chain: { signature: string }[]) {
  return async ({
    limit,
    before,
    until,
  }: {
    limit: number;
    before?: string;
    until?: string;
  }) => {
    let startIndex = 0;
    if (before) {
      const idx = chain.findIndex((s) => s.signature === before);
      startIndex = idx === -1 ? chain.length : idx + 1;
    }
    let slice = chain.slice(startIndex, startIndex + limit);
    if (until) {
      const untilIdx = slice.findIndex((s) => s.signature === until);
      if (untilIdx !== -1) slice = slice.slice(0, untilIdx + 1);
    }
    return slice;
  };
}

describe("paginateSignaturesUntilCursor (audit bug #5 - Solana signature truncation)", () => {
  it("first-ever run (no cursor): returns whatever the first page(s) contain without requiring a cursor match", async () => {
    const chain = makeSignatureChain(5);
    const result = await paginateSignaturesUntilCursor(
      fakePagedSource(chain),
      null,
      10,
      5,
    );

    expect(result.reachedCursor).toBe(true);
    expect(result.signatures.map((s) => s.signature)).toEqual(
      chain.map((s) => s.signature),
    );
  });

  it("reproduces the original bug scenario and confirms it's fixed: more than one page's worth of new signatures land between polls", async () => {
    const chain = makeSignatureChain(25);
    const lastSeenSignature = "sig-1";
    const fetchPage = fakePagedSource([...chain, { signature: "sig-1" }]);

    const result = await paginateSignaturesUntilCursor(
      fetchPage,
      lastSeenSignature,
      10,
      5,
    );

    expect(result.reachedCursor).toBe(true);
    expect(result.signatures.length).toBe(24);
    expect(result.signatures.map((s) => s.signature)).toEqual(
      chain.slice(0, -1).map((s) => s.signature),
    );
  });

  it("stops paging once a page comes back shorter than the page limit (no more history)", async () => {
    const chain = makeSignatureChain(3);
    const result = await paginateSignaturesUntilCursor(
      fakePagedSource(chain),
      "sig-does-not-exist",
      10,
      5,
    );

    expect(result.reachedCursor).toBe(false);
    expect(result.signatures.length).toBe(3);
  });

  it("respects maxPages as a safety ceiling and reports reachedCursor: false rather than looping forever", async () => {
    const chain = makeSignatureChain(1000);
    const result = await paginateSignaturesUntilCursor(
      fakePagedSource(chain),
      "sig-1",
      10,
      3,
    );

    expect(result.reachedCursor).toBe(false);
    expect(result.signatures.length).toBe(30);
  });
});
