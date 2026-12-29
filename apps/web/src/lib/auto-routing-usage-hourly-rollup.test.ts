jest.mock('@kilocode/web-shared/lib/redis', () => {
  const store = new Map<string, { value: string; expiresAt: number }>();
  const clock = { now: 0 };
  const live = (key: string) => {
    const entry = store.get(key);
    if (entry && entry.expiresAt <= clock.now) store.delete(key);
    return store.get(key)?.value ?? null;
  };
  const redisClient = {
    mget: jest.fn(async (...keys: string[]) => keys.map(live)),
    set: jest.fn(async (key: string, value: string, { px }: { px: number }) => {
      store.set(key, { value, expiresAt: clock.now + px });
      return 'OK';
    }),
    del: jest.fn(async (key: string) => Number(store.delete(key))),
  };
  return { store, clock, redisClient, getRedisClient: jest.fn(async () => redisClient) };
});
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  logExceptInTest: jest.fn(),
  warnExceptInTest: jest.fn(),
  errorExceptInTest: jest.fn(),
}));

import { randomUUID } from 'node:crypto';
import { eq, gte, sql, type SQL } from 'drizzle-orm';
import {
  api_kind,
  auto_model,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  mode,
  organizations,
  auto_routing_usage_hourly,
  auto_routing_usage_hourly_hours,
  usage_hourly,
  usage_hourly_hours,
} from '@kilocode/db/schema';
import {
  ROUTING_OUTCOME_CODES,
  SUBTASK_TYPE_CODES,
  TASK_TYPE_CODES,
} from '@kilocode/usage-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  defineTestUserInsert,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { demoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';
import {
  AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION,
  AUTO_ROUTING_USAGE_BUILD_VERSION,
  AUTO_ROUTING_USAGE_CAPTURE_START,
  MAX_BACKFILL_DAYS,
  MAX_SCHEDULED_HOURS,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
  RETRY_MEMORY_MS,
  SCHEDULED_HISTORY_HOURS,
  aggregateRoutingSlice,
  buildAutoRoutingUsageHours,
  buildScheduledAutoRoutingUsageHours,
  rebuildAutoRoutingUsageHour,
  retryDelayMs,
} from '@/lib/auto-routing-usage-hourly-rollup';
import { autoRoutingUsageHourRetryRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { logExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { getAutoRoutingUsageCoverage } from '@/lib/usage-analytics/coverage';
import { isAutoRoutingUsageRollupRow } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import { anonymizeCloudUserData } from '@/lib/user';

type UsageInput = {
  created_at: string;
  metadataCreatedAt?: string;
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
      | 'api_kind_id'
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
    created_at: input.metadataCreatedAt ?? input.created_at,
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

beforeEach(async () => {
  await cleanupDbForTest();
  modeIds.clear();
  userId = (await insertTestUser()).id;
});

test('reconciles scoped routing spend and task labels with the generic rollup', async () => {
  const org = await createOrganization('Auto reporting org');
  const otherOrg = await createOrganization('Other org');
  const otherUser = await insertTestUser();
  const nonAnswerUser = await insertTestUser();
  const nonAnswerKinds = await db
    .insert(api_kind)
    .values([{ api_kind: 'embeddings' }, { api_kind: 'audio_transcriptions' }])
    .returning({ id: api_kind.api_kind_id });
  const [efficient] = await db
    .insert(auto_model)
    .values({ auto_model: 'kilo-auto/efficient' })
    .returning();
  const [custom] = await db
    .insert(auto_model)
    .values({ auto_model: 'kilo-auto/custom/trial' })
    .returning();
  const firstHour = '2026-11-10T08:00:00.000Z';
  const secondHour = '2026-11-10T09:00:00.000Z';
  const rangeEnd = '2026-11-10T10:00:00.000Z';
  const routed = {
    auto_model_id: efficient.auto_model_id,
    task_type: TASK_TYPE_CODES.debugging,
    subtask_type: SUBTASK_TYPE_CODES.bug_fixing,
    routing_outcome: ROUTING_OUTCOME_CODES.auto,
    picked_model_id: 1101,
    picked_variant_id: 12,
    session_id: 'shared/session',
  };
  const auto = { organization_id: org.id, mode: 'code', routingMetadata: routed };
  await insertUsage({ ...auto, created_at: firstHour, cost: 11 });
  await insertUsage({
    ...auto,
    created_at: '2026-11-10T08:05:00.000Z',
    cost: 13,
    is_free: true,
    is_user_byok: true,
  });
  await insertUsage({
    ...auto,
    created_at: secondHour,
    cost: 17,
    has_error: true,
    routingMetadata: { ...routed, picked_model_id: null, picked_variant_id: null },
  });
  await insertUsage({
    ...auto,
    created_at: secondHour,
    cost: 19,
    kilo_user_id: otherUser.id,
    routingMetadata: { ...routed, picked_model_id: 1102, picked_variant_id: null },
  });
  await insertUsage({
    ...auto,
    created_at: secondHour,
    cost: 23,
    routingMetadata: {
      ...routed,
      session_id: 'child/session',
      parent_session_id: 'shared/session',
      routing_outcome: ROUTING_OUTCOME_CODES.fallback,
    },
  });
  await insertUsage({
    ...auto,
    created_at: secondHour,
    cost: 29,
    cancelled: true,
    routingMetadata: {
      ...routed,
      session_id: '',
      task_type: 999,
      routing_outcome: ROUTING_OUTCOME_CODES.unavailable,
    },
  });
  await insertUsage({
    ...auto,
    created_at: secondHour,
    cost: 3,
    model: 'auto-routing/classifier',
    routingMetadata: { auto_model_id: efficient.auto_model_id, session_id: 'classifier-only' },
  });
  await insertUsage({
    organization_id: org.id,
    created_at: secondHour,
    cost: 31,
    withMetadata: false,
  });
  await insertUsage({
    organization_id: org.id,
    created_at: secondHour,
    cost: 37,
    requested_model: null,
  });
  await insertUsage({
    organization_id: org.id,
    created_at: secondHour,
    cost: 41,
    routingMetadata: { auto_model_id: custom.auto_model_id },
  });
  await insertUsage({ organization_id: org.id, created_at: secondHour, cost: 43 });
  for (const { id } of nonAnswerKinds) {
    await insertUsage({
      organization_id: org.id,
      created_at: secondHour,
      cost: 47,
      kilo_user_id: nonAnswerUser.id,
      routingMetadata: { api_kind_id: id, session_id: 'non-answer/session' },
    });
  }
  await insertUsage({
    ...auto,
    organization_id: otherOrg.id,
    created_at: secondHour,
    cost: 9_999,
  });
  await insertUsage({ ...auto, created_at: rangeEnd, cost: 9_999 });
  const demo = await createOrganization('Demo org');
  await db
    .update(organizations)
    .set({ settings: demoOrganizationSettings(new Date()) })
    .where(eq(organizations.id, demo.id));
  for (const excluded of [demo.id, randomUUID()]) {
    await insertUsage({ ...auto, organization_id: excluded, created_at: secondHour, cost: 9_999 });
  }

  for (const hour of [firstHour, secondHour]) {
    await rebuildUsageHourlyHour(hour, { db });
    await rebuildAutoRoutingUsageHour(hour, { db });
  }

  const scope = sql`u.organization_numeric_id = ${org.organization_numeric_id}
    AND u.hour >= ${firstHour} AND u.hour < ${rangeEnd}`;
  const {
    rows: [totals],
  } = await db.execute(sql`
    SELECT sum(request_count)::text AS requests, sum(cost_microdollars)::text AS billed
    FROM auto_routing_usage_hourly u WHERE ${scope}
  `);
  expect(totals).toEqual({ requests: '8', billed: '156' });

  const {
    rows: [base],
  } = await db.execute(sql`
    SELECT sum(request_count)::text AS requests, sum(cost_microdollars)::text AS billed
    FROM usage_hourly u WHERE ${scope} AND ${isAutoRoutingUsageRollupRow(sql`u.auto_model_id`, sql`u.model_id`)}
  `);
  expect(totals).toMatchObject(base);
  const {
    rows: [reconciled],
  } = await db.execute(sql`
    SELECT sum(request_count)::text AS requests, sum(cost_microdollars)::text AS billed
    FROM (
      SELECT request_count, cost_microdollars FROM usage_hourly u
      WHERE ${scope} AND NOT ${isAutoRoutingUsageRollupRow(sql`u.auto_model_id`, sql`u.model_id`)}
      UNION ALL
      SELECT request_count, cost_microdollars FROM auto_routing_usage_hourly u WHERE ${scope}
    ) traffic
  `);
  expect(reconciled).toEqual({ requests: '13', billed: '361' });
  const {
    rows: [compatibility],
  } = await db.execute(sql`
    SELECT count(*)::int AS compatible
    FROM auto_routing_usage_hourly_hours r
    JOIN usage_hourly_hours g ON g.hour = r.hour AND g.built_at = r.general_usage_built_at
    WHERE r.general_usage_matches
  `);
  expect(compatibility).toEqual({ compatible: 2 });
  const sameCell = await db
    .select()
    .from(auto_routing_usage_hourly)
    .where(eq(auto_routing_usage_hourly.hour, firstHour));
  expect(sameCell).toHaveLength(1);
  expect(sameCell[0]).toMatchObject({ request_count: 2, cost_microdollars: 24 });
  // Request-level outcomes and picked pairs do not split the hourly grain.
  const { rows: labelled } = await db.execute(sql`
    SELECT request_count, cost_microdollars::int AS cost FROM auto_routing_usage_hourly
    WHERE hour = ${secondHour} AND task_type = ${TASK_TYPE_CODES.debugging}
      AND organization_numeric_id = ${org.organization_numeric_id}
    ORDER BY cost
  `);
  expect(labelled).toEqual([
    { request_count: 1, cost: 19 },
    { request_count: 2, cost: 40 },
  ]);
  const { rows: orgs } = await db.execute(sql`
    SELECT DISTINCT organization_numeric_id FROM auto_routing_usage_hourly ORDER BY 1
  `);
  expect(orgs).toEqual(
    [org.organization_numeric_id, otherOrg.organization_numeric_id].map(
      organization_numeric_id => ({ organization_numeric_id })
    )
  );

  const { rows: aliases } = await db.execute(sql`
    SELECT auto_model_id, sum(request_count)::int AS requests
    FROM auto_routing_usage_hourly u WHERE ${scope} GROUP BY auto_model_id ORDER BY auto_model_id
  `);
  expect(aliases).toEqual([
    { auto_model_id: efficient.auto_model_id, requests: 7 },
    { auto_model_id: custom.auto_model_id, requests: 1 },
  ]);

  // The classifier keeps its billed spend in the shared cost measure.
  const { rows: labels } = await db.execute(sql`
    SELECT task_type, subtask_type, sum(request_count)::int AS requests,
      sum(cost_microdollars)::int AS billed
    FROM auto_routing_usage_hourly u WHERE ${scope}
    GROUP BY 1, 2 ORDER BY 1, 2
  `);
  expect(labels).toEqual([
    {
      task_type: TASK_TYPE_CODES.debugging,
      subtask_type: SUBTASK_TYPE_CODES.bug_fixing,
      requests: 5,
      billed: 83,
    },
    { task_type: null, subtask_type: SUBTASK_TYPE_CODES.bug_fixing, requests: 1, billed: 29 },
    { task_type: null, subtask_type: null, requests: 2, billed: 44 },
  ]);
});

test('merges unmapped users and excludes unmapped and sales demo organizations with routing measures', async () => {
  const org = await createOrganization('Routing merge org');
  const demo = await createOrganization('Routing merge demo');
  await db
    .update(organizations)
    .set({ settings: demoOrganizationSettings(new Date()) })
    .where(eq(organizations.id, demo.id));
  const [auto] = await db
    .insert(auto_model)
    .values({ auto_model: 'kilo-auto/efficient' })
    .returning();
  const routingMetadata = {
    auto_model_id: auto.auto_model_id,
    routing_outcome: ROUTING_OUTCOME_CODES.auto,
  };
  const unknownOrg = randomUUID();
  await insertUsage({
    created_at: FIRST,
    kilo_user_id: 'anon:198.51.100.1',
    cost: 100,
    input_tokens: 10,
    output_tokens: 4,
    cache_write_tokens: 1,
    cache_hit_tokens: 2,
    latency: 5.4,
    generation_time: 2.6,
    routingMetadata,
  });
  await insertUsage({
    created_at: FIRST,
    kilo_user_id: 'anon:198.51.100.2',
    cost: 200,
    input_tokens: 20,
    output_tokens: 8,
    cache_write_tokens: 3,
    cache_hit_tokens: 4,
    latency: 7.1,
    generation_time: 3.2,
    routingMetadata,
  });
  await insertUsage({
    created_at: FIRST,
    organization_id: org.id,
    cost: 300,
    routingMetadata,
  });
  for (const excludedOrg of [unknownOrg, demo.id]) {
    await insertUsage({
      created_at: FIRST,
      organization_id: excludedOrg,
      cost: 9_999,
      routingMetadata,
    });
  }

  await rebuildUsageHourlyHour(FIRST, { db });
  expect(await rebuildAutoRoutingUsageHour(FIRST, { db })).toBe(2);

  const { rows: anonymous } = await db.execute<{
    rows: number;
    requests: number;
    input_tokens: string;
    output_tokens: string;
    cache_write_tokens: string;
    cache_hit_tokens: string;
    cost: string;
    market_cost: string;
    latency_ms_sum: string;
    latency_count: number;
    generation_time_ms_sum: string;
    generation_time_count: number;
    auto_answer_count: number;
    auto_answer_cost: string;
  }>(sql`
    SELECT count(*)::int AS rows, sum(request_count)::int AS requests,
      sum(input_tokens)::text AS input_tokens, sum(output_tokens)::text AS output_tokens,
      sum(cache_write_tokens)::text AS cache_write_tokens,
      sum(cache_hit_tokens)::text AS cache_hit_tokens,
      sum(cost_microdollars)::text AS cost,
      sum(market_cost_microdollars)::text AS market_cost,
      sum(latency_ms_sum)::text AS latency_ms_sum, sum(latency_count)::int AS latency_count,
      sum(generation_time_ms_sum)::text AS generation_time_ms_sum,
      sum(generation_time_count)::int AS generation_time_count,
      sum(auto_answer_count)::int AS auto_answer_count,
      sum(auto_answer_cost_microdollars)::text AS auto_answer_cost
    FROM auto_routing_usage_hourly
    WHERE user_numeric_id IS NULL
  `);
  expect(anonymous[0]).toEqual({
    rows: 1,
    requests: 2,
    input_tokens: '30',
    output_tokens: '12',
    cache_write_tokens: '4',
    cache_hit_tokens: '6',
    cost: '300',
    market_cost: '0',
    latency_ms_sum: '12',
    latency_count: 2,
    generation_time_ms_sum: '6',
    generation_time_count: 2,
    auto_answer_count: 2,
    auto_answer_cost: '300',
  });

  const { rows: totals } = await db.execute<{
    rows: number;
    requests: number;
    cost: string;
  }>(sql`
    SELECT count(*)::int AS rows, sum(request_count)::int AS requests,
      sum(cost_microdollars)::text AS cost
    FROM auto_routing_usage_hourly
  `);
  expect(totals[0]).toEqual({ rows: 2, requests: 3, cost: '600' });
  const { rows: markers } = await db.execute<{ general_usage_matches: boolean }>(sql`
    SELECT general_usage_matches FROM auto_routing_usage_hourly_hours WHERE hour = ${FIRST}
  `);
  expect(markers[0]).toEqual({ general_usage_matches: true });
});

type PlanNode = {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
};

function collectPlanNodes(value: unknown, nodes: PlanNode[] = []): PlanNode[] {
  if (Array.isArray(value)) {
    for (const item of value) collectPlanNodes(item, nodes);
    return nodes;
  }
  if (value === null || typeof value !== 'object') return nodes;
  const record = value as Record<string, unknown>;
  if (typeof record['Node Type'] === 'string') nodes.push(record as PlanNode);
  for (const [key, child] of Object.entries(record)) {
    if (key !== 'Node Type') collectPlanNodes(child, nodes);
  }
  return nodes;
}

test('pre-aggregates routing slices before joining user and organization lookups', async () => {
  const org = await createOrganization('Routing plan org');
  const [auto] = await db
    .insert(auto_model)
    .values({ auto_model: 'kilo-auto/efficient' })
    .returning();
  const rawRows = 25;
  for (let index = 0; index < rawRows; index++) {
    await insertUsage({
      created_at: FIRST,
      organization_id: org.id,
      cost: 100 + index,
      routingMetadata: { auto_model_id: auto.auto_model_id },
    });
  }

  const query = aggregateRoutingSlice(FIRST, SECOND, { start: FIRST, end: SECOND });
  const { rows } = await db.execute<{ 'QUERY PLAN': unknown }>(sql`
    EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${query}
  `);
  const rawPlan = rows[0]?.['QUERY PLAN'];
  const parsedPlan = typeof rawPlan === 'string' ? JSON.parse(rawPlan) : rawPlan;
  const nodes = collectPlanNodes(parsedPlan);
  const containsLookup = (node: PlanNode): boolean =>
    node['Relation Name'] === 'kilocode_users' ||
    node['Relation Name'] === 'organizations' ||
    (node.Plans ?? []).some(containsLookup);
  const lookupJoins = nodes.filter(
    node =>
      (node['Node Type']?.includes('Join') || node['Node Type'] === 'Nested Loop') &&
      containsLookup(node)
  );
  expect(lookupJoins.length).toBeGreaterThan(0);
  for (const join of lookupJoins) {
    const joinWork = (join['Actual Rows'] ?? 0) * (join['Actual Loops'] ?? 1);
    expect(joinWork).toBeLessThanOrEqual(1);
  }
});

const largeOrgQa = process.env.AUTO_ROUTING_USAGE_LARGE_ORG_QA === '1' ? test : test.skip;
largeOrgQa(
  'measures a synthetic busy source hour through the hourly writer',
  async () => {
    const start = '2026-11-10T07:00:00.000Z';
    const organization = await createOrganization('Writer QA org');
    const users = 4_000;
    const callsPerUser = 200;
    for (let offset = 0; offset < users; offset += 500) {
      await db
        .insert(kilocode_users)
        .values(
          Array.from({ length: 500 }, (_, index) =>
            defineTestUserInsert({ id: `writer-qa/${offset + index}` })
          )
        );
    }
    const [strategy, custom] = await db
      .insert(auto_model)
      .values([{ auto_model: 'kilo-auto/efficient' }, { auto_model: 'kilo-auto/custom/fixture' }])
      .returning();

    await db.execute(sql`
      WITH fixture AS (
        SELECT 'writer-qa/' || user_number AS user_id,
          user_number % 10 AS kind, call_number
        FROM generate_series(0, ${users - 1}::int) AS user_number
        CROSS JOIN generate_series(0, ${callsPerUser - 1}::int) AS call_number
      ), added_usage AS (
        INSERT INTO microdollar_usage (
          kilo_user_id, organization_id, cost, input_tokens, output_tokens, cache_write_tokens,
          cache_hit_tokens, created_at, requested_model, model, provider, inference_provider, project_id
        )
        SELECT user_id, ${organization.id}, kind + 1, 10, 5, 0, 0,
          ${start}::timestamptz + call_number * interval '18 seconds', 'fixture/model',
          CASE WHEN kind = 0 THEN 'auto-routing/classifier' ELSE 'fixture/model' END,
          'provider-' || (call_number % 2), 'inference-' || (call_number % 3),
          'fixture/project/' || (call_number % 12)
        FROM fixture
        RETURNING id, created_at, kilo_user_id
      ), metadata_fixture AS (
        SELECT id, created_at, split_part(kilo_user_id, '/', 2)::int % 10 AS kind
        FROM added_usage
      )
      INSERT INTO microdollar_usage_metadata (
        id, created_at, auto_model_id, task_type, subtask_type, routing_outcome,
        is_user_byok, is_free, market_cost
      )
      SELECT id, created_at,
        CASE WHEN kind BETWEEN 1 AND 3 THEN ${strategy.auto_model_id}::integer
          WHEN kind = 5 THEN ${custom.auto_model_id}::integer END,
        CASE WHEN kind BETWEEN 1 AND 3 THEN 1 END,
        CASE WHEN kind BETWEEN 1 AND 3 THEN 1 END,
        CASE kind WHEN 1 THEN ${ROUTING_OUTCOME_CODES.fallback}::smallint
          WHEN 2 THEN ${ROUTING_OUTCOME_CODES.unavailable}::smallint
          WHEN 3 THEN ${ROUTING_OUTCOME_CODES.auto}::smallint END,
        (extract(minute FROM created_at)::int / 15) % 2 = 0,
        (extract(minute FROM created_at)::int / 15) % 2 = 1,
        2 * (kind + 1)
      FROM metadata_fixture
      WHERE kind <> 4
    `);
    // Use table statistics for the actual writer queries, as production does.
    await db.execute(
      sql`ANALYZE microdollar_usage; ANALYZE microdollar_usage_metadata; ANALYZE kilocode_users;`
    );
    const legacyStarted = performance.now();
    const legacy = await rebuildUsageHourlyHour(start, { db });
    const legacyMs = Math.round(performance.now() - legacyStarted);
    const started = performance.now();
    const routeRows = await rebuildAutoRoutingUsageHour(start, { db });
    const routingMs = Math.round(performance.now() - started);
    if ('stopped' in legacy) throw new Error('Generic hourly fixture did not complete');
    expect(legacy.slices).toBe(12);
    expect(routeRows).toBe((users / 2) * 12);
    const {
      rows: [totals],
    } = await db.execute(sql`
      SELECT sum(request_count)::int AS requests, sum(cost_microdollars)::int AS billed,
        sum(market_cost_microdollars)::int AS market,
        round(avg(pg_column_size(u)))::int AS mean_row_bytes
      FROM auto_routing_usage_hourly u WHERE hour = ${start} AND organization_numeric_id = ${organization.organization_numeric_id}
    `);
    const perKind = (users * callsPerUser) / 10;
    expect(totals).toMatchObject({
      requests: perKind * 5,
      billed: perKind * 16,
      market: perKind * 32,
    });
    const {
      rows: [parity],
    } = await db.execute(sql`
      SELECT (r.general_usage_matches AND r.general_usage_built_at = g.built_at) AS compatible
      FROM auto_routing_usage_hourly_hours r JOIN usage_hourly_hours g USING (hour)
      WHERE hour = ${start}
    `);
    expect(parity).toEqual({ compatible: true });
    console.log({
      inputCalls: users * callsPerUser,
      legacyRows: legacy.rows,
      legacyMs,
      routeRows,
      routingMs,
      totals,
    });
  },
  120_000
);
largeOrgQa(
  'measures stored routing growth and a 30-day daily grouping',
  async () => {
    const start = '2026-10-15T00:00:00.000Z';
    const end = '2026-11-14T00:00:00.000Z';
    const users = 500;
    const hours = 30 * 24;
    await db.execute(sql`
    INSERT INTO auto_routing_usage_hourly (
      hour, user_numeric_id, organization_numeric_id, auto_model_id, model_id, mode_id,
      task_type, subtask_type, request_count, cost_microdollars, error_count, cancelled_count, latency_count, generation_time_count,
      input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens, market_cost_microdollars,
      latency_ms_sum, generation_time_ms_sum
    )
    SELECT
      ${start}::timestamptz + hour_number * interval '1 hour',
      user_number, organization, CASE WHEN kind <> 3 THEN 1 END,
      CASE WHEN kind = 4 THEN 2 ELSE 1 END, 1,
      CASE WHEN kind < 3 THEN kind END, CASE WHEN kind < 3 THEN kind END,
      CASE WHEN kind < 4 THEN 2 ELSE 1 END, kind,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
    FROM (VALUES (1, ${users}::int), (2, 100), (NULL, 100)) AS org(organization, people)
    CROSS JOIN generate_series(1, org.people) AS user_number
    CROSS JOIN generate_series(0, ${hours - 1}::int) AS hour_number
    CROSS JOIN generate_series(1, 4) AS kind
    WHERE kind <> 3 AND user_number <= 400
      ORDER BY hour_number
  `);
    await db.execute(sql`ANALYZE auto_routing_usage_hourly`);

    const scope = sql`u.organization_numeric_id = 1
    AND u.hour >= ${start} AND u.hour < ${end} AND u.user_numeric_id IS NOT NULL`;
    const {
      rows: [growth],
    } = await db.execute(sql`
    SELECT count(*)::int AS hourly_rows,
      count(DISTINCT (hour, user_numeric_id, model_id, auto_model_id))::int AS legacy_groups,
      round(avg(pg_column_size(u)))::int AS mean_row_bytes
    FROM auto_routing_usage_hourly u WHERE ${scope}
  `);
    expect(growth).toMatchObject({
      hourly_rows: hours * 400 * 3,
      legacy_groups: hours * 400 * 2,
    });

    const timings = await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
      const selectedTier = sql`${scope} AND u.auto_model_id = 1`;
      const dailyStarted = performance.now();
      const {
        rows: [totals],
      } = await tx.execute(sql`
      SELECT count(DISTINCT day)::int AS days, count(*)::int AS cells,
        sum(requests)::int AS requests, sum(spend)::int AS spend
      FROM (
        SELECT to_char(u.hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, u.task_type,
          u.subtask_type, u.mode_id, u.model_id, sum(u.request_count) AS requests,
          sum(u.cost_microdollars) AS spend
        FROM auto_routing_usage_hourly u WHERE ${selectedTier}
        GROUP BY 1, 2, 3, 4, 5
      ) AS daily
    `);
      const dailyMs = Math.round(performance.now() - dailyStarted);
      expect(totals).toEqual({
        days: 30,
        cells: 30 * 3,
        requests: hours * 400 * 5,
        spend: hours * 400 * 7,
      });

      return { dailyMs };
    });
    const {
      rows: [storage],
    } = await db.execute(sql`
      SELECT pg_table_size('auto_routing_usage_hourly') AS table_bytes,
        pg_relation_size('"IDX_auto_routing_usage_hourly_hour"') AS hour_index_bytes,
        pg_relation_size('"IDX_auto_routing_usage_hourly_org_hour"') AS org_index_bytes
    `);
    console.log({ growth, storage, timings });
  },
  120_000
);

const FIRST = '2026-11-10T08:00:00.000Z';
const SECOND = '2026-11-10T09:00:00.000Z';
const THIRD = '2026-11-10T10:00:00.000Z';
const END = '2026-11-10T11:00:00.000Z';
const NOW = new Date('2026-11-10T14:00:00.000Z');

test('erasure keeps routing user attribution and exact organization totals through rebuilds', async () => {
  const org = await createOrganization('Routing erasure org');
  const deletedUser = await insertTestUser();
  const survivingUser = await insertTestUser();
  const auto = await db
    .insert(auto_model)
    .values({ auto_model: 'kilo-auto/efficient' })
    .returning();
  const routingMetadata = { auto_model_id: auto[0].auto_model_id };
  await insertUsage({
    created_at: FIRST,
    organization_id: org.id,
    kilo_user_id: deletedUser.id,
    cost: 101,
    routingMetadata,
  });
  await insertUsage({
    created_at: FIRST,
    organization_id: org.id,
    kilo_user_id: survivingUser.id,
    cost: 203,
    routingMetadata,
  });
  await rebuildUsageHourlyHour(FIRST, { db });
  await rebuildAutoRoutingUsageHour(FIRST, { db });

  const totals = sql`SELECT sum(cost_microdollars)::text AS cost,
    sum(request_count)::text AS requests,
    sum(cost_microdollars) FILTER (WHERE user_numeric_id = ${deletedUser.user_numeric_id})::text
      AS erased_cost,
    count(*) FILTER (WHERE user_numeric_id IS NULL)::int AS anonymous_rows
    FROM auto_routing_usage_hourly WHERE organization_numeric_id = ${org.organization_numeric_id}`;
  const before = await db.execute(totals);
  expect(before.rows[0]).toEqual({
    cost: '304',
    requests: '2',
    erased_cost: '101',
    anonymous_rows: 0,
  });
  await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, deletedUser.id));
  const afterErase = await db.execute(totals);
  expect(afterErase.rows[0]).toEqual(before.rows[0]);

  await db
    .delete(auto_routing_usage_hourly_hours)
    .where(eq(auto_routing_usage_hourly_hours.hour, FIRST));
  expect(
    await buildAutoRoutingUsageHours({
      db,
      now: NOW,
      deadline: Date.now() + 60_000,
      window: { start: FIRST, end: SECOND },
    })
  ).toMatchObject({ built: [FIRST], failed: [], overBudget: [], withoutTaskCoverage: [] });
  const afterRebuild = await db.execute(totals);
  expect(afterRebuild.rows[0]).toEqual(before.rows[0]);
});

