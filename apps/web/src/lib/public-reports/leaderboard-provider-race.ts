import { sql } from 'drizzle-orm';

import { isInfrastructureModel, resolveModelLab } from '@/lib/leaderboard-model-lab';
import { createPublicReportLoader, type PublicReport } from '@/lib/public-report';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  PROVIDER_RACE_START,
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
};

type CachedWeek = {
  rows: WeeklyModelUsageRow[];
  builtAt: string;
};

type CachedAggregate = {
  fingerprint: string;
  result: ProviderRace;
};

type WeekWatermark = {
  weekStart: string;
  builtAt: string;
};

type WeekRange = { start: string; end: string };

const DAYS_PER_WEEK = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export const MAX_CACHED_WEEKS = 260;
// Retained for callers that referenced the old expiry constant; completed weeks
// are now keyed solely by their build watermark.
export const WEEK_CACHE_TTL_MS = DAY_MS;

const weekCache = new Map<string, CachedWeek>();
let cachedAggregate: CachedAggregate | null = null;

/** Drops all memoized weekly aggregates, forcing the next refresh to rescan them. */
export function invalidateLeaderboardProviderRaceCache(): void {
  weekCache.clear();
  cachedAggregate = null;
}

/**
 * Tokens per UTC week (Monday start) and served and requested model, from
 * PROVIDER_RACE_START up to the current week, which is left out until it is
 * over. A week is complete once all its days are recorded in
 * `leaderboard_usage_daily_days`, so a week with a missing day, such as one the
 * daily rollup has not built yet, is left out rather than shown short.
 * The dimension ids are summed first and only the grouped rows are joined to
 * `usage_model`.
 */
const START_DAY = sql`${PROVIDER_RACE_START}::date`;
const CURRENT_WEEK_START_DAY = sql`date_trunc('week', now() at time zone 'UTC')::date`;

const WEEK_METADATA_QUERY = sql`
select
    to_char(date_trunc('week', days.day)::date, 'YYYY-MM-DD') as week_start
    , max(days.daily_built_at)::text as max_built_at
from leaderboard_usage_daily_days as days
where
    days.day >= ${START_DAY}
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
  from leaderboard_usage_daily as daily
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

function cacheWeek(week: WeekWatermark, rows: WeeklyModelUsageRow[]): void {
  weekCache.delete(week.weekStart);
  weekCache.set(week.weekStart, {
    rows,
    builtAt: week.builtAt,
  });
  while (weekCache.size > MAX_CACHED_WEEKS) {
    const oldest = weekCache.keys().next().value;
    if (oldest === undefined) break;
    weekCache.delete(oldest);
  }
}

function isCacheHit(entry: CachedWeek | undefined, week: WeekWatermark): entry is CachedWeek {
  return entry !== undefined && entry.builtAt === week.builtAt;
}

function metadataFingerprint(metadata: WeekWatermark[]): string {
  return metadata.map(week => `${week.weekStart}\0${week.builtAt}`).join('\n');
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

  return [...usageByKey.values()].sort(
    (left, right) =>
      left.weekStart.localeCompare(right.weekStart) ||
      right.tokens - left.tokens ||
      left.provider.localeCompare(right.provider) ||
      Number(left.isOpenWeights) - Number(right.isOpenWeights)
  );
}

/**
 * Loads the complete weeks, scanning `leaderboard_usage_daily` only for those
 * that are not already cached from the same build of their days.
 */
export async function loadProviderRace(): Promise<ProviderRace> {
  const metadataResult = await readDb.execute<WeekMetadataRow>(WEEK_METADATA_QUERY);
  const metadata: WeekWatermark[] = metadataResult.rows.map(row => ({
    weekStart: row.week_start,
    builtAt: row.max_built_at,
  }));

  const completeWeeks = new Set(metadata.map(week => week.weekStart));
  for (const weekStart of [...weekCache.keys()]) {
    if (!completeWeeks.has(weekStart)) weekCache.delete(weekStart);
  }

  const fingerprint = metadataFingerprint(metadata);
  const allWeeksCached = metadata.every(week => isCacheHit(weekCache.get(week.weekStart), week));
  if (allWeeksCached && cachedAggregate?.fingerprint === fingerprint) {
    return cachedAggregate.result;
  }

  const missingWeeks: WeekWatermark[] = [];
  const rows: WeeklyModelUsageRow[] = [];

  for (const week of metadata) {
    const entry = weekCache.get(week.weekStart);
    if (isCacheHit(entry, week)) {
      rows.push(...entry.rows);
    } else {
      missingWeeks.push(week);
    }
  }

  if (missingWeeks.length > 0) {
    const ranges = coalesceWeekRanges(missingWeeks.map(week => week.weekStart));
    const scanResult = await readDb.execute<WeeklyModelUsageRow>(
      buildWeeklyModelUsageQuery(ranges)
    );
    const scannedRows = scanResult.rows;
    const rowsByWeek = new Map<string, WeeklyModelUsageRow[]>();
    for (const row of scannedRows) {
      const existing = rowsByWeek.get(row.week_start);
      if (existing) existing.push(row);
      else rowsByWeek.set(row.week_start, [row]);
    }
    for (const week of missingWeeks) {
      const weekRows = rowsByWeek.get(week.weekStart) ?? [];
      cacheWeek(week, weekRows);
      rows.push(...weekRows);
    }
  }

  const result = aggregateProviderRace(rows);
  if (metadata.every(week => isCacheHit(weekCache.get(week.weekStart), week))) {
    cachedAggregate = { fingerprint, result };
  } else {
    cachedAggregate = null;
  }
  return result;
}

export const leaderboardProviderRaceReport: PublicReport<ProviderRace> = {
  errorMessage: 'Failed to fetch leaderboard provider race',
  loader: createPublicReportLoader({
    load: loadProviderRace,
    schema: providerRaceSchema,
    source: 'public-leaderboard-provider-race-api',
  }),
};
