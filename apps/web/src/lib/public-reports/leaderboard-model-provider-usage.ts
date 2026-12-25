import { z } from 'zod';

import { resolveLeaderboardModel } from '@/lib/leaderboard-model';
import {
  loadLeaderboardWindowUsageEntry,
  type LeaderboardModelProviderUsageRow,
} from '@/lib/leaderboard-window-usage';
import { normalizePublicInferenceProvider } from '@/lib/public-inference-provider';
import { createPublicReportLoader, type PublicReport } from '@/lib/public-report';

// Smaller shares round to 0.0% on the inference leaderboard.
const MINIMUM_PERCENTAGE_OF_MODEL = 0.05;
const MAXIMUM_ERROR_RATE = 0.5;

export const modelProviderUsageSchema = z.array(
  z.object({
    model: z.string().min(1),
    provider: z.string().min(1),
    sumTokens: z.number(),
    costPerRequest: z.number(),
    costPerMillionTokens: z.number(),
    cacheRatio: z.number(),
    errorRate: z.number(),
    percentageOfModel: z.number(),
  })
);

export type ModelProviderUsage = z.infer<typeof modelProviderUsageSchema>[number];

// Reuse one collator: it orders exactly like `String.prototype.localeCompare`
// with the default locale, without rebuilding the collator per comparison.
const compareText = new Intl.Collator().compare;

type AggregatedUsage = {
  model: string;
  provider: string;
  sumCost: number;
  sumTokens: number;
  sumInputTokens: number;
  sumCacheHitTokens: number;
  sumRequestCount: number;
  sumErrorCount: number;
};

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

function aggregateUsage(rows: LeaderboardModelProviderUsageRow[]): ModelProviderUsage[] {
  const usageByModelAndProvider = new Map<string, AggregatedUsage>();

  for (const row of rows) {
    const {
      sum_cost: sumCost,
      sum_tokens: sumTokens,
      sum_input_tokens: sumInputTokens,
      sum_cache_hit_tokens: sumCacheHitTokens,
      sum_request_count: sumRequestCount,
      sum_error_count: sumErrorCount,
    } = row;
    const model = resolveLeaderboardModel(row.model, row.served_model);
    const provider = normalizePublicInferenceProvider(row.provider?.trim() || 'unknown');

    if (!model) {
      continue;
    }

    if (provider.key === 'other') {
      continue;
    }

    const aggregationKey = `${model}\0${provider.key}`;
    const existing = usageByModelAndProvider.get(aggregationKey);

    if (existing) {
      existing.sumCost += sumCost;
      existing.sumTokens += sumTokens;
      existing.sumInputTokens += sumInputTokens;
      existing.sumCacheHitTokens += sumCacheHitTokens;
      existing.sumRequestCount += sumRequestCount;
      existing.sumErrorCount += sumErrorCount;
    } else {
      usageByModelAndProvider.set(aggregationKey, {
        model,
        provider: provider.name,
        sumCost,
        sumTokens,
        sumInputTokens,
        sumCacheHitTokens,
        sumRequestCount,
        sumErrorCount,
      });
    }
  }

  const aggregatedUsage = [...usageByModelAndProvider.values()];
  // Denominate against all aggregated provider rows for the model before the
  // MINIMUM_TOKENS and MAXIMUM_ERROR_RATE display filters below, so the visible
  // rows for a model can intentionally sum to less than 100%.
  const totalTokensByModel = new Map<string, number>();

  for (const usage of aggregatedUsage) {
    totalTokensByModel.set(
      usage.model,
      (totalTokensByModel.get(usage.model) ?? 0) + usage.sumTokens
    );
  }

  // `sumCost` is accumulated in microdollars (1e-6 USD) from
  // `usage_daily.cost_microdollars`. `costPerRequest` converts to dollars and
  // excludes errored requests from the denominator; `costPerMillionTokens` needs
  // no explicit conversion because microdollars per dollar and tokens per
  // million cancel, yielding dollars per million tokens.
  return aggregatedUsage
    .map(usage => ({
      model: usage.model,
      provider: usage.provider,
      sumTokens: usage.sumTokens,
      costPerRequest: ratio(usage.sumCost, usage.sumRequestCount - usage.sumErrorCount) / 1e6,
      costPerMillionTokens: ratio(usage.sumCost, usage.sumTokens),
      cacheRatio: ratio(usage.sumCacheHitTokens, usage.sumInputTokens),
      errorRate: ratio(usage.sumErrorCount, usage.sumRequestCount),
      percentageOfModel: ratio(usage.sumTokens, totalTokensByModel.get(usage.model) ?? 0) * 100,
    }))
    .filter(
      usage =>
        usage.percentageOfModel >= MINIMUM_PERCENTAGE_OF_MODEL &&
        usage.errorRate < MAXIMUM_ERROR_RATE
    )
    .sort(
      (left, right) =>
        right.sumTokens - left.sumTokens ||
        compareText(left.model, right.model) ||
        compareText(left.provider, right.provider)
    );
}

export const leaderboardModelProviderUsageReport: PublicReport<ModelProviderUsage[]> = {
  errorMessage: 'Failed to fetch leaderboard model provider usage',
  loader: createPublicReportLoader({
    load: async ({ setFreshUntil }) => {
      const {
        usage: { modelProviderRows },
        expiresAt,
      } = await loadLeaderboardWindowUsageEntry();
      setFreshUntil(expiresAt);
      // An empty provider slice means no reportable provider rows passed the
      // provider filters; failing keeps the last good report in the in-process
      // cache instead of caching nothing.
      if (modelProviderRows.length === 0) {
        throw new Error('usage_daily has no built days in the leaderboard window');
      }
      const usage = aggregateUsage(modelProviderRows);
      if (usage.length === 0) {
        throw new Error('Leaderboard model provider usage has no reportable models');
      }
      return usage;
    },
    schema: modelProviderUsageSchema,
    source: 'public-leaderboard-model-provider-usage-api',
  }),
};