test('rebuilds do not wait for an in-flight erasure and keep its user attribution', async () => {
  const org = await createOrganization('Routing concurrent erasure org');
  const deletedUser = await insertTestUser();
  const [auto] = await db
    .insert(auto_model)
    .values({ auto_model: 'kilo-auto/efficient' })
    .returning();
  await insertUsage({
    created_at: FIRST,
    organization_id: org.id,
    kilo_user_id: deletedUser.id,
    cost: 101,
    routingMetadata: { auto_model_id: auto.auto_model_id },
  });

  let release: () => void = () => {};
  let erased: () => void = () => {};
  let erasureFailed: (error: unknown) => void = () => {};
  const hold = new Promise<void>(resolve => {
    release = resolve;
  });
  const uncommitted = new Promise<void>((resolve, reject) => {
    erased = resolve;
    erasureFailed = reject;
  });
  const erasure = withWebAuthorityWriter(async tx => {
    await anonymizeCloudUserData(tx, deletedUser.id);
    erased();
    await hold;
  });
  void erasure.catch(erasureFailed);
  try {
    await uncommitted;
    await rebuildAutoRoutingUsageHour(FIRST, { db });
  } finally {
    release();
    await Promise.allSettled([erasure]);
  }
  await erasure;
  await rebuildAutoRoutingUsageHour(FIRST, { db });

  const { rows } = await db.execute(sql`SELECT sum(cost_microdollars)::text AS cost,
    sum(request_count)::text AS requests,
    count(*) FILTER (WHERE user_numeric_id = ${deletedUser.user_numeric_id})::int AS erased_rows
    FROM auto_routing_usage_hourly WHERE organization_numeric_id = ${org.organization_numeric_id}`);
  expect(rows[0]).toEqual({ cost: '101', requests: '1', erased_rows: 1 });
});

