import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import {
  api_kind,
  auto_model,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  mode,
  organizations,
  routing_usage_hourly,
  routing_usage_hourly_hours,
  usage_hourly,
  usage_hourly_hours,
} from '@kilocode/db/schema';
import {
  ROUTING_OUTCOME_CODES,
  SUBTASK_TYPE_CODES,
  TASK_TYPE_CODES,
} from '@kilocode/usage-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  defineTestUserInsert,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { demoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';
import { buildRoutingUsageHours, rebuildRoutingUsageHour } from '@/lib/routing-usage-hourly-rollup';
import { getRoutingUsageCoverage } from '@/lib/usage-analytics/coverage';
import {
  usageAnswerSelection,
  usageDailyAnswerRows,
} from '@/lib/usage-analytics/hourly-answer-report';
import { isRoutingUsageRollupRow } from '@/lib/usage-analytics/routing-usage-cohort';
import { ROUTING_USAGE_ERASURE_LOCK } from '@/lib/usage-analytics/routing-usage-lock';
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
    message_id: `message-${id}`,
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

test('reconciles scoped daily answers and spend with the generic rollup', async () => {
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
    await rebuildRoutingUsageHour(hour, { db });
  }

  const scope = sql`u.organization_numeric_id = ${org.organization_numeric_id}
    AND u.hour >= ${firstHour} AND u.hour < ${rangeEnd}`;
  const {
    rows: [totals],
  } = await db.execute(sql`
    SELECT sum(request_count)::text AS requests, sum(cost_microdollars)::text AS billed,
      sum(eligible_answer_count)::text AS answers, sum(eligible_answer_cost_microdollars)::text AS answer_cost,
      sum(classifier_cost_microdollars)::text AS classifier_cost
    FROM routing_usage_hourly u WHERE ${scope}
  `);
  expect(totals).toEqual({
    requests: '8',
    billed: '156',
    answers: '7',
    answer_cost: '153',
    classifier_cost: '3',
  });

  const {
    rows: [base],
  } = await db.execute(sql`
    SELECT sum(request_count)::text AS requests, sum(cost_microdollars)::text AS billed
    FROM usage_hourly u WHERE ${scope} AND ${isRoutingUsageRollupRow(sql`u.auto_model_id`, sql`u.model_id`)}
  `);
  expect(totals).toMatchObject(base);
  const {
    rows: [reconciled],
  } = await db.execute(sql`
    SELECT sum(request_count)::text AS requests, sum(cost_microdollars)::text AS billed
    FROM (
      SELECT request_count, cost_microdollars FROM usage_hourly u
      WHERE ${scope} AND NOT ${isRoutingUsageRollupRow(sql`u.auto_model_id`, sql`u.model_id`)}
      UNION ALL
      SELECT request_count, cost_microdollars FROM routing_usage_hourly u WHERE ${scope}
    ) traffic
  `);
  expect(reconciled).toEqual({ requests: '13', billed: '361' });
  const {
    rows: [compatibility],
  } = await db.execute(sql`
    SELECT count(*)::int AS compatible
    FROM routing_usage_hourly_hours r
    JOIN usage_hourly_hours g ON g.hour = r.hour AND g.built_at = r.general_usage_built_at
    WHERE r.general_usage_matches
  `);
  expect(compatibility).toEqual({ compatible: 2 });
  const sameCell = await db
    .select()
    .from(routing_usage_hourly)
    .where(eq(routing_usage_hourly.hour, firstHour));
  expect(sameCell).toHaveLength(1);
  expect(sameCell[0]).toMatchObject({ request_count: 2, cost_microdollars: 24 });
  const { rows: orgs } = await db.execute(sql`
    SELECT DISTINCT organization_numeric_id FROM routing_usage_hourly ORDER BY 1
  `);
  expect(orgs).toEqual(
    [org.organization_numeric_id, otherOrg.organization_numeric_id].map(
      organization_numeric_id => ({ organization_numeric_id })
    )
  );

  const { rows: aliases } = await db.execute(sql`
    SELECT auto_model_id, sum(request_count)::int AS requests,
      sum(eligible_answer_count)::int AS answers
    FROM routing_usage_hourly u WHERE ${scope} GROUP BY auto_model_id ORDER BY auto_model_id
  `);
  expect(aliases).toEqual([
    { auto_model_id: efficient.auto_model_id, requests: 7, answers: 6 },
    { auto_model_id: custom.auto_model_id, requests: 1, answers: 1 },
  ]);

  const { rows: cells } = await db.execute(
    usageDailyAnswerRows(sql`${scope} AND u.auto_model_id = ${efficient.auto_model_id}`, {
      model: 'baseline/model',
      variant: 'low',
    })
  );
  expect(cells).toHaveLength(3);
  expect(cells).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        day: '2026-11-10',
        task_type: TASK_TYPE_CODES.debugging,
        baseline_model: 'baseline/model',
        baseline_variant: 'low',
        mode_id: expect.any(Number),
        model_id: expect.any(Number),
        eligible_answer_count: '5',
        eligible_answer_cost_microdollars: '83',
        savings_answer_count: '4',
        savings_answer_cost_microdollars: '60',
        classifier_cost_microdollars: '0',
      }),
      expect.objectContaining({
        task_type: null,
        subtask_type: SUBTASK_TYPE_CODES.bug_fixing,
        eligible_answer_count: '1',
        eligible_answer_cost_microdollars: '29',
        savings_answer_count: '0',
      }),
      expect.objectContaining({
        task_type: null,
        subtask_type: null,
        eligible_answer_count: '0',
        savings_answer_count: '0',
        classifier_cost_microdollars: '3',
      }),
    ])
  );

  const selectedTier = sql`${scope} AND u.auto_model_id = ${efficient.auto_model_id}`;
  const { rows: picked } = await db.execute(
    usageDailyAnswerRows(selectedTier, undefined, { includePickedPair: true })
  );
  expect(picked).toHaveLength(5);
  expect(picked).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        picked_model_id: 1101,
        picked_variant_id: 12,
        savings_answer_count: '2',
        savings_answer_cost_microdollars: '24',
      }),
      expect.objectContaining({
        picked_model_id: 1102,
        picked_variant_id: null,
        savings_answer_count: '1',
        savings_answer_cost_microdollars: '19',
      }),
      expect.objectContaining({
        picked_model_id: null,
        picked_variant_id: null,
        savings_answer_count: '1',
        savings_answer_cost_microdollars: '17',
      }),
    ])
  );
  for (const measure of [
    'eligible_answer_count',
    'eligible_answer_cost_microdollars',
    'savings_answer_count',
    'savings_answer_cost_microdollars',
    'classifier_cost_microdollars',
  ]) {
    expect(picked.reduce((total, row) => total + Number(row[measure]), 0)).toBe(
      cells.reduce((total, row) => total + Number(row[measure]), 0)
    );
  }
});

