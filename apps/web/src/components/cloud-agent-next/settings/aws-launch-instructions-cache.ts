import type { QueryClient } from '@tanstack/react-query';

/** Keep the number of retained launch-instruction entries bounded per QueryClient. */
export const AWS_LAUNCH_INSTRUCTIONS_CACHE_MAX_ENTRIES = 16;
/** Launch links are stable for a pending draft, but never kept indefinitely. */
export const AWS_LAUNCH_INSTRUCTIONS_CACHE_TTL_MS = 5 * 60_000;

export type CachedAwsLaunchInstructions = {
  launchUrl: string;
  accountId: string;
  stackName: string;
  templateVersion: number;
};

type CacheEntry = {
  instructions: CachedAwsLaunchInstructions;
  expiresAt: number;
};

const cacheByClient = new WeakMap<QueryClient, Map<string, CacheEntry>>();

function ownerKey(organizationId?: string): string {
  return organizationId ?? 'personal';
}

function entryKey(organizationId: string | undefined, generation: string): string {
  return `${ownerKey(organizationId)}:${generation}`;
}

function entriesFor(cache: QueryClient): Map<string, CacheEntry> {
  let entries = cacheByClient.get(cache);
  if (!entries) {
    entries = new Map();
    cacheByClient.set(cache, entries);
  }
  return entries;
}

export function getCachedAwsLaunchInstructions(
  cache: QueryClient,
  organizationId: string | undefined,
  generation: string | null,
  now = Date.now()
): CachedAwsLaunchInstructions | null {
  if (!generation) return null;
  const entries = entriesFor(cache);
  const key = entryKey(organizationId, generation);
  const entry = entries.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    entries.delete(key);
    return null;
  }
  // Refresh insertion order so the least recently used entry is evicted first.
  entries.delete(key);
  entries.set(key, entry);
  return entry.instructions;
}

export function setCachedAwsLaunchInstructions(
  cache: QueryClient,
  organizationId: string | undefined,
  generation: string,
  instructions: CachedAwsLaunchInstructions,
  now = Date.now()
): void {
  const entries = entriesFor(cache);
  const key = entryKey(organizationId, generation);
  entries.delete(key);
  entries.set(key, {
    instructions,
    expiresAt: now + AWS_LAUNCH_INSTRUCTIONS_CACHE_TTL_MS,
  });
  while (entries.size > AWS_LAUNCH_INSTRUCTIONS_CACHE_MAX_ENTRIES) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey === undefined) break;
    entries.delete(oldestKey);
  }
}

export function clearCachedAwsLaunchInstructions(
  cache: QueryClient,
  organizationId?: string
): void {
  const entries = cacheByClient.get(cache);
  if (!entries) return;
  const prefix = `${ownerKey(organizationId)}:`;
  for (const key of entries.keys()) {
    if (key.startsWith(prefix)) entries.delete(key);
  }
}
