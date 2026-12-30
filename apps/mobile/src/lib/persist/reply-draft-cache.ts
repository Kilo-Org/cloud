import { currentAuthEpoch } from '@/lib/auth/auth-epoch';

import {
  awaitDraftSettled,
  isStringDraft,
  loadDraftsChecked,
  subscribeDraftChanges,
} from '@/lib/persist/drafts';

/**
 * Bounded, TTL-limited read cache for PR discussion reply drafts.
 *
 * Expanded discussion threads mount one ReplyInput each, and every mount used
 * to issue its own SQLCipher point read. Reply loads now coalesce by user and
 * auth epoch into one `loadDrafts`/`getItems` batch, and a warm remount within
 * the cache lifetime reuses the decoded value (including a settled miss).
 *
 * Every draft mutation invalidates the affected entry synchronously and marks
 * any in-flight read so it cannot publish a stale value; an auth-epoch change
 * clears the whole cache. A failed store read is never cached as a miss.
 */

export const REPLY_DRAFT_CACHE_MAX_ENTRIES = 200;
export const REPLY_DRAFT_CACHE_TTL_MS = 30_000;

type CacheEntry = {
  value: string | null;
  expiresAt: number;
};

type ReadToken = {
  cacheKey: string;
  epoch: number;
  generation: number;
  invalidated: boolean;
};

type PendingRead = {
  userId: string;
  entityKey: string;
  cacheKey: string;
  epoch: number;
  token: ReadToken;
  resolve: (outcome: BatchOutcome) => void;
};

type BatchOutcome = { kind: 'ok'; value: string | null } | { kind: 'failed' } | { kind: 'stale' };

const cache = new Map<string, CacheEntry>();
const activeTokens = new Map<string, Set<ReadToken>>();
let pendingReads: PendingRead[] = [];
let flushScheduled = false;
let cacheEpoch = currentAuthEpoch();
// Bumped by an explicit account-boundary clear so readers it invalidates stop
// retrying instead of re-reading the previous account's drafts.
let cacheGeneration = 0;

function cacheKeyFor(userId: string, entityKey: string): string {
  return `${userId}\u0000${entityKey}`;
}

function syncAuthEpoch(): void {
  const epoch = currentAuthEpoch();
  if (epoch === cacheEpoch) {
    return;
  }
  cacheEpoch = epoch;
  cache.clear();
  for (const tokens of activeTokens.values()) {
    for (const token of tokens) {
      token.invalidated = true;
    }
  }
}

function invalidateKey(userId: string, entityKey: string): void {
  const cacheKey = cacheKeyFor(userId, entityKey);
  cache.delete(cacheKey);
  const tokens = activeTokens.get(cacheKey);
  if (!tokens) {
    return;
  }
  for (const token of tokens) {
    token.invalidated = true;
  }
}

function invalidateAll(): void {
  cache.clear();
  for (const tokens of activeTokens.values()) {
    for (const token of tokens) {
      token.invalidated = true;
    }
  }
}

let subscribedToDraftChanges = false;

// Registered on first use rather than at module load so tests that partially
// mock the draft store can still import hooks backed by this cache.
function ensureDraftChangeSubscription(): void {
  if (subscribedToDraftChanges) {
    return;
  }
  subscribedToDraftChanges = true;
  subscribeDraftChanges(({ userId, entityKey }) => {
    invalidateKey(userId, entityKey);
  });
}

function registerToken(token: ReadToken): void {
  const tokens = activeTokens.get(token.cacheKey);
  if (tokens) {
    tokens.add(token);
    return;
  }
  activeTokens.set(token.cacheKey, new Set([token]));
}

function isTokenInvalidated(token: ReadToken): boolean {
  return token.invalidated;
}

function unregisterToken(token: ReadToken): void {
  const tokens = activeTokens.get(token.cacheKey);
  if (!tokens) {
    return;
  }
  tokens.delete(token);
  if (tokens.size === 0) {
    activeTokens.delete(token.cacheKey);
  }
}

function readCache(userId: string, entityKey: string): string | null | undefined {
  const cacheKey = cacheKeyFor(userId, entityKey);
  const entry = cache.get(cacheKey);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAt <= Date.now()) {
    cache.delete(cacheKey);
    return undefined;
  }
  return entry.value;
}

