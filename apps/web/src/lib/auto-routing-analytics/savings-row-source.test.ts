import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { TAXONOMY_ROUTE_KEYS } from '@kilocode/auto-routing-contracts';
import { organization_memberships } from '@kilocode/db/schema';
import { SUBTASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { loadEffectiveMembershipRowsForUser } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION } from '@/lib/auto-routing-usage-hourly-rollup';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import {
  dimensionConditions,
  resolveNumericIds,
  scopeConditions,
  scopeIdsToResolve,
  type UsageReadMode,
  type UsageRows,
} from '@/lib/usage-analytics/query';
import type { SavingsBaseline } from '@/lib/usage-analytics/savings-baseline';
import {
  insertRoutingUsageHourly,
  recordUsageHours,
  type RoutingUsageHourlyFixture,
} from '@/tests/helpers/usage-hourly.helper';
import { UsageAnalyticsFiltersSchema } from '@/routers/usage-analytics-schemas';
import { estimateDailySavings } from './savings-estimate';
import {
  readSavingsCoverage,
  readSavingsStart,
  savingsAnswersSql,
  savingsRead,
  savingsRowSource,
  toSavingsAnswerRows,
} from './savings-row-source';

type TestUser = Awaited<ReturnType<typeof insertTestUser>>;

const WINDOW = { start: '2026-12-05T00:00:00.000Z', end: '2026-12-07T00:00:00.000Z' };
const DAY_5_10 = '2026-12-05T10:00:00.000Z';
const DAY_5_11 = '2026-12-05T11:00:00.000Z';
const DAY_6_10 = '2026-12-06T10:00:00.000Z';
const DAY_6_11 = '2026-12-06T11:00:00.000Z';
const LIVE_END = '2026-12-07T01:00:00.000Z';
const FEATURE = SUBTASK_TYPE_CODES.feature_development;
const EFFICIENT = 'kilo-auto/efficient';

/** The daily statement as it rendered before the split was added, text and parameters. */
const DAILY_STATEMENT = [
  '',
  "        SELECT 'answer' AS kind, a.day, a.subtask_type, a.auto_model,",
  '          a.answer_count, a.answer_cost_microdollars, NULL::integer AS covered_hours',
  '        FROM (',
  '    SELECT',
  "      to_char(u.hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,",
  '      u.subtask_type,',
  '      am.auto_model,',
  '      SUM(u.auto_answer_count)::bigint AS answer_count,',
  '      SUM(u.auto_answer_cost_microdollars)::bigint AS answer_cost_microdollars',
  '    FROM (SELECT u.* FROM "auto_routing_usage_hourly" u',
  '          WHERE u.hour >= $1::timestamptz',
  '            AND u.hour < $2::timestamptz',
  '            AND u.hour IN (SELECT rh.hour',
  '    FROM "auto_routing_usage_hourly_hours" rh',
  '    JOIN "usage_hourly_hours" gh ON gh.hour = rh.hour',
  '    WHERE rh.hour >= $3::timestamptz',
  '      AND rh.hour < $4::timestamptz',
  '      AND rh.general_usage_matches',
  '      AND rh.general_usage_built_at = gh.built_at',
  '      AND rh.build_version >= $5::integer)) u',
  '    LEFT JOIN "auto_model" am ON am.auto_model_id = u.auto_model_id',
  '    WHERE u.auto_answer_count > 0',
  '    GROUP BY 1, 2, 3',
  '    ORDER BY 1, 2, 3) a',
  '        UNION ALL',
  "        SELECT 'coverage', c.day, NULL, NULL, NULL, NULL, c.hours",
  '        FROM (',
  "    SELECT to_char(h.hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, COUNT(*)::integer AS hours",
  '    FROM (SELECT rh.hour',
  '    FROM "auto_routing_usage_hourly_hours" rh',
  '    JOIN "usage_hourly_hours" gh ON gh.hour = rh.hour',
  '    WHERE rh.hour >= $6::timestamptz',
  '      AND rh.hour < $7::timestamptz',
  '      AND rh.general_usage_matches',
  '      AND rh.general_usage_built_at = gh.built_at',
  '      AND rh.build_version >= $8::integer) h',
  '    GROUP BY 1) c',
  '        ORDER BY 1, 2, 3, 4',
].join('\n');
const DAILY_PARAMS = [
  WINDOW.start,
  WINDOW.end,
  WINDOW.start,
  WINDOW.end,
  2,
  WINDOW.start,
  WINDOW.end,
  2,
];

let user: TestUser;
let other: TestUser;