const largeOrgQa = process.env.ROUTING_USAGE_LARGE_ORG_QA === '1' ? test : test.skip;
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
        id, created_at, message_id, auto_model_id, task_type, subtask_type, routing_outcome,
        is_user_byok, is_free, market_cost
      )
      SELECT id, created_at, id::text,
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
    const routeRows = await rebuildRoutingUsageHour(start, { db });
    const routingMs = Math.round(performance.now() - started);
    if ('stopped' in legacy) throw new Error('Generic hourly fixture did not complete');
    expect(legacy.slices).toBe(12);
    expect(routeRows).toBe((users / 2) * 12);
    const {
      rows: [totals],
    } = await db.execute(sql`
      SELECT sum(request_count)::int AS requests, sum(cost_microdollars)::int AS billed,
        sum(market_cost_microdollars)::int AS market, sum(eligible_answer_count)::int AS answers,
        sum(classifier_cost_microdollars)::int AS classifier,
        round(avg(pg_column_size(u)))::int AS mean_row_bytes
      FROM routing_usage_hourly u WHERE hour = ${start} AND organization_numeric_id = ${organization.organization_numeric_id}
    `);
    const perKind = (users * callsPerUser) / 10;
    expect(totals).toMatchObject({
      requests: perKind * 5,
      billed: perKind * 16,
      market: perKind * 32,
      answers: perKind * 4,
      classifier: perKind,
    });
    const {
      rows: [parity],
    } = await db.execute(sql`
      SELECT (r.general_usage_matches AND r.general_usage_built_at = g.built_at) AS compatible
      FROM routing_usage_hourly_hours r JOIN usage_hourly_hours g USING (hour)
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
    INSERT INTO routing_usage_hourly (
      hour, user_numeric_id, organization_numeric_id, auto_model_id, model_id, mode_id,
      task_type, subtask_type, routing_outcome, picked_model_id, request_count, cost_microdollars,
      eligible_answer_count, eligible_answer_cost_microdollars, classifier_cost_microdollars,
      error_count, cancelled_count, latency_count, generation_time_count,
      input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens, market_cost_microdollars,
      latency_ms_sum, generation_time_ms_sum
    )
    SELECT
      ${start}::timestamptz + hour_number * interval '1 hour',
      user_number, organization, CASE WHEN kind <> 3 THEN 1 END,
      CASE WHEN kind = 4 THEN 2 ELSE 1 END, 1,
      CASE WHEN kind < 3 THEN kind END, CASE WHEN kind < 3 THEN kind END,
      CASE WHEN kind < 3 THEN kind END, CASE WHEN kind = 1 THEN hour_number % 3 END,
      CASE WHEN kind < 4 THEN 2 ELSE 1 END, kind,
      CASE WHEN kind < 4 THEN 2 ELSE 0 END, CASE WHEN kind < 4 THEN kind ELSE 0 END,
      CASE WHEN kind = 4 THEN kind ELSE 0 END,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
    FROM (VALUES (1, ${users}::int), (2, 100), (NULL, 100)) AS org(organization, people)
    CROSS JOIN generate_series(1, org.people) AS user_number
    CROSS JOIN generate_series(0, ${hours - 1}::int) AS hour_number
    CROSS JOIN generate_series(1, 4) AS kind
    WHERE kind <> 3 AND user_number <= 400
      ORDER BY hour_number
  `);
    await db.execute(sql`ANALYZE routing_usage_hourly`);

    const scope = sql`u.organization_numeric_id = 1
    AND u.hour >= ${start} AND u.hour < ${end} AND u.user_numeric_id IS NOT NULL`;
    const {
      rows: [growth],
    } = await db.execute(sql`
    SELECT count(*)::int AS hourly_rows,
      count(DISTINCT (hour, user_numeric_id, model_id, auto_model_id))::int AS legacy_groups,
      round(avg(pg_column_size(u)))::int AS mean_row_bytes
    FROM routing_usage_hourly u WHERE ${scope}
  `);
    expect(growth).toMatchObject({
      hourly_rows: hours * 400 * 3,
      legacy_groups: hours * 400 * 2,
    });

    const timings = await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
      const selectedTier = sql`${scope} AND u.auto_model_id = 1`;
      const daily = usageDailyAnswerRows(selectedTier, undefined, { includePickedPair: true });
      const dailyStarted = performance.now();
      const {
        rows: [totals],
      } = await tx.execute(sql`
      SELECT count(DISTINCT day)::int AS days, count(*)::int AS cells,
        sum(eligible_answer_count::int)::int AS answers,
        sum(savings_answer_count::int)::int AS routed,
        sum(eligible_answer_cost_microdollars::int + classifier_cost_microdollars::int)::int AS spend
      FROM (${daily}) AS daily
    `);
      const dailyMs = Math.round(performance.now() - dailyStarted);
      expect(totals).toEqual({
        days: 30,
        cells: 30 * 5,
        answers: hours * 400 * 4,
        routed: hours * 400 * 2,
        spend: hours * 400 * 7,
      });

      return { dailyMs };
    });
    const {
      rows: [storage],
    } = await db.execute(sql`
      SELECT pg_table_size('routing_usage_hourly') AS table_bytes,
        pg_relation_size('"IDX_routing_usage_hourly_hour"') AS hour_index_bytes,
        pg_relation_size('"IDX_routing_usage_hourly_org_hour"') AS org_index_bytes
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

test('erasure unlinks routing user attribution while preserving exact organization totals and rebuilds', async () => {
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
  await rebuildRoutingUsageHour(FIRST, { db });

  const before = await db.execute(sql`SELECT sum(cost_microdollars)::text AS cost,
    sum(request_count)::text AS requests FROM routing_usage_hourly
    WHERE organization_numeric_id = ${org.organization_numeric_id}`);
  await db.transaction(tx => anonymizeCloudUserData(tx, deletedUser.id));
  const afterErase = await db.execute(sql`SELECT sum(cost_microdollars)::text AS cost,
    sum(request_count)::text AS requests,
    count(*) FILTER (WHERE user_numeric_id IS NULL)::int AS anonymous_rows
    FROM routing_usage_hourly WHERE organization_numeric_id = ${org.organization_numeric_id}`);
  expect(afterErase.rows[0]).toMatchObject({ ...before.rows[0], anonymous_rows: 1 });

  await db.delete(routing_usage_hourly_hours).where(eq(routing_usage_hourly_hours.hour, FIRST));
  expect(
    await buildRoutingUsageHours({
      db,
      now: NOW,
      deadline: Date.now() + 60_000,
      window: { start: FIRST, end: SECOND },
    })
  ).toMatchObject({ built: [FIRST], failed: [], overBudget: [] });
  const afterRebuild = await db.execute(sql`SELECT sum(cost_microdollars)::text AS cost,
    sum(request_count)::text AS requests,
    count(*) FILTER (WHERE user_numeric_id IS NULL)::int AS anonymous_rows
    FROM routing_usage_hourly WHERE organization_numeric_id = ${org.organization_numeric_id}`);
  expect(afterRebuild.rows[0]).toEqual(afterErase.rows[0]);
});

test('erasure lock covers concurrent rebuilds of newly encountered source hours', async () => {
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
  let locked: () => void = () => {};
  const hold = new Promise<void>(resolve => {
    release = resolve;
  });
  const acquired = new Promise<void>(resolve => {
    locked = resolve;
  });
  const erasure = db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROUTING_USAGE_ERASURE_LOCK}))`);
    locked();
    await hold;
    await anonymizeCloudUserData(tx, deletedUser.id);
  });
  await acquired;
  const rebuild = rebuildRoutingUsageHour(FIRST, { db });
  try {
    release();
    await erasure;
    await rebuild;
  } catch (error) {
    release();
    throw error;
  }

  const { rows } = await db.execute(sql`SELECT sum(cost_microdollars)::text AS cost,
    sum(request_count)::text AS requests,
    count(*) FILTER (WHERE user_numeric_id IS NOT NULL)::int AS attributed_rows
    FROM routing_usage_hourly WHERE organization_numeric_id = ${org.organization_numeric_id}`);
  expect(rows[0]).toEqual({ cost: '101', requests: '1', attributed_rows: 0 });
});

