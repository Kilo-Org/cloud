import { currentDeliveryOwner, retireOwnedActivityTokens } from '@/lib/auth/delivery-versions';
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
 * Retire the signed-in account's rows for each token, only `sessionId`'s rows
 * when given, at the versions an owned lookup observed, and drop every settled
 * token from the given record sets. A row the retire left is journaled at its
 * observed version for the next delivery cleanup. Returns the tokens still
 * owed, so the caller keeps them for a later cleanup.
 */
export async function deleteActivityTokens(
  tokens: readonly string[],
  records: readonly Set<string>[],
  sessionId?: string
): Promise<string[]> {
  if (tokens.length === 0) {
    return [];
  }
  const owner = currentDeliveryOwner();
  if (owner === null) {
    return [...tokens];
  }
  // A refused credential is renewed by the managed link on the next attempt;
  // every token stays recorded.
  const owed = await retireOwnedActivityTokens(trpcClient.user, owner, {
    tokens,
    sessionId,
  }).catch(() => null);
  if (owed === null) {
    return [...tokens];
  }
  for (const token of tokens) {
    if (!owed.has(token)) {
      for (const record of records) {
        record.delete(token);
      }
    }
  }
  return tokens.filter(token => owed.has(token));
}
