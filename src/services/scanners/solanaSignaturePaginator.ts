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
 */

export interface SignatureLike {
  signature: string;
}

export type FetchSignaturesPage = (options: {
  limit: number;
  before?: string;
  until?: string;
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
  let before: string | undefined = undefined;
  let reachedCursor = !lastSeenSignature; // nothing to reach on a first-ever run

  for (let page = 0; page < maxPages; page++) {
    const options: { limit: number; before?: string; until?: string } = {
      limit: pageLimit,
    };
    if (before) options.before = before;
    if (lastSeenSignature) options.until = lastSeenSignature;

    const batch = await fetchPage(options);
    if (batch.length === 0) break;

    allSignatures.push(...batch);

    if (
      lastSeenSignature &&
      batch.some((s) => s.signature === lastSeenSignature)
    ) {
      reachedCursor = true;
      break;
    }

    if (batch.length < pageLimit) break; // exhausted available history

    before = batch[batch.length - 1].signature;
  }

  return { signatures: allSignatures, reachedCursor };
}
