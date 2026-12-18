import { sql } from 'drizzle-orm';

import { auto_routing_usage_hourly, usage_hourly } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';

type LookupTable = {
  table: 'feature' | 'mode' | 'auto_model' | 'usage_model' | 'usage_provider' | 'usage_project';
  idColumn: string;
  valueColumn: string;
};

const LOOKUPS = {
  feature: { table: 'feature', idColumn: 'feature_id', valueColumn: 'feature' },
  mode: { table: 'mode', idColumn: 'mode_id', valueColumn: 'mode' },
  autoModel: { table: 'auto_model', idColumn: 'auto_model_id', valueColumn: 'auto_model' },
  model: { table: 'usage_model', idColumn: 'usage_model_id', valueColumn: 'usage_model' },
  provider: {
    table: 'usage_provider',
    idColumn: 'usage_provider_id',
    valueColumn: 'usage_provider',
  },
  project: { table: 'usage_project', idColumn: 'usage_project_id', valueColumn: 'usage_project' },
} as const satisfies Record<string, LookupTable>;

/** The id of `value` in a `usage_hourly` dimension table, inserting it when missing. */
export async function lookupId(kind: keyof typeof LOOKUPS, value: string | null | undefined) {
  if (value === null || value === undefined) return null;
  const { table, idColumn, valueColumn } = LOOKUPS[kind];
  const result = await db.execute<{ id: number }>(sql`
    INSERT INTO ${sql.identifier(table)} (${sql.identifier(valueColumn)})
    VALUES (${value})
    ON CONFLICT (${sql.identifier(valueColumn)})
    DO UPDATE SET ${sql.identifier(valueColumn)} = EXCLUDED.${sql.identifier(valueColumn)}
    RETURNING ${sql.identifier(idColumn)} AS id
  `);
  return result.rows[0].id;
}

/**
 * One `usage_hourly` row. Dimension fields take the stored lookup value, or
 * null for usage without one. Unset measures default to a single request.
 */
export type UsageHourlyFixture = {
  hour: string;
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

export type RoutingUsageHourlyFixture = UsageHourlyFixture & {
  taskType?: number | null;
  subtaskType?: number | null;
  autoAnswerCount?: number;
  autoAnswerCost?: number;
};

async function hourlyFixtureValues(
  fixture: UsageHourlyFixture
): Promise<Omit<typeof usage_hourly.$inferInsert, 'is_free' | 'is_user_byok'>> {
  return {
    hour: fixture.hour,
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
  };
}

export async function insertUsageHourly(fixture: UsageHourlyFixture): Promise<void> {
  await db.insert(usage_hourly).values({
    ...(await hourlyFixtureValues(fixture)),
    is_free: fixture.isFree ?? false,
    is_user_byok: fixture.isUserByok ?? false,
    direct_selection_request_count: fixture.directSelectionRequestCount ?? 0,
    direct_selection_error_count: fixture.directSelectionErrorCount ?? 0,
    direct_selection_cost_microdollars: fixture.directSelectionCost ?? 0,
    direct_selection_market_cost_microdollars: fixture.directSelectionMarketCost ?? 0,
  });
}

export async function insertRoutingUsageHourly(fixture: RoutingUsageHourlyFixture): Promise<void> {
  await db.insert(auto_routing_usage_hourly).values({
    ...(await hourlyFixtureValues(fixture)),
    task_type: fixture.taskType,
    subtask_type: fixture.subtaskType,
    auto_answer_count: fixture.autoAnswerCount ?? 0,
    auto_answer_cost_microdollars: fixture.autoAnswerCost ?? 0,
  });
}

/** Records every UTC hour in `[from, to)` as built in `usage_hourly_hours`, skipping recorded ones. */
export async function recordUsageHours(from: string, to: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO usage_hourly_hours (hour, rows)
    SELECT hour, 0
    FROM generate_series(${from}::timestamptz, ${to}::timestamptz - interval '1 hour', interval '1 hour') AS hour
    ON CONFLICT (hour) DO NOTHING
  `);
}