test('derives eligible routing selection from the saved alias and answer measures', async () => {
  const [efficient, custom] = await db
    .insert(auto_model)
    .values([{ auto_model: 'kilo-auto/efficient' }, { auto_model: 'kilo-auto/custom/trial' }])
    .returning();
  const [embedding] = await db.insert(api_kind).values({ api_kind: 'embeddings' }).returning();
  const auto = { created_at: FIRST, routingMetadata: { auto_model_id: efficient.auto_model_id } };
  await insertUsage({ ...auto, cost: 5 });
  await insertUsage({
    ...auto,
    cost: 11,
    routingMetadata: { ...auto.routingMetadata, api_kind_id: embedding.api_kind_id },
  });
  await insertUsage({
    created_at: FIRST,
    cost: 7,
    routingMetadata: { auto_model_id: custom.auto_model_id },
  });
  await insertUsage({ created_at: FIRST, model: 'auto-routing/classifier', cost: 13 });
  await insertUsage({ created_at: FIRST, cost: 17 });
  await rebuildRoutingUsageHour(FIRST, { db });

  const { rows } = await db.execute(sql`
    SELECT ${usageAnswerSelection(sql`am.auto_model`, sql`NULL::text`)} AS selection,
      sum(u.request_count)::int AS requests, sum(u.eligible_answer_count)::int AS answers,
      sum(u.eligible_answer_cost_microdollars)::int AS spend
    FROM routing_usage_hourly u
    LEFT JOIN auto_model am ON am.auto_model_id = u.auto_model_id
    WHERE u.eligible_answer_count > 0
    GROUP BY 1 ORDER BY 1
  `);
  expect(rows).toEqual([
    { selection: 'auto', requests: 2, answers: 1, spend: 5 },
    { selection: 'unknown', requests: 1, answers: 1, spend: 7 },
  ]);
  expect(await db.select().from(routing_usage_hourly)).toHaveLength(3);
});

