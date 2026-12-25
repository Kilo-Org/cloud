import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { z } from 'zod';

import {
  LEADERBOARD_MODEL_SQL,
  LEADERBOARD_PUBLIC_MODEL_SQL,
  LEADERBOARD_SERVED_MODEL_SQL,
} from '@/lib/leaderboard-model';
import { createCachedFetch, type CachedFetchGetter } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import {
  LEADERBOARD_WINDOW_USAGE_REDIS_KEY,
  LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY,
} from '@kilocode/web-shared/lib/redis-keys';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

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

type CombinedWindowUsageRow =
  | {
      report: 'model_provider';
      model: string | null;
      provider: string | null;
      served_model: string | null;
      sum_cost: number;
      sum_tokens: number;
      sum_input_tokens: number;
      sum_cache_hit_tokens: number;
      sum_request_count: number;
      sum_error_count: number;
    }
  | {
      report: 'model_usage';
      usage_date: string;
      model: string | null;
      mode: LeaderboardModelUsageMode;
      sum_tokens: number;
      served_model: string | null;
    };

export const LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS = 5 * 60_000;
const LEADERBOARD_WINDOW_USAGE_CACHE_TTL_SECONDS = LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS / 1000;
// `createCachedFetch` keeps one entry, matching the single window key.
export const LEADERBOARD_WINDOW_USAGE_CACHE_MAX_ENTRIES = 1;
// The projected window aggregate stays well below this; larger payloads are not cached in Redis.
export const LEADERBOARD_WINDOW_USAGE_CACHE_MAX_BYTES = 1024 * 1024;

const modelProviderUsageRowSchema = z.object({
  model: z.string().nullable(),
  provider: z.string().nullable(),
  sum_cost: z.number(),
  sum_tokens: z.number(),
  sum_input_tokens: z.number(),
  sum_cache_hit_tokens: z.number(),
  sum_request_count: z.number(),
  sum_error_count: z.number(),
  served_model: z.string().nullable(),
});

const modelUsageRowSchema = z.object({
  usage_date: z.string(),
  model: z.string().nullable(),
  mode: z.enum(LEADERBOARD_MODEL_USAGE_MODES).nullable(),
  sum_tokens: z.number(),
  served_model: z.string().nullable(),
});

const cachedWindowUsageSchema = z.object({
  expiresAt: z.number(),
  watermark: z.string().nullable(),
  modelProviderRows: z.array(modelProviderUsageRowSchema),
  modelUsageRows: z.array(modelUsageRowSchema),
});

type SharedWatermark = { ok: true; token: string | null } | { ok: false };

export type LeaderboardWindowUsageSnapshot = {
  usage: LeaderboardWindowUsage;
  expiresAt: number;
};

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

function warnSharedWindowUsageCacheFailure(
  action: 'read' | 'write' | 'delete',
  error: unknown
): void {
  warnExceptInTest(
    JSON.stringify({
      type: 'leaderboard_window_usage_cache_unavailable',
      action,
      error: errorName(error),
    })
  );
}

async function deleteSharedWindowUsageCache(redis?: RedisClient): Promise<void> {
  try {
    const client = redis ?? (await getRedisClient());
    await client.del(LEADERBOARD_WINDOW_USAGE_REDIS_KEY);
  } catch (error) {
    warnSharedWindowUsageCacheFailure('delete', error);
  }
}

async function readSharedWatermark(redis: RedisClient): Promise<SharedWatermark> {
  try {
    const raw = await redis.get<unknown>(LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY);
    if (raw === null || raw === undefined) return { ok: true, token: null };
    if (typeof raw !== 'string') return { ok: false };
    return { ok: true, token: raw };
  } catch (error) {
    warnSharedWindowUsageCacheFailure('read', error);
    return { ok: false };
  }
}

async function captureSharedWatermark(): Promise<SharedWatermark> {
  let redis: RedisClient;
  try {
    redis = await getRedisClient();
  } catch (error) {
    warnSharedWindowUsageCacheFailure('read', error);
    return { ok: false };
  }
  return readSharedWatermark(redis);
}

async function rotateSharedWatermarkAndDelete(redis?: RedisClient): Promise<void> {
  let client: RedisClient;
  try {
    client = redis ?? (await getRedisClient());
  } catch (error) {
    warnSharedWindowUsageCacheFailure('delete', error);
    return;
  }

  try {
    await client.set(LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY, randomUUID());
  } catch (error) {
    warnSharedWindowUsageCacheFailure('write', error);
    // Without a rotated watermark, a scan that started before this
    // invalidation can still pass its fence check, so leave the shared entry
    // to its original bounded TTL instead of reopening the fence with a delete.
    return;
  }
  // Delete after rotating the watermark: a scan that started before this
  // invalidation sees the new watermark and cannot repopulate stale rows.
  await deleteSharedWindowUsageCache(client);
}

