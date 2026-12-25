import { z } from 'zod';

import { resolveLeaderboardModel } from '@/lib/leaderboard-model';
import {
  LEADERBOARD_MODEL_USAGE_MODES,
  loadLeaderboardWindowUsageEntry,
  type LeaderboardModelUsageRow,
} from '@/lib/leaderboard-window-usage';
import { createPublicReportLoader, type PublicReport } from '@/lib/public-report';

export const modelUsageSchema = z.array(
  z.object({
    usageDate: z.string(),
    model: z.string().min(1),
    mode: z.enum(LEADERBOARD_MODEL_USAGE_MODES).nullable(),
    tokens: z.number(),
  })
);

export type ModelUsage = z.infer<typeof modelUsageSchema>[number];

// Reuse one collator: it orders exactly like `String.prototype.localeCompare`
// with the default locale, without rebuilding the collator per comparison.
const compareText = new Intl.Collator().compare;

function aggregateModelUsage(rows: LeaderboardModelUsageRow[]): ModelUsage[] {
  const usageByKey = new Map<string, ModelUsage>();

  for (const row of rows) {
    const model = resolveLeaderboardModel(row.model, row.served_model);
    const { usage_date: usageDate, mode, sum_tokens: tokens } = row;

    if (!model) {
      continue;
    }

    const key = `${usageDate}\0${model}\0${mode ?? ''}`;
    const existing = usageByKey.get(key);

    if (existing) {
      existing.tokens += tokens;
    } else {
      // The report loader validates the full array with `modelUsageSchema`.
      usageByKey.set(key, { usageDate, model, mode, tokens });
    }
  }

  return [...usageByKey.values()].sort(
    (left, right) =>
      compareText(right.usageDate, left.usageDate) ||
      right.tokens - left.tokens ||
      compareText(left.model, right.model) ||
      compareText(left.mode ?? '', right.mode ?? '')
  );
}

export const leaderboardModelUsageReport: PublicReport<ModelUsage[]> = {
  errorMessage: 'Failed to fetch leaderboard model usage',
  loader: createPublicReportLoader({
    load: async ({ setFreshUntil }) => {
      const {
        usage: { modelUsageRows },
        expiresAt,
      } = await loadLeaderboardWindowUsageEntry();
      setFreshUntil(expiresAt);
      // The window usage load already throws when the window has no built
      // days at all, so an empty modelUsageRows slice means built days exist but
      // no public-model rows in them have input tokens. Failing keeps the last
      // good report in the in-process cache instead of caching an empty one.
      if (modelUsageRows.length === 0) {
        throw new Error('usage_daily has no built days in the leaderboard window');
      }
      const usage = aggregateModelUsage(modelUsageRows);
      if (usage.length === 0) {
        throw new Error('Leaderboard model usage has no reportable models');
      }
      return usage;
    },
    schema: modelUsageSchema,
    source: 'public-leaderboard-model-usage-api',
  }),
};
