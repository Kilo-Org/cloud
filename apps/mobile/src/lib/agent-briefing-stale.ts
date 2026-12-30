type BriefingQueryEntry = {
  readonly queryKey: readonly unknown[];
  isStale(): boolean;
};

type BriefingQueryCache = {
  findAll(filters: { queryKey: readonly unknown[] }): readonly BriefingQueryEntry[];
};

type BriefingQueryClient = {
  getQueryCache(): BriefingQueryCache;
};

/**
 * The cached briefing entry keys that are past their freshness window.
 *
 * Foreground keeps fresh entries untouched; stale entries are reconciled by
 * their exact key so a fresh sibling under the shared briefing path never gets
 * invalidated alongside them.
 */
export function staleBriefingQueryKeys(
  client: BriefingQueryClient,
  pathKey: readonly unknown[]
): readonly (readonly unknown[])[] {
  const keys: (readonly unknown[])[] = [];
  for (const entry of client.getQueryCache().findAll({ queryKey: pathKey })) {
    if (entry.isStale()) {
      keys.push(entry.queryKey);
    }
  }
  return keys;
}
