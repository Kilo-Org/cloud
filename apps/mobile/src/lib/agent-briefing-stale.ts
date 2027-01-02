type BriefingQueryEntry = {
  readonly queryKey: readonly unknown[];
  getObserversCount(): number;
  isStale(): boolean;
};

type BriefingQueryCache = {
  findAll(filters: { queryKey: readonly unknown[] }): readonly BriefingQueryEntry[];
};

type BriefingQueryClient = {
  getQueryCache(): BriefingQueryCache;
};

/**
 * The cached briefing entry keys that need foreground reconciliation.
 *
 * Foreground keeps fresh, mounted entries untouched; stale entries are
 * reconciled by their exact key so a fresh sibling under the shared briefing
 * path never gets invalidated alongside them. An unmounted entry is included
 * even when `isStale()` says otherwise: `isStale()` evaluates only active
 * observers, so an unmounted infinite list with retained pages would survive
 * untouched and refetch every page on its next stale mount instead of only
 * page one.
 */
export function staleBriefingQueryKeys(
  client: BriefingQueryClient,
  pathKey: readonly unknown[]
): readonly (readonly unknown[])[] {
  const keys: (readonly unknown[])[] = [];
  for (const entry of client.getQueryCache().findAll({ queryKey: pathKey })) {
    if (entry.getObserversCount() === 0 || entry.isStale()) {
      keys.push(entry.queryKey);
    }
  }
  return keys;
}
