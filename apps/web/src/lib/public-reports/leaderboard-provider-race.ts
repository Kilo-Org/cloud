import { sql } from 'drizzle-orm';
import { z } from 'zod';

import { isInfrastructureModel, resolveModelLab } from '@/lib/leaderboard-model-lab';
import { createPublicReportLoader, type PublicReport } from '@/lib/public-report';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY } from '@kilocode/web-shared/lib/redis-keys';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  LIVE_PROVIDER_RACE_START,
  providerRaceSchema,
  type ProviderRace,
} from '@/lib/public-reports/provider-race-schema';

type WeeklyModelUsageRow = {
  week_start: string;
  model: string | null;
  requested_model: string | null;
  tokens: number;
};

type WeekMetadataRow = {
  week_start: string;
  max_built_at: string;
  max_hours_built_at: string;
  total_rows: number;
};

export const cachedWeekCacheSchema = z.array(
  z.object({
    weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    builtAt: z.string(),
    hoursBuiltAt: z.string(),
    totalRows: z.number(),
    expiresAt: z.number(),
    rows: providerRaceSchema,
  })
);

type CachedWeek = z.infer<typeof cachedWeekCacheSchema>[number];

type WeekWatermark = {
  weekStart: string;
  builtAt: string;
  hoursBuiltAt: string;
  totalRows: number;
};

type WeekRange = { start: string; end: string };

const DAYS_PER_WEEK = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export const MAX_CACHED_WEEKS = 260;
export const WEEK_CACHE_TTL_MS = DAY_MS;

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

function warnSharedWeekCacheFailure(action: 'read' | 'write' | 'delete', error: unknown): void {
  warnExceptInTest(
    JSON.stringify({
      type: 'leaderboard_provider_race_cache_unavailable',
      action,
      error: errorName(error),
    })
  );
}

async function deleteSharedWeekCache(redis?: RedisClient): Promise<void> {
  try {
    const client = redis ?? (await getRedisClient());
    await client.del(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY);
  } catch (error) {
    warnSharedWeekCacheFailure('delete', error);
  }
}

/** Drops all cached weekly aggregates, forcing the next refresh to rescan them. */
export async function invalidateLeaderboardProviderRaceCache(): Promise<void> {
  await deleteSharedWeekCache();
}

async function readSharedWeekCache(): Promise<CachedWeek[] | null> {
  let redis: RedisClient;
  let raw: unknown;
  try {
    redis = await getRedisClient();
    raw = await redis.get<unknown>(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY);
  } catch (error) {
    warnSharedWeekCacheFailure('read', error);
    return null;
  }

  if (raw === null || raw === undefined) return null;

  let payload: unknown = raw;
  if (typeof raw === 'string') {
    try {
      payload = JSON.parse(raw);
    } catch {
      // Malformed JSON is a cache miss and is removed below.
      await deleteSharedWeekCache(redis);
      return null;
    }
  }

  const parsed = cachedWeekCacheSchema.safeParse(payload);
  if (parsed.success) return parsed.data;

  await deleteSharedWeekCache(redis);
  return null;
}

function boundedCachedWeeks(weeks: CachedWeek[], now: number): CachedWeek[] {
  const byWeek = new Map<string, CachedWeek>();
  for (const week of weeks) {
    if (week.expiresAt > now) byWeek.set(week.weekStart, week);
  }
  return [...byWeek.values()]
    .sort((left, right) => left.weekStart.localeCompare(right.weekStart))
    .slice(-MAX_CACHED_WEEKS);
}

async function writeSharedWeekCache(weeks: CachedWeek[], now: number): Promise<void> {
  const retained = boundedCachedWeeks(weeks, now);
  let redis: RedisClient;
  try {
    redis = await getRedisClient();
  } catch (error) {
    warnSharedWeekCacheFailure('write', error);
    return;
  }

  if (retained.length === 0) {
    await deleteSharedWeekCache(redis);
    return;
  }

  let latestExpiresAt = 0;
  for (const week of retained) {
    if (week.expiresAt > latestExpiresAt) latestExpiresAt = week.expiresAt;
  }
  const maxTtlSeconds = Math.floor(WEEK_CACHE_TTL_MS / 1000);
  const ttlSeconds = Math.min(
    maxTtlSeconds,
    Math.max(1, Math.ceil((latestExpiresAt - now) / 1000))
  );

  try {
    await redis.set(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY, JSON.stringify(retained), {
      ex: ttlSeconds,
    });
  } catch (error) {
    warnSharedWeekCacheFailure('write', error);
  }
}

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

const LIVE_WEEK_METADATA_QUERY = sql`
select
    to_char(date_trunc('week', days.day)::date, 'YYYY-MM-DD') as week_start
    , max(days.built_at)::text as max_built_at
    , max(days.hours_built_at)::text as max_hours_built_at
    , sum(days.rows)::float8 as total_rows
from usage_daily_days as days
where
    days.day >= ${LIVE_START_DAY}
    and days.day < ${CURRENT_WEEK_START_DAY}
group by 1
having count(*) = ${DAYS_PER_WEEK}
order by 1
`;

