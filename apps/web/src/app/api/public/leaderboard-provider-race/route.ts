import { sql } from 'drizzle-orm';

import { isInfrastructureModel, resolveModelLab } from '@/lib/leaderboard-model-lab';
import { createPublicReport, publicReportOptions } from '@/lib/public-report';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  HISTORICAL_PROVIDER_RACE,
  LIVE_PROVIDER_RACE_START,
  providerRaceSchema,
  type ProviderRace,
} from './leaderboard-provider-race-data';

type WeeklyModelUsageRow = {
  week_start: string;
  model: string | null;
  requested_model: string | null;
  tokens: number;
};

const HOURS_PER_WEEK = 7 * 24;

/**
 * Tokens per UTC week (Monday start) and served and requested model, from
 * LIVE_PROVIDER_RACE_START up to the current week, which is left out until it
 * is over. A week is complete once all its hours are recorded in
 * `usage_hourly_hours`, so a week with a missing hour is left out rather than
 * shown short. The dimension ids are summed first and only the grouped rows
 * are joined to `usage_model`.
 */
const LIVE_START_HOUR = sql`(${LIVE_PROVIDER_RACE_START}::date::timestamp at time zone 'UTC')`;
const CURRENT_WEEK_START_HOUR = sql`(date_trunc('week', now() at time zone 'UTC') at time zone 'UTC')`;

const LIVE_WEEKLY_MODEL_USAGE_QUERY = sql`
select
    to_char(weekly.week_start, 'YYYY-MM-DD') as week_start
    , model.usage_model as model
    , requested_model.usage_model as requested_model
    , weekly.tokens::float8 as tokens
from (
  select
      date_trunc('week', hourly.hour at time zone 'UTC') as week_start
      , hourly.model_id
      , hourly.requested_model_id
      , sum(hourly.input_tokens + hourly.output_tokens) as tokens
  from usage_hourly as hourly
  where
      hourly.hour >= ${LIVE_START_HOUR}
      and hourly.hour < ${CURRENT_WEEK_START_HOUR}
      and date_trunc('week', hourly.hour at time zone 'UTC') in (
          select date_trunc('week', hours.hour at time zone 'UTC')
          from usage_hourly_hours as hours
          where
              hours.hour >= ${LIVE_START_HOUR}
              and hours.hour < ${CURRENT_WEEK_START_HOUR}
          group by 1
          having count(*) = ${HOURS_PER_WEEK}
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

export const GET = createPublicReport({
  errorMessage: 'Failed to fetch leaderboard provider race',
  load: async () => {
    const { rows } = await readDb.execute<WeeklyModelUsageRow>(LIVE_WEEKLY_MODEL_USAGE_QUERY);
    return [...HISTORICAL_PROVIDER_RACE, ...aggregateProviderRace(rows)];
  },
  schema: providerRaceSchema,
  source: 'public-leaderboard-provider-race-api',
});

export const OPTIONS = publicReportOptions;