async function seedErasureOrgs() {
  const orgA = await createOrganization('Routing marker org A');
  const orgB = await createOrganization('Routing marker org B');
  const erased = await insertTestUser();
  const kept = await insertTestUser();
  const [auto] = await db
    .insert(auto_model)
    .values({ auto_model: 'kilo-auto/efficient' })
    .returning();
  const routingMetadata = { auto_model_id: auto.auto_model_id };
  for (const [created_at, org, user, cost] of [
    [FIRST, orgA, erased, 101],
    [FIRST, orgB, kept, 307],
    [SECOND, orgA, erased, 211],
    [SECOND, orgB, erased, 401],
  ] as const) {
    await insertUsage({
      created_at,
      organization_id: org.id,
      kilo_user_id: user.id,
      cost,
      routingMetadata,
    });
  }
  const orgTotals = async () =>
    (
      await db.execute(sql`SELECT organization_numeric_id AS org,
        sum(cost_microdollars)::text AS cost,
        count(*) FILTER (WHERE user_numeric_id = ${erased.user_numeric_id})::int AS erased_rows
      FROM auto_routing_usage_hourly
      WHERE organization_numeric_id IN (${orgA.organization_numeric_id}, ${orgB.organization_numeric_id})
      GROUP BY 1 ORDER BY 1`)
    ).rows;
  const expected = [
    { org: orgA.organization_numeric_id, cost: '312', erased_rows: 2 },
    { org: orgB.organization_numeric_id, cost: '708', erased_rows: 1 },
  ].sort((a, b) => a.org - b.org);
  return { erased, kept, orgTotals, expected };
}

const markers = async () =>
  (
    await db.execute(sql`SELECT r.hour, r.general_usage_matches AS matches,
      r.general_usage_built_at = g.built_at AS current
    FROM auto_routing_usage_hourly_hours r JOIN usage_hourly_hours g USING (hour) ORDER BY r.hour`)
  ).rows.map(row => ({ matches: row.matches, current: row.current }));

test('compatibility markers stay accurate across build, erase, retry and full rebuild', async () => {
  const { erased, orgTotals, expected } = await seedErasureOrgs();
  const window = { start: FIRST, end: THIRD, retryUnmatched: true };
  const build = () =>
    buildAutoRoutingUsageHours({ db, now: NOW, deadline: Date.now() + 60_000, window });
  for (const hour of [FIRST, SECOND]) await rebuildUsageHourlyHour(hour, { db });
  expect((await build()).built).toEqual([SECOND, FIRST]);
  expect(await markers()).toEqual([
    { matches: true, current: true },
    { matches: true, current: true },
  ]);

  await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, erased.id));
  expect(await orgTotals()).toEqual(expected);
  expect(await build()).toMatchObject({ built: [], withoutTaskCoverage: [] });

  for (const hour of [FIRST, SECOND]) await rebuildUsageHourlyHour(hour, { db });
  expect(await build()).toMatchObject({ built: [SECOND, FIRST], withoutTaskCoverage: [] });
  expect(await markers()).toEqual([
    { matches: true, current: true },
    { matches: true, current: true },
  ]);
  expect(await orgTotals()).toEqual(expected);
  const { rows } = await db.execute(
    sql`SELECT count(*)::int AS n FROM usage_hourly WHERE user_numeric_id = ${erased.user_numeric_id}`
  );
  expect(rows[0].n).toBeGreaterThan(0);
});

test('concurrent erasures of users who blocked each other complete without deadlock', async () => {
  const { erased, kept, orgTotals, expected } = await seedErasureOrgs();
  await db
    .update(kilocode_users)
    .set({ blocked_by_kilo_user_id: erased.id, blocked_reason: 'abuse' })
    .where(eq(kilocode_users.id, kept.id));
  await db
    .update(kilocode_users)
    .set({ blocked_by_kilo_user_id: kept.id, blocked_reason: 'abuse' })
    .where(eq(kilocode_users.id, erased.id));
  for (const hour of [FIRST, SECOND]) await rebuildAutoRoutingUsageHour(hour, { db });

  const erase = (id: string) => withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, id));
  const rebuild = (hour: string) => rebuildAutoRoutingUsageHour(hour, { db });
  const results = await Promise.allSettled([
    erase(erased.id),
    erase(kept.id),
    rebuild(FIRST),
    rebuild(SECOND),
  ]);
  expect(
    results.map(result =>
      result.status === 'rejected' ? String((result.reason as Error).cause) : 'ok'
    )
  ).toEqual(['ok', 'ok', 'ok', 'ok']);
  expect(await orgTotals()).toEqual(expected);
  const { rows } = await db.execute(sql`SELECT count(*)::int AS n FROM auto_routing_usage_hourly
    WHERE user_numeric_id = ${kept.user_numeric_id}`);
  expect(rows[0].n).toBe(1);
});

test('an hour built after erasure keeps the erased user and passes the compatibility check', async () => {
  const { erased, orgTotals, expected } = await seedErasureOrgs();
  await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, erased.id));
  for (const hour of [FIRST, SECOND]) {
    await rebuildUsageHourlyHour(hour, { db });
    await rebuildAutoRoutingUsageHour(hour, { db });
  }
  expect(await orgTotals()).toEqual(expected);
  expect(await markers()).toEqual([
    { matches: true, current: true },
    { matches: true, current: true },
  ]);
});

