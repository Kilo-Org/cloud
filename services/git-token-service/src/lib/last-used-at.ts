export const LAST_USED_AT_FRESHNESS_MS = 5 * 60 * 1000;

export function isLastUsedAtFresh(
  lastUsedAt: string | null | undefined,
  now: number = Date.now()
): boolean {
  if (!lastUsedAt) return false;
  const usedAt = Date.parse(lastUsedAt);
  if (!Number.isFinite(usedAt)) return false;
  return usedAt > now - LAST_USED_AT_FRESHNESS_MS;
}

export function lastUsedAtStaleBefore(now: number = Date.now()): string {
  return new Date(now - LAST_USED_AT_FRESHNESS_MS).toISOString();
}
