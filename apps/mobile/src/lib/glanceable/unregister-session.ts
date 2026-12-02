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

export function _resetUnregisterSessionForTests(): void {}

/**
 * Delete each token for the authenticated owner and drop every deleted token
 * from the given record sets. Returns the tokens whose delete failed, so the
 * caller keeps them for a later cleanup.
 */
export async function deleteActivityTokens(
  tokens: readonly string[],
  records: readonly Set<string>[],
  sessionId?: string
): Promise<string[]> {
  const results = await Promise.all(
    tokens.map(async token => {
      try {
        await trpcClient.user.unregisterActivityToken.mutate({ token, sessionId });
        for (const record of records) {
          record.delete(token);
        }
        return true;
      } catch {
        // A refused credential is renewed by the managed link on the next
        // attempt; this token stays recorded either way.
        return false;
      }
    })
  );
  return tokens.filter((_token, index) => !results[index]);
}
