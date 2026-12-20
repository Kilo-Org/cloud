/**
 * The exact SQL and params of every statement each usage read procedure sends
 * through `timedUsageQuery` (its snapshot transaction and live savepoint, plus
 * the coverage read where it loads coverage), together with the plan lookups
 * it sends through `readDb.execute`. Each read is recorded under four plans:
 * built rollups (`usage_hourly` and `usage_daily`), rollups mixed with unbuilt
 * hours read live, the fallback to `usage_hourly` when that live read times
 * out, and a sales demo organization's live usage.
 *
 * It does not record the authorization queries, which go through the `db`
 * query builder rather than `readDb.execute`, nor the `SET LOCAL statement_timeout`
 * and transaction configuration that `timedUsageQuery` sets up for each of its
 * transactions.
 *
 * The snapshot was recorded before the read path took a pluggable row source
 * and dimension registry, so it proves that refactor left those statements
 * byte-identical. Update it only for a change that is meant to alter them.
 */
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { eq, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type * as PgCoreModule from 'drizzle-orm/pg-core';

import { kilocode_users, organizations, organization_memberships } from '@kilocode/db/schema';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { demoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';
import { rebuildUsageDailyDay } from '@/lib/usage-daily-rollup';
import type * as UsageQueryModule from '@/lib/usage-query';
import { recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import { usageAnalyticsRouter } from './usage-analytics-router';

type Statement = { sql: string; params: unknown[] };

const mockStatements: Statement[] = [];
const mockLive = { fail: false };

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  errorExceptInTest: jest.fn(),
  logExceptInTest: jest.fn(),
}));

/**
 * Records every statement a usage read runs in its snapshot transaction. With
 * `mockLive.fail` set, the read inside the live savepoint fails as a statement
 * timeout, so the read falls back to `usage_hourly`.
 */