function writeCache(userId: string, entityKey: string, value: string | null): void {
  const cacheKey = cacheKeyFor(userId, entityKey);
  cache.delete(cacheKey);
  cache.set(cacheKey, { value, expiresAt: Date.now() + REPLY_DRAFT_CACHE_TTL_MS });
  while (cache.size > REPLY_DRAFT_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
}

function enqueueRead(read: Omit<PendingRead, 'resolve'>): Promise<BatchOutcome> {
  return new Promise(resolve => {
    pendingReads.push({ ...read, resolve });
    if (!flushScheduled) {
      flushScheduled = true;
      void (async () => {
        await Promise.resolve();
        await flushPendingReads();
      })();
    }
  });
}

async function flushPendingReads(): Promise<void> {
  const reads = pendingReads;
  pendingReads = [];
  flushScheduled = false;
  if (reads.length === 0) {
    return;
  }
  syncAuthEpoch();

  const groups = new Map<string, PendingRead[]>();
  for (const read of reads) {
    const groupKey = `${read.epoch}\u0000${read.token.generation}\u0000${read.userId}`;
    const existing = groups.get(groupKey);
    if (existing) {
      existing.push(read);
    } else {
      groups.set(groupKey, [read]);
    }
  }

  const currentEpoch = currentAuthEpoch();
  await Promise.all(
    [...groups.values()].map(async group => {
      const first = group[0];
      if (!first) {
        return;
      }
      const { userId, epoch } = first;
      if (epoch !== currentEpoch || first.token.generation !== cacheGeneration) {
        for (const read of group) {
          read.resolve({ kind: 'stale' });
        }
        return;
      }
      const keys = [...new Set(group.map(read => read.entityKey))];
      const result = await loadDraftsChecked(userId, keys, isStringDraft);
      syncAuthEpoch();
      const epochCurrent = currentAuthEpoch() === epoch;
      const generationCurrent = first.token.generation === cacheGeneration;

      const byKey = new Map<string, PendingRead[]>();
      for (const read of group) {
        const existing = byKey.get(read.entityKey);
        if (existing) {
          existing.push(read);
        } else {
          byKey.set(read.entityKey, [read]);
        }
      }

      for (const [entityKey, keyReads] of byKey) {
        const value = result.ok ? (result.values.get(entityKey) ?? null) : null;
        const invalidated = keyReads.some(read => read.token.invalidated);
        if (!result.ok) {
          for (const read of keyReads) {
            read.resolve({ kind: 'failed' });
          }
        } else if (!epochCurrent || !generationCurrent || invalidated) {
          for (const read of keyReads) {
            read.resolve({ kind: 'stale' });
          }
        } else {
          writeCache(userId, entityKey, value);
          for (const read of keyReads) {
            read.resolve({ kind: 'ok', value });
          }
        }
      }
    })
  );
}

/**
 * Loads one reply draft through the bounded batch cache. Waits for pending
 * writes and already-chained clears for the key before reading storage, so a
 * remount observes the settled value. Retries when an invalidation lands while
 * a batch read is in flight.
 */
export async function loadReplyDraft(userId: string, entityKey: string): Promise<string | null> {
  if (!userId) {
    return null;
  }
  ensureDraftChangeSubscription();
  const cacheKey = cacheKeyFor(userId, entityKey);
  const requestEpoch = currentAuthEpoch();
  const requestGeneration = cacheGeneration;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    syncAuthEpoch();
    if (currentAuthEpoch() !== requestEpoch || cacheGeneration !== requestGeneration) {
      return null;
    }
    const cached = readCache(userId, entityKey);
    if (cached !== undefined) {
      return cached;
    }
    const token: ReadToken = {
      cacheKey,
      epoch: requestEpoch,
      generation: requestGeneration,
      invalidated: false,
    };
    registerToken(token);
    try {
      // eslint-disable-next-line no-await-in-loop -- settling writes before the read is retried only after a racing invalidation
      await awaitDraftSettled(userId, entityKey);
      syncAuthEpoch();
      if (currentAuthEpoch() !== requestEpoch || cacheGeneration !== requestGeneration) {
        return null;
      }
      const current = readCache(userId, entityKey);
      if (current !== undefined) {
        return current;
      }
      if (!isTokenInvalidated(token)) {
        const pending: Omit<PendingRead, 'resolve'> = {
          userId,
          entityKey,
          cacheKey,
          epoch: requestEpoch,
          token,
        };
        // eslint-disable-next-line no-await-in-loop -- the retry loop awaits one coalesced batch read per attempt
        const outcome = await enqueueRead(pending);
        const epochChanged = currentAuthEpoch() !== requestEpoch;
        const fenced = cacheGeneration !== requestGeneration;
        if (epochChanged || fenced) {
          return null;
        }
        const stale = isTokenInvalidated(token) || outcome.kind === 'stale';
        if (outcome.kind === 'failed') {
          return null;
        }
        if (outcome.kind === 'ok' && !stale) {
          return outcome.value;
        }
      }
    } finally {
      unregisterToken(token);
    }
  }
  return null;
}

/**
 * Drops every cached decrypted reply draft and invalidates active readers at
 * an account boundary, so plaintext does not outlive the signed-in account.
 */
export function clearReplyDraftCache(): void {
  syncAuthEpoch();
  cacheGeneration += 1;
  invalidateAll();
}

// Test-only: empties the reply cache and invalidates active readers.
export function resetReplyDraftCacheForTests(): void {
  cacheEpoch = currentAuthEpoch();
  cacheGeneration += 1;
  invalidateAll();
}
