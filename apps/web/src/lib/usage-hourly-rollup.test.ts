import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';

import {
  auto_model,
  feature,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  mode,
  organizations,
  routing_model,
  routing_table_version,
  routing_variant,
  usage_daily,
  usage_hourly_hours,
  usage_hourly_late_arrivals,
} from '@kilocode/db/schema';
import {
  ROUTING_OUTCOME_CODES,
  SUBTASK_TYPE_CODES,
  TASK_TYPE_CODES,
} from '@kilocode/usage-contracts';
import { cleanupDbForTest, db, type DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { demoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';
import { usageHourlyRequestSource } from '@/lib/usage-analytics/request-source';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { rebuildUsageDailyDay, usageDailyDaysToBuild } from '@/lib/usage-daily-rollup';
import {
  buildUsageHourlyHours,
  eligibleUsageHourlyHours,
  HOUR_BUDGET_MS,
  MIN_HOUR_START_BUDGET_MS,
  rebuildUsageHourlyHour,
  USAGE_HOURLY_START,
} from '@/lib/usage-hourly-rollup';

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  errorExceptInTest: jest.fn(),
  logExceptInTest: jest.fn(),
}));

type UsageInput = {
  created_at: string;
  kilo_user_id?: string;
  organization_id?: string | null;
  provider?: string | null;
  requested_model?: string | null;
  model?: string | null;
  inference_provider?: string | null;
  project_id?: string | null;
  mode?: string | null;
  is_user_byok?: boolean | null;
  is_free?: boolean | null;
  cancelled?: boolean | null;
  latency?: number | null;
  generation_time?: number | null;
  market_cost?: number | null;
  has_error?: boolean;
  withMetadata?: boolean;
  input_tokens?: number;
  output_tokens?: number;
  cache_write_tokens?: number;
  cache_hit_tokens?: number;
  cost?: number;
  routingMetadata?: Partial<
    Pick<
      typeof microdollar_usage_metadata.$inferInsert,
      | 'auto_model_id'
      | 'feature_id'
      | 'session_id'
      | 'parent_session_id'
      | 'task_type'
      | 'subtask_type'
      | 'routing_outcome'
      | 'picked_model_id'
      | 'picked_variant_id'
      | 'routing_table_version_id'
    >
  >;
};

let userId: string;
let userNumericId: number;

const modeIds = new Map<string, number>();

async function modeId(name: string): Promise<number> {
  const cached = modeIds.get(name);
  if (cached !== undefined) return cached;
  const [row] = await db.insert(mode).values({ mode: name }).returning({ id: mode.mode_id });
  modeIds.set(name, row.id);
  return row.id;
}

async function insertUsage(input: UsageInput): Promise<void> {
  const id = randomUUID();
  await db.insert(microdollar_usage).values({
    id,
    kilo_user_id: input.kilo_user_id ?? userId,
    organization_id: input.organization_id ?? null,
    cost: input.cost ?? 100,
    input_tokens: input.input_tokens ?? 1_000,
    output_tokens: input.output_tokens ?? 500,
    cache_write_tokens: input.cache_write_tokens ?? 50,
    cache_hit_tokens: input.cache_hit_tokens ?? 200,
    created_at: input.created_at,
    provider: input.provider === undefined ? 'openrouter' : input.provider,
    requested_model: input.requested_model === undefined ? 'acme/model' : input.requested_model,
    model: input.model === undefined ? 'acme/model' : input.model,
    inference_provider:
      input.inference_provider === undefined ? 'acme-cloud' : input.inference_provider,
    project_id: input.project_id === undefined ? null : input.project_id,
    has_error: input.has_error ?? false,
  });
  if (input.withMetadata === false) return;
  await db.insert(microdollar_usage_metadata).values({
    id,
    created_at: input.created_at,
    mode_id: input.mode ? await modeId(input.mode) : null,
    is_user_byok: input.is_user_byok === undefined ? false : input.is_user_byok,
    is_free: input.is_free === undefined ? false : input.is_free,
    cancelled: input.cancelled === undefined ? false : input.cancelled,
    latency: input.latency ?? null,
    generation_time: input.generation_time ?? null,
    market_cost: input.market_cost ?? null,
    ...input.routingMetadata,
  });
}

type RollupRow = {
  hour: string;
  user_numeric_id: number | null;
  organization_numeric_id: number | null;
  model: string | null;
  requested_model: string | null;
  provider: string | null;
  inference_provider: string | null;
  project: string | null;
  mode: string | null;
  is_user_byok: boolean;
  is_free: boolean;
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens: number;
  cache_hit_tokens: number;
  cost_microdollars: number;
  market_cost_microdollars: number;
  latency_ms_sum: number;
  latency_count: number;
  generation_time_ms_sum: number;
  generation_time_count: number;
  request_count: number;
  error_count: number;
  cancelled_count: number;
};

/** The rollup rows with their dimension ids resolved to the values they stand for. */
async function rollupRows(): Promise<RollupRow[]> {
  const result = await db.execute<RollupRow>(sql`
    SELECT
      to_char(h.hour AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS hour,
      h.user_numeric_id, h.organization_numeric_id,
      m.usage_model AS model, rm.usage_model AS requested_model,
      p.usage_provider AS provider, ip.usage_provider AS inference_provider,
      pr.usage_project AS project, md.mode,
      h.is_user_byok, h.is_free,
      h.input_tokens, h.output_tokens, h.cache_write_tokens, h.cache_hit_tokens,
      h.cost_microdollars, h.market_cost_microdollars,
      h.latency_ms_sum, h.latency_count, h.generation_time_ms_sum, h.generation_time_count,
      h.request_count, h.error_count, h.cancelled_count
    FROM usage_hourly h
    LEFT JOIN usage_model m ON m.usage_model_id = h.model_id
    LEFT JOIN usage_model rm ON rm.usage_model_id = h.requested_model_id
    LEFT JOIN usage_provider p ON p.usage_provider_id = h.provider_id
    LEFT JOIN usage_provider ip ON ip.usage_provider_id = h.inference_provider_id
    LEFT JOIN usage_project pr ON pr.usage_project_id = h.project_id
    LEFT JOIN mode md ON md.mode_id = h.mode_id
    ORDER BY h.hour, h.requested_model_id, h.user_numeric_id, h.organization_numeric_id NULLS FIRST,
      md.mode NULLS FIRST, h.is_user_byok, h.is_free
  `);
  return result.rows.map(row => ({
    ...row,
    // bigint columns come back as strings from raw queries.
    input_tokens: Number(row.input_tokens),
    output_tokens: Number(row.output_tokens),
    cache_write_tokens: Number(row.cache_write_tokens),
    cache_hit_tokens: Number(row.cache_hit_tokens),
    cost_microdollars: Number(row.cost_microdollars),
    market_cost_microdollars: Number(row.market_cost_microdollars),
    latency_ms_sum: Number(row.latency_ms_sum),
    generation_time_ms_sum: Number(row.generation_time_ms_sum),
  }));
}

