import { and, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';

import {
  HISTORICAL_PROVIDER_RACE,
  LIVE_PROVIDER_RACE_START,
  providerRaceSchema,
  type ProviderRace,
} from '@/app/api/public/leaderboard-provider-race/leaderboard-provider-race-data';
import { isInfrastructureModel, resolveModelLab } from '@/lib/leaderboard-model-lab';
import {
  LEADERBOARD_MODEL_SQL,
  LEADERBOARD_PUBLIC_MODEL_SQL,
  LEADERBOARD_SERVED_MODEL_SQL,
  resolveLeaderboardModel,
} from '@/lib/leaderboard-model';
import { LEADERBOARD_WINDOW_USAGE_SQL } from '@/lib/leaderboard-window-usage';
import { normalizePublicInferenceProvider } from '@/lib/public-inference-provider';
import { createPublicReportLoader, type PublicReport } from '@/lib/public-report';
import { organizations } from '@kilocode/db/schema';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';

const MINIMUM_TOKENS = 10_000_000;
const MAXIMUM_ERROR_RATE = 0.5;
const DAYS_PER_WEEK = 7;

type ModelProviderUsageRow = {
  model: string | null;
  provider: string | null;
  sum_cost: number;
  sum_tokens: number;
  sum_input_tokens: number;
  sum_cache_hit_tokens: number;
  sum_request_count: number;
  sum_error_count: number;
  served_model: string | null;
};

const LEADERBOARD_MODEL_PROVIDER_USAGE_QUERY = sql`
select
     ${sql.raw(LEADERBOARD_MODEL_SQL)} as "model"
    , mu.inference_provider as "provider"
    , sum(mu.cost_microdollars)::float8 as "sum_cost"
    , (sum(mu.input_tokens) + sum(mu.output_tokens))::float8 as "sum_tokens"
    , sum(mu.input_tokens)::float8 as "sum_input_tokens"
    , sum(mu.cache_hit_tokens)::float8 as "sum_cache_hit_tokens"
    , sum(mu.request_count)::float8 as "sum_request_count"
    , sum(mu.error_count)::float8 as "sum_error_count"
    , ${sql.raw(LEADERBOARD_SERVED_MODEL_SQL)} as "served_model"
from ${LEADERBOARD_WINDOW_USAGE_SQL} as mu
where
    ${sql.raw(LEADERBOARD_PUBLIC_MODEL_SQL)}
    and mu.output_tokens > 0
    and mu.is_user_byok = false
    and mu.requested_model not ilike '%mercury-edit%'
group by 1, 2, 9
`;

export { providerRaceSchema };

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

async function aggregateUsage(rows: ModelProviderUsageRow[]): Promise<ModelProviderUsage[]> {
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
    const model = await resolveLeaderboardModel(row.model ?? '', row.served_model ?? undefined);
    const provider = normalizePublicInferenceProvider(row.provider?.trim() || 'unknown');

    if (!model) {
      throw new Error('Leaderboard model provider usage row has no model');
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
  const totalTokensByModel = new Map<string, number>();

  for (const usage of aggregatedUsage) {
    totalTokensByModel.set(
      usage.model,
      (totalTokensByModel.get(usage.model) ?? 0) + usage.sumTokens
    );
  }

  return aggregatedUsage
    .filter(usage => usage.sumTokens >= MINIMUM_TOKENS)
    .sort(
      (left, right) =>
        right.sumTokens - left.sumTokens ||
        left.model.localeCompare(right.model) ||
        left.provider.localeCompare(right.provider)
    )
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
    .filter(usage => usage.errorRate < MAXIMUM_ERROR_RATE);
}

type ModelUsageRow = {
  usage_date: string;
  model: string | null;
  mode: string | null;
  tokens: number;
  served_model: string | null;
};

const LEADERBOARD_MODEL_USAGE_QUERY = sql`
select
    to_char(mu.usage_date, 'YYYY-MM-DD') as usage_date
    , ${sql.raw(LEADERBOARD_MODEL_SQL)} as "model"
    , case
        when mu.mode ilike '%code%' or mu.mode ilike 'build' then 'code'
        when mu.mode ilike '%review%' then 'review'
        when mu.mode ilike '%plan%' or mu.mode ilike 'architect' then 'plan'
        when mu.mode ilike '%ask%' then 'ask'
        when mu.mode ilike '%debug%' then 'debug'
        else null
      end as mode
    , (sum(mu.input_tokens) + sum(mu.output_tokens))::float8 as "tokens"
    , ${sql.raw(LEADERBOARD_SERVED_MODEL_SQL)} as "served_model"
from ${LEADERBOARD_WINDOW_USAGE_SQL} as mu
where
    mu.input_tokens > 0
    and ${sql.raw(LEADERBOARD_PUBLIC_MODEL_SQL)}
group by 1, 2, 3, 5
`;

export const modelUsageSchema = z.array(
  z.object({
    usageDate: z.string(),
    model: z.string().min(1),
    mode: z.enum(['code', 'review', 'plan', 'ask', 'debug']).nullable(),
    tokens: z.number(),
  })
);

export type ModelUsage = z.infer<typeof modelUsageSchema>[number];

async function aggregateModelUsage(rows: ModelUsageRow[]): Promise<ModelUsage[]> {
  const usageByKey = new Map<string, ModelUsage>();

  for (const row of rows) {
    const model = await resolveLeaderboardModel(row.model ?? '', row.served_model ?? undefined);
    const { usage_date: usageDate, mode, tokens } = row;

    if (!model) {
      throw new Error('Leaderboard model usage row has no model');
    }

    const key = `${usageDate}\0${model}\0${mode ?? ''}`;
    const existing = usageByKey.get(key);

    if (existing) {
      existing.tokens += tokens;
    } else {
      usageByKey.set(key, modelUsageSchema.element.parse({ usageDate, model, mode, tokens }));
    }
  }

  return [...usageByKey.values()].sort(
    (left, right) =>
      right.usageDate.localeCompare(left.usageDate) ||
      right.tokens - left.tokens ||
      left.model.localeCompare(right.model) ||
      (left.mode ?? '').localeCompare(right.mode ?? '')
  );
}

type WeeklyModelUsageRow = {
  week_start: string;
  model: string | null;
  requested_model: string | null;
  tokens: number;
};

/**
 * Tokens per UTC week (Monday start) and served and requested model, from
 * LIVE_PROVIDER_RACE_START up to the current week, which is left out until it
 * is over. A week is complete once all its days are recorded in
 * `usage_daily_days`, so a week with a missing day, such as one the daily
 * rollup has not built yet, is left out rather than shown short. The weeks
 * before LIVE_PROVIDER_RACE_START come from HISTORICAL_PROVIDER_RACE instead.
 * The dimension ids are summed first and only the grouped rows are joined to
 * `usage_model`.
 */
const LIVE_START_DAY = sql`${LIVE_PROVIDER_RACE_START}::date`;
const CURRENT_WEEK_START_DAY = sql`date_trunc('week', now() at time zone 'UTC')::date`;

const LIVE_WEEKLY_MODEL_USAGE_QUERY = sql`
select
    to_char(weekly.week_start, 'YYYY-MM-DD') as week_start
    , model.usage_model as model
    , requested_model.usage_model as requested_model
    , weekly.tokens::float8 as tokens
from (
  select
      date_trunc('week', daily.day)::date as week_start
      , daily.model_id
      , daily.requested_model_id
      , sum(daily.input_tokens + daily.output_tokens) as tokens
  from usage_daily as daily
  where
      daily.day >= ${LIVE_START_DAY}
      and daily.day < ${CURRENT_WEEK_START_DAY}
      and date_trunc('week', daily.day)::date in (
          select date_trunc('week', days.day)::date
          from usage_daily_days as days
          where
              days.day >= ${LIVE_START_DAY}
              and days.day < ${CURRENT_WEEK_START_DAY}
          group by 1
          having count(*) = ${DAYS_PER_WEEK}
      )
  group by 1, 2, 3
) as weekly
left join usage_model as model on model.usage_model_id = weekly.model_id
left join usage_model as requested_model on requested_model.usage_model_id = weekly.requested_model_id
where weekly.tokens > 0
`;

/** Sums weekly model usage by lab, oldest week first, then by tokens, descending. */
function aggregateProviderRace(rows: WeeklyModelUsageRow[]): ProviderRace {
  const usageByKey = new Map<string, ProviderRace[number]>();

  for (const row of rows) {
    if (isInfrastructureModel(row.model ?? row.requested_model ?? '')) continue;
    const { provider, isOpenWeights } = resolveModelLab(row.model, row.requested_model);
    const key = `${row.week_start}\0${provider}\0${isOpenWeights}`;
    const existing = usageByKey.get(key);
    if (existing) {
      existing.tokens += row.tokens;
    } else {
      usageByKey.set(key, {
        weekStart: row.week_start,
        provider,
        isOpenWeights,
        tokens: row.tokens,
      });
    }
  }

  return [...usageByKey.values()].sort(
    (left, right) =>
      left.weekStart.localeCompare(right.weekStart) ||
      right.tokens - left.tokens ||
      left.provider.localeCompare(right.provider) ||
      Number(left.isOpenWeights) - Number(right.isOpenWeights)
  );
}

export const ossSponsorsSchema = z.array(
  z.object({
    githubUrl: z.string().min(1),
    tier: z.number(),
  })
);

export type OssSponsor = z.infer<typeof ossSponsorsSchema>[number];

export const leaderboardModelProviderUsageReport: PublicReport<ModelProviderUsage[]> = {
  errorMessage: 'Failed to fetch leaderboard model provider usage',
  loader: createPublicReportLoader({
    errorMessage: 'Failed to fetch leaderboard model provider usage',
    load: async () => {
      const { rows } = await readDb.execute<ModelProviderUsageRow>(
        LEADERBOARD_MODEL_PROVIDER_USAGE_QUERY
      );
      // An empty window means no day in it is complete yet; failing keeps the
      // last good report in the in-process cache instead of caching nothing.
      if (rows.length === 0) {
        throw new Error('usage_daily has no built days in the leaderboard window');
      }
      return await aggregateUsage(rows);
    },
    schema: modelProviderUsageSchema,
    source: 'public-leaderboard-model-provider-usage-api',
  }),
};

export const leaderboardModelUsageReport: PublicReport<ModelUsage[]> = {
  errorMessage: 'Failed to fetch leaderboard model usage',
  loader: createPublicReportLoader({
    errorMessage: 'Failed to fetch leaderboard model usage',
    load: async () => {
      const { rows } = await readDb.execute<ModelUsageRow>(LEADERBOARD_MODEL_USAGE_QUERY);
      // An empty window means no day in it is complete yet; failing keeps the
      // last good report in the in-process cache instead of caching nothing.
      if (rows.length === 0) {
        throw new Error('usage_daily has no built days in the leaderboard window');
      }
      return await aggregateModelUsage(rows);
    },
    schema: modelUsageSchema,
    source: 'public-leaderboard-model-usage-api',
  }),
};

export const leaderboardProviderRaceReport: PublicReport<ProviderRace> = {
  errorMessage: 'Failed to fetch leaderboard provider race',
  loader: createPublicReportLoader({
    errorMessage: 'Failed to fetch leaderboard provider race',
    load: async () => {
      const { rows } = await readDb.execute<WeeklyModelUsageRow>(LIVE_WEEKLY_MODEL_USAGE_QUERY);
      return [...HISTORICAL_PROVIDER_RACE, ...aggregateProviderRace(rows)];
    },
    schema: providerRaceSchema,
    source: 'public-leaderboard-provider-race-api',
  }),
};

export async function loadOssSponsors(): Promise<OssSponsor[]> {
  const ossOrgs = await db
    .select({
      settings: organizations.settings,
    })
    .from(organizations)
    .where(
      and(
        sql`${organizations.settings}->>'oss_sponsorship_tier' IS NOT NULL`,
        sql`${organizations.settings}->>'oss_github_url' IS NOT NULL`,
        isNull(organizations.deleted_at)
      )
    );

  const sponsors: OssSponsor[] = [];
  for (const org of ossOrgs) {
    const tier = org.settings.oss_sponsorship_tier;
    const githubUrl = org.settings.oss_github_url;
    if (tier != null && githubUrl) {
      sponsors.push({ githubUrl, tier });
    }
  }

  return ossSponsorsSchema.parse(sponsors);
}
