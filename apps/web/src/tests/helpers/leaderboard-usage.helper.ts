import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';

type LeaderboardUsageRow = {
  hour_start?: string;
  usage_date?: string;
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

/** A UTC date `daysAgo` days before today, as `YYYY-MM-DD`. */
export function utcDaysAgo(daysAgo: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo))
    .toISOString()
    .slice(0, 10);
}

/** Records the first `count` hours of a UTC day as built. */
export async function recordLeaderboardHours(usageDate: string, count = 24): Promise<void> {
  const start = Date.parse(`${usageDate}T00:00:00.000Z`);
  await recordUsageHours(
    new Date(start).toISOString(),
    new Date(start + count * 3_600_000).toISOString()
  );
}

/**
 * Inserts `usage_hourly` rows, defaulting to noon yesterday with ordinary
 * public usage, and records the first `recordedHours` hours of each day they
 * fall in; all 24 by default, so the day is complete.
 */
export async function insertLeaderboardUsage(
  rows: LeaderboardUsageRow[],
  { recordedHours = 24 }: { recordedHours?: number } = {}
): Promise<void> {
  const days = new Set<string>();
  for (const { usage_date = utcDaysAgo(1), hour_start, ...row } of rows) {
    const hour = hour_start ?? `${usage_date}T12:00:00.000Z`;
    days.add(hour.slice(0, 10));
    await insertUsageHourly({
      hour,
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
  for (const day of days) await recordLeaderboardHours(day, recordedHours);
}