async function lookupCount(table: 'usage_model' | 'usage_provider' | 'usage_project') {
  const result = await db.execute<{ count: string }>(
    sql`SELECT count(*)::text AS count FROM ${sql.identifier(table)}`
  );
  return Number(result.rows[0].count);
}

async function recordedHours(since = '') {
  const rows = await db.select().from(usage_hourly_hours).orderBy(usage_hourly_hours.hour);
  return rows
    .map(row => ({ hour: new Date(row.hour).toISOString(), rows: row.rows }))
    .filter(row => row.hour >= since);
}

const NOW = new Date('2026-11-10T09:07:00.000Z');
const FIRST_TEST_HOUR = '2026-11-10T06:00:00.000Z';

async function recordHours(hours: string[]) {
  for (let index = 0; index < hours.length; index += 5_000) {
    await db
      .insert(usage_hourly_hours)
      .values(hours.slice(index, index + 5_000).map(hour => ({ hour, rows: 0 })));
  }
}

/**
 * Records every hour eligible at `NOW` before `FIRST_TEST_HOUR` as built, so a
 * run at `NOW` only has the hours from `FIRST_TEST_HOUR` on to build.
 */
async function recordHoursBeforeTestHours() {
  await recordHours(eligibleUsageHourlyHours(NOW).filter(hour => hour < FIRST_TEST_HOUR));
}

/** Shifts `Date.now()` forward by `ms` from the moment this is called. */
function jumpClockForward(ms: number) {
  const realNow = Date.now.bind(Date);
  return jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ms);
}

