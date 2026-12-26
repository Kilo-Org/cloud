import { type ZodType } from 'zod';

import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { chainSave } from '@/lib/hooks/save-chain';
import * as encryptedKv from '@/lib/persist/encrypted-kv';
import { readCacheScope } from '@/lib/persist/read-cache';

/**
 * Shared bounded read-modify-write lifecycle for per-user session lists in
 * `readCacheScope(userId)`: item keys are `<keyPrefix><sessionId>`, chain keys
 * are `<keyPrefix><userId>:<sessionId>`, lists keep the newest `maxIds` items,
 * and each user keeps at most `maxSessions` entries for this key family only.
 */
export type BoundedSessionStoreConfig<T> = {
  keyPrefix: string;
  maxIds: number;
  maxSessions: number;
  schema: ZodType<T[]>;
};

type BoundedSessionStoreOwner = {
  userId: string;
  authEpoch: number;
};

type BoundedSessionUpdate<T> = {
  owner: BoundedSessionStoreOwner;
  sessionId: string;
  messageId: string;
  /** Return `null` to skip the write entirely. */
  update: (existing: readonly T[]) => readonly T[] | null;
};

function sessionKey(keyPrefix: string, sessionId: string): string {
  return `${keyPrefix}${sessionId}`;
}

/** Namespacing by user keeps one account's queue from blocking another's. */
function chainKey(keyPrefix: string, userId: string, sessionId: string): string {
  return `${keyPrefix}${userId}:${sessionId}`;
}

/** Evicts oldest entries of this key family only; `listEntries` is ascending. */
async function evictOldestSessions<T>(
  config: BoundedSessionStoreConfig<T>,
  scope: string
): Promise<void> {
  const entries = await encryptedKv.listEntries(scope);
  const owned = entries.filter(entry => entry.k.startsWith(config.keyPrefix));
  const excess = owned.length - config.maxSessions;
  if (excess <= 0) {
    return;
  }
  await Promise.all(
    owned.slice(0, excess).map(async entry => {
      await encryptedKv.removeItem(scope, entry.k);
    })
  );
}

/** Reads one session's list; `[]` on any miss, malformed JSON or bad shape. */
export async function readBoundedSessionList<T>(
  config: BoundedSessionStoreConfig<T>,
  userId: string,
  sessionId: string
): Promise<readonly T[]> {
  if (userId === '' || sessionId === '') {
    return [];
  }
  try {
    const raw = await encryptedKv.getItem(
      readCacheScope(userId),
      sessionKey(config.keyPrefix, sessionId)
    );
    if (raw === null) {
      return [];
    }
    const result = config.schema.safeParse(JSON.parse(raw) as unknown);
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

/**
 * Applies one bounded read-modify-write for a session. Refused while sign-out
 * is active or the owner's `authEpoch` has moved. Never throws.
 */
export async function updateBoundedSessionList<T>(
  config: BoundedSessionStoreConfig<T>,
  { owner, sessionId, messageId, update }: BoundedSessionUpdate<T>
): Promise<void> {
  const { userId, authEpoch } = owner;
  if (userId === '' || sessionId === '' || messageId === '') {
    return;
  }
  try {
    await chainSave(chainKey(config.keyPrefix, userId, sessionId), async () => {
      if (isSignOutActive() || !isCurrentAuthEpoch(authEpoch)) {
        return;
      }
      const next = update(await readBoundedSessionList(config, userId, sessionId));
      if (next === null) {
        return;
      }
      const scope = readCacheScope(userId);
      // Re-read the fence after the awaited read with no await before the
      // write: sign-out flips it synchronously before clearing the scope, so a
      // late-resolving read must not repopulate what teardown just cleared.
      if (isSignOutActive() || !isCurrentAuthEpoch(authEpoch)) {
        return;
      }
      const key = sessionKey(config.keyPrefix, sessionId);
      if (next.length === 0) {
        await encryptedKv.removeItem(scope, key);
        return;
      }
      await encryptedKv.setItem(scope, key, JSON.stringify(next.slice(-config.maxIds)));
      await evictOldestSessions(config, scope);
    });
  } catch {
    // A failed write costs a hint or duplicate suppression, never a broken flow.
  }
}