/** Records routing hours in `[from, to)` against the current general build. */
async function recordRoutingHours(
  from: string,
  to: string,
  { version = 2, matches = true }: { version?: number; matches?: boolean } = {}
) {
  await db.execute(sql`
    INSERT INTO auto_routing_usage_hourly_hours
      (hour, rows, general_usage_built_at, general_usage_matches, build_version)
    SELECT hour, 0, built_at, ${matches}, ${version}::integer
    FROM usage_hourly_hours
    WHERE hour >= ${from}::timestamptz AND hour < ${to}::timestamptz
    ON CONFLICT (hour) DO UPDATE SET
      general_usage_built_at = excluded.general_usage_built_at,
      general_usage_matches = excluded.general_usage_matches,
      build_version = excluded.build_version
  `);
}

function answers(overrides: Partial<RoutingUsageHourlyFixture>) {
  return insertRoutingUsageHourly({
    hour: DAY_5_10,
    userNumericId: user.user_numeric_id as number,
    autoModel: EFFICIENT,
    subtaskType: FEATURE,
    ...overrides,
  });
}

type ReadOptions = { as?: TestUser; start?: string | null; rows?: UsageRows };

/** The answer rows of a read, scoped and filtered as `queryUsage` scopes it. */
async function readAnswerRows(
  filters: Record<string, unknown> = {},
  { as = user, start = WINDOW.start, rows }: ReadOptions = {}
) {
  const parsed = UsageAnalyticsFiltersSchema.parse({
    startDate: WINDOW.start,
    endDate: WINDOW.end,
    granularity: 'day',
    ...filters,
  });
  const accessibleOrganizationIds =
    !parsed.organizationId &&
    (parsed.organizationIds?.length ?? 0) === 0 &&
    parsed.personalScope === 'include-orgs'
      ? [
          ...new Set(
            (await loadEffectiveMembershipRowsForUser(as.id)).map(row => row.organizationId)
          ),
        ]
      : undefined;
  const ids = await resolveNumericIds(
    db,
    scopeIdsToResolve(parsed, as.id, accessibleOrganizationIds)
  );
  const scope = scopeConditions(parsed, as.id, ids, accessibleOrganizationIds);
  if (!scope) throw new Error('empty scope');
  const conditions = (mode: UsageReadMode) => [...scope, ...dimensionConditions(parsed, mode)];
  const source = savingsRowSource(start)(
    rows ?? { rollup: [{ table: 'usage_hourly', ...WINDOW }], live: null },
    conditions
  );
  const result = await db.execute<Record<string, unknown>>(savingsAnswersSql(source));
  return toSavingsAnswerRows(result.rows);
}

async function readAnswers(filters: Record<string, unknown> = {}, options: ReadOptions = {}) {
  return (await readAnswerRows(filters, options)).map(row => [
    row.day,
    row.subtask,
    row.autoModel,
    row.answerCount,
    row.answerCostMicrodollars,
  ]);
}

beforeEach(async () => {
  await cleanupDbForTest();
  clearUsageCoverageCacheForTest();
  await recordUsageHours('2026-12-01T00:00:00.000Z', '2026-12-08T00:00:00.000Z');
  // Every hour of the window is built; only the hours below carry the measures.
  await recordRoutingHours(WINDOW.start, WINDOW.end, { version: 1 });
  await recordRoutingHours(DAY_5_10, DAY_5_11);
  await recordRoutingHours(DAY_6_10, '2026-12-06T13:00:00.000Z');
  await recordRoutingHours(DAY_6_11, '2026-12-06T12:00:00.000Z', { matches: false });
  user = await insertTestUser();
  other = await insertTestUser();
});

afterEach(() => clearUsageCoverageCacheForTest());