describe('usage hourly rollup', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    modeIds.clear();
    const user = await insertTestUser();
    userId = user.id;
    userNumericId = user.user_numeric_id as number;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('prepares routing dimensions and session identity on each usage row before aggregation', async () => {
    const org = await createOrganization('Auto Org');
    const [strategy] = await db
      .insert(auto_model)
      .values({ auto_model: 'kilo-auto/efficient' })
      .returning();
    const [product] = await db.insert(feature).values({ feature: 'cli' }).returning();
    const [picked] = await db
      .insert(routing_model)
      .values({ routing_model: 'acme/pick' })
      .returning();
    const [variant] = await db
      .insert(routing_variant)
      .values({ routing_variant: 'high' })
      .returning();
    const [version] = await db
      .insert(routing_table_version)
      .values({ routing_table_version: '2026-11-10' })
      .returning();
    const start = '2026-11-10T08:00:00.000Z';
    const end = '2026-11-10T08:05:00.000Z';
    const dimensions = {
      auto_model_id: strategy.auto_model_id,
      feature_id: product.feature_id,
      session_id: 'child/session',
      parent_session_id: 'root/session',
    };
    await insertUsage({
      created_at: start,
      organization_id: org.id,
      requested_model: 'acme/dispatch',
      model: 'acme/served',
      mode: 'plan',
      routingMetadata: {
        ...dimensions,
        task_type: TASK_TYPE_CODES.debugging,
        subtask_type: SUBTASK_TYPE_CODES.bug_fixing,
        routing_outcome: ROUTING_OUTCOME_CODES.fallback,
        picked_model_id: picked.routing_model_id,
        picked_variant_id: variant.routing_variant_id,
        routing_table_version_id: version.routing_table_version_id,
      },
    });
    await insertUsage({
      created_at: '2026-11-10T08:01:00.000Z',
      organization_id: org.id,
      routingMetadata: {
        ...dimensions,
        task_type: 999,
        subtask_type: SUBTASK_TYPE_CODES.bug_fixing,
      },
    });
    await insertUsage({ created_at: '2026-11-10T08:02:00.000Z', withMetadata: false });
    await insertUsage({
      created_at: '2026-11-10T08:03:00.000Z',
      routingMetadata: { session_id: '', parent_session_id: '' },
    });
    await insertUsage({ created_at: end, routingMetadata: dimensions });

    const { rows } = await db.execute(sql`
      SELECT * FROM (${usageHourlyRequestSource(start, end)}) AS requests ORDER BY created_at
    `);

    expect(rows).toEqual([
      expect.objectContaining({
        ...dimensions,
        kilo_user_id: userId,
        organization_id: org.id,
        model: 'acme/served',
        requested_model: 'acme/dispatch',
        provider: 'openrouter',
        inference_provider: 'acme-cloud',
        mode_id: await modeId('plan'),
        client_request_id: null,
        task_type: TASK_TYPE_CODES.debugging,
        subtask_type: SUBTASK_TYPE_CODES.bug_fixing,
        routing_outcome: ROUTING_OUTCOME_CODES.fallback,
        picked_model_id: picked.routing_model_id,
        picked_variant_id: variant.routing_variant_id,
        routing_table_version_id: version.routing_table_version_id,
      }),
      expect.objectContaining({
        ...dimensions,
        task_type: null,
        subtask_type: SUBTASK_TYPE_CODES.bug_fixing,
        client_request_id: null,
        routing_outcome: null,
      }),
      expect.objectContaining({
        organization_id: null,
        auto_model_id: null,
        feature_id: null,
        mode_id: null,
        task_type: null,
        subtask_type: null,
        session_id: null,
        parent_session_id: null,
        client_request_id: null,
      }),
      expect.objectContaining({
        session_id: null,
        parent_session_id: null,
        client_request_id: null,
      }),
    ]);
  });

  test('reconciles answer counts and classifier charges with the existing hourly totals', async () => {
    const start = '2026-11-10T08:00:00.000Z';
    const end = '2026-11-10T09:00:00.000Z';
    await insertUsage({ created_at: start, cost: 110 });
    await insertUsage({ created_at: '2026-11-10T08:12:00.000Z', cost: 80, has_error: true });
    await insertUsage({
      created_at: '2026-11-10T08:13:00.000Z',
      model: 'auto-routing/classifier',
      cost: 12,
    });
    await insertUsage({
      created_at: '2026-11-10T08:14:00.000Z',
      model: 'auto-routing/classifier',
      cost: 3,
      withMetadata: false,
    });
    await insertUsage({
      created_at: '2026-11-10T08:15:00.000Z',
      model: null,
      cost: 15,
      withMetadata: false,
    });

    await rebuildUsageHourlyHour(start, { db });
    const {
      rows: [totals],
    } = await db.execute(sql`
      SELECT count(*)::text AS usage_count,
        count(*) FILTER (WHERE is_classifier)::text AS classifier_count,
        sum(non_classifier_request_count)::text AS answer_count,
        sum(non_classifier_cost_microdollars)::text AS answer_cost,
        sum(classifier_cost_microdollars)::text AS classifier_cost,
        sum(cost_microdollars)::text AS usage_cost
      FROM (${usageHourlyRequestSource(start, end)}) AS requests
    `);

    expect(totals).toEqual({
      usage_count: '5',
      classifier_count: '2',
      answer_count: '3',
      answer_cost: '205',
      classifier_cost: '15',
      usage_cost: '220',
    });
    const hourly = await rollupRows();
    expect(hourly.reduce((total, row) => total + row.request_count, 0)).toBe(
      Number(totals.usage_count)
    );
    expect(hourly.reduce((total, row) => total + row.cost_microdollars, 0)).toBe(
      Number(totals.usage_cost)
    );
  });

  test('aggregates one UTC hour across slices, keyed by user, organization and every dimension', async () => {
    const organization = await createOrganization('Rollup Org');
    const [{ organization_numeric_id }] = await db
      .select({ organization_numeric_id: organizations.organization_numeric_id })
      .from(organizations);
    const otherUser = await insertTestUser();
    const base = { mode: 'code', project_id: 'proj-a' };

    await insertUsage({ ...base, created_at: '2026-11-10T08:00:00.000Z', latency: 120.4 });
    await insertUsage({
      ...base,
      created_at: '2026-11-10T08:37:30.000Z',
      has_error: true,
      cost: 300,
      latency: 80.6,
      generation_time: 1_000.6,
      market_cost: 700,
      cancelled: true,
    });
    await insertUsage({ ...base, created_at: '2026-11-10T08:59:59.999Z', mode: 'plan' });
    await insertUsage({
      ...base,
      created_at: '2026-11-10T08:10:00.000Z',
      requested_model: 'other/model',
      is_user_byok: true,
    });
    await insertUsage({
      ...base,
      created_at: '2026-11-10T08:11:00.000Z',
      requested_model: 'other/model',
      is_free: true,
      provider: null,
      inference_provider: null,
      model: null,
      project_id: null,
    });
    // Organization and personal usage of the same user stay apart, and so do users.
    await insertUsage({
      ...base,
      created_at: '2026-11-10T08:12:00.000Z',
      requested_model: 'org/model',
      organization_id: organization.id,
    });
    await insertUsage({
      ...base,
      created_at: '2026-11-10T08:13:00.000Z',
      requested_model: 'org/model',
      kilo_user_id: otherUser.id,
    });
    await insertUsage({
      created_at: '2026-11-10T08:15:00.000Z',
      requested_model: 'no/metadata',
      withMetadata: false,
    });
    // A NULL flag and a missing metadata row both count as not BYOK and not free.
    await insertUsage({
      created_at: '2026-11-10T08:20:00.000Z',
      requested_model: 'no/metadata',
      is_user_byok: null,
      is_free: null,
    });
    // Outside the hour.
    await insertUsage({ ...base, created_at: '2026-11-10T07:59:59.999Z' });
    await insertUsage({ ...base, created_at: '2026-11-10T09:00:00.000Z' });

    const written = await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });

    expect(written).toEqual({
      rows: 7,
      skippedRows: 0,
      salesDemoRows: 0,
      userlessRows: 0,
      slices: 12,
      durationMs: expect.any(Number),
      slowestSliceMs: expect.any(Number),
    });
    const hour = '2026-11-10T08:00:00.000Z';
    const shared = {
      hour,
      user_numeric_id: userNumericId,
      organization_numeric_id: null,
      model: 'acme/model',
      requested_model: 'acme/model',
      provider: 'openrouter',
      inference_provider: 'acme-cloud',
      project: 'proj-a',
      is_user_byok: false,
      is_free: false,
      cancelled_count: 0,
      market_cost_microdollars: 0,
      latency_ms_sum: 0,
      latency_count: 0,
      generation_time_ms_sum: 0,
      generation_time_count: 0,
      error_count: 0,
    };
    const one = {
      input_tokens: 1_000,
      output_tokens: 500,
      cache_write_tokens: 50,
      cache_hit_tokens: 200,
      cost_microdollars: 100,
      request_count: 1,
    };
    expect(await rollupRows()).toEqual(
      expect.arrayContaining([
        {
          ...shared,
          mode: 'code',
          input_tokens: 2_000,
          output_tokens: 1_000,
          cache_write_tokens: 100,
          cache_hit_tokens: 400,
          cost_microdollars: 400,
          request_count: 2,
          error_count: 1,
          cancelled_count: 1,
          market_cost_microdollars: 700,
          // 120.4 and 80.6 round to 120 and 81 before they are summed.
          latency_ms_sum: 201,
          latency_count: 2,
          generation_time_ms_sum: 1_001,
          generation_time_count: 1,
        },
        { ...shared, ...one, mode: 'plan' },
        {
          ...shared,
          ...one,
          mode: 'code',
          requested_model: 'other/model',
          is_user_byok: true,
        },
        {
          ...shared,
          ...one,
          mode: 'code',
          requested_model: 'other/model',
          is_free: true,
          provider: null,
          inference_provider: null,
          model: null,
          project: null,
        },
        {
          ...shared,
          ...one,
          mode: 'code',
          requested_model: 'org/model',
          organization_numeric_id,
        },
        {
          ...shared,
          ...one,
          mode: 'code',
          requested_model: 'org/model',
          user_numeric_id: otherUser.user_numeric_id,
        },
        {
          ...shared,
          ...one,
          requested_model: 'no/metadata',
          project: null,
          mode: null,
          input_tokens: 2_000,
          output_tokens: 1_000,
          cache_write_tokens: 100,
          cache_hit_tokens: 400,
          cost_microdollars: 200,
          request_count: 2,
        },
      ])
    );
    expect(await rollupRows()).toHaveLength(7);
    expect(await recordedHours()).toEqual([{ hour, rows: 7 }]);
  });

  test('truncates dimensions to 256 characters and merges values that become equal', async () => {
    const wide = 'x'.repeat(300);
    await insertUsage({ created_at: '2026-11-10T08:00:00.000Z', model: `${wide}a` });
    await insertUsage({ created_at: '2026-11-10T08:30:00.000Z', model: `${wide}b` });

    await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });

    const rows = await rollupRows();
    expect(rows.map(row => [row.model, row.request_count])).toEqual([['x'.repeat(256), 2]]);
  });

  test("stores an hour's rows clustered by organization, then user", async () => {
    const orgA = await createOrganization('Cluster Org A');
    const orgB = await createOrganization('Cluster Org B');
    const [second, third] = [await insertTestUser(), await insertTestUser()];
    const numericIds = new Map(
      (await db.select().from(organizations)).map(row => [row.id, row.organization_numeric_id])
    );
    // Seen in this order across the hour's slices, which is not the key order.
    const usage: [string, { kilo_user_id?: string; organization_id?: string }][] = [
      ['08:00', { kilo_user_id: second.id, organization_id: orgB.id }],
      ['08:05', { kilo_user_id: 'anon:192.0.2.1' }],
      ['08:10', { kilo_user_id: third.id, organization_id: orgA.id }],
      ['08:15', { kilo_user_id: second.id }],
      ['08:20', { organization_id: orgA.id }],
      ['08:25', {}],
      ['08:30', { kilo_user_id: third.id }],
    ];
    for (const [time, scope] of usage) {
      await insertUsage({ created_at: `2026-11-10T${time}:00.000Z`, ...scope });
    }

    await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });

    const result = await db.execute<{
      organization_numeric_id: number | null;
      user_numeric_id: number | null;
    }>(sql`
      SELECT organization_numeric_id, user_numeric_id FROM usage_hourly ORDER BY ctid
    `);
    const a = numericIds.get(orgA.id) as number;
    const b = numericIds.get(orgB.id) as number;
    expect(result.rows.map(row => [row.organization_numeric_id, row.user_numeric_id])).toEqual([
      [null, userNumericId],
      [null, second.user_numeric_id],
      [null, third.user_numeric_id],
      [null, null],
      [a, userNumericId],
      [a, third.user_numeric_id],
      [b, second.user_numeric_id],
    ]);
  });

  test('keeps anonymous usage and usage of unknown users under a NULL user', async () => {
    await insertUsage({ created_at: '2026-11-10T08:00:00.000Z' });
    await insertUsage({
      created_at: '2026-11-10T08:40:00.000Z',
      kilo_user_id: 'anon:192.0.2.3',
      requested_model: 'other/model',
    });
    await insertUsage({ created_at: '2026-11-10T08:50:00.000Z', kilo_user_id: 'deleted-user' });
    await insertUsage({ created_at: '2026-11-10T08:55:00.000Z', kilo_user_id: 'anon:192.0.2.1' });
    await insertUsage({ created_at: '2026-11-10T08:56:00.000Z', kilo_user_id: 'anon:192.0.2.2' });
    expect(await db.select().from(kilocode_users)).toHaveLength(1);

    const written = await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });

    expect(written).toMatchObject({ rows: 3, skippedRows: 0, userlessRows: 4 });
    expect(
      (await rollupRows()).map(row => [row.user_numeric_id, row.requested_model, row.request_count])
    ).toEqual(
      expect.arrayContaining([
        [userNumericId, 'acme/model', 1],
        [null, 'acme/model', 3],
        [null, 'other/model', 1],
      ])
    );
    expect(await recordedHours()).toEqual([{ hour: '2026-11-10T08:00:00.000Z', rows: 3 }]);
  });

  test('counts usage of unknown organizations as skipped, not as personal usage', async () => {
    await insertUsage({ created_at: '2026-11-10T08:00:00.000Z' });
    await insertUsage({ created_at: '2026-11-10T08:30:00.000Z', organization_id: randomUUID() });

    const written = await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });

    expect(written).toMatchObject({ rows: 1, skippedRows: 1 });
    expect(await rollupRows()).toEqual([
      expect.objectContaining({ organization_numeric_id: null, request_count: 1 }),
    ]);
  });

  describe('sales demo organizations', () => {
    async function createDemoOrganization(name: string, deleted = false) {
      const organization = await createOrganization(name, userId);
      await db
        .update(organizations)
        .set({
          settings: { ...organization.settings, ...demoOrganizationSettings(NOW) },
          deleted_at: deleted ? NOW.toISOString() : null,
        })
        .where(eq(organizations.id, organization.id));
      return organization;
    }

    test('leaves their usage out and counts it as sales demo rows, not skipped rows', async () => {
      const demo = await createDemoOrganization('Demo Org');
      await insertUsage({ created_at: '2026-11-10T08:00:00.000Z' });
      await insertUsage({ created_at: '2026-11-10T08:10:00.000Z', organization_id: demo.id });
      await insertUsage({ created_at: '2026-11-10T08:20:00.000Z', organization_id: demo.id });
      await insertUsage({
        created_at: '2026-11-10T08:30:00.000Z',
        organization_id: demo.id,
        kilo_user_id: 'sales-demo-member-01',
      });

      const written = await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });

      expect(written).toMatchObject({ rows: 1, skippedRows: 0, salesDemoRows: 3 });
      expect(await rollupRows()).toEqual([
        expect.objectContaining({ organization_numeric_id: null, request_count: 1 }),
      ]);
      expect(await recordedHours()).toEqual([{ hour: '2026-11-10T08:00:00.000Z', rows: 1 }]);
    });

    test('leaves out the usage of a deleted demo organization too', async () => {
      const demo = await createDemoOrganization('Deleted Demo Org', true);
      await insertUsage({ created_at: '2026-11-10T08:10:00.000Z', organization_id: demo.id });

      const written = await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });

      expect(written).toMatchObject({ rows: 0, skippedRows: 0, salesDemoRows: 1 });
      expect(await rollupRows()).toEqual([]);
    });

    test("keeps the owner's personal usage and usage in a non-demo organization", async () => {
      const demo = await createDemoOrganization('Demo Org');
      const regular = await createOrganization('Regular Org', userId);
      await insertUsage({ created_at: '2026-11-10T08:00:00.000Z', organization_id: demo.id });
      await insertUsage({ created_at: '2026-11-10T08:10:00.000Z' });
      await insertUsage({ created_at: '2026-11-10T08:20:00.000Z', organization_id: regular.id });

      const written = await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });

      expect(written).toMatchObject({ rows: 2, skippedRows: 0, salesDemoRows: 1 });
      expect(
        (await rollupRows()).map(row => [
          row.user_numeric_id,
          row.organization_numeric_id,
          row.request_count,
        ])
      ).toEqual(
        expect.arrayContaining([
          [userNumericId, null, 1],
          [userNumericId, regular.organization_numeric_id, 1],
        ])
      );
    });
  });

  test('rebuilding an hour whose usage_hourly_hours row was deleted does not duplicate its rows', async () => {
    const hour = '2026-11-10T08:00:00.000Z';
    await insertUsage({ created_at: '2026-11-10T08:30:00.000Z' });
    await insertUsage({ created_at: '2026-11-10T08:40:00.000Z', requested_model: 'acme/other' });
    await rebuildUsageHourlyHour(hour, { db });
    const built = await rollupRows();
    expect(built).toHaveLength(2);

    await db.delete(usage_hourly_hours).where(eq(usage_hourly_hours.hour, hour));
    await rebuildUsageHourlyHour(hour, { db });

    expect(await rollupRows()).toEqual(built);
    expect(await recordedHours()).toEqual([{ hour, rows: 2 }]);
  });

  test('replaces the rows of a rebuilt hour without touching other hours', async () => {
    await insertUsage({ created_at: '2026-11-10T08:30:00.000Z' });
    await insertUsage({ created_at: '2026-11-10T09:30:00.000Z' });
    await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });
    await rebuildUsageHourlyHour('2026-11-10T09:00:00.000Z', { db });

    await insertUsage({ created_at: '2026-11-10T08:45:00.000Z', requested_model: 'acme/new' });
    await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });
    // Rebuilding again with unchanged usage leaves the same rows.
    await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });

    expect(
      (await rollupRows()).map(row => ({
        hour: row.hour,
        model: row.requested_model,
        requests: row.request_count,
      }))
    ).toEqual([
      { hour: '2026-11-10T08:00:00.000Z', model: 'acme/model', requests: 1 },
      { hour: '2026-11-10T08:00:00.000Z', model: 'acme/new', requests: 1 },
      { hour: '2026-11-10T09:00:00.000Z', model: 'acme/model', requests: 1 },
    ]);
    expect(await recordedHours()).toEqual([
      { hour: '2026-11-10T08:00:00.000Z', rows: 2 },
      { hour: '2026-11-10T09:00:00.000Z', rows: 1 },
    ]);
  });

  test('reuses lookup rows across hours and rebuilds, adding only new values', async () => {
    await insertUsage({ created_at: '2026-11-10T08:30:00.000Z', project_id: 'proj-a' });
    await insertUsage({ created_at: '2026-11-10T09:30:00.000Z', project_id: 'proj-a' });
    await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });
    const afterFirst = {
      models: await lookupCount('usage_model'),
      providers: await lookupCount('usage_provider'),
      projects: await lookupCount('usage_project'),
    };
    expect(afterFirst).toEqual({ models: 1, providers: 2, projects: 1 });

    await rebuildUsageHourlyHour('2026-11-10T09:00:00.000Z', { db });
    await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });
    expect({
      models: await lookupCount('usage_model'),
      providers: await lookupCount('usage_provider'),
      projects: await lookupCount('usage_project'),
    }).toEqual(afterFirst);
    const ids = await db.execute<{ model_id: number; hours: string }>(sql`
      SELECT model_id, count(DISTINCT hour)::text AS hours FROM usage_hourly GROUP BY model_id
    `);
    expect(ids.rows).toHaveLength(1);
    expect(Number(ids.rows[0].hours)).toBe(2);

    await insertUsage({
      created_at: '2026-11-10T09:40:00.000Z',
      project_id: 'proj-b',
      model: 'acme/new',
    });
    await rebuildUsageHourlyHour('2026-11-10T09:00:00.000Z', { db });
    expect({
      models: await lookupCount('usage_model'),
      providers: await lookupCount('usage_provider'),
      projects: await lookupCount('usage_project'),
    }).toEqual({ models: 2, providers: 2, projects: 2 });
  });

  test('eligible hours run from the backfill start to the latest settled hour, newest first', () => {
    expect(USAGE_HOURLY_START).toBe('2025-04-01T00:00:00.000Z');
    const hours = eligibleUsageHourlyHours(NOW);
    expect(hours.slice(0, 3)).toEqual([
      '2026-11-10T08:00:00.000Z',
      '2026-11-10T07:00:00.000Z',
      '2026-11-10T06:00:00.000Z',
    ]);
    expect(hours.at(-1)).toBe('2025-04-01T00:00:00.000Z');
    expect(hours).toHaveLength(
      (Date.parse('2026-11-10T09:00:00.000Z') - Date.parse(USAGE_HOURLY_START)) / 3_600_000
    );
    expect(new Set(hours).size).toBe(hours.length);
    // Newest first finishes whole months newest first.
    expect(hours).toEqual([...hours].sort().reverse());
    const months = [...new Set(hours.map(hour => hour.slice(0, 7)))];
    expect(months).toHaveLength(20);
    expect(months[0]).toBe('2026-11');
    expect(months.at(-1)).toBe('2025-04');

    // The first scheduled run at :07 includes the hour after a five-minute grace period.
    expect(eligibleUsageHourlyHours(new Date('2026-11-10T09:04:59.999Z'))[0]).toBe(
      '2026-11-10T07:00:00.000Z'
    );
    expect(eligibleUsageHourlyHours(new Date('2026-11-10T09:05:00.000Z'))[0]).toBe(
      '2026-11-10T08:00:00.000Z'
    );

    // Nothing is eligible until the first hour has settled.
    expect(eligibleUsageHourlyHours(new Date('2025-04-01T01:04:59.999Z'))).toEqual([]);
    expect(eligibleUsageHourlyHours(new Date('2025-04-01T01:05:00.000Z'))).toEqual([
      '2025-04-01T00:00:00.000Z',
    ]);
    expect(eligibleUsageHourlyHours(new Date('2025-03-20T00:00:00.000Z'))).toEqual([]);
  });

  test('builds unrecorded eligible hours newest first across months, recording empty hours and reading nothing before the start', async () => {
    await insertUsage({ created_at: '2025-03-31T23:30:00.000Z', requested_model: 'too/old' });
    await insertUsage({ created_at: '2025-04-01T00:30:00.000Z', requested_model: 'first/hour' });
    await insertUsage({ created_at: '2026-09-30T23:30:00.000Z', requested_model: 'sep/last' });
    await insertUsage({ created_at: '2026-10-01T00:30:00.000Z', requested_model: 'oct/first' });
    await insertUsage({ created_at: '2026-11-10T06:30:00.000Z' });
    await insertUsage({ created_at: '2026-11-10T07:30:00.000Z' });
    await rebuildUsageHourlyHour('2026-11-10T07:00:00.000Z', { db });
    await insertUsage({ created_at: '2026-11-10T09:30:00.000Z', requested_model: 'unsettled' });
    // Every other hour except these is already built: the first hour, the
    // months' boundary hours, and the last test hours.
    const unbuilt = new Set([
      USAGE_HOURLY_START,
      '2026-09-30T23:00:00.000Z',
      '2026-10-01T00:00:00.000Z',
      '2026-10-01T01:00:00.000Z',
    ]);
    await recordHours(
      eligibleUsageHourlyHours(NOW).filter(hour => hour < FIRST_TEST_HOUR && !unbuilt.has(hour))
    );

    const summary = await buildUsageHourlyHours({ db, now: NOW, deadline: Date.now() + 60_000 });

    expect(summary).toEqual({
      built: [
        expect.objectContaining({ hourStart: '2026-11-10T08:00:00.000Z', rows: 0, slices: 12 }),
        expect.objectContaining({ hourStart: '2026-11-10T06:00:00.000Z', rows: 1, slices: 12 }),
        expect.objectContaining({ hourStart: '2026-10-01T01:00:00.000Z', rows: 0, slices: 12 }),
        expect.objectContaining({ hourStart: '2026-10-01T00:00:00.000Z', rows: 1, slices: 12 }),
        expect.objectContaining({ hourStart: '2026-09-30T23:00:00.000Z', rows: 1, slices: 12 }),
        expect.objectContaining({ hourStart: USAGE_HOURLY_START, rows: 1, slices: 12 }),
      ],
      failed: [],
      overBudget: [],
      remaining: [],
      stoppedBy: null,
      durationMs: expect.any(Number),
    });
    expect(await recordedHours(FIRST_TEST_HOUR)).toEqual([
      { hour: '2026-11-10T06:00:00.000Z', rows: 1 },
      { hour: '2026-11-10T07:00:00.000Z', rows: 1 },
      { hour: '2026-11-10T08:00:00.000Z', rows: 0 },
    ]);
    expect(
      (await rollupRows()).map(row => ({
        hour: row.hour,
        model: row.requested_model,
        requests: row.request_count,
      }))
    ).toEqual([
      { hour: USAGE_HOURLY_START, model: 'first/hour', requests: 1 },
      { hour: '2026-09-30T23:00:00.000Z', model: 'sep/last', requests: 1 },
      { hour: '2026-10-01T00:00:00.000Z', model: 'oct/first', requests: 1 },
      { hour: '2026-11-10T06:00:00.000Z', model: 'acme/model', requests: 1 },
      { hour: '2026-11-10T07:00:00.000Z', model: 'acme/model', requests: 1 },
    ]);

    const next = await buildUsageHourlyHours({ db, now: NOW, deadline: Date.now() + 60_000 });
    expect(next.built).toEqual([]);
    expect(next.remaining).toEqual([]);
  });

  test('repairs only the marked hour, refreshing its completed day without reprocessing history', async () => {
    const hour = '2026-11-09T23:00:00.000Z';
    const day = '2026-11-09';
    await recordHours(eligibleUsageHourlyHours(NOW));
    await rebuildUsageDailyDay(day, { db });
    await insertUsage({ created_at: hour, cost: 325 });
    await db.insert(usage_hourly_late_arrivals).values({ hour });
    const run = () => buildUsageHourlyHours({ db, now: NOW, deadline: Date.now() + 60_000 });

    expect((await run()).built.map(build => build.hourStart)).toEqual([hour]);
    expect(await db.select().from(usage_hourly_late_arrivals)).toEqual([]);
    expect(await usageDailyDaysToBuild(db)).toContain(day);
    await rebuildUsageDailyDay(day, { db });
    expect(await db.select().from(usage_daily)).toMatchObject([
      { cost_microdollars: 325, request_count: 1 },
    ]);
    expect(await usageDailyDaysToBuild(db)).not.toContain(day);
    expect((await run()).built).toEqual([]);
  });

  test.each([false, true])(
    'a late arrival after scans start survives an overlapping repair: %s',
    async overlapping => {
      const hour = '2026-11-10T08:00:00.000Z';
      await recordHours(eligibleUsageHourlyHours(NOW).filter(h => h !== hour));
      await insertUsage({ created_at: hour });
      await db.insert(usage_hourly_late_arrivals).values({ hour });
      const arrive = async () => {
        await insertUsage({ created_at: hour });
        await db.insert(usage_hourly_late_arrivals).values({ hour });
      };
      // Both scans start with the same signals. Only the inner scan sees the
      // arrival in its first slice, and publishes before the outer one.
      let innerStarted = false;
      const innerDb = {
        execute: db.execute.bind(db),
        transaction: (async (callback: Parameters<DrizzleDatabase['transaction']>[0]) => {
          if (!innerStarted) {
            innerStarted = true;
            await arrive();
          }
          return db.transaction(callback);
        }) as DrizzleDatabase['transaction'],
      } as unknown as DrizzleDatabase;
      let slices = 0;
      const racingDb = {
        execute: db.execute.bind(db),
        select: db.select.bind(db),
        transaction: (async (callback: Parameters<DrizzleDatabase['transaction']>[0]) => {
          if (++slices === 2) {
            // The arriving row belongs to the slice already read by the outer build.
            if (overlapping) await rebuildUsageHourlyHour(hour, { db: innerDb });
            else await arrive();
          }
          return db.transaction(callback);
        }) as DrizzleDatabase['transaction'],
      } as unknown as DrizzleDatabase;
      const deadline = Date.now() + 60_000;
      const first = await buildUsageHourlyHours({ db: racingDb, now: NOW, deadline });
      expect(first.remaining).toEqual([]);
      expect(first.built.map(build => build.hourStart)).toEqual(overlapping ? [] : [hour]);
      expect(await rollupRows()).toMatchObject([{ request_count: overlapping ? 2 : 1 }]);
      const next = await buildUsageHourlyHours({ db, now: NOW, deadline });
      expect(next.built.map(build => build.hourStart)).toEqual([hour]);
      expect(await rollupRows()).toMatchObject([{ request_count: 2, cost_microdollars: 200 }]);
      expect(await db.select().from(usage_hourly_late_arrivals)).toEqual([]);
    }
  );

  test('an unbuilt older month does not delay the latest hours and is built after them', async () => {
    // September 2026 is entirely unbuilt; every other hour is built.
    const september = eligibleUsageHourlyHours(NOW).filter(hour => hour.startsWith('2026-09'));
    expect(september).toHaveLength(30 * 24);
    await recordHours(
      eligibleUsageHourlyHours(NOW).filter(
        hour => !hour.startsWith('2026-09') && hour < FIRST_TEST_HOUR
      )
    );
    // The clock jumps past the deadline while the fifth hour is written.
    let transactions = 0;
    const slowDb = {
      execute: db.execute.bind(db),
      select: db.select.bind(db),
      transaction: ((callback: Parameters<DrizzleDatabase['transaction']>[0]) => {
        transactions++;
        if (transactions === 5 * 13) jumpClockForward(120_000);
        return db.transaction(callback);
      }) as DrizzleDatabase['transaction'],
    } as unknown as DrizzleDatabase;

    const summary = await buildUsageHourlyHours({
      db: slowDb,
      now: NOW,
      deadline: Date.now() + 60_000,
    });

    expect(summary.built.map(hour => hour.hourStart)).toEqual([
      '2026-11-10T08:00:00.000Z',
      '2026-11-10T07:00:00.000Z',
      '2026-11-10T06:00:00.000Z',
      '2026-09-30T23:00:00.000Z',
      '2026-09-30T22:00:00.000Z',
    ]);
    expect(summary.stoppedBy).toBe('deadline');
    // The month is finished newest first, so coverage grows from the previous month backwards.
    expect(summary.remaining).toEqual(september.slice(2));
  });

  test('stops starting new hours once the deadline has passed', async () => {
    const summary = await buildUsageHourlyHours({ db, now: NOW, deadline: Date.now() });

    expect(summary).toEqual({
      built: [],
      failed: [],
      overBudget: [],
      remaining: eligibleUsageHourlyHours(NOW),
      stoppedBy: 'deadline',
      durationMs: expect.any(Number),
    });
    expect(await recordedHours()).toEqual([]);
  });

  describe('the minimum budget to start an hour', () => {
    const FROZEN_NOW = Date.parse('2026-12-01T00:00:00.000Z');

    beforeEach(async () => {
      await recordHoursBeforeTestHours();
      jest.spyOn(Date, 'now').mockReturnValue(FROZEN_NOW);
    });

    test('does not start an hour when less than it remains before the deadline', async () => {
      const summary = await buildUsageHourlyHours({
        db,
        now: NOW,
        deadline: FROZEN_NOW + MIN_HOUR_START_BUDGET_MS - 1,
      });

      expect(summary).toMatchObject({
        built: [],
        failed: [],
        overBudget: [],
        remaining: ['2026-11-10T08:00:00.000Z', '2026-11-10T07:00:00.000Z', FIRST_TEST_HOUR],
        stoppedBy: 'insufficient_budget',
      });
      expect(await recordedHours(FIRST_TEST_HOUR)).toEqual([]);
    });

    test('starts an hour when at least it remains before the deadline', async () => {
      const summary = await buildUsageHourlyHours({
        db,
        now: NOW,
        deadline: FROZEN_NOW + MIN_HOUR_START_BUDGET_MS,
      });

      expect(summary.built.map(hour => hour.hourStart)).toEqual([
        '2026-11-10T08:00:00.000Z',
        '2026-11-10T07:00:00.000Z',
        FIRST_TEST_HOUR,
      ]);
      expect(summary.remaining).toEqual([]);
      expect(summary.stoppedBy).toBeNull();
    });
  });

  test('an hour whose deadline passes before its last slice writes nothing', async () => {
    await insertUsage({ created_at: '2026-11-10T08:30:00.000Z' });
    await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db });
    await insertUsage({ created_at: '2026-11-10T08:00:00.000Z' });
    await db.insert(usage_hourly_late_arrivals).values({ hour: '2026-11-10T08:00:00.000Z' });
    let slices = 0;
    const slowDb = {
      execute: db.execute.bind(db),
      transaction: ((callback: Parameters<DrizzleDatabase['transaction']>[0]) => {
        slices++;
        if (slices === 1) jumpClockForward(120_000);
        return db.transaction(callback);
      }) as DrizzleDatabase['transaction'],
    } as unknown as DrizzleDatabase;

    const build = await rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', {
      db: slowDb,
      deadline: Date.now() + 60_000,
    });

    expect(build).toEqual({ stopped: 'deadline' });
    expect(slices).toBe(1);
    expect((await rollupRows()).map(row => row.request_count)).toEqual([1]);
    expect(await recordedHours()).toEqual([{ hour: '2026-11-10T08:00:00.000Z', rows: 1 }]);
    expect(await db.select().from(usage_hourly_late_arrivals)).toMatchObject([
      { claim_id: expect.any(String) },
    ]);
    await recordHours(eligibleUsageHourlyHours(NOW).slice(1));
    const retry = await buildUsageHourlyHours({ db, now: NOW, deadline: Date.now() + 60_000 });
    expect(retry.built.map(build => build.hourStart)).toEqual(['2026-11-10T08:00:00.000Z']);
    expect(await db.select().from(usage_hourly_late_arrivals)).toEqual([]);
    expect((await rollupRows()).map(row => row.request_count)).toEqual([2]);
  });

  test('a run stopped partway through an hour reports it as remaining', async () => {
    await recordHoursBeforeTestHours();
    // Each hour is 12 slice transactions and one write transaction, so the
    // 14th is the first slice of the second hour.
    let transactions = 0;
    const slowDb = {
      execute: db.execute.bind(db),
      select: db.select.bind(db),
      transaction: ((callback: Parameters<DrizzleDatabase['transaction']>[0]) => {
        transactions++;
        if (transactions === 14) jumpClockForward(120_000);
        return db.transaction(callback);
      }) as DrizzleDatabase['transaction'],
    } as unknown as DrizzleDatabase;

    const summary = await buildUsageHourlyHours({
      db: slowDb,
      now: NOW,
      deadline: Date.now() + 60_000,
    });

    expect(summary.built.map(hour => hour.hourStart)).toEqual(['2026-11-10T08:00:00.000Z']);
    expect(summary.remaining).toEqual(['2026-11-10T07:00:00.000Z', '2026-11-10T06:00:00.000Z']);
    expect(summary.stoppedBy).toBe('deadline');
    expect(await recordedHours(FIRST_TEST_HOUR)).toEqual([
      { hour: '2026-11-10T08:00:00.000Z', rows: 0 },
    ]);
  });

  test('logs a failed hour with its stage, slice and Postgres code, then rethrows', async () => {
    const timeout = Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('canceling statement due to statement timeout'), {
        code: '57014',
      }),
    });
    let slices = 0;
    const failingDb = {
      execute: db.execute.bind(db),
      transaction: ((callback: Parameters<DrizzleDatabase['transaction']>[0]) => {
        slices++;
        if (slices === 3) throw timeout;
        return db.transaction(callback);
      }) as DrizzleDatabase['transaction'],
    } as unknown as DrizzleDatabase;

    await expect(
      rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db: failingDb })
    ).rejects.toBe(timeout);

    const [line] = jest.mocked(errorExceptInTest).mock.calls.at(-1) as [string];
    expect(JSON.parse(line)).toEqual({
      type: 'usage_hourly_rollup_hour_failed',
      hourStart: '2026-11-10T08:00:00.000Z',
      stage: 'read',
      sliceStart: '2026-11-10T08:10:00.000Z',
      slicesCompleted: 2,
      durationMs: expect.any(Number),
      errorName: 'Error',
      postgresCode: '57014',
    });
    expect(await recordedHours()).toEqual([]);
  });

  test('an hour that runs out of its own budget does not stop older hours from being built', async () => {
    await recordHoursBeforeTestHours();
    await insertUsage({ created_at: '2026-11-10T07:30:00.000Z' });
    let transactions = 0;
    const slowDb = {
      execute: db.execute.bind(db),
      select: db.select.bind(db),
      transaction: ((callback: Parameters<DrizzleDatabase['transaction']>[0]) => {
        transactions++;
        if (transactions === 1) jumpClockForward(HOUR_BUDGET_MS + 1_000);
        return db.transaction(callback);
      }) as DrizzleDatabase['transaction'],
    } as unknown as DrizzleDatabase;

    const summary = await buildUsageHourlyHours({
      db: slowDb,
      now: NOW,
      deadline: Date.now() + 2 * HOUR_BUDGET_MS + 60_000,
    });

    expect(summary.overBudget).toEqual(['2026-11-10T08:00:00.000Z']);
    expect(summary.built.map(hour => hour.hourStart)).toEqual([
      '2026-11-10T07:00:00.000Z',
      '2026-11-10T06:00:00.000Z',
    ]);
    expect(summary.remaining).toEqual([]);
    expect(summary.stoppedBy).toBeNull();
    expect(await recordedHours(FIRST_TEST_HOUR)).toEqual([
      { hour: '2026-11-10T06:00:00.000Z', rows: 0 },
      { hour: '2026-11-10T07:00:00.000Z', rows: 1 },
    ]);
  });

  test('a failed hour is reported and does not stop older hours from being built', async () => {
    await recordHoursBeforeTestHours();
    await insertUsage({ created_at: '2026-11-10T06:30:00.000Z' });
    let transactions = 0;
    const flakyDb = {
      execute: db.execute.bind(db),
      select: db.select.bind(db),
      transaction: ((callback: Parameters<DrizzleDatabase['transaction']>[0]) => {
        transactions++;
        if (transactions === 1) throw new Error('Failed query');
        return db.transaction(callback);
      }) as DrizzleDatabase['transaction'],
    } as unknown as DrizzleDatabase;

    const summary = await buildUsageHourlyHours({
      db: flakyDb,
      now: NOW,
      deadline: Date.now() + 60_000,
    });

    expect(summary.failed).toEqual(['2026-11-10T08:00:00.000Z']);
    expect(summary.built.map(hour => hour.hourStart)).toEqual([
      '2026-11-10T07:00:00.000Z',
      '2026-11-10T06:00:00.000Z',
    ]);
    expect(summary.remaining).toEqual([]);
    expect(summary.stoppedBy).toBeNull();
    expect(await recordedHours(FIRST_TEST_HOUR)).toEqual([
      { hour: '2026-11-10T06:00:00.000Z', rows: 1 },
      { hour: '2026-11-10T07:00:00.000Z', rows: 0 },
    ]);
  });

  test('concurrent rebuilds of the same hour leave one copy of its rows', async () => {
    await insertUsage({ created_at: '2026-11-10T08:30:00.000Z' });

    await Promise.all([
      rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db }),
      rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db }),
    ]);

    expect((await rollupRows()).map(row => row.request_count)).toEqual([1]);
    expect(await recordedHours()).toEqual([{ hour: '2026-11-10T08:00:00.000Z', rows: 1 }]);
  });

  test('concurrent rebuilds of different hours share new lookup values', async () => {
    await insertUsage({ created_at: '2026-11-10T08:30:00.000Z', project_id: 'proj-a' });
    await insertUsage({ created_at: '2026-11-10T09:30:00.000Z', project_id: 'proj-a' });

    await Promise.all([
      rebuildUsageHourlyHour('2026-11-10T08:00:00.000Z', { db }),
      rebuildUsageHourlyHour('2026-11-10T09:00:00.000Z', { db }),
    ]);

    expect(await lookupCount('usage_model')).toBe(1);
    expect(await lookupCount('usage_project')).toBe(1);
    expect((await rollupRows()).map(row => row.project)).toEqual(['proj-a', 'proj-a']);
  });
});