test('backfills missing settled routing hours including empty ones independently of generic coverage', async () => {
  await rebuildUsageHourlyHour(FIRST, { db });
  expect(await getAutoRoutingUsageCoverage()).toBeNull();
  await rebuildAutoRoutingUsageHour(FIRST, { db });
  await rebuildAutoRoutingUsageHour(THIRD, { db });
  expect(await getAutoRoutingUsageCoverage()).toEqual({ startDate: THIRD, endDate: END });
  const input = {
    db,
    now: NOW,
    deadline: Date.now() + 60_000,
    window: { start: '2026-11-10T08:00:00+00:00', end: END },
  };
  expect(await buildAutoRoutingUsageHours(input)).toEqual({
    built: [SECOND],
    failed: [],
    overBudget: [],
    remaining: [],
    resumeEnd: null,
    withoutTaskCoverage: [SECOND, THIRD],
  });
  expect(await getAutoRoutingUsageCoverage()).toEqual({ startDate: FIRST, endDate: END });
  expect(
    (await db.select().from(auto_routing_usage_hourly_hours)).map(marker => marker.rows)
  ).toEqual([0, 0, 0]);
  await rebuildUsageHourlyHour(FIRST, { db });
  expect(await getAutoRoutingUsageCoverage()).toEqual({ startDate: FIRST, endDate: END });
  expect((await db.select().from(usage_hourly_hours)).length).toBe(1);
  expect((await buildAutoRoutingUsageHours(input)).built).toEqual([FIRST]);
  expect((await buildAutoRoutingUsageHours(input)).built).toEqual([]);
});

test('certifies an empty routing subset without discarding general manual usage', async () => {
  await insertUsage({ created_at: FIRST, cost: 28, market_cost: 40 });
  await rebuildUsageHourlyHour(FIRST, { db });
  await rebuildAutoRoutingUsageHour(FIRST, { db });
  const [general] = await db.select().from(usage_hourly_hours);
  const [routing] = await db.select().from(auto_routing_usage_hourly_hours);
  expect(routing).toMatchObject({
    rows: 0,
    general_usage_built_at: general.built_at,
    general_usage_matches: true,
  });
  expect(await db.select().from(usage_hourly)).toMatchObject([
    { request_count: 1, cost_microdollars: 28, market_cost_microdollars: 40 },
  ]);
});

const autoAnswerTotals = async (hour: string) =>
  (
    await db.execute(sql`
      SELECT sum(auto_answer_count)::int AS answers,
        sum(auto_answer_cost_microdollars)::int AS answer_cost,
        sum(request_count)::int AS requests, sum(cost_microdollars)::int AS billed
      FROM auto_routing_usage_hourly WHERE hour = ${hour}
    `)
  ).rows[0];

// Written independently of the writer: confirmed built-in or Org Auto, billed to the caller
// at a positive cost, and with output unless the call succeeded.
const eligibleSourceTotals = async (hour: string) =>
  (
    await db.execute(sql`
      SELECT count(*)::int AS answers, COALESCE(sum(mu.cost), 0)::int AS answer_cost
      FROM microdollar_usage mu JOIN microdollar_usage_metadata meta ON meta.id = mu.id
      JOIN auto_model am ON am.auto_model_id = meta.auto_model_id
      WHERE mu.created_at >= ${hour}::timestamptz
        AND mu.created_at < ${hour}::timestamptz + interval '1 hour'
        AND am.auto_model IN (
          'kilo-auto/efficient', 'kilo-auto/frontier', 'kilo-auto/balanced', 'kilo-auto/org'
        )
        AND mu.cost > 0
        AND mu.model IS DISTINCT FROM 'auto-routing/classifier'
        AND meta.routing_outcome = ${ROUTING_OUTCOME_CODES.auto}
        AND meta.is_user_byok IS NOT TRUE AND meta.is_free IS NOT TRUE
        AND (NOT mu.has_error OR mu.output_tokens > 0)
    `)
  ).rows[0];

const builtVersions = async () =>
  (
    await db
      .select({
        hour: auto_routing_usage_hourly_hours.hour,
        rows: auto_routing_usage_hourly_hours.rows,
        version: auto_routing_usage_hourly_hours.build_version,
      })
      .from(auto_routing_usage_hourly_hours)
      .orderBy(auto_routing_usage_hourly_hours.hour)
  ).map(marker => ({ ...marker, hour: new Date(marker.hour).toISOString() }));

test('counts billed Auto answers and their cost in a mixed hour', async () => {
  const org = await createOrganization('Auto answer org');
  const otherUser = await insertTestUser();
  const [efficient] = await db
    .insert(auto_model)
    .values({ auto_model: 'kilo-auto/efficient' })
    .returning();
  const confirmed = {
    auto_model_id: efficient.auto_model_id,
    task_type: TASK_TYPE_CODES.debugging,
    routing_outcome: ROUTING_OUTCOME_CODES.auto,
  };
  const auto = { organization_id: org.id, routingMetadata: confirmed };
  // Counted: a successful answer and an error that still produced output, in different slices.
  await insertUsage({ ...auto, created_at: FIRST, cost: 100 });
  await insertUsage({
    ...auto,
    created_at: '2026-11-10T08:40:00.000Z',
    kilo_user_id: otherUser.id,
    cost: 40,
    has_error: true,
    output_tokens: 7,
  });
  // Billed in general usage, but not Auto answers.
  await insertUsage({ ...auto, created_at: FIRST, cost: 50, has_error: true, output_tokens: 0 });
  for (const routing_outcome of [
    ROUTING_OUTCOME_CODES.fallback,
    ROUTING_OUTCOME_CODES.unavailable,
    null,
  ]) {
    await insertUsage({
      ...auto,
      created_at: FIRST,
      cost: 23,
      routingMetadata: { ...confirmed, routing_outcome },
    });
  }
  await insertUsage({ ...auto, created_at: FIRST, cost: 31, is_user_byok: true });
  await insertUsage({ ...auto, created_at: FIRST, cost: 37, is_free: true });
  await insertUsage({ ...auto, created_at: FIRST, cost: 3, model: 'auto-routing/classifier' });
  await insertUsage({ organization_id: org.id, created_at: FIRST, cost: 41 });

  await rebuildUsageHourlyHour(FIRST, { db });
  await rebuildAutoRoutingUsageHour(FIRST, { db });
  const expected = { answers: 2, answer_cost: 140, requests: 9, billed: 330 };
  expect(await autoAnswerTotals(FIRST)).toEqual(expected);
  expect(await eligibleSourceTotals(FIRST)).toEqual({ answers: 2, answer_cost: 140 });
  // General usage totals and the parity check are unchanged by the new measures.
  expect(await markers()).toEqual([{ matches: true, current: true }]);
  const {
    rows: [general],
  } = await db.execute(sql`
    SELECT sum(request_count)::int AS requests, sum(cost_microdollars)::int AS billed
    FROM usage_hourly WHERE hour = ${FIRST}
  `);
  expect(general).toEqual({ requests: 10, billed: 371 });
  expect(await builtVersions()).toEqual([
    { hour: FIRST, rows: expect.any(Number), version: AUTO_ROUTING_USAGE_BUILD_VERSION },
  ]);

  // Rebuilding unchanged inputs, including after an erasure, keeps both measures.
  await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, otherUser.id));
  await rebuildAutoRoutingUsageHour(FIRST, { db });
  expect(await autoAnswerTotals(FIRST)).toEqual(expected);
  expect(await markers()).toEqual([{ matches: true, current: true }]);
});

test('counts only built-in Auto aliases, including Frontier and Balanced, and routed Org Auto with a positive cost', async () => {
  const aliases = await db
    .insert(auto_model)
    .values([
      { auto_model: 'kilo-auto/efficient' },
      { auto_model: 'kilo-auto/org' },
      { auto_model: 'kilo-auto/custom/my-pool' },
      { auto_model: 'kilo-auto/balanced' },
      { auto_model: 'kilo-auto/frontier' },
    ])
    .returning();
  const [efficient, org, customPool, balanced, frontier] = aliases.map(
    alias => alias.auto_model_id
  );
  const confirmed = (auto_model_id: number) => ({
    routingMetadata: { auto_model_id, routing_outcome: ROUTING_OUTCOME_CODES.auto },
  });
  // Two counted Efficient answers and a $0 one share one row across three slices.
  await insertUsage({ ...confirmed(efficient), created_at: FIRST, cost: 100 });
  await insertUsage({ ...confirmed(efficient), created_at: '2026-11-10T08:20:00.000Z', cost: 40 });
  await insertUsage({ ...confirmed(efficient), created_at: '2026-11-10T08:40:00.000Z', cost: 0 });
  // Org Auto routed through a built-in tier counts; a fixed Org Auto model has no outcome.
  await insertUsage({ ...confirmed(org), created_at: FIRST, cost: 60 });
  await insertUsage({
    created_at: FIRST,
    cost: 80,
    routingMetadata: { auto_model_id: org, routing_outcome: null },
  });
  await insertUsage({ ...confirmed(customPool), created_at: FIRST, cost: 70 });
  // Balanced and Frontier count with the other built-in tiers.
  await insertUsage({ ...confirmed(balanced), created_at: FIRST, cost: 30 });
  await insertUsage({ ...confirmed(frontier), created_at: FIRST, cost: 50 });

  await rebuildAutoRoutingUsageHour(FIRST, { db });
  expect(await autoAnswerTotals(FIRST)).toEqual({
    answers: 5,
    answer_cost: 280,
    requests: 8,
    billed: 430,
  });
  expect(await eligibleSourceTotals(FIRST)).toEqual({ answers: 5, answer_cost: 280 });
  const rows = await db
    .select({
      auto_model_id: auto_routing_usage_hourly.auto_model_id,
      requests: auto_routing_usage_hourly.request_count,
      answers: auto_routing_usage_hourly.auto_answer_count,
      answer_cost: auto_routing_usage_hourly.auto_answer_cost_microdollars,
    })
    .from(auto_routing_usage_hourly)
    .orderBy(auto_routing_usage_hourly.auto_model_id);
  expect(rows).toEqual([
    { auto_model_id: efficient, requests: 3, answers: 2, answer_cost: 140 },
    { auto_model_id: org, requests: 2, answers: 1, answer_cost: 60 },
    { auto_model_id: customPool, requests: 1, answers: 0, answer_cost: 0 },
    { auto_model_id: balanced, requests: 1, answers: 1, answer_cost: 30 },
    { auto_model_id: frontier, requests: 1, answers: 1, answer_cost: 50 },
  ]);
});

test('versions every completed hour, including empty ones, for per-report minimums', async () => {
  const [efficient] = await db
    .insert(auto_model)
    .values({ auto_model: 'kilo-auto/efficient' })
    .returning();
  await insertUsage({
    created_at: SECOND,
    routingMetadata: {
      auto_model_id: efficient.auto_model_id,
      routing_outcome: ROUTING_OUTCOME_CODES.auto,
    },
  });
  // Hours from before build versions keep the column default and lack the answer measures.
  await db.insert(auto_routing_usage_hourly_hours).values({ hour: THIRD, rows: 0 });
  await rebuildAutoRoutingUsageHour(FIRST, { db });
  await rebuildAutoRoutingUsageHour(SECOND, { db });
  expect(await builtVersions()).toEqual([
    { hour: FIRST, rows: 0, version: AUTO_ROUTING_USAGE_BUILD_VERSION },
    { hour: SECOND, rows: 1, version: AUTO_ROUTING_USAGE_BUILD_VERSION },
    { hour: THIRD, rows: 0, version: 1 },
  ]);
  expect(await autoAnswerTotals(SECOND)).toMatchObject({ answers: 1, answer_cost: 100 });

  const savingsHours = async () =>
    (
      await db
        .select({ hour: auto_routing_usage_hourly_hours.hour })
        .from(auto_routing_usage_hourly_hours)
        .where(
          gte(auto_routing_usage_hourly_hours.build_version, AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION)
        )
        .orderBy(auto_routing_usage_hourly_hours.hour)
    ).map(({ hour }) => new Date(hour).toISOString());
  expect(await savingsHours()).toEqual([FIRST, SECOND]);
  // A later build version for an unrelated change still meets the savings minimum.
  await db
    .update(auto_routing_usage_hourly_hours)
    .set({ build_version: AUTO_ROUTING_USAGE_BUILD_VERSION + 1 })
    .where(eq(auto_routing_usage_hourly_hours.hour, SECOND));
  expect(await savingsHours()).toEqual([FIRST, SECOND]);
  expect(await autoAnswerTotals(SECOND)).toMatchObject({ answers: 1, answer_cost: 100 });

  // Rebuilding an hour built before versioning records the current build version.
  await rebuildAutoRoutingUsageHour(THIRD, { db });
  expect(await builtVersions()).toContainEqual({
    hour: THIRD,
    rows: 0,
    version: AUTO_ROUTING_USAGE_BUILD_VERSION,
  });
});