describe('savingsRowSource', () => {
  test('reads only compatible hours built with the measures, from the savings start', async () => {
    await answers({ autoAnswerCount: 2, autoAnswerCost: 50, requestCount: 3, cost: 70 });
    await answers({ autoModel: 'kilo-auto/balanced', autoAnswerCount: 1, autoAnswerCost: 10 });
    await answers({ subtaskType: null, autoAnswerCount: 1, autoAnswerCost: 7 });
    await answers({ subtaskType: 99, autoAnswerCount: 1, autoAnswerCost: 8 });
    // Usage without confirmed answers, such as fallbacks, has no row, even alone in its group.
    await answers({
      subtaskType: SUBTASK_TYPE_CODES.bug_fixing,
      autoAnswerCount: 0,
      autoAnswerCost: 0,
      cost: 40,
    });
    await answers({ hour: '2026-12-06T12:00:00.000Z', autoAnswerCount: 1, autoAnswerCost: 30 });
    // A version-1 hour, an incompatible hour and a live hour are not read, although the live
    // hour has a compatible version-2 build.
    await answers({ hour: DAY_5_11, autoAnswerCount: 5, autoAnswerCost: 500 });
    await answers({ hour: DAY_6_11, autoAnswerCount: 6, autoAnswerCost: 600 });
    await recordRoutingHours(WINDOW.end, LIVE_END);
    await answers({ hour: WINDOW.end, autoAnswerCount: 7, autoAnswerCost: 700 });

    const live: UsageRows['live'] = {
      kind: 'unbuilt',
      window: { start: WINDOW.end, end: LIVE_END },
      scope: { organizationIds: null, userId: user.id },
    };
    const rows = { rollup: [{ table: 'usage_hourly' as const, ...WINDOW }], live };
    const read = await readAnswers({}, { rows });
    expect(read.filter(row => row[1] === 'debugging/bug_fixing')).toEqual([]);
    expect(read).toEqual([
      ['2026-12-05', 'implementation/feature_development', 'kilo-auto/balanced', 1, 10],
      ['2026-12-05', 'implementation/feature_development', EFFICIENT, 2, 50],
      ['2026-12-05', null, EFFICIENT, 1, 8],
      ['2026-12-05', null, EFFICIENT, 1, 7],
      ['2026-12-06', 'implementation/feature_development', EFFICIENT, 1, 30],
    ]);

    // Hours before the savings start are not read.
    expect(await readAnswers({}, { start: '2026-12-06T00:00:00.000Z' })).toEqual([
      ['2026-12-06', 'implementation/feature_development', EFFICIENT, 1, 30],
    ]);
    expect(await readAnswers({}, { start: WINDOW.end })).toEqual([]);
    expect(await readAnswers({}, { start: null })).toEqual([]);
  });

  test('applies the read scope and dimension filters', async () => {
    const orgA = await createTestOrganization('Savings A', user.id, 0);
    const orgB = await createTestOrganization('Savings B', other.id, 0);
    const orgAId = orgA.organization_numeric_id;
    const otherId = other.user_numeric_id as number;
    await answers({ autoAnswerCount: 1, autoAnswerCost: 1 });
    const codes = SUBTASK_TYPE_CODES;
    await answers({
      organizationNumericId: orgAId,
      subtaskType: codes.code_generation,
      autoAnswerCount: 1,
      autoAnswerCost: 2,
    });
    await answers({
      userNumericId: otherId,
      organizationNumericId: orgAId,
      subtaskType: codes.test_creation,
      autoModel: 'kilo-auto/frontier',
      autoAnswerCount: 1,
      autoAnswerCost: 4,
    });
    await answers({
      userNumericId: otherId,
      organizationNumericId: orgB.organization_numeric_id,
      subtaskType: codes.bug_fixing,
      autoAnswerCount: 1,
      autoAnswerCost: 8,
    });
    const costs = async (filters: Record<string, unknown>, as = user) =>
      (await readAnswers(filters, { as })).map(row => row[4]);

    expect(await costs({})).toEqual([1]);
    expect(await costs({ personalScope: 'include-orgs' })).toEqual([1, 2]);
    const orgWide = { organizationId: orgA.id, viewAs: 'org-wide' };
    expect(await costs(orgWide)).toEqual([2, 4]);
    expect(await costs({ organizationId: orgA.id })).toEqual([2]);
    expect(await costs({ ...orgWide, autoModels: [EFFICIENT] })).toEqual([2]);
    expect(await costs({ organizationIds: [orgA.id, orgB.id] })).toEqual([2, 4, 8]);
    expect(await costs({ personalScope: 'include-orgs' }, other)).toEqual([8]);
  });

  test('include-orgs excludes usage from organizations whose membership was revoked', async () => {
    const org = await createTestOrganization('Savings revoked', user.id, 0);
    await answers({ autoAnswerCount: 1, autoAnswerCost: 1 });
    await answers({
      organizationNumericId: org.organization_numeric_id,
      autoModel: 'kilo-auto/balanced',
      autoAnswerCount: 1,
      autoAnswerCost: 2,
    });
    const costs = async (filters: Record<string, unknown>) =>
      (await readAnswers(filters)).map(row => row[4] as number).sort((a, b) => a - b);

    expect(await costs({ personalScope: 'include-orgs' })).toEqual([1, 2]);

    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, org.id));

    expect(await costs({ personalScope: 'include-orgs' })).toEqual([1]);
  });

  test('applies the read scope on every rollup segment', async () => {
    const otherId = other.user_numeric_id as number;
    await answers({ autoAnswerCount: 1, autoAnswerCost: 1 });
    await answers({ hour: DAY_6_10, autoAnswerCount: 1, autoAnswerCost: 2 });
    await answers({ userNumericId: otherId, autoAnswerCount: 1, autoAnswerCost: 4 });
    await answers({
      hour: DAY_6_10,
      userNumericId: otherId,
      autoAnswerCount: 1,
      autoAnswerCost: 8,
    });
    const split = '2026-12-06T00:00:00.000Z';
    const rollup = [
      { table: 'usage_hourly' as const, start: WINDOW.start, end: split },
      { table: 'usage_hourly' as const, start: split, end: WINDOW.end },
    ];
    const rows = await readAnswers({}, { rows: { rollup, live: null } });
    expect(rows.map(row => row[4])).toEqual([1, 2]);
  });

  test('refuses daily runs', () => {
    expect(() =>
      savingsRowSource(WINDOW.start)(
        { rollup: [{ table: 'usage_daily', ...WINDOW }], live: null },
        () => []
      )
    ).toThrow('Savings measures are read from usage_hourly only');
  });
});

