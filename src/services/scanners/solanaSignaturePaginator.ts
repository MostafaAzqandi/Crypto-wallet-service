/**
 * Pages backward through an address's signature history (via `before`)
 * until either the previously-seen cursor signature turns up in a batch,
 * or there's no more history to page through - bounded by `maxPages` so a
 * catastrophic backlog can't turn one poll into an unbounded loop.
 *
 * Extracted out of SolanaScanner as a pure function, independent of
 * @solana/web3.js's Connection type, specifically so the pagination logic
 * itself - the actual thing bug #5 was about - can be unit tested without
 * needing a live (or heavily mocked) Solana RPC connection.
 *
 * IMPORTANT: this deliberately does NOT pass `until: lastSeenSignature` to
 * fetchPage, even though that looks like the obvious thing to do. Two
 * reasons:
 *
 * 1. `until` means "exclude this signature from the results, stop at it" -
 *    but termination here is detected by finding lastSeenSignature IN a
 *    returned batch (`batch.some(...)` below). Those two are contradictory:
 *    with `until` set, the sentinel signature can never appear in what
 *    comes back, so reachedCursor could never become true via the match
 *    and every idle-address poll would misreport "did not reach cursor."
 * 2. Several RPC providers silently ignore/drop `until` once `before` is
 *    also present across repeated paginated calls, which turned this into
 *    an unbounded walk through an address's entire history every single
 *    poll - hitting maxPages on every address, every cycle, regardless of
 *    whether anything new actually happened (observed in production: every
 *    tracked address logging "did not reach cursor... pagesChecked: 50" on
 *    every poll interval).
 *
 * `before`-driven pagination plus the manual signature match below is
 * sufficient on its own and isn't subject to either problem.
 */

export interface SignatureLike {
  signature: string;
}

export type FetchSignaturesPage = (options: {
  limit: number;
  before?: string;
}) => Promise<SignatureLike[]>;

export interface SignaturePaginationResult {
  signatures: SignatureLike[];
  reachedCursor: boolean;
}

export async function paginateSignaturesUntilCursor(
  fetchPage: FetchSignaturesPage,
  lastSeenSignature: string | null,
  pageLimit = 100,
  maxPages = 50,
): Promise<SignaturePaginationResult> {
  const allSignatures: SignatureLike[] = [];
  const seen = new Set<string>();
  let before: string | undefined = undefined;
  let reachedCursor = !lastSeenSignature; // nothing to reach on a first-ever run

  for (let page = 0; page < maxPages; page++) {
    const options: { limit: number; before?: string } = {
      limit: pageLimit,
    };
    if (before) options.before = before;

    const batch = await fetchPage(options);
    if (batch.length === 0) break;

    if (lastSeenSignature) {
      const cursorIndex = batch.findIndex(
        (s) => s.signature === lastSeenSignature,
      );
      if (cursorIndex !== -1) {
        // Only keep what's newer than the cursor - everything from
        // cursorIndex onward (inclusive of the cursor itself) is already
        // processed history, not new deposits.
        for (const sig of batch.slice(0, cursorIndex)) {
          if (!seen.has(sig.signature)) {
            seen.add(sig.signature);
            allSignatures.push(sig);
          }
        }
        reachedCursor = true;
        break;
      }
    }

    for (const sig of batch) {
      if (!seen.has(sig.signature)) {
        seen.add(sig.signature);
        allSignatures.push(sig);
      }
    }

    if (batch.length < pageLimit) break; // exhausted available history

    before = batch[batch.length - 1].signature;
  }

  return { signatures: allSignatures, reachedCursor };
}
