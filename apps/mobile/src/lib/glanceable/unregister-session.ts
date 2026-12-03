import { type DeliveryOwner, retireOwnedActivityTokens } from '@/lib/auth/delivery-versions';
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
 * Retire, as the `owner` the caller captured when the work started, that
 * account's rows for each token (only `sessionId`'s rows when given) at the
 * versions an owned lookup observed, journaled before the retire is sent, and
 * drop every settled token from the given record sets. With no owner, or once
 * that owner is gone, nothing is sent. Returns the tokens still owed, so the
 * caller keeps them for a later cleanup.
 */
export async function deleteActivityTokens(
  tokens: readonly string[],
  records: readonly Set<string>[],
  scope: { owner: DeliveryOwner | null; sessionId?: string }
): Promise<string[]> {
  const { owner, sessionId } = scope;
  if (tokens.length === 0 || owner === null) {
    return [...tokens];
  }
  try {
    await retireOwnedActivityTokens(trpcClient.user, owner, { tokens, sessionId });
  } catch {
    // Nothing was sent; every token stays recorded for the next cleanup.
    return [...tokens];
  }
  for (const record of records) {
    for (const token of tokens) {
      record.delete(token);
    }
  }
  return [];
}
