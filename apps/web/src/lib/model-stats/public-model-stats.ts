import {
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FREE_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { publishEnkryptModelStats } from '@kilocode/web-shared/lib/model-stats/enkrypt-publication';
import type { ModelStatsSnapshot } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';

export type PublicDefaultModels = {
  defaultModel: string;
  defaultFreeModel: string;
};

export function getPublicDefaultModels(): PublicDefaultModels {
  return {
    defaultModel: KILO_AUTO_EFFICIENT_MODEL.id,
    defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
  };
}

export function publishedActiveModelStats(snapshot: ModelStatsSnapshot) {
  return snapshot.entries
    .filter(({ stat }) => stat.isActive === true)
    .map(({ stat, verification }) => publishEnkryptModelStats(stat, snapshot, verification));
}

export function publishedModelStatsBySlug(snapshot: ModelStatsSnapshot, slug: string) {
  const entry = snapshot.entries.find(({ stat }) => stat.slug === slug);
  if (!entry) return undefined;
  return publishEnkryptModelStats(entry.stat, snapshot, entry.verification);
}
