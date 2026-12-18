import { sql } from 'drizzle-orm';

import { usage_daily } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { lookupId } from '@/tests/helpers/usage-hourly.helper';

/**
 * One `usage_daily` row. Dimension fields take the stored lookup value, or
 * null for usage without one. Unset measures default to a single request.
 */
export type UsageDailyFixture = {
  /** UTC day as `YYYY-MM-DD`. */
  day: string;
  userNumericId?: number | null;
  organizationNumericId?: number | null;
  feature?: string | null;
  model?: string | null;
  requestedModel?: string | null;
  provider?: string | null;
  inferenceProvider?: string | null;
  mode?: string | null;
  autoModel?: string | null;
  project?: string | null;
  isFree?: boolean;
  isUserByok?: boolean;
  requestCount?: number;
  errorCount?: number;
  cancelledCount?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheWriteTokens?: number;
  cacheHitTokens?: number;
  cost?: number;
  marketCost?: number;
  latencyMsSum?: number;
  latencyCount?: number;
  generationTimeMsSum?: number;
  generationTimeCount?: number;
  directSelectionRequestCount?: number;
  directSelectionErrorCount?: number;
  directSelectionCost?: number;
  directSelectionMarketCost?: number;
};

export async function insertUsageDaily(fixture: UsageDailyFixture): Promise<void> {
  await db.insert(usage_daily).values({
    day: fixture.day,
    user_numeric_id: fixture.userNumericId ?? null,
    organization_numeric_id: fixture.organizationNumericId ?? null,
    feature_id: await lookupId('feature', fixture.feature),
    model_id: await lookupId('model', fixture.model),
    requested_model_id: await lookupId('model', fixture.requestedModel),
    provider_id: await lookupId('provider', fixture.provider),
    inference_provider_id: await lookupId('provider', fixture.inferenceProvider),
    mode_id: await lookupId('mode', fixture.mode),
    auto_model_id: await lookupId('autoModel', fixture.autoModel),
    project_id: await lookupId('project', fixture.project),
    is_free: fixture.isFree ?? false,
    is_user_byok: fixture.isUserByok ?? false,
    request_count: fixture.requestCount ?? 1,
    error_count: fixture.errorCount ?? 0,
    cancelled_count: fixture.cancelledCount ?? 0,
    input_tokens: fixture.inputTokens ?? 0,
    output_tokens: fixture.outputTokens ?? 0,
    cache_write_tokens: fixture.cacheWriteTokens ?? 0,
    cache_hit_tokens: fixture.cacheHitTokens ?? 0,
    cost_microdollars: fixture.cost ?? 0,
    market_cost_microdollars: fixture.marketCost ?? 0,
    latency_ms_sum: fixture.latencyMsSum ?? 0,
    latency_count: fixture.latencyCount ?? 0,
    generation_time_ms_sum: fixture.generationTimeMsSum ?? 0,
    generation_time_count: fixture.generationTimeCount ?? 0,
    direct_selection_request_count: fixture.directSelectionRequestCount ?? 0,
    direct_selection_error_count: fixture.directSelectionErrorCount ?? 0,
    direct_selection_cost_microdollars: fixture.directSelectionCost ?? 0,
    direct_selection_market_cost_microdollars: fixture.directSelectionMarketCost ?? 0,
  });
}

/** Records every UTC day in `[from, to)` as built in `usage_daily_days`, skipping recorded ones. */
export async function recordUsageDays(from: string, to: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO usage_daily_days (day, rows, hours_built_at)
    SELECT day::date, 0, now()
    FROM generate_series(${from}::date::timestamp, ${to}::date::timestamp - interval '1 day', interval '1 day') AS day
    ON CONFLICT (day) DO NOTHING
  `);
}
