import { sql } from 'drizzle-orm';

import {
  LEADERBOARD_MODEL_SQL,
  LEADERBOARD_PUBLIC_MODEL_SQL,
  LEADERBOARD_SERVED_MODEL_SQL,
} from '@/lib/leaderboard-model';
import { createCachedFetch, type CachedFetchGetter } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';

const WINDOW_START_DAY = sql`((now() at time zone 'UTC')::date - 30)`;
const TODAY = sql`(now() at time zone 'UTC')::date`;

/**
 * Per-day usage of the complete UTC days in the leaderboard window, the 30
 * days before today, summed from `usage_daily` by provider, models, mode and
 * BYOK with `usage_date`. The dimension ids are summed first and only the
 * grouped rows are joined to the lookup tables, so the join runs once per
 * group, not once per daily row. Readers filter these day rows, so a per-row
 * filter such as `output_tokens > 0` drops a whole day of a dimension, never
 * part of one. A day is complete once it is recorded in `usage_daily_days`,
 * which the daily rollup does only once all 24 of its hours are built, so a
 * day that is not built yet is left out rather than shown short.
 */
export const LEADERBOARD_WINDOW_USAGE_SQL = sql`(
  select
      daily.usage_date
      , provider.usage_provider as provider
      , requested_model.usage_model as requested_model
      , model.usage_model as model
      , inference_provider.usage_provider as inference_provider
      , mode.mode as mode
      , daily.is_user_byok
      , daily.input_tokens
      , daily.output_tokens
      , daily.cache_hit_tokens
      , daily.cost_microdollars
      , daily.request_count
      , daily.error_count
  from (
    select
        day_usage.day as usage_date
        , day_usage.provider_id
        , day_usage.requested_model_id
        , day_usage.model_id
        , day_usage.inference_provider_id
        , day_usage.mode_id
        , day_usage.is_user_byok
        , sum(day_usage.input_tokens) as input_tokens
        , sum(day_usage.output_tokens) as output_tokens
        , sum(day_usage.cache_hit_tokens) as cache_hit_tokens
        , sum(day_usage.cost_microdollars) as cost_microdollars
        , sum(day_usage.request_count) as request_count
        , sum(day_usage.error_count) as error_count
    from usage_daily as day_usage
    where
        day_usage.day >= ${WINDOW_START_DAY}
        and day_usage.day < ${TODAY}
        and day_usage.day in (
            select days.day
            from usage_daily_days as days
            where days.day >= ${WINDOW_START_DAY} and days.day < ${TODAY}
        )
    group by 1, 2, 3, 4, 5, 6, 7
  ) as daily
  left join usage_provider as provider on provider.usage_provider_id = daily.provider_id
  left join usage_model as requested_model on requested_model.usage_model_id = daily.requested_model_id
  left join usage_model as model on model.usage_model_id = daily.model_id
  left join usage_provider as inference_provider
      on inference_provider.usage_provider_id = daily.inference_provider_id
  left join mode on mode.mode_id = daily.mode_id
)`;