test('retains same-hour metadata across slice boundaries and marks an unreconciled hour', async () => {
  const [tier] = await db
    .insert(auto_model)
    .values({ auto_model: 'kilo-auto/frontier' })
    .returning();
  await insertUsage({
    created_at: '2026-11-10T08:05:00.000Z',
    metadataCreatedAt: '2026-11-10T08:04:59.999Z',
    routingMetadata: { auto_model_id: tier.auto_model_id, task_type: TASK_TYPE_CODES.debugging },
  });
  await rebuildUsageHourlyHour(FIRST, { db });
  await rebuildAutoRoutingUsageHour(FIRST, { db });
  expect(await db.select().from(auto_routing_usage_hourly)).toMatchObject([
    { task_type: TASK_TYPE_CODES.debugging, auto_model_id: tier.auto_model_id },
  ]);
  expect(await db.select().from(auto_routing_usage_hourly_hours)).toMatchObject([
    { general_usage_matches: false },
  ]);
  expect(await getAutoRoutingUsageCoverage()).toEqual({ startDate: FIRST, endDate: SECOND });
});

test('proves parity at the shared dimension grain and replaces stale compatibility after a repair', async () => {
  const [tier] = await db
    .insert(auto_model)
    .values({ auto_model: 'kilo-auto/efficient' })
    .returning();
  for (const [project, cost] of [
    ['one', 10],
    ['two', 20],
  ] as const) {
    await insertUsage({
      created_at: FIRST,
      project_id: project,
      cost,
      market_cost: cost * 2,
      routingMetadata: { auto_model_id: tier.auto_model_id },
    });
  }
  // The exact served classifier belongs in routing even if older metadata has no alias.
  await insertUsage({
    created_at: FIRST,
    model: 'auto-routing/classifier',
    cost: 3,
    withMetadata: false,
  });
  await rebuildUsageHourlyHour(FIRST, { db });
  await rebuildAutoRoutingUsageHour(FIRST, { db });
  const compatible = async () => {
    const { rows } = await db.execute(sql`
      SELECT 1 FROM auto_routing_usage_hourly_hours r JOIN usage_hourly_hours g
        ON g.hour = r.hour AND g.built_at = r.general_usage_built_at
      WHERE r.hour = ${FIRST} AND r.general_usage_matches
    `);
    return rows.length === 1;
  };
  expect(await compatible()).toBe(true);
  expect(await db.select().from(auto_routing_usage_hourly)).toEqual(
    expect.arrayContaining([expect.objectContaining({ auto_model_id: null, cost_microdollars: 3 })])
  );

  await db.transaction(async tx => {
    // Same grand total, different per-project market cost. A grand-total check would pass.
    await tx.execute(sql`
      UPDATE usage_hourly SET market_cost_microdollars = 60 - market_cost_microdollars
      WHERE hour = ${FIRST} AND auto_model_id IS NOT NULL
    `);
    await tx
      .update(usage_hourly_hours)
      .set({ built_at: sql`clock_timestamp()` })
      .where(eq(usage_hourly_hours.hour, FIRST));
  });
  expect(await compatible()).toBe(false);
  await rebuildAutoRoutingUsageHour(FIRST, { db });
  expect(await db.select().from(auto_routing_usage_hourly_hours)).toMatchObject([
    { general_usage_matches: false },
  ]);
  const older = '2026-11-10T07:00:00.000Z';
  await rebuildUsageHourlyHour(older, { db });
  const input = {
    db,
    now: NOW,
    deadline: Date.now() + 60_000,
    window: { start: older, end: SECOND },
  };
  expect(await buildAutoRoutingUsageHours(input)).toEqual({
    built: [older],
    failed: [],
    overBudget: [],
    remaining: [],
    resumeEnd: null,
    withoutTaskCoverage: [FIRST],
  });
  expect(
    await buildAutoRoutingUsageHours({
      ...input,
      window: { ...input.window, retryUnmatched: true },
    })
  ).toMatchObject({
    built: [FIRST],
    withoutTaskCoverage: [FIRST],
  });
  await rebuildUsageHourlyHour(FIRST, { db });
  expect((await buildAutoRoutingUsageHours(input)).built).toEqual([FIRST]);
  expect(await compatible()).toBe(true);
  expect((await buildAutoRoutingUsageHours(input)).built).toEqual([]);
});

test('stores classifier usage without a saved Auto alias under a NULL auto_model_id', async () => {
  // Legacy classifier calls carry no alias: some have no metadata row, others
  // metadata without `auto_model_id`. The served classifier model admits both.
  await insertUsage({
    created_at: FIRST,
    model: 'auto-routing/classifier',
    cost: 3,
    withMetadata: false,
  });
  await insertUsage({ created_at: FIRST, model: 'auto-routing/classifier', cost: 5 });
  await rebuildUsageHourlyHour(FIRST, { db });
  await rebuildAutoRoutingUsageHour(FIRST, { db });

  expect(
    await db
      .select({
        auto_model_id: auto_routing_usage_hourly.auto_model_id,
        request_count: auto_routing_usage_hourly.request_count,
        cost_microdollars: auto_routing_usage_hourly.cost_microdollars,
      })
      .from(auto_routing_usage_hourly)
  ).toEqual([{ auto_model_id: null, request_count: 2, cost_microdollars: 8 }]);
  expect(await db.select().from(auto_routing_usage_hourly_hours)).toMatchObject([
    { rows: 1, general_usage_matches: true },
  ]);
  const { rows: columns } = await db.execute<{ is_nullable: string }>(sql`
    SELECT is_nullable FROM information_schema.columns
    WHERE table_name = 'auto_routing_usage_hourly' AND column_name = 'auto_model_id'
  `);
  expect(columns).toEqual([{ is_nullable: 'YES' }]);
});

test('resumes an explicit retry past a newer persistent mismatch', async () => {
  for (const hour of [FIRST, SECOND]) {
    await rebuildUsageHourlyHour(hour, { db });
    await insertUsage({ created_at: hour, model: 'auto-routing/classifier' });
    await rebuildAutoRoutingUsageHour(hour, { db });
  }
  // Repair only the older source hour, leaving its compared general version intact.
  await db.delete(microdollar_usage).where(eq(microdollar_usage.created_at, FIRST));

  const startTime = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(startTime);
  const transaction = db.transaction.bind(db);
  const transactions = jest.spyOn(db, 'transaction').mockImplementation(async (run, config) => {
    const result = await transaction(run, config);
    // The inventory and newest-hour transactions have completed.
    if (transactions.mock.calls.length === 2) clock.mockReturnValue(startTime + 30_000);
    return result;
  });
  const window = { start: FIRST, end: THIRD, retryUnmatched: true };
  const firstRun = await buildAutoRoutingUsageHours({
    db,
    now: NOW,
    deadline: startTime + 60_000,
    window,
  }).finally(() => {
    transactions.mockRestore();
    clock.mockRestore();
  });
  expect(firstRun).toMatchObject({ built: [SECOND], remaining: [FIRST], resumeEnd: SECOND });
  if (firstRun.resumeEnd === null) throw new Error('Expected a backfill continuation');

  const continued = await buildAutoRoutingUsageHours({
    db,
    now: NOW,
    deadline: Date.now() + 60_000,
    window: { ...window, end: firstRun.resumeEnd },
  });
  expect(continued).toMatchObject({
    built: [FIRST],
    remaining: [],
    resumeEnd: null,
    withoutTaskCoverage: [],
  });
});

test('serializes routing replacements and preserves a previous build on failure', async () => {
  await insertUsage({ created_at: FIRST, model: 'auto-routing/classifier', cost: 16 });
  await Promise.all([
    rebuildAutoRoutingUsageHour(FIRST, { db }),
    rebuildAutoRoutingUsageHour(FIRST, { db }),
  ]);
  const [original] = await db.select().from(auto_routing_usage_hourly_hours);
  expect(original.rows).toBe(1);
  expect(await db.select().from(auto_routing_usage_hourly)).toHaveLength(1);
  await insertUsage({ created_at: FIRST, model: 'auto-routing/classifier', cost: 1 });
  await db.execute(sql`
    CREATE FUNCTION fail_routing_insert() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'fixture rejects routing write'; END; $$;
  `);
  try {
    await db.execute(sql`
      CREATE TRIGGER fail_routing_insert BEFORE INSERT ON auto_routing_usage_hourly
      FOR EACH ROW EXECUTE FUNCTION fail_routing_insert()
    `);
    await expect(rebuildAutoRoutingUsageHour(FIRST, { db })).rejects.toThrow();
    const [row] = await db.select().from(auto_routing_usage_hourly);
    expect(row.cost_microdollars).toBe(16);
    expect(await db.select().from(auto_routing_usage_hourly_hours)).toEqual([original]);
  } finally {
    await db.execute(sql`DROP TRIGGER IF EXISTS fail_routing_insert ON auto_routing_usage_hourly`);
    await db.execute(sql`DROP FUNCTION fail_routing_insert()`);
  }
});