function buildWeeklyModelUsageQuery(ranges: WeekRange[]) {
  const dayPredicates = ranges.map(
    range => sql`(daily.day >= ${range.start}::date and daily.day < ${range.end}::date)`
  );
  return sql`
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
  where ${sql.join(dayPredicates, sql` or `)}
  group by 1, 2, 3
) as weekly
left join usage_model as model on model.usage_model_id = weekly.model_id
left join usage_model as requested_model on requested_model.usage_model_id = weekly.requested_model_id
where weekly.tokens > 0
`;
}

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Coalesces week starts into contiguous `[start, end)` date ranges. */
function coalesceWeekRanges(weekStarts: string[]): WeekRange[] {
  const sorted = [...weekStarts].sort();
  const ranges: WeekRange[] = [];
  for (const weekStart of sorted) {
    const previous = ranges.at(-1);
    if (previous && previous.end === weekStart) {
      previous.end = addDays(weekStart, DAYS_PER_WEEK);
    } else {
      ranges.push({ start: weekStart, end: addDays(weekStart, DAYS_PER_WEEK) });
    }
  }
  return ranges;
}

function isCacheHit(
  entry: CachedWeek | undefined,
  week: WeekWatermark,
  now: number
): entry is CachedWeek {
  return (
    entry !== undefined &&
    entry.expiresAt > now &&
    entry.builtAt === week.builtAt &&
    entry.hoursBuiltAt === week.hoursBuiltAt &&
    entry.totalRows === week.totalRows
  );
}

function compareProviderRaceRows(left: ProviderRace[number], right: ProviderRace[number]): number {
  return (
    left.weekStart.localeCompare(right.weekStart) ||
    right.tokens - left.tokens ||
    left.provider.localeCompare(right.provider) ||
    Number(left.isOpenWeights) - Number(right.isOpenWeights)
  );
}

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

  return [...usageByKey.values()].sort(compareProviderRaceRows);
}

/**
 * Loads finalized live weekly aggregates, scanning `usage_daily` only for
 * complete weeks that are not already cached with a matching
 * `usage_daily_days` build watermark.
 */
export async function loadLiveProviderRace(): Promise<ProviderRace> {
  const metadataResult = await readDb.execute<WeekMetadataRow>(LIVE_WEEK_METADATA_QUERY);
  const metadata: WeekWatermark[] = metadataResult.rows.map(row => ({
    weekStart: row.week_start,
    builtAt: row.max_built_at,
    hoursBuiltAt: row.max_hours_built_at,
    totalRows: row.total_rows,
  }));

  const now = Date.now();
  const sharedWeeks = (await readSharedWeekCache()) ?? [];
  const cachedByWeek = new Map<string, CachedWeek>();
  for (const entry of sharedWeeks) {
    cachedByWeek.set(entry.weekStart, entry);
  }

  let dirty = sharedWeeks.length !== cachedByWeek.size || cachedByWeek.size > MAX_CACHED_WEEKS;
  const completeWeeks = new Set(metadata.map(week => week.weekStart));
  for (const weekStart of [...cachedByWeek.keys()]) {
    if (!completeWeeks.has(weekStart)) {
      cachedByWeek.delete(weekStart);
      dirty = true;
    }
  }

  const missingWeeks: WeekWatermark[] = [];
  const providerRows: ProviderRace = [];

  for (const week of metadata) {
    const entry = cachedByWeek.get(week.weekStart);
    if (isCacheHit(entry, week, now)) {
      providerRows.push(...entry.rows);
    } else {
      missingWeeks.push(week);
    }
  }

  if (missingWeeks.length > 0) {
    const ranges = coalesceWeekRanges(missingWeeks.map(week => week.weekStart));
    const scanResult = await readDb.execute<WeeklyModelUsageRow>(
      buildWeeklyModelUsageQuery(ranges)
    );
    const rowsByWeek = new Map<string, WeeklyModelUsageRow[]>();
    for (const row of scanResult.rows) {
      const existing = rowsByWeek.get(row.week_start);
      if (existing) existing.push(row);
      else rowsByWeek.set(row.week_start, [row]);
    }
    for (const week of missingWeeks) {
      const weekRows = rowsByWeek.get(week.weekStart) ?? [];
      const weeklyRows = aggregateProviderRace(weekRows);
      cachedByWeek.set(week.weekStart, {
        weekStart: week.weekStart,
        builtAt: week.builtAt,
        hoursBuiltAt: week.hoursBuiltAt,
        totalRows: week.totalRows,
        expiresAt: now + WEEK_CACHE_TTL_MS,
        rows: weeklyRows,
      });
      providerRows.push(...weeklyRows);
    }
    dirty = true;
  }

  if (dirty) {
    await writeSharedWeekCache([...cachedByWeek.values()], now);
  }

  return providerRows.sort(compareProviderRaceRows);
}

export const leaderboardProviderRaceReport: PublicReport<ProviderRace> = {
  errorMessage: 'Failed to fetch leaderboard provider race',
  loader: createPublicReportLoader({
    load: async () => {
      const [{ HISTORICAL_PROVIDER_RACE }, liveRows] = await Promise.all([
        import('@/app/api/public/leaderboard-provider-race/leaderboard-provider-race-data'),
        loadLiveProviderRace(),
      ]);
      return [...HISTORICAL_PROVIDER_RACE, ...liveRows];
    },
    schema: providerRaceSchema,
    source: 'public-leaderboard-provider-race-api',
  }),
};