test('backfills missing settled routing hours including empty ones independently of generic coverage', async () => {
  await rebuildUsageHourlyHour(FIRST, { db });
  expect(await getRoutingUsageCoverage()).toBeNull();
  await rebuildRoutingUsageHour(FIRST, { db });
  await rebuildRoutingUsageHour(THIRD, { db });
  expect(await getRoutingUsageCoverage()).toEqual({ startDate: THIRD, endDate: END });
  const input = {
    db,
    now: NOW,
    deadline: Date.now() + 60_000,
    window: { start: '2026-11-10T08:00:00+00:00', end: END },
  };
  expect(await buildRoutingUsageHours(input)).toEqual({
    built: [SECOND],
    failed: [],
    overBudget: [],
    remaining: [],
    resumeEnd: null,
    withoutTaskCoverage: [SECOND, THIRD],
  });
  expect(await getRoutingUsageCoverage()).toEqual({ startDate: FIRST, endDate: END });
  expect((await db.select().from(routing_usage_hourly_hours)).map(marker => marker.rows)).toEqual([
    0, 0, 0,
  ]);
  await rebuildUsageHourlyHour(FIRST, { db });
  expect(await getRoutingUsageCoverage()).toEqual({ startDate: FIRST, endDate: END });
  expect((await db.select().from(usage_hourly_hours)).length).toBe(1);
  expect((await buildRoutingUsageHours(input)).built).toEqual([FIRST]);
  expect((await buildRoutingUsageHours(input)).built).toEqual([]);
});