async function readSharedWindowUsageCache(
  now: number
): Promise<LeaderboardWindowUsageSnapshot | null> {
  let redis: RedisClient;
  let raw: unknown;
  try {
    redis = await getRedisClient();
    raw = await redis.get<unknown>(LEADERBOARD_WINDOW_USAGE_REDIS_KEY);
  } catch (error) {
    warnSharedWindowUsageCacheFailure('read', error);
    return null;
  }

  if (raw === null || raw === undefined) return null;

  let payload: unknown = raw;
  if (typeof raw === 'string') {
    try {
      payload = JSON.parse(raw);
    } catch {
      await deleteSharedWindowUsageCache(redis);
      return null;
    }
  }

  const parsed = cachedWindowUsageSchema.safeParse(payload);
  if (
    !parsed.success ||
    parsed.data.expiresAt <= now ||
    (parsed.data.modelProviderRows.length === 0 && parsed.data.modelUsageRows.length === 0)
  ) {
    await deleteSharedWindowUsageCache(redis);
    return null;
  }

  const watermark = await readSharedWatermark(redis);
  if (!watermark.ok) return null;
  if (watermark.token !== parsed.data.watermark) {
    // Ignore the entry without deleting it: another scan may have written a
    // fresh entry under the new watermark after this read captured the old one.
    return null;
  }

  return {
    usage: {
      modelProviderRows: parsed.data.modelProviderRows,
      modelUsageRows: parsed.data.modelUsageRows,
    },
    expiresAt: Math.min(parsed.data.expiresAt, now + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS),
  };
}

async function writeSharedWindowUsageCache(
  usage: LeaderboardWindowUsage,
  expiresAt: number,
  watermark: string | null
): Promise<void> {
  const serialized = JSON.stringify({
    expiresAt,
    watermark,
    modelProviderRows: usage.modelProviderRows,
    modelUsageRows: usage.modelUsageRows,
  });

  let redis: RedisClient;
  try {
    redis = await getRedisClient();
  } catch (error) {
    warnSharedWindowUsageCacheFailure('write', error);
    return;
  }

  const before = await readSharedWatermark(redis);
  if (!before.ok || before.token !== watermark) return;

  if (Buffer.byteLength(serialized, 'utf8') > LEADERBOARD_WINDOW_USAGE_CACHE_MAX_BYTES) {
    await deleteSharedWindowUsageCache(redis);
    return;
  }

  try {
    await redis.set(LEADERBOARD_WINDOW_USAGE_REDIS_KEY, serialized, {
      ex: LEADERBOARD_WINDOW_USAGE_CACHE_TTL_SECONDS,
    });
  } catch (error) {
    warnSharedWindowUsageCacheFailure('write', error);
  }
}

async function fetchLeaderboardWindowUsage(): Promise<LeaderboardWindowUsageSnapshot | null> {
  const shared = await readSharedWindowUsageCache(Date.now());
  if (shared !== null) return shared;

  const watermark = await captureSharedWatermark();
  const { rows } = await readDb.execute<CombinedWindowUsageRow>(LEADERBOARD_WINDOW_USAGE_QUERY);
  const modelProviderRows: LeaderboardModelProviderUsageRow[] = [];
  const modelUsageRows: LeaderboardModelUsageRow[] = [];

  for (const row of rows) {
    if (row.report === 'model_provider') {
      modelProviderRows.push({
        model: row.model,
        provider: row.provider,
        sum_cost: row.sum_cost,
        sum_tokens: row.sum_tokens,
        sum_input_tokens: row.sum_input_tokens,
        sum_cache_hit_tokens: row.sum_cache_hit_tokens,
        sum_request_count: row.sum_request_count,
        sum_error_count: row.sum_error_count,
        served_model: row.served_model,
      });
    } else {
      modelUsageRows.push({
        usage_date: row.usage_date,
        model: row.model,
        mode: row.mode,
        sum_tokens: row.sum_tokens,
        served_model: row.served_model,
      });
    }
  }

  if (modelProviderRows.length === 0 && modelUsageRows.length === 0) {
    throw new Error('usage_daily has no built days in the leaderboard window');
  }

  const usage = { modelProviderRows, modelUsageRows };
  const expiresAt = Date.now() + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS;
  if (watermark.ok) {
    await writeSharedWindowUsageCache(usage, expiresAt, watermark.token);
  }
  return { usage, expiresAt };
}

let lastRefreshError: unknown = null;

function createWindowUsageCache(): CachedFetchGetter<LeaderboardWindowUsageSnapshot | null> {
  return createCachedFetch(
    fetchLeaderboardWindowUsage,
    LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS,
    null,
    {
      name: 'leaderboardWindowUsage',
      ttlMsFor: entry =>
        entry === null
          ? 0
          : Math.min(
              LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS,
              Math.max(0, entry.expiresAt - Date.now())
            ),
      onRefreshFailure: ({ error }) => {
        lastRefreshError = error;
      },
    }
  );
}

let cachedWindowUsage = createWindowUsageCache();

/** Drops the shared window aggregate so the next read rescans `usage_daily`. */
export async function invalidateLeaderboardWindowUsageCache(): Promise<void> {
  await rotateSharedWatermarkAndDelete();
  cachedWindowUsage = createWindowUsageCache();
  lastRefreshError = null;
}

/**
 * The complete UTC days in the leaderboard window plus the deadline of the
 * cached value, so report caches can stop serving it at the same time.
 */
export async function loadLeaderboardWindowUsageEntry(): Promise<LeaderboardWindowUsageSnapshot> {
  const entry = await cachedWindowUsage();
  if (entry === null) {
    throw lastRefreshError ?? new Error('usage_daily has no built days in the leaderboard window');
  }
  return entry;
}

/**
 * The complete UTC days in the leaderboard window, aggregated once for both
 * leaderboard reports. The single-entry cache keeps the window scan shared
 * between those reports for the same five-minute TTL as their public caches,
 * never extending a shared Redis entry past its `expiresAt`.
 */
export async function loadLeaderboardWindowUsage(): Promise<LeaderboardWindowUsage> {
  return (await loadLeaderboardWindowUsageEntry()).usage;
}