describe('savingsRead', () => {
  const dialect = new PgDialect();
  const statement = (savingsStart: string | null, options?: Parameters<typeof savingsRead>[2]) => {
    const source = savingsRowSource(savingsStart)(
      { rollup: [{ table: 'usage_hourly', ...WINDOW }], live: null },
      () => [sql`u.user_numeric_id = 1`]
    );
    return dialect.sqlToQuery(savingsRead(WINDOW, savingsStart, options).statement(source));
  };

  // The daily savings read must not change when classifier charges are off.
  test('without classifier charges, the statement is the answers and coverage read alone', () => {
    const covered = statement(WINDOW.start);
    expect(covered.sql).toMatch(
      /^\n {8}SELECT 'answer' AS kind, a\.day, a\.subtask_type, a\.auto_model,\n {10}a\.answer_count, a\.answer_cost_microdollars, NULL::integer AS covered_hours\n {8}FROM \(\n/
    );
    expect(covered.sql).toContain(
      ") a\n        UNION ALL\n        SELECT 'coverage', c.day, NULL, NULL, NULL, NULL, c.hours\n        FROM (\n"
    );
    expect(covered.sql).toMatch(/GROUP BY 1\) c\n {8}ORDER BY 1, 2, 3, 4$/);
    expect(covered.params).toEqual([
      WINDOW.start,
      WINDOW.end,
      WINDOW.start,
      WINDOW.end,
      AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION,
      WINDOW.start,
      WINDOW.end,
      AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION,
    ]);
    expect(statement(null).sql).toMatch(/ORDER BY 1, 2, 3\) a\n {8}\n {8}ORDER BY 1, 2, 3, 4$/);
    for (const text of [covered.sql, statement(null).sql]) {
      expect(text).not.toContain('charges_microdollars');
      expect(text).not.toContain('classifier');
    }

    const withCharges = statement(WINDOW.start, { classifierCharges: true }).sql;
    expect(withCharges).toContain('covered_hours, NULL::bigint AS charges_microdollars');
    expect(withCharges).toContain('c.hours, NULL, NULL\n');
    expect(withCharges).toContain("SELECT 'classifier'");
  });

  test('answers and charges share one scoped source while coverage counts hours separately', () => {
    for (const split of [undefined, 'mode', 'servedModel'] as const) {
      const { sql: text } = statement(WINDOW.start, { split, classifierCharges: true });
      const shared = text.slice(0, text.indexOf("SELECT 'answer' AS kind"));
      expect(shared).toContain('WITH savings_rows AS MATERIALIZED');
      expect(text.match(/FROM "auto_routing_usage_hourly" u/g)).toHaveLength(1);
      expect(shared).toContain('u.user_numeric_id = 1');
      expect(shared).toContain('WHERE u.auto_answer_count > 0 OR u.model_id = (');
      expect(text.match(/FROM savings_rows u/g)).toHaveLength(2);
      expect(text.match(/FROM "auto_routing_usage_hourly_hours" rh/g)).toHaveLength(2);
      if (split === 'mode') expect(text).toContain('sd.mode_id = u.mode_id');
      if (split === 'servedModel') expect(text).toContain('sd.usage_model_id = u.model_id');
    }
  });

  const render = (split?: 'mode' | 'servedModel') => {
    const source = savingsRowSource(WINDOW.start)(
      { rollup: [{ table: 'usage_hourly', ...WINDOW }], live: null },
      () => []
    );
    return new PgDialect().sqlToQuery(
      savingsRead(WINDOW, WINDOW.start, { split }).statement(source)
    );
  };

  test('without a split, the daily statement has no label column and no split join', () => {
    const daily = render();
    expect(daily.sql).not.toMatch(/label/i);
    expect(daily.sql).not.toMatch(/"mode"|"usage_model"|\bsd\b/);
    expect(daily.sql).toBe(DAILY_STATEMENT);
    expect(daily.params).toEqual(DAILY_PARAMS);
    // The same render with a split has them, so the checks above can fail.
    expect(render('mode').sql).toMatch(/sd\.mode AS label,[\s\S]*LEFT JOIN "mode" sd/);
    expect(render('servedModel').sql).toMatch(
      /sd\.usage_model AS label,[\s\S]*LEFT JOIN "usage_model" sd/
    );
  });
});

