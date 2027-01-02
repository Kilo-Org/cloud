import type { ModelStats } from '@kilocode/db/schema';
import { publishEnkryptModelStats, type PublishedModelStats } from './enkrypt-publication';
import type { ModelStatsCacheEntry, ModelStatsSnapshot } from './model-stats-cache';

export type PublishedModelStat = PublishedModelStats<ModelStats>;

/**
 * The active rows of a model-stats snapshot, in database order, with their
 * published Enkrypt projection.
 */
export function prepareActiveModelStats(snapshot: ModelStatsSnapshot): {
  activeEntries: readonly ModelStatsCacheEntry[];
  published: PublishedModelStat[];
} {
  const activeEntries = snapshot.entries.filter(({ stat }) => stat.isActive === true);
  const published = activeEntries.map(({ stat, verification }) =>
    publishEnkryptModelStats(stat, snapshot, verification)
  );
  return { activeEntries, published };
}

/** Published statistics for every active model, in database order. */
export function publishActiveModelStats(snapshot: ModelStatsSnapshot): PublishedModelStat[] {
  return prepareActiveModelStats(snapshot).published;
}

/**
 * The published statistics for one model slug, or undefined when no row has
 * that slug. Inactive rows retain their metadata while their scores stay
 * withheld by the publication projection.
 */
export function publishModelStatsBySlug(
  snapshot: ModelStatsSnapshot,
  slug: string
): PublishedModelStat | undefined {
  const entry = snapshot.entries.find(({ stat }) => stat.slug === slug);
  if (!entry) return undefined;
  return publishEnkryptModelStats(entry.stat, snapshot, entry.verification);
}