test('certifies an empty routing subset without discarding general manual usage', async () => {
  await insertUsage({ created_at: FIRST, cost: 28, market_cost: 40 });
  await rebuildUsageHourlyHour(FIRST, { db });
  await rebuildRoutingUsageHour(FIRST, { db });
  const [general] = await db.select().from(usage_hourly_hours);
  const [routing] = await db.select().from(routing_usage_hourly_hours);
  expect(routing).toMatchObject({
    rows: 0,
    general_usage_built_at: general.built_at,
    general_usage_matches: true,
  });
  expect(await db.select().from(usage_hourly)).toMatchObject([
    { request_count: 1, cost_microdollars: 28, market_cost_microdollars: 40 },
  ]);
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
  await rebuildRoutingUsageHour(FIRST, { db });
  expect(await db.select().from(routing_usage_hourly)).toMatchObject([
    { task_type: TASK_TYPE_CODES.debugging, auto_model_id: tier.auto_model_id },
  ]);
  expect(await db.select().from(routing_usage_hourly_hours)).toMatchObject([
    { general_usage_matches: false },
  ]);
  expect(await getRoutingUsageCoverage()).toEqual({ startDate: FIRST, endDate: SECOND });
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
  await rebuildRoutingUsageHour(FIRST, { db });
  const compatible = async () => {
    const { rows } = await db.execute(sql`
      SELECT 1 FROM routing_usage_hourly_hours r JOIN usage_hourly_hours g
        ON g.hour = r.hour AND g.built_at = r.general_usage_built_at
      WHERE r.hour = ${FIRST} AND r.general_usage_matches
    `);
    return rows.length === 1;
  };
  expect(await compatible()).toBe(true);
  expect(await db.select().from(routing_usage_hourly)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ auto_model_id: null, classifier_cost_microdollars: 3 }),
    ])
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
  await rebuildRoutingUsageHour(FIRST, { db });
  expect(await db.select().from(routing_usage_hourly_hours)).toMatchObject([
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
  expect(await buildRoutingUsageHours(input)).toEqual({
    built: [older],
    failed: [],
    overBudget: [],
    remaining: [],
    resumeEnd: null,
    withoutTaskCoverage: [FIRST],
  });
  expect(
    await buildRoutingUsageHours({ ...input, window: { ...input.window, retryUnmatched: true } })
  ).toMatchObject({
    built: [FIRST],
    withoutTaskCoverage: [FIRST],
  });
  await rebuildUsageHourlyHour(FIRST, { db });
  expect((await buildRoutingUsageHours(input)).built).toEqual([FIRST]);
  expect(await compatible()).toBe(true);
  expect((await buildRoutingUsageHours(input)).built).toEqual([]);
});

