import { sql } from 'drizzle-orm';

import { isInfrastructureModel, resolveModelLab } from '@/lib/leaderboard-model-lab';
import { createPublicReportLoader, type PublicReport } from '@/lib/public-report';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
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

const DAYS_PER_WEEK = 7;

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

export const leaderboardProviderRaceReport: PublicReport<ProviderRace> = {
  errorMessage: 'Failed to fetch leaderboard provider race',
  loader: createPublicReportLoader({
    load: async () => {
      const [{ HISTORICAL_PROVIDER_RACE }, { rows }] = await Promise.all([
        import('@/app/api/public/leaderboard-provider-race/leaderboard-provider-race-data'),
        readDb.execute<WeeklyModelUsageRow>(LIVE_WEEKLY_MODEL_USAGE_QUERY),
      ]);
      return [...HISTORICAL_PROVIDER_RACE, ...aggregateProviderRace(rows)];
    },
    schema: providerRaceSchema,
    source: 'public-leaderboard-provider-race-api',
  }),
};
