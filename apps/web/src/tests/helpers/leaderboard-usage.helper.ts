import {
  buildLeaderboardUsage,
  insertUsageDaily,
  recordUsageDays,
} from '@/tests/helpers/usage-daily.helper';

type LeaderboardUsageRow = {
  usage_date?: string;
  user_numeric_id?: number | null;
  provider?: string | null;
  requested_model?: string | null;
  model?: string | null;
  inference_provider?: string | null;
  mode?: string | null;
  is_user_byok?: boolean;
  input_tokens?: number;
  output_tokens?: number;
  cache_hit_tokens?: number;
  cost_microdollars?: number;
  request_count?: number;
  error_count?: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** A UTC date `daysAgo` days before today, as `YYYY-MM-DD`. */
export function utcDaysAgo(daysAgo: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo))
    .toISOString()
    .slice(0, 10);
}

/**
 * Inserts `usage_daily` rows, defaulting to yesterday with ordinary public
 * usage, and builds each day they fall on into `leaderboard_usage_daily`,
 * unless `recorded` is false.
 */
export async function insertLeaderboardUsage(
  rows: LeaderboardUsageRow[],
  { recorded = true }: { recorded?: boolean } = {}
): Promise<void> {
  const days = new Set<string>();
  for (const { usage_date = utcDaysAgo(1), ...row } of rows) {
    days.add(usage_date);
    await insertUsageDaily({
      day: usage_date,
      userNumericId: row.user_numeric_id ?? null,
      provider: row.provider === undefined ? 'openrouter' : row.provider,
      requestedModel: row.requested_model === undefined ? 'acme/model' : row.requested_model,
      model: row.model === undefined ? 'acme/model' : row.model,
      inferenceProvider: row.inference_provider === undefined ? 'acme' : row.inference_provider,
      mode: row.mode === undefined ? 'code' : row.mode,
      isUserByok: row.is_user_byok ?? false,
      inputTokens: row.input_tokens ?? 10_000_000,
      outputTokens: row.output_tokens ?? 2_000_000,
      cacheHitTokens: row.cache_hit_tokens ?? 0,
      cost: row.cost_microdollars ?? 0,
      requestCount: row.request_count ?? 100,
      errorCount: row.error_count ?? 0,
    });
  }
  if (!recorded) return;
  for (const day of days) {
    const nextDay = new Date(Date.parse(`${day}T00:00:00.000Z`) + DAY_MS).toISOString();
    await recordUsageDays(day, nextDay.slice(0, 10));
  }
  await buildLeaderboardUsage();
}