test('resumes an explicit retry past a newer persistent mismatch', async () => {
  for (const hour of [FIRST, SECOND]) {
    await rebuildUsageHourlyHour(hour, { db });
    await insertUsage({ created_at: hour, model: 'auto-routing/classifier' });
    await rebuildRoutingUsageHour(hour, { db });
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
  const firstRun = await buildRoutingUsageHours({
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

  const continued = await buildRoutingUsageHours({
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
    rebuildRoutingUsageHour(FIRST, { db }),
    rebuildRoutingUsageHour(FIRST, { db }),
  ]);
  const [original] = await db.select().from(routing_usage_hourly_hours);
  expect(original.rows).toBe(1);
  expect(await db.select().from(routing_usage_hourly)).toHaveLength(1);
  await insertUsage({ created_at: FIRST, model: 'auto-routing/classifier', cost: 1 });
  await db.execute(sql`
    CREATE FUNCTION fail_routing_insert() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'fixture rejects routing write'; END; $$;
  `);
  try {
    await db.execute(sql`
      CREATE TRIGGER fail_routing_insert BEFORE INSERT ON routing_usage_hourly
      FOR EACH ROW EXECUTE FUNCTION fail_routing_insert()
    `);
    await expect(rebuildRoutingUsageHour(FIRST, { db })).rejects.toThrow();
    const [row] = await db.select().from(routing_usage_hourly);
    expect(row.cost_microdollars).toBe(16);
    expect(await db.select().from(routing_usage_hourly_hours)).toEqual([original]);
  } finally {
    await db.execute(sql`DROP TRIGGER IF EXISTS fail_routing_insert ON routing_usage_hourly`);
    await db.execute(sql`DROP FUNCTION fail_routing_insert()`);
  }
});

test.each([
  '2026-11-10T08:00:00',
  '2026-11-10T08:00:00-04:00',
  '2026-11-10T24:00:00Z',
  '2026-02-30T08:00:00Z',
  '2026-11-10T08:01:00Z',
])('rejects noncanonical or invalid backfill hour %s', async start => {
  await expect(
    buildRoutingUsageHours({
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
      rebuildRoutingUsageHour(FIRST, { db, deadline: Date.now() + 1_500 })
    ).rejects.toMatchObject({ cause: { code: '57014' } });
    expect(await db.select().from(routing_usage_hourly_hours)).toEqual([]);
    expect(await db.select().from(routing_usage_hourly)).toEqual([]);
    const { rows } = await db.execute(sql`SELECT usage_model FROM usage_model`);
    expect(rows).toEqual([]);
  } finally {
    await db.execute(sql`DROP TRIGGER IF EXISTS delay_routing_models ON usage_model`);
    await db.execute(sql`DROP TRIGGER IF EXISTS delay_routing_providers ON usage_provider`);
    await db.execute(sql`DROP FUNCTION delay_routing_lookup()`);
  }
  await expect(rebuildRoutingUsageHour(FIRST, { db })).resolves.toBe(1);
});