jest.mock('@/lib/usage-query', () => {
  const actual = jest.requireActual<typeof UsageQueryModule>('@/lib/usage-query');
  const { PgDialect: Dialect } = jest.requireActual<typeof PgCoreModule>('drizzle-orm/pg-core');
  const dialect = new Dialect();
  type Tx = Parameters<Parameters<typeof actual.timedUsageQuery>[1]>[0];
  const record = (tx: Tx, inSavepoint: boolean): Tx =>
    new Proxy(tx, {
      get(target, property, receiver) {
        if (property === 'execute') {
          return (query: SQL) => {
            const { sql, params } = dialect.sqlToQuery(query);
            mockStatements.push({ sql, params });
            if (inSavepoint && mockLive.fail && !sql.startsWith('SET LOCAL')) {
              throw Object.assign(new Error('canceling statement due to statement timeout'), {
                code: '57014',
              });
            }
            return target.execute(query);
          };
        }
        if (property === 'transaction') {
          return (run: (savepoint: Tx) => Promise<unknown>, config?: unknown) =>
            (target.transaction as (...args: unknown[]) => Promise<unknown>)(
              (savepoint: Tx) => run(record(savepoint, true)),
              config
            );
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
  return {
    ...actual,
    timedUsageQuery: ((params, queryFn) =>
      actual.timedUsageQuery(params, (tx, options) =>
        queryFn(record(tx, false), options)
      )) satisfies typeof actual.timedUsageQuery,
  };
});

const createCaller = createCallerFactory(usageAnalyticsRouter);
const dialect = new PgDialect();

const NOW = '2026-12-15T12:30:00.000Z';
const BUILT_FROM = '2026-10-01T00:00:00.000Z';
const BUILT_UNTIL = '2026-12-15T12:00:00.000Z';

const OWNER = { id: 'usage-read-sql-owner', user_numeric_id: 91_000_001 };
const MEMBER = { id: 'usage-read-sql-member', user_numeric_id: 91_000_002 };
const ORGANIZATION_NUMERIC_ID = 92_000_001;
const DEMO_NUMERIC_ID = 92_000_002;

const ROLLUP_WINDOW = {
  startDate: '2026-11-09T00:00:00.000Z',
  endDate: '2026-11-12T00:00:00.000Z',
};
const MIXED_WINDOW = { startDate: '2026-12-14T00:00:00.000Z', endDate: '2026-12-16T00:00:00.000Z' };

type TestUser = Awaited<ReturnType<typeof insertTestUser>>;
type Users = { owner: TestUser; member: TestUser };
type Scope = { organizationId: string };
type Caller = ReturnType<typeof createCaller>;

/** One read: the procedure and input a client sends, and the caller that sends it. */
type Read = {
  name: string;
  as: keyof Users;
  /** Whether the read can run in a personal scope, which a sales demo plan cannot. */
  personal?: boolean;
  run: (caller: Caller, window: typeof ROLLUP_WINDOW, scope: Scope) => Promise<unknown>;
};

const READS: Read[] = [
  {
    name: 'summary, organization-wide',
    as: 'owner',
    run: (caller, window, scope) =>
      caller.getSummary({ ...window, ...scope, granularity: 'day', viewAs: 'org-wide' }),
  },
  {
    name: 'summary, personal',
    as: 'owner',
    personal: true,
    run: (caller, window) =>
      caller.getSummary({ ...window, granularity: 'day', personalScope: 'include-orgs' }),
  },
  {
    name: 'timeseries by day',
    as: 'owner',
    run: (caller, window, scope) =>
      caller.getTimeseries({
        ...window,
        ...scope,
        granularity: 'day',
        viewAs: 'org-wide',
        metric: 'cost',
      }),
  },
  {
    name: 'timeseries by hour, split by model, filtered',
    as: 'owner',
    run: (caller, window, scope) =>
      caller.getTimeseries({
        ...window,
        ...scope,
        granularity: 'hour',
        viewAs: 'org-wide',
        metric: 'tokens',
        splitBy: 'model',
        features: ['cli', 'unknown'],
        excludedProjects: ['secret'],
        models: ['acme/alpha'],
      }),
  },
  {
    name: 'timeseries by week, split by provider, market cost',
    as: 'owner',
    run: (caller, window, scope) =>
      caller.getTimeseries({
        ...window,
        ...scope,
        granularity: 'week',
        viewAs: 'org-wide',
        costSource: 'market',
        metric: 'cacheHitRatio',
        splitBy: 'provider',
        excludedProviders: ['unknown'],
      }),
  },
  {
    name: 'breakdown by feature',
    as: 'owner',
    run: (caller, window, scope) =>
      caller.getBreakdown({
        ...window,
        ...scope,
        granularity: 'day',
        viewAs: 'org-wide',
        dimension: 'feature',
        metric: 'requests',
      }),
  },
  {
    name: 'breakdown by project, own usage',
    as: 'member',
    run: (caller, window, scope) =>
      caller.getBreakdown({
        ...window,
        ...scope,
        granularity: 'month',
        viewAs: 'self',
        dimension: 'project',
        metric: 'cost',
        limit: 50,
        inferenceProviders: ['acme'],
        autoModels: ['kilo-auto/balanced'],
      }),
  },
  {
    name: 'breakdown by organization, personal',
    as: 'owner',
    personal: true,
    run: (caller, window) =>
      caller.getBreakdown({
        ...window,
        granularity: 'day',
        personalScope: 'include-orgs',
        dimension: 'organization',
        metric: 'tokens',
      }),
  },
  {
    name: 'table by day, grouped by user, model and project',
    as: 'owner',
    run: (caller, window, scope) =>
      caller.getTable({
        ...window,
        ...scope,
        granularity: 'day',
        viewAs: 'org-wide',
        groupBy: ['user', 'model', 'project'],
        excludedUserIds: [MEMBER.id],
        modes: ['code'],
      }),
  },
  {
    name: 'table by hour, ungrouped',
    as: 'owner',
    run: (caller, window, scope) =>
      caller.getTable({
        ...window,
        ...scope,
        granularity: 'hour',
        viewAs: 'org-wide',
        groupBy: [],
        limit: 10,
      }),
  },
  {
    name: 'table by day, grouped by feature, auto model and inference provider',
    as: 'owner',
    run: (caller, window, scope) =>
      caller.getTable({
        ...window,
        ...scope,
        granularity: 'day',
        viewAs: 'org-wide',
        groupBy: ['feature', 'autoModel', 'inferenceProvider'],
        excludedFeatures: ['unknown'],
      }),
  },
  {
    name: 'benchmark charges',
    as: 'owner',
    run: (caller, window, scope) =>
      caller.getBenchmarkCharges({ ...window, ...scope, granularity: 'day', viewAs: 'org-wide' }),
  },
];

type Plan = {
  name: string;
  window: typeof ROLLUP_WINDOW;
  scope: (ids: { organizationId: string; demoId: string }) => Scope;
  failLive?: boolean;
  demo?: boolean;
};

const PLANS: Plan[] = [
  {
    name: 'rollup',
    window: ROLLUP_WINDOW,
    scope: ids => ({ organizationId: ids.organizationId }),
  },
  { name: 'mixed', window: MIXED_WINDOW, scope: ids => ({ organizationId: ids.organizationId }) },
  {
    name: 'live-unbuilt fallback',
    window: MIXED_WINDOW,
    scope: ids => ({ organizationId: ids.organizationId }),
    failLive: true,
  },
  {
    name: 'sales demo',
    window: ROLLUP_WINDOW,
    scope: ids => ({ organizationId: ids.demoId }),
    demo: true,
  },
];

let users: Users;
let ids: { organizationId: string; demoId: string };

/**
 * Inserts a user with a fixed numeric id. `insertTestUser` takes it from a
 * sequence that test cleanup does not restart, so it depends on earlier suites
 * in the same Jest worker database.
 */
async function insertTestUserWithNumericId(user: typeof OWNER): Promise<TestUser> {
  const inserted = await insertTestUser(user);
  const [pinned] = await db
    .update(kilocode_users)
    .set({ user_numeric_id: user.user_numeric_id })
    .where(eq(kilocode_users.id, inserted.id))
    .returning();
  return pinned;
}

/** Replaces the generated organization ids, the only ids that differ between runs. */
function stable(statement: Statement): Statement {
  const replace = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      const mapped = value.map(replace);
      return mapped.every(item => item === '<organization>' || item === '<sales-demo-organization>')
        ? mapped.sort()
        : mapped;
    }
    if (value === ids.organizationId) return '<organization>';
    if (value === ids.demoId) return '<sales-demo-organization>';
    return value;
  };
  return { sql: statement.sql, params: statement.params.map(replace) };
}

beforeEach(async () => {
  await cleanupDbForTest();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(NOW));
  clearUsageCoverageCacheForTest();
  await recordUsageHours(BUILT_FROM, BUILT_UNTIL);
  await rebuildUsageDailyDay('2026-11-10', { db });
  const owner = await insertTestUserWithNumericId(OWNER);
  const member = await insertTestUserWithNumericId(MEMBER);
  users = { owner, member };
  const organization = await createTestOrganization('Read SQL', owner.id, 0);
  const demo = await createTestOrganization(
    'Read SQL demo',
    owner.id,
    0,
    demoOrganizationSettings(new Date(NOW))
  );
  await db
    .update(organizations)
    .set({ organization_numeric_id: ORGANIZATION_NUMERIC_ID })
    .where(eq(organizations.id, organization.id));
  await db
    .update(organizations)
    .set({ organization_numeric_id: DEMO_NUMERIC_ID })
    .where(eq(organizations.id, demo.id));
  await db.insert(organization_memberships).values([
    { organization_id: organization.id, kilo_user_id: member.id, role: 'member' },
    { organization_id: demo.id, kilo_user_id: member.id, role: 'member' },
  ]);
  ids = { organizationId: organization.id, demoId: demo.id };
  mockStatements.length = 0;
  mockLive.fail = false;
});

afterEach(() => {
  jest.restoreAllMocks();
  clearUsageCoverageCacheForTest();
});

describe.each(PLANS)('the $name plan', plan => {
  const reads = plan.demo ? READS.filter(read => !read.personal) : READS;

  test.each(reads)('$name', async read => {
    const planStatements: Statement[] = [];
    const execute = readDb.execute.bind(readDb);
    jest.spyOn(readDb, 'execute').mockImplementation(((query: SQL) => {
      planStatements.push(dialect.sqlToQuery(query));
      return execute(query);
    }) as typeof readDb.execute);
    mockLive.fail = plan.failLive === true;

    await read.run(createCaller({ user: users[read.as] }), plan.window, plan.scope(ids));

    const statements = [...planStatements, ...mockStatements].map(stable);
    expect(statements.some(statement => statement.sql.includes('u.request_count'))).toBe(true);
    if (plan.failLive) {
      expect(statements.filter(s => s.sql.includes('FROM microdollar_usage')).length).toBe(1);
    }
    expect(statements).toMatchSnapshot();
  });
});