async function waitForLockWaiters(count: number, stop: () => boolean = () => false) {
  for (let attempt = 0; attempt < 500 && !stop(); attempt++) {
    const { rows } = await db.execute<{ waiting: number }>(
      sql`SELECT count(DISTINCT locks.pid)::int AS waiting
        FROM pg_locks locks
        JOIN pg_stat_activity activity ON activity.pid = locks.pid
        WHERE NOT locks.granted AND activity.datname = current_database()`
    );
    if (rows[0].waiting >= count) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (!stop()) throw new Error(`Expected ${count} lock waiters`);
}

// Runs every statement, then rethrows the first failure.
async function executeEach(statements: SQL[]) {
  let failure: unknown;
  for (const statement of statements) {
    try {
      await db.execute(statement);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
}

test('an overlapping same-hour rebuild replaces the committed rows and marker', async () => {
  await insertUsage({ created_at: FIRST, model: 'auto-routing/classifier', cost: 16 });
  // Commit the lookup dictionary rows first, so neither rebuild waits on the
  // other's uncommitted lookup inserts.
  await rebuildAutoRoutingUsageHour(FIRST, { db });
  // The first rebuild to write its marker waits on a test-held lock, after it
  // has replaced the hour's rows but before it commits.
  await db.execute(sql`CREATE SEQUENCE routing_marker_gate`);
  await db.execute(sql`
    CREATE FUNCTION hold_first_routing_marker() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN
      IF nextval('routing_marker_gate') = 1 THEN PERFORM pg_advisory_xact_lock(911001); END IF;
      RETURN NEW;
    END; $$;
  `);
  await db.execute(sql`
    CREATE TRIGGER hold_first_routing_marker BEFORE INSERT ON auto_routing_usage_hourly_hours
    FOR EACH ROW EXECUTE FUNCTION hold_first_routing_marker()
  `);
  let release: () => void = () => {};
  let held: () => void = () => {};
  let gateFailed: (error: unknown) => void = () => {};
  const hold = new Promise<void>(resolve => {
    release = resolve;
  });
  const holding = new Promise<void>((resolve, reject) => {
    held = resolve;
    gateFailed = reject;
  });
  const gate = db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(911001)`);
    held();
    await hold;
  });
  void gate.catch(gateFailed);
  let first: Promise<unknown> | undefined;
  let second: Promise<unknown> | undefined;
  try {
    await holding;
    let firstSettled = false;
    first = rebuildAutoRoutingUsageHour(FIRST, { db }).finally(() => {
      firstSettled = true;
    });
    await waitForLockWaiters(1, () => firstSettled);
    if (firstSettled) {
      await first;
      throw new Error('The first rebuild finished before reaching its marker gate');
    }
    await insertUsage({ created_at: FIRST, model: 'auto-routing/classifier', cost: 1 });
    let secondSettled = false;
    second = rebuildAutoRoutingUsageHour(FIRST, { db }).finally(() => {
      secondSettled = true;
    });
    // With the per-hour lock the second rebuild waits for the first to commit.
    // Without it, the second rebuild only waits on the row the first one
    // deleted, then inserts beside the first one's new rows.
    await waitForLockWaiters(2, () => secondSettled);
    release();
    await Promise.all([gate, first, second]);
  } finally {
    release();
    await Promise.allSettled([gate, first, second]);
    await executeEach([
      sql`DROP TRIGGER IF EXISTS hold_first_routing_marker ON auto_routing_usage_hourly_hours`,
      sql`DROP FUNCTION IF EXISTS hold_first_routing_marker()`,
      sql`DROP SEQUENCE IF EXISTS routing_marker_gate`,
    ]);
  }

  const rows = await db.select().from(auto_routing_usage_hourly);
  expect(rows.map(row => [row.request_count, row.cost_microdollars])).toEqual([[2, 17]]);
  const markers = await db.select().from(auto_routing_usage_hourly_hours);
  expect(markers.map(marker => [new Date(marker.hour).toISOString(), marker.rows])).toEqual([
    [FIRST, 1],
  ]);
});

test.each([
  '2026-11-10T08:00:00',
  '2026-11-10T08:00:00-04:00',
  '2026-11-10T24:00:00Z',
  '2026-02-30T08:00:00Z',
  '2026-11-10T08:01:00Z',
])('rejects noncanonical or invalid backfill hour %s', async start => {
  await expect(
    buildAutoRoutingUsageHours({
      db,
      now: NOW,
      deadline: Date.now() + 1_000,
      window: { start, end: END },
    })
  ).rejects.toThrow('explicit, valid UTC hour');
});

test('dictionary writes share one deadline and roll back when a later statement times out', async () => {
  await insertUsage({
    created_at: FIRST,
    model: 'auto-routing/classifier',
    requested_model: 'deadline/unique',
    provider: 'deadline-provider',
  });
  await db.execute(sql`
    CREATE FUNCTION delay_routing_lookup() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN PERFORM pg_sleep(0.9); RETURN NEW; END; $$;
  `);
  try {
    await db.execute(sql`
      CREATE TRIGGER delay_routing_models BEFORE INSERT ON usage_model
      FOR EACH STATEMENT EXECUTE FUNCTION delay_routing_lookup();
      CREATE TRIGGER delay_routing_providers BEFORE INSERT ON usage_provider
      FOR EACH STATEMENT EXECUTE FUNCTION delay_routing_lookup();
    `);
    await expect(
      rebuildAutoRoutingUsageHour(FIRST, { db, deadline: Date.now() + 1_500 })
    ).rejects.toMatchObject({ cause: { code: '57014' } });
    expect(await db.select().from(auto_routing_usage_hourly_hours)).toEqual([]);
    expect(await db.select().from(auto_routing_usage_hourly)).toEqual([]);
    const { rows } = await db.execute(sql`SELECT usage_model FROM usage_model`);
    expect(rows).toEqual([]);
  } finally {
    await db.execute(sql`DROP TRIGGER IF EXISTS delay_routing_models ON usage_model`);
    await db.execute(sql`DROP TRIGGER IF EXISTS delay_routing_providers ON usage_provider`);
    await db.execute(sql`DROP FUNCTION delay_routing_lookup()`);
  }
  await expect(rebuildAutoRoutingUsageHour(FIRST, { db })).resolves.toBe(1);
});

describe('scheduled builds', () => {
  const HOUR = 60 * 60 * 1000;
  // Settled through 11:00, so the newest eligible hour is 10:00.
  const SCHEDULED_NOW = new Date('2026-12-14T14:00:00.000Z');
  const hourAt = (iso: string, offsetHours = 0) =>
    new Date(Date.parse(iso) + offsetHours * HOUR).toISOString();
  const H10 = '2026-12-14T10:00:00.000Z';
  const H09 = hourAt(H10, -1);
  const H08 = hourAt(H10, -2);
  const H07 = hourAt(H10, -3);
  const H05 = hourAt(H10, -5);
  const H11 = hourAt(H10, 1);
  const WINDOW_END = H11;

  const runAt = (now: Date, deadline = Date.now() + 60_000) =>
    buildScheduledAutoRoutingUsageHours({ db, now, deadline });

  // Marks every hour in [start, end) as an empty, current build without a general build.
  async function seedCurrentMarkers(start: string, end: string) {
    await db.execute(sql`
      INSERT INTO auto_routing_usage_hourly_hours (hour, rows, build_version)
      SELECT hour, 0, ${AUTO_ROUTING_USAGE_BUILD_VERSION}::integer
      FROM generate_series(${start}::timestamptz, ${end}::timestamptz - interval '1 hour',
        interval '1 hour') AS hour
    `);
  }
  const removeMarkers = (...hours: string[]) =>
    db.execute(sql`DELETE FROM auto_routing_usage_hourly_hours
      WHERE hour = ANY(${sql.param(hours)}::timestamptz[])`);
  const markStale = (...hours: string[]) =>
    db.execute(sql`UPDATE auto_routing_usage_hourly_hours SET build_version = 1
      WHERE hour = ANY(${sql.param(hours)}::timestamptz[])`);

  test('selects at most four missing or stale hours newest first and marks empty hours built', async () => {
    await seedCurrentMarkers(AUTO_ROUTING_USAGE_CAPTURE_START, WINDOW_END);
    const oldest = AUTO_ROUTING_USAGE_CAPTURE_START;
    await removeMarkers(H10, H08, H05);
    await markStale(H07, oldest);
    // Before routing capture began: never selected.
    const beforeCapture = hourAt(oldest, -1);

    const first = await runAt(SCHEDULED_NOW);
    expect(first).toMatchObject({
      window: { start: oldest, end: WINDOW_END },
      pending: 5,
      missing: [H10, H08, H05],
      stale: [H07, oldest],
      selected: [H10, H08, H07, H05],
      built: [H10, H08, H07, H05],
      failed: [],
      overBudget: [],
      remaining: 1,
    });
    expect(first.selected).toHaveLength(MAX_SCHEDULED_HOURS);
    const { rows } = await db.execute<{ hour: string; rows: number; version: number }>(sql`
      SELECT hour, rows, build_version AS version FROM auto_routing_usage_hourly_hours
      WHERE hour = ANY(${sql.param([H10, H08, H07, H05, beforeCapture])}::timestamptz[])
      ORDER BY hour DESC`);
    expect(rows.map(row => [row.rows, row.version])).toEqual(
      Array.from({ length: 4 }, () => [0, AUTO_ROUTING_USAGE_BUILD_VERSION])
    );

    expect(await runAt(SCHEDULED_NOW)).toMatchObject({
      pending: 1,
      built: [oldest],
      remaining: 0,
    });
    expect(await runAt(SCHEDULED_NOW)).toMatchObject({ pending: 0, selected: [], built: [] });
  });

  test('looks back 90 days but never before routing capture began', async () => {
    const early = await runAt(SCHEDULED_NOW);
    expect(early.window).toEqual({ start: '2026-12-03T00:00:00.000Z', end: WINDOW_END });
    expect(early.pending).toBe((Date.parse(WINDOW_END) - Date.parse(early.window.start)) / HOUR);
    expect(early.missing.at(-1)).toBe(AUTO_ROUTING_USAGE_CAPTURE_START);

    const late = await runAt(new Date('2027-04-01T14:00:00.000Z'));
    // 90 days before the settled end.
    expect(late.window).toEqual({
      start: '2027-01-01T11:00:00.000Z',
      end: '2027-04-01T11:00:00.000Z',
    });
    expect(late.pending).toBe(SCHEDULED_HISTORY_HOURS);
    expect(late.built).toEqual([
      '2027-04-01T10:00:00.000Z',
      '2027-04-01T09:00:00.000Z',
      '2027-04-01T08:00:00.000Z',
      '2027-04-01T07:00:00.000Z',
    ]);

    const nearFloor = await runAt(new Date('2026-12-03T05:00:00.000Z'));
    expect(nearFloor).toMatchObject({
      window: { start: '2026-12-03T00:00:00.000Z', end: '2026-12-03T02:00:00.000Z' },
      missing: ['2026-12-03T01:00:00.000Z', '2026-12-03T00:00:00.000Z'],
    });

    const beforeCapture = await runAt(new Date('2026-12-03T02:00:00.000Z'));
    expect(beforeCapture).toMatchObject({ pending: 0, selected: [], built: [] });
  });

  test('stops starting hours when the run reaches its time budget', async () => {
    await seedCurrentMarkers(AUTO_ROUTING_USAGE_CAPTURE_START, WINDOW_END);
    await removeMarkers(H10, H09, H08, H07, H05);
    const startTime = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(startTime);
    const transaction = db.transaction.bind(db);
    const transactions = jest.spyOn(db, 'transaction').mockImplementation(async (run, config) => {
      const result = await transaction(run, config);
      // The inventory and the newest hour have completed.
      if (transactions.mock.calls.length === 2) clock.mockReturnValue(startTime + 30_000);
      return result;
    });
    const summary = await runAt(SCHEDULED_NOW, startTime + 60_000).finally(() => {
      transactions.mockRestore();
      clock.mockRestore();
    });
    expect(summary).toMatchObject({
      pending: 5,
      selected: [H10, H09, H08, H07],
      built: [H10],
      failed: [],
      overBudget: [],
      remaining: 4,
    });
  });

  test('does not reselect an hour whose comparison with the current general build disagreed', async () => {
    await seedCurrentMarkers(AUTO_ROUTING_USAGE_CAPTURE_START, WINDOW_END);
    await removeMarkers(H10);
    await rebuildUsageHourlyHour(H10, { db });
    // Arrives after the general build, so the routing comparison disagrees.
    await insertUsage({ created_at: H10, model: 'auto-routing/classifier', cost: 16 });

    expect(await runAt(SCHEDULED_NOW)).toMatchObject({
      built: [H10],
      withoutTaskCoverage: expect.arrayContaining([H10]),
    });
    const [marker] = await db
      .select()
      .from(auto_routing_usage_hourly_hours)
      .where(eq(auto_routing_usage_hourly_hours.hour, H10));
    expect(marker.general_usage_matches).toBe(false);
    expect(await runAt(SCHEDULED_NOW)).toMatchObject({ pending: 0, selected: [], built: [] });
  });

  test('the explicit backfill keeps its 30-day guard and leaves stale hours to scheduled builds', async () => {
    const backfill = (start: string, end: string) =>
      buildAutoRoutingUsageHours({
        db,
        now: SCHEDULED_NOW,
        deadline: Date.now() + 60_000,
        window: { start, end },
      });
    expect(MAX_BACKFILL_DAYS).toBe(30);
    await expect(backfill(hourAt(H11, -721), H11)).rejects.toThrow('at most 30 days');
    await expect(backfill(hourAt(H11, -31 * 24), H11)).rejects.toThrow('at most 30 days');
    await expect(backfill(H10, hourAt(H11, 1))).rejects.toThrow('at most 30 days');

    await seedCurrentMarkers(hourAt(H11, -720), WINDOW_END);
    expect(await backfill(hourAt(H11, -720), H11)).toMatchObject({ built: [], remaining: [] });
    await removeMarkers(H08);
    await markStale(H09);
    expect(await backfill(H08, H11)).toMatchObject({ built: [H08], remaining: [] });
    expect(await backfill(H08, H11)).toMatchObject({ built: [] });
    expect(await runAt(SCHEDULED_NOW)).toMatchObject({ stale: [H09], built: [H09] });
  });

  test('overlapping scheduled runs leave one build of each hour', async () => {
    await seedCurrentMarkers(AUTO_ROUTING_USAGE_CAPTURE_START, WINDOW_END);
    await removeMarkers(H10, H09);
    await insertUsage({ created_at: H10, model: 'auto-routing/classifier', cost: 16 });
    const runs = await Promise.all([runAt(SCHEDULED_NOW), runAt(SCHEDULED_NOW)]);
    expect(runs.map(run => run.failed)).toEqual([[], []]);
    expect(
      (await db.select().from(auto_routing_usage_hourly)).map(row => [
        new Date(row.hour).toISOString(),
        row.request_count,
        row.cost_microdollars,
      ])
    ).toEqual([[H10, 1, 16]]);
    const { rows } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n
      FROM auto_routing_usage_hourly_hours WHERE hour IN (${H10}::timestamptz, ${H09}::timestamptz)`);
    expect(rows[0].n).toBe(2);
  });
});