describe('readSavingsCoverage', () => {
  // Day 6 has two covered hours and still yields one entry, as the estimate requires.
  test('counts the hours with readable measures per day, one entry per day', async () => {
    await expect(readSavingsStart()).resolves.toBe(WINDOW.start);
    await expect(readSavingsCoverage(db, WINDOW, WINDOW.start)).resolves.toEqual([
      { day: '2026-12-05', coveredHours: 1, expectedHours: 24 },
      { day: '2026-12-06', coveredHours: 2, expectedHours: 24 },
    ]);
    const settled = { start: WINDOW.start, end: '2026-12-06T12:00:00.000Z' };
    await expect(readSavingsCoverage(db, settled, '2026-12-06T00:00:00.000Z')).resolves.toEqual([
      { day: '2026-12-05', coveredHours: 0, expectedHours: 24 },
      { day: '2026-12-06', coveredHours: 1, expectedHours: 12 },
    ]);
    await expect(readSavingsCoverage(db, WINDOW, null)).resolves.toEqual([
      { day: '2026-12-05', coveredHours: 0, expectedHours: 24 },
      { day: '2026-12-06', coveredHours: 0, expectedHours: 24 },
    ]);
  });

  test('feeds the estimate: Balanced with Efficient, uncovered and empty hours', async () => {
    await recordRoutingHours('2026-12-06T00:00:00.000Z', WINDOW.end, { version: 1 });
    await recordRoutingHours('2026-12-06T09:00:00.000Z', DAY_6_10);
    await answers({ autoAnswerCount: 2, autoAnswerCost: 100_000 });
    await answers({ autoModel: 'kilo-auto/balanced', autoAnswerCount: 1, autoAnswerCost: 20_000 });
    await answers({ subtaskType: null, autoAnswerCount: 1, autoAnswerCost: 30_000 });
    await answers({ hour: DAY_6_10, autoAnswerCount: 4, autoAnswerCost: 400_000 });

    const subtasks = Object.fromEntries(
      TAXONOMY_ROUTE_KEYS.map(route => [
        route,
        route === 'implementation/feature_development'
          ? { model: 'm', variant: null, accuracy: 0.8, avgCostUsd: 0.05 }
          : null,
      ])
    ) as SavingsBaseline['subtasks'];
    const efficient = { model: 'm', router: 'efficient' as const, benchmarkVersion: 'v1' };
    const estimate = estimateDailySavings({
      answers: await readAnswerRows(),
      coverage: await readSavingsCoverage(db, WINDOW, WINDOW.start),
      baselines: { efficient: { ...efficient, minAccuracy: 0.7, subtasks }, frontier: null },
      dataAvailableSince: WINDOW.start,
    });

    expect(estimate.days.map(day => [day.day, day.coveredHours, day.partial])).toEqual([
      ['2026-12-05', 1, true],
      ['2026-12-06', 1, true],
    ]);
    // Day 6's only covered hour (09:00) is empty, so it reads 0; 10:00 is version 1.
    expect(estimate.cells).toEqual([
      expect.objectContaining({
        day: '2026-12-05',
        router: 'efficient',
        answerCount: 3,
        billedCostMicrodollars: 120_000,
        savingsMicrodollars: 30_000,
      }),
      expect.objectContaining({
        day: '2026-12-06',
        answerCount: 0,
        billedCostMicrodollars: 0,
        savingsMicrodollars: 0,
        cumulativeSavingsMicrodollars: 30_000,
      }),
    ]);
    expect(estimate.notEstimatedCostMicrodollars).toBe(30_000);
  });
});
