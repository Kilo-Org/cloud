import { publishEnkryptModelStats } from '@kilocode/web-shared/lib/model-stats/enkrypt-publication';
import type { ModelStatsSnapshot } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';

export function publishedActiveModelStats(
  snapshot: ModelStatsSnapshot,
  activeEntries?: ModelStatsSnapshot['entries']
) {
  const entries = activeEntries ?? snapshot.entries.filter(({ stat }) => stat.isActive === true);
  return entries.map(({ stat, verification }) =>
    publishEnkryptModelStats(stat, snapshot, verification)
  );
}

export function publishedModelStatsBySlug(snapshot: ModelStatsSnapshot, slug: string) {
  const entry = snapshot.entries.find(({ stat }) => stat.slug === slug);
  if (!entry) return undefined;
  return publishEnkryptModelStats(entry.stat, snapshot, entry.verification);
}