describe('scheduled build retries', () => {
  const redis = jest.requireMock<{
    store: Map<string, { value: string; expiresAt: number }>;
    clock: { now: number };
    redisClient: { mget: jest.Mock; set: jest.Mock; del: jest.Mock };
    getRedisClient: jest.Mock;
  }>('@kilocode/web-shared/lib/redis');
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const SCHEDULED_NOW = new Date('2026-12-14T14:00:00.000Z');
  const hourAt = (iso: string, offsetHours = 0) =>
    new Date(Date.parse(iso) + offsetHours * HOUR).toISOString();
  const H10 = '2026-12-14T10:00:00.000Z';
  const H09 = hourAt(H10, -1);
  const H08 = hourAt(H10, -2);
  const H07 = hourAt(H10, -3);
  const H06 = hourAt(H10, -4);
  const H05 = hourAt(H10, -5);
  const H11 = hourAt(H10, 1);
  const at = (ms: number) => new Date(SCHEDULED_NOW.getTime() + ms);

  // A fixed wall clock, so failure times are exact. Each run gets a fresh 60-second budget.
  let wall = 0;
  let clock: jest.SpiedFunction<typeof Date.now>;
  const runAt = (now: Date) =>
    buildScheduledAutoRoutingUsageHours({ db, now, deadline: wall + 60_000 });

  async function seedCurrentMarkers() {
    await db.execute(sql`
      INSERT INTO auto_routing_usage_hourly_hours (hour, rows, build_version)
      SELECT hour, 0, ${AUTO_ROUTING_USAGE_BUILD_VERSION}::integer
      FROM generate_series(${AUTO_ROUTING_USAGE_CAPTURE_START}::timestamptz,
        ${H10}::timestamptz, interval '1 hour') AS hour
    `);
  }
  const removeMarkers = (...hours: string[]) =>
    db.execute(sql`DELETE FROM auto_routing_usage_hourly_hours
      WHERE hour = ANY(${sql.param(hours)}::timestamptz[])`);
  const retryState = (hour: string) => {
    const entry = redis.store.get(autoRoutingUsageHourRetryRedisKey(hour));
    if (!entry || entry.expiresAt <= redis.clock.now) return undefined;
    return { ...(JSON.parse(entry.value) as object), expiresAt: entry.expiresAt };
  };
  const putRetryState = (hour: string, failures: number, retryAt: number) =>
    redis.store.set(autoRoutingUsageHourRetryRedisKey(hour), {
      value: JSON.stringify({ failures, retryAt }),
      expiresAt: Number.MAX_SAFE_INTEGER,
    });
  const unavailable = () =>
    jest
      .mocked(warnExceptInTest)
      .mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .filter(entry => entry.type === 'routing_usage_rollup_retry_unavailable');

  async function failRoutingMarker(hour: string) {
    await db.execute(
      sql.raw(`
      CREATE FUNCTION fail_routing_marker() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN
        IF NEW.hour = '${hour}'::timestamptz THEN RAISE EXCEPTION 'fixture rejects hour'; END IF;
        RETURN NEW;
      END; $$;
    `)
    );
    await db.execute(sql`
      CREATE TRIGGER fail_routing_marker BEFORE INSERT ON auto_routing_usage_hourly_hours
      FOR EACH ROW EXECUTE FUNCTION fail_routing_marker()
    `);
  }
  async function dropFailingMarker() {
    await executeEach([
      sql`DROP TRIGGER IF EXISTS fail_routing_marker ON auto_routing_usage_hourly_hours`,
      sql`DROP FUNCTION IF EXISTS fail_routing_marker()`,
    ]);
  }

  beforeEach(() => {
    redis.store.clear();
    redis.clock.now = 0;
    redis.getRedisClient.mockClear();
    jest.mocked(warnExceptInTest).mockClear();
    wall = Date.now();
    clock = jest.spyOn(Date, 'now').mockImplementation(() => wall);
  });

  afterEach(async () => {
    clock.mockRestore();
    await dropFailingMarker();
  });

  test('backs off a failing hour, doubles the wait, lets older hours progress and expires', async () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(retryDelayMs)).toEqual([
      RETRY_BASE_DELAY_MS,
      2 * RETRY_BASE_DELAY_MS,
      4 * RETRY_BASE_DELAY_MS,
      8 * RETRY_BASE_DELAY_MS,
      16 * RETRY_BASE_DELAY_MS,
      32 * RETRY_BASE_DELAY_MS,
      RETRY_MAX_DELAY_MS,
      RETRY_MAX_DELAY_MS,
    ]);
    expect(RETRY_BASE_DELAY_MS).toBe(30 * MINUTE);
    expect(RETRY_MAX_DELAY_MS).toBe(24 * HOUR);
    expect(RETRY_MEMORY_MS).toBe(24 * HOUR);

    await seedCurrentMarkers();
    await removeMarkers(H10, H09);
    await failRoutingMarker(H10);

    expect(await runAt(at(0))).toMatchObject({ built: [H09], failed: [H10], deferred: [] });
    expect(retryState(H10)).toEqual({
      failures: 1,
      retryAt: at(30 * MINUTE).getTime(),
      expiresAt: 30 * MINUTE + RETRY_MEMORY_MS,
    });

    // The failed hour waits while an older hour progresses.
    await removeMarkers(H05);
    expect(await runAt(at(15 * MINUTE))).toMatchObject({
      pending: 2,
      selected: [H05],
      built: [H05],
      deferred: [H10],
      remaining: 0,
    });

    // Due again: it fails a second time and waits twice as long.
    expect(await runAt(at(30 * MINUTE))).toMatchObject({ selected: [H10], failed: [H10] });
    expect(retryState(H10)).toMatchObject({ failures: 2, retryAt: at(90 * MINUTE).getTime() });
    expect(await runAt(at(45 * MINUTE))).toMatchObject({ selected: [], deferred: [H10] });

    // An expired key forgets the streak, so the hour is eligible again.
    redis.clock.now = 60 * MINUTE + RETRY_MEMORY_MS;
    expect(retryState(H10)).toBeUndefined();
    expect(await runAt(at(50 * MINUTE))).toMatchObject({ selected: [H10], failed: [H10] });
    expect(retryState(H10)).toMatchObject({ failures: 1, retryAt: at(80 * MINUTE).getTime() });

    // Success clears the key. By then 11:00 has settled too.
    await dropFailingMarker();
    expect(await runAt(at(80 * MINUTE))).toMatchObject({ built: [H11, H10], failed: [] });
    expect(retryState(H10)).toBeUndefined();
  });

  test('counts the wait from a late failure and never retries before 30 minutes', async () => {
    await seedCurrentMarkers();
    await removeMarkers(H10);
    await failRoutingMarker(H10);
    const failedLate = 3 * MINUTE;
    const transaction = db.transaction.bind(db);
    const transactions = jest.spyOn(db, 'transaction').mockImplementation(async (run, config) => {
      try {
        return await transaction(run, config);
      } catch (error) {
        // The hour gives up three minutes into the run.
        wall += failedLate;
        throw error;
      }
    });
    const first = await runAt(at(0)).finally(() => transactions.mockRestore());
    expect(first).toMatchObject({ failed: [H10], retryStateAvailable: true });
    const retryAt = at(failedLate + RETRY_BASE_DELAY_MS).getTime();
    expect(retryState(H10)).toMatchObject({ failures: 1, retryAt });

    expect(await runAt(new Date(retryAt - 1))).toMatchObject({
      selected: [],
      deferred: [H10],
      retryStateAvailable: true,
    });
    expect(await runAt(new Date(retryAt))).toMatchObject({
      selected: [H10],
      deferred: [],
      failed: [H10],
      retryStateAvailable: true,
    });
  });

  test('a timeout cut short by the run deadline backs off like a failure', async () => {
    await seedCurrentMarkers();
    await removeMarkers(H10);
    const transaction = db.transaction.bind(db);
    const transactions = jest.spyOn(db, 'transaction').mockImplementation(async (run, config) => {
      // The hour starts within budget, then the run deadline passes before its first statement.
      if (transactions.mock.calls.length === 2) wall += 60_001;
      return transaction(run, config);
    });
    const summary = await runAt(at(0)).finally(() => transactions.mockRestore());
    expect(summary).toMatchObject({ built: [], failed: [], overBudget: [H10] });
    expect(retryState(H10)).toMatchObject({
      failures: 1,
      retryAt: at(60_001 + RETRY_BASE_DELAY_MS).getTime(),
    });
  });

  test.each([
    ['read', () => redis.redisClient.mget.mockRejectedValueOnce(new Error('redis read failed'))],
    ['client', () => redis.getRedisClient.mockRejectedValueOnce(new Error('redis unavailable'))],
  ])(
    'a retry-state %s failure is logged and every hour stays eligible up to the cap',
    async (_, fail) => {
      await seedCurrentMarkers();
      await removeMarkers(H10, H09, H08, H07, H06);
      putRetryState(H10, 3, at(HOUR).getTime());
      fail();

      expect(await runAt(at(0))).toMatchObject({
        selected: [H10, H09, H08, H07],
        built: [H10, H09, H08, H07],
        deferred: [],
        remaining: 1,
        retryStateAvailable: false,
      });
      expect(unavailable()).toEqual([
        { type: 'routing_usage_rollup_retry_unavailable', stage: 'read' },
      ]);
    }
  );

  test('a deferred hour does not count toward the cap of four', async () => {
    await seedCurrentMarkers();
    await removeMarkers(H10, H09, H08, H07, H06);
    putRetryState(H09, 1, at(HOUR).getTime());

    expect(await runAt(at(0))).toMatchObject({
      pending: 5,
      selected: [H10, H08, H07, H06],
      deferred: [H09],
      remaining: 0,
    });
  });

  test('a Redis client failure before recording retries is logged and the run returns', async () => {
    await seedCurrentMarkers();
    await removeMarkers(H10, H09, H08, H07, H06);
    await failRoutingMarker(H10);
    redis.getRedisClient
      .mockResolvedValueOnce(redis.redisClient)
      .mockRejectedValueOnce(new Error('redis unavailable'));

    expect(await runAt(at(0))).toMatchObject({
      built: [H09, H08, H07],
      failed: [H10],
      retryStateAvailable: true,
    });
    expect(redis.getRedisClient).toHaveBeenCalledTimes(2);
    expect(retryState(H10)).toBeUndefined();
    expect(unavailable()).toEqual([
      { type: 'routing_usage_rollup_retry_unavailable', stage: 'write' },
    ]);
  });

  test('a retry-state write failure is logged and the run keeps building older hours', async () => {
    await seedCurrentMarkers();
    await removeMarkers(H10, H09, H08, H07, H06);
    await failRoutingMarker(H10);
    redis.redisClient.set.mockRejectedValueOnce(new Error('redis write failed'));

    expect(await runAt(at(0))).toMatchObject({
      selected: [H10, H09, H08, H07],
      built: [H09, H08, H07],
      failed: [H10],
      remaining: 1,
    });
    expect(retryState(H10)).toBeUndefined();
    expect(unavailable()).toEqual([
      { type: 'routing_usage_rollup_retry_unavailable', stage: 'write', hour: H10 },
    ]);
  });

  test('a retry-state cleanup failure is logged and the built hours stay built', async () => {
    await seedCurrentMarkers();
    await removeMarkers(H10, H09, H08, H07, H06);
    putRetryState(H10, 1, at(0).getTime());
    redis.redisClient.del.mockRejectedValueOnce(new Error('redis delete failed'));

    expect(await runAt(at(0))).toMatchObject({
      selected: [H10, H09, H08, H07],
      built: [H10, H09, H08, H07],
      failed: [],
      remaining: 1,
    });
    expect(retryState(H10)).toMatchObject({ failures: 1 });
    expect(unavailable()).toEqual([
      { type: 'routing_usage_rollup_retry_unavailable', stage: 'cleanup', hour: H10 },
    ]);
    expect(await runAt(at(0))).toMatchObject({ pending: 1, built: [H06] });
  });
});