export type LeaderboardModelProviderUsageRow = {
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

export const LEADERBOARD_MODEL_USAGE_MODES = ['code', 'review', 'plan', 'ask', 'debug'] as const;

export type LeaderboardModelUsageMode = (typeof LEADERBOARD_MODEL_USAGE_MODES)[number] | null;

export type LeaderboardModelUsageRow = {
  usage_date: string;
  model: string | null;
  mode: LeaderboardModelUsageMode;
  sum_tokens: number;
  served_model: string | null;
};

export type LeaderboardWindowUsage = {
  modelProviderRows: LeaderboardModelProviderUsageRow[];
  modelUsageRows: LeaderboardModelUsageRow[];
};

const LEADERBOARD_MODEL_PROVIDER_USAGE_SLICE_SQL = sql`
select
    'model_provider' as "report"
    , ${sql.raw(LEADERBOARD_MODEL_SQL)} as "model"
    , mu.inference_provider as "provider"
    , null::text as "usage_date"
    , null::text as "mode"
    , sum(mu.cost_microdollars)::float8 as "sum_cost"
    , (sum(mu.input_tokens) + sum(mu.output_tokens))::float8 as "sum_tokens"
    , sum(mu.input_tokens)::float8 as "sum_input_tokens"
    , sum(mu.cache_hit_tokens)::float8 as "sum_cache_hit_tokens"
    , sum(mu.request_count)::float8 as "sum_request_count"
    , sum(mu.error_count)::float8 as "sum_error_count"
    , ${LEADERBOARD_SERVED_MODEL_SQL} as "served_model"
from window_usage as mu
where
    ${sql.raw(LEADERBOARD_PUBLIC_MODEL_SQL)}
    and mu.output_tokens > 0
    and mu.is_user_byok = false
    and mu.requested_model not ilike '%mercury-edit%'
group by 1, 2, 3, 4, 5, 12
`;

const LEADERBOARD_MODEL_USAGE_SLICE_SQL = sql`
select
    'model_usage' as "report"
    , ${sql.raw(LEADERBOARD_MODEL_SQL)} as "model"
    , null::text as "provider"
    , to_char(mu.usage_date, 'YYYY-MM-DD') as "usage_date"
    , case
        when mu.mode ilike '%code%' or mu.mode ilike 'build' then 'code'
        when mu.mode ilike '%review%' then 'review'
        when mu.mode ilike '%plan%' or mu.mode ilike 'architect' then 'plan'
        when mu.mode ilike '%ask%' then 'ask'
        when mu.mode ilike '%debug%' then 'debug'
        else null
      end as "mode"
    , null::float8 as "sum_cost"
    , (sum(mu.input_tokens) + sum(mu.output_tokens))::float8 as "sum_tokens"
    , null::float8 as "sum_input_tokens"
    , null::float8 as "sum_cache_hit_tokens"
    , null::float8 as "sum_request_count"
    , null::float8 as "sum_error_count"
    , ${LEADERBOARD_SERVED_MODEL_SQL} as "served_model"
from window_usage as mu
where
    mu.input_tokens > 0
    and ${sql.raw(LEADERBOARD_PUBLIC_MODEL_SQL)}
group by 1, 2, 3, 4, 5, 12
`;

const LEADERBOARD_WINDOW_USAGE_QUERY = sql`
with window_usage as materialized ${LEADERBOARD_WINDOW_USAGE_SQL}
${LEADERBOARD_MODEL_PROVIDER_USAGE_SLICE_SQL}
union all
${LEADERBOARD_MODEL_USAGE_SLICE_SQL}
`;

type CombinedWindowUsageRow = {
  report: 'model_provider' | 'model_usage';
  model: string | null;
  provider: string | null;
  usage_date: string | null;
  mode: LeaderboardModelUsageMode;
  sum_cost: number | null;
  sum_tokens: number | null;
  sum_input_tokens: number | null;
  sum_cache_hit_tokens: number | null;
  sum_request_count: number | null;
  sum_error_count: number | null;
  served_model: string | null;
};

export const LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS = 5 * 60_000;
// `createCachedFetch` keeps one entry, matching the single window key.
export const LEADERBOARD_WINDOW_USAGE_CACHE_MAX_ENTRIES = 1;

async function fetchLeaderboardWindowUsage(): Promise<LeaderboardWindowUsage | null> {
  const { rows } = await readDb.execute<CombinedWindowUsageRow>(LEADERBOARD_WINDOW_USAGE_QUERY);
  const modelProviderRows: LeaderboardModelProviderUsageRow[] = [];
  const modelUsageRows: LeaderboardModelUsageRow[] = [];

  for (const row of rows) {
    if (row.report === 'model_provider') {
      modelProviderRows.push(row as unknown as LeaderboardModelProviderUsageRow);
    } else {
      modelUsageRows.push(row as unknown as LeaderboardModelUsageRow);
    }
  }

  if (modelProviderRows.length === 0 && modelUsageRows.length === 0) {
    throw new Error('usage_daily has no built days in the leaderboard window');
  }

  return { modelProviderRows, modelUsageRows };
}

let lastRefreshError: unknown = null;

function createWindowUsageCache(): CachedFetchGetter<LeaderboardWindowUsage | null> {
  return createCachedFetch(
    fetchLeaderboardWindowUsage,
    LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS,
    null,
    {
      name: 'leaderboardWindowUsage',
      onRefreshFailure: ({ error }) => {
        lastRefreshError = error;
      },
    }
  );
}

let cachedWindowUsage = createWindowUsageCache();

/** Drops the shared window aggregate so the next read rescans `usage_daily`. */
export function invalidateLeaderboardWindowUsageCache(): void {
  cachedWindowUsage = createWindowUsageCache();
  lastRefreshError = null;
}

/**
 * The complete UTC days in the leaderboard window, aggregated once for both
 * leaderboard reports. The single-entry cache keeps the window scan shared
 * between those reports for the same five-minute TTL as their public caches.
 */
export async function loadLeaderboardWindowUsage(): Promise<LeaderboardWindowUsage> {
  const usage = await cachedWindowUsage();
  if (usage === null) {
    throw lastRefreshError ?? new Error('usage_daily has no built days in the leaderboard window');
  }
  return usage;
}
