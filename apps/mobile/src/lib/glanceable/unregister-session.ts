import { retireOwnedActivityTokens } from '@/lib/auth/delivery-versions';
import { trpcClient } from '@/lib/trpc';

/**
 * Activity-token deletes ride the managed tRPC link, which supplies the
 * account's scoped credential. There is no app bearer to read or gate on: a
 * refused call keeps its token for the next cleanup, and a later request
 * resolves a fresh credential.
 */

/** Every token in the given record sets, once, in first-seen order. */
export function unionTokens(records: readonly Set<string>[]): string[] {
  const merged = new Set<string>();
  for (const record of records) {
    for (const token of record) {
      merged.add(token);
    }
  }
  return [...merged];
}

/**
 * Retire the authenticated owner's rows for each token, only `sessionId`'s rows
 * when given, at the versions an owned lookup observed, and drop every retired
 * token from the given record sets. Returns the tokens still owed, so the
 * caller keeps them for a later cleanup: a failed call, or a row a newer
 * registration rewrote meanwhile.
 */
export async function deleteActivityTokens(
  tokens: readonly string[],
  records: readonly Set<string>[],
  sessionId?: string
): Promise<string[]> {
  if (tokens.length === 0) {
    return [];
  }
  let kept: ReadonlySet<string>;
  try {
    kept = await retireOwnedActivityTokens(trpcClient.user, tokens, sessionId);
  } catch {
    // A refused credential is renewed by the managed link on the next
    // attempt; every token stays recorded.
    return [...tokens];
  }
  for (const token of tokens) {
    if (!kept.has(token)) {
      for (const record of records) {
        record.delete(token);
      }
    }
  }
  return tokens.filter(token => kept.has(token));
}