describe('scheduled build diagnostics', () => {
  const HOUR = 60 * 60 * 1000;
  const SCHEDULED_NOW = new Date('2026-12-14T14:00:00.000Z');
  const hourAt = (iso: string, offsetHours = 0) =>
    new Date(Date.parse(iso) + offsetHours * HOUR).toISOString();
  const H10 = '2026-12-14T10:00:00.000Z';
  const H09 = hourAt(H10, -1);
  const H08 = hourAt(H10, -2);
  const H05 = hourAt(H10, -5);
  const H11 = hourAt(H10, 1);
  const runAt = (now: Date) =>
    buildScheduledAutoRoutingUsageHours({ db, now, deadline: Date.now() + 60_000 });

  async function seedCurrentMarkers() {
    await db.execute(sql`
      INSERT INTO auto_routing_usage_hourly_hours (hour, rows, build_version)
      SELECT hour, 0, ${AUTO_ROUTING_USAGE_BUILD_VERSION}::integer
      FROM generate_series(${AUTO_ROUTING_USAGE_CAPTURE_START}::timestamptz,
        ${H10}::timestamptz, interval '1 hour') AS hour
    `);
  }
  const removeMarkers = (...hours: string[]) =>
    db.execute(sql`DELETE FROM auto_routing_usage_hourly_hours
      WHERE hour = ANY(${sql.param(hours)}::timestamptz[])`);
  const logged = (type: string) =>
    jest
      .mocked(logExceptInTest)
      .mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .filter(entry => entry.type === type);
  // The general build predates a late classifier call, so routing counts one more request. The
  // non-routing request is outside the comparison scope and must not change the differences.
  async function seedMismatch(hour: string) {
    await insertUsage({ created_at: hour, cost: 500 });
    await rebuildUsageHourlyHour(hour, { db });
    await insertUsage({ created_at: hour, model: 'auto-routing/classifier', cost: 16 });
  }

  const redis = jest.requireMock<{
    store: Map<string, { value: string; expiresAt: number }>;
    clock: { now: number };
  }>('@kilocode/web-shared/lib/redis');

  beforeEach(() => {
    redis.store.clear();
    redis.clock.now = 0;
    jest.mocked(logExceptInTest).mockClear();
  });

  afterEach(async () => {
    await executeEach([
      sql`DROP TRIGGER IF EXISTS fail_routing_marker ON auto_routing_usage_hourly_hours`,
      sql`DROP FUNCTION IF EXISTS fail_routing_marker()`,
    ]);
  });

  test('logs progress, coverage gaps, runtime, failures and an injected mismatch', async () => {
    await seedCurrentMarkers();
    await removeMarkers(H10, H09, H08, H05);
    await seedMismatch(H10);
    await db.execute(
      sql.raw(`
      CREATE FUNCTION fail_routing_marker() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN
        IF NEW.hour = '${H08}'::timestamptz THEN RAISE EXCEPTION 'fixture rejects hour'; END IF;
        RETURN NEW;
      END; $$;
    `)
    );
    await db.execute(sql`
      CREATE TRIGGER fail_routing_marker BEFORE INSERT ON auto_routing_usage_hourly_hours
      FOR EACH ROW EXECUTE FUNCTION fail_routing_marker()
    `);

    const summary = await runAt(SCHEDULED_NOW);
    const mismatches = [{ hour: H10, requestCountDifference: 1, costMicrodollarsDifference: 16 }];
    expect(summary).toMatchObject({
      built: [H10, H09, H05],
      failed: [H08],
      mismatches,
      withoutTaskCoverage: expect.arrayContaining([H10]),
      durationMs: expect.any(Number),
    });
    expect(logged('routing_usage_rollup_hour')).toContainEqual(
      expect.objectContaining({
        hour: H10,
        taskCoverage: 'mismatch',
        requestCountDifference: 1,
        costMicrodollarsDifference: 16,
        durationMs: expect.any(Number),
      })
    );
    expect(logged('routing_usage_rollup_run')).toEqual([
      {
        type: 'routing_usage_rollup_run',
        windowStart: AUTO_ROUTING_USAGE_CAPTURE_START,
        windowEnd: H11,
        pendingHours: 4,
        missingHours: 4,
        staleHours: 0,
        coverageGaps: [
          { start: H05, end: hourAt(H05, 1) },
          { start: H08, end: H11 },
        ],
        coverageGapCount: 2,
        selected: [H10, H09, H08, H05],
        built: [H10, H09, H05],
        failed: [H08],
        overBudget: [],
        deferred: [],
        deferredCount: 0,
        remainingHours: 0,
        mismatches,
        hoursWithoutTaskCoverage: summary.withoutTaskCoverage.length,
        retryStateAvailable: true,
        durationMs: expect.any(Number),
      },
    ]);
  });

  test('an unreadable mismatch difference is null and keeps the committed build', async () => {
    await seedCurrentMarkers();
    await removeMarkers(H10);
    await seedMismatch(H10);
    const transaction = db.transaction.bind(db);
    const transactions = jest.spyOn(db, 'transaction').mockImplementation(async (run, config) => {
      // After the inventory and the hour's own write, the difference read fails.
      if (transactions.mock.calls.length === 3) throw new Error('difference read failed');
      return transaction(run, config);
    });
    const summary = await runAt(SCHEDULED_NOW).finally(() => transactions.mockRestore());

    expect(summary).toMatchObject({
      built: [H10],
      failed: [],
      mismatches: [{ hour: H10, requestCountDifference: null, costMicrodollarsDifference: null }],
    });
    const [marker] = await db
      .select()
      .from(auto_routing_usage_hourly_hours)
      .where(eq(auto_routing_usage_hourly_hours.hour, H10));
    expect(marker).toMatchObject({ rows: 1, general_usage_matches: false });
  });

  test('coverage gaps are missing hours only, and the run line logs at most 20 of them', async () => {
    await seedCurrentMarkers();
    const missing = Array.from({ length: 21 }, (_, index) => hourAt(H10, -2 * index));
    await removeMarkers(...missing);
    // Pending but not missing: it must not join the gaps on either side.
    await db.execute(sql`UPDATE auto_routing_usage_hourly_hours SET build_version = 1
      WHERE hour = ${H09}::timestamptz`);

    await runAt(SCHEDULED_NOW);
    const [run] = logged('routing_usage_rollup_run');
    expect(run).toMatchObject({ pendingHours: 22, missingHours: 21, staleHours: 1 });
    expect(run.coverageGapCount).toBe(21);
    expect(run.coverageGaps).toHaveLength(20);
    expect((run.coverageGaps as unknown[])[0]).toEqual({
      start: hourAt(H10, -40),
      end: hourAt(H10, -39),
    });
  });

  test('a failing per-hour log line keeps building, records retries and logs the run', async () => {
    await seedCurrentMarkers();
    await removeMarkers(H10, H09, H08);
    await db.execute(
      sql.raw(`
      CREATE FUNCTION fail_routing_marker() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN
        IF NEW.hour = '${H08}'::timestamptz THEN RAISE EXCEPTION 'fixture rejects hour'; END IF;
        RETURN NEW;
      END; $$;
    `)
    );
    await db.execute(sql`
      CREATE TRIGGER fail_routing_marker BEFORE INSERT ON auto_routing_usage_hourly_hours
      FOR EACH ROW EXECUTE FUNCTION fail_routing_marker()
    `);
    jest.mocked(logExceptInTest).mockImplementation(line => {
      if (String(line).includes('"routing_usage_rollup_hour"')) throw new Error('logger failed');
    });

    const summary = await runAt(SCHEDULED_NOW).finally(() =>
      jest.mocked(logExceptInTest).mockImplementation(() => undefined)
    );

    expect(summary).toMatchObject({ built: [H10, H09], failed: [H08] });
    expect(logged('routing_usage_rollup_hour').map(entry => entry.hour)).toEqual([H10, H09]);
    expect(redis.store.has(autoRoutingUsageHourRetryRedisKey(H08))).toBe(true);
    expect(logged('routing_usage_rollup_run')).toEqual([
      expect.objectContaining({ built: [H10, H09], failed: [H08] }),
    ]);
  });

  test('the run line logs at most 20 deferred hours and counts all of them', async () => {
    await seedCurrentMarkers();
    const deferred = Array.from({ length: 21 }, (_, index) => hourAt(H10, -index));
    await removeMarkers(...deferred, hourAt(H10, -21));
    for (const hour of deferred) {
      redis.store.set(autoRoutingUsageHourRetryRedisKey(hour), {
        value: JSON.stringify({ failures: 1, retryAt: Number.MAX_SAFE_INTEGER }),
        expiresAt: Number.MAX_SAFE_INTEGER,
      });
    }

    const summary = await runAt(SCHEDULED_NOW);
    expect(summary.deferred).toEqual(deferred);
    const [run] = logged('routing_usage_rollup_run');
    expect(run).toMatchObject({
      built: [hourAt(H10, -21)],
      deferred: deferred.slice(0, 20),
      deferredCount: 21,
    });
  });

  test('the difference read stops at the run deadline without issuing its query', async () => {
    await seedCurrentMarkers();
    await removeMarkers(H10);
    await seedMismatch(H10);
    let wall = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => wall);
    let differenceStatements = -1;
    const transaction = db.transaction.bind(db);
    const transactions = jest.spyOn(db, 'transaction').mockImplementation(async (run, config) => {
      const call = transactions.mock.calls.length;
      if (call !== 3) {
        const result = await transaction(run, config);
        // The hour has committed; the run deadline passes before its difference read.
        if (call === 2) wall += 60_001;
        return result;
      }
      return transaction(async tx => {
        const execute = jest.spyOn(tx, 'execute');
        try {
          return await run(tx);
        } finally {
          differenceStatements = execute.mock.calls.length;
        }
      }, config);
    });
    const summary = await runAt(SCHEDULED_NOW).finally(() => {
      transactions.mockRestore();
      clock.mockRestore();
    });

    expect(summary).toMatchObject({
      built: [H10],
      mismatches: [{ hour: H10, requestCountDifference: null, costMicrodollarsDifference: null }],
    });
    expect(differenceStatements).toBe(0);
  });

  test('an explicit backfill of a mismatched hour reads and logs no differences', async () => {
    await seedMismatch(H10);
    const transactions = jest.spyOn(db, 'transaction');
    let transactionCount = 0;
    const result = await buildAutoRoutingUsageHours({
      db,
      now: SCHEDULED_NOW,
      deadline: Date.now() + 60_000,
      window: { start: H10, end: H11 },
    }).finally(() => {
      transactionCount = transactions.mock.calls.length;
      transactions.mockRestore();
    });

    expect(result).toMatchObject({ built: [H10], withoutTaskCoverage: [H10] });
    // The inventory and the hour's own write, with no difference read after it.
    expect(transactionCount).toBe(2);
    const [line] = logged('routing_usage_rollup_hour');
    expect(line).toMatchObject({ hour: H10, taskCoverage: 'mismatch' });
    expect(line).not.toHaveProperty('requestCountDifference');
    expect(line).not.toHaveProperty('costMicrodollarsDifference');
    expect(logged('routing_usage_rollup_run')).toEqual([]);
  });
});
