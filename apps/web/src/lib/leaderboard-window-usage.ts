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
 * The complete UTC days in the leaderboard window, the 30 days before today,
 * from `leaderboard_usage_daily`, which has one row per day, provider, models,
 * mode and BYOK. Readers filter these day rows, so a per-row filter such as
 * `output_tokens > 0` drops a whole day of a dimension, never part of one. The
 * daily rollup writes a day only once all 24 of its hours are built, so a day
 * that is not built yet is left out rather than shown short.
 */
const WINDOW_USAGE_SQL = sql`
  select *
  from leaderboard_usage_daily
  where day >= ${WINDOW_START_DAY} and day < ${TODAY}
`;

// Classifies each mode of the window once, not once per usage row.
const MODE_GROUP_SQL = sql`
  select
      mode_id
      , case
          when mode ilike '%code%' or mode ilike 'build' then 'code'
          when mode ilike '%review%' then 'review'
          when mode ilike '%plan%' or mode ilike 'architect' then 'plan'
          when mode ilike '%ask%' then 'ask'
          when mode ilike '%debug%' then 'debug'
          else null
        end as mode
  from mode
  where mode_id in (select mode_id from window_usage)
`;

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

// Both slices sum by dimension id first, so names are joined and matched once per group.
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
from (
  select
      provider.usage_provider as provider
      , requested_model.usage_model as requested_model
      , model.usage_model as model
      , inference_provider.usage_provider as inference_provider
      , grouped.*
  from (
    select
        provider_id
        , requested_model_id
        , model_id
        , inference_provider_id
        , sum(input_tokens) as input_tokens
        , sum(output_tokens) as output_tokens
        , sum(cache_hit_tokens) as cache_hit_tokens
        , sum(cost_microdollars) as cost_microdollars
        , sum(request_count) as request_count
        , sum(error_count) as error_count
    from window_usage
    where output_tokens > 0 and is_user_byok = false
    group by 1, 2, 3, 4
  ) as grouped
  left join usage_provider as provider on provider.usage_provider_id = grouped.provider_id
  left join usage_model as requested_model on requested_model.usage_model_id = grouped.requested_model_id
  left join usage_model as model on model.usage_model_id = grouped.model_id
  left join usage_provider as inference_provider
      on inference_provider.usage_provider_id = grouped.inference_provider_id
) as mu
where ${sql.raw(LEADERBOARD_PUBLIC_MODEL_SQL)}
group by 1, 2, 3, 4, 5, 12
`;

const LEADERBOARD_MODEL_USAGE_SLICE_SQL = sql`
select
    'model_usage' as "report"
    , ${sql.raw(LEADERBOARD_MODEL_SQL)} as "model"
    , null::text as "provider"
    , to_char(mu.day, 'YYYY-MM-DD') as "usage_date"
    , mu.mode as "mode"
    , null::float8 as "sum_cost"
    , sum(mu.tokens)::float8 as "sum_tokens"
    , null::float8 as "sum_input_tokens"
    , null::float8 as "sum_cache_hit_tokens"
    , null::float8 as "sum_request_count"
    , null::float8 as "sum_error_count"
    , ${LEADERBOARD_SERVED_MODEL_SQL} as "served_model"
from (
  select
      provider.usage_provider as provider
      , requested_model.usage_model as requested_model
      , model.usage_model as model
      , grouped.*
  from (
    select
        usage.day
        , usage.provider_id
        , usage.requested_model_id
        , usage.model_id
        , mode_group.mode
        , sum(usage.input_tokens + usage.output_tokens) as tokens
    from window_usage as usage
    left join mode_group on mode_group.mode_id = usage.mode_id
    where usage.input_tokens > 0
    group by 1, 2, 3, 4, 5
  ) as grouped
  left join usage_provider as provider on provider.usage_provider_id = grouped.provider_id
  left join usage_model as requested_model on requested_model.usage_model_id = grouped.requested_model_id
  left join usage_model as model on model.usage_model_id = grouped.model_id
) as mu
where ${sql.raw(LEADERBOARD_PUBLIC_MODEL_SQL)}
group by 1, 2, 3, 4, 5, 12
`;

const LEADERBOARD_WINDOW_USAGE_QUERY = sql`
with window_usage as materialized (${WINDOW_USAGE_SQL})
, mode_group as materialized (${MODE_GROUP_SQL})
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
    throw new Error('leaderboard_usage_daily has no usage in the leaderboard window');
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

/** Drops the shared window aggregate so the next read rescans `leaderboard_usage_daily`. */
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
    throw (
      lastRefreshError ??
      new Error('leaderboard_usage_daily has no usage in the leaderboard window')
    );
  }
  return usage;
}
