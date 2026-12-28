import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { kilocode_users, user_auth_provider } from '@kilocode/db/schema';
import type { getAllUserProviders as GetAllUserProviders } from '@/lib/user';

type QueryCall = {
  kind: 'select' | 'selectDistinct';
  fields: Record<string, unknown>;
  table: unknown;
  where: unknown;
  limit: number | undefined;
};

type QueryResult = unknown[] | Promise<unknown[]>;

const mockQueries: QueryCall[] = [];
const mockResults = new Map<unknown, QueryResult[]>();

function takeResult(table: unknown): QueryResult {
  const queue = mockResults.get(table);
  if (!queue || queue.length === 0) return [];
  return queue.shift()!;
}

function createQueryBuilder(
  kind: QueryCall['kind'],
  fields: Record<string, unknown>,
  table: unknown
): unknown {
  const call: QueryCall = { kind, fields, table, where: undefined, limit: undefined };
  const builder = {
    from(nextTable: unknown) {
      call.table = nextTable;
      return builder;
    },
    where(condition: unknown) {
      call.where = condition;
      return builder;
    },
    orderBy() {
      return builder;
    },
    limit(count: number) {
      call.limit = count;
      mockQueries.push(call);
      return Promise.resolve(takeResult(call.table));
    },
  };
  return builder;
}

const mockDb = {
  select: jest.fn((fields: Record<string, unknown>) =>
    createQueryBuilder('select', fields, undefined)
  ),
  selectDistinct: jest.fn((fields: Record<string, unknown>) =>
    createQueryBuilder('selectDistinct', fields, undefined)
  ),
  query: {},
};

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: mockDb }));

jest.mock('@kilocode/web-shared/lib/posthog', () => {
  const client = {
    capture: jest.fn(),
    alias: jest.fn(),
    debug: jest.fn(),
    isFeatureEnabled: jest.fn(),
    getFeatureFlag: jest.fn(),
    getFeatureFlagPayload: jest.fn(),
  };
  return {
    __esModule: true,
    default: jest.fn(() => client),
    capturePostHogBatch: jest.fn(async () => {}),
    flushPostHog: jest.fn(async () => {}),
    shutdownPosthog: jest.fn(async () => {}),
  };
});

// @swc/jest does not hoist jest.mock above imports, so load the module under test
// after the mocks are registered.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getAllUserProviders } = require('@/lib/user') as {
  getAllUserProviders: typeof GetAllUserProviders;
};

function enqueueResult(table: unknown, result: QueryResult): void {
  const queue = mockResults.get(table);
  if (queue) {
    queue.push(result);
  } else {
    mockResults.set(table, [result]);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

const dialect = new PgDialect();

function renderSql(statement: unknown): string {
  return dialect.sqlToQuery(statement as SQL).sql;
}

function normalizedUserQueryCalls(): QueryCall[] {
  return mockQueries.filter(call => call.kind === 'select' && call.table === kilocode_users);
}

function assertProjectedUserColumns(call: QueryCall): void {
  expect(Object.keys(call.fields)).toEqual([
    'id',
    'google_user_email',
    'hosted_domain',
    'providers',
  ]);
  const providersSql = renderSql(call.fields.providers);
  expect(providersSql).toContain('jsonb_agg');
  expect(providersSql).toContain('ORDER BY');
  expect(providersSql).toContain('created_at');
  expect(providersSql).toContain('user_auth_provider');
}

beforeEach(() => {
  jest.clearAllMocks();
  mockQueries.length = 0;
  mockResults.clear();
});

describe('getAllUserProviders sign-in discovery', () => {
  test('runs linked-provider and primary-mailbox candidate lookups concurrently', async () => {
    const linkedProvidersGate = deferred<unknown[]>();
    enqueueResult(user_auth_provider, linkedProvidersGate.promise);
    enqueueResult(kilocode_users, [
      {
        id: '00000000-0000-4000-8000-000000000001',
        google_user_email: 'primary@example.com',
        hosted_domain: null,
        providers: [
          { provider: 'google', hosted_domain: null },
          { provider: 'workos', hosted_domain: 'example.com' },
        ],
      },
    ]);

    const pending = getAllUserProviders('  PRIMARY@example.com ');

    // Give both independent lookups a chance to start before either resolves.
    await Promise.resolve();
    await Promise.resolve();

    expect(mockDb.selectDistinct).toHaveBeenCalledTimes(1);
    expect(mockDb.select).toHaveBeenCalledTimes(1);
    const [normalizedCall] = normalizedUserQueryCalls();
    expect(normalizedCall).toBeDefined();
    assertProjectedUserColumns(normalizedCall);

    linkedProvidersGate.resolve([{ kilo_user_id: '00000000-0000-4000-8000-000000000001' }]);

    await expect(pending).resolves.toEqual({
      kind: 'found',
      user: {
        kiloUserId: '00000000-0000-4000-8000-000000000001',
        providers: ['google', 'workos'],
        primaryEmail: 'primary@example.com',
        workosHostedDomain: 'example.com',
      },
    });
    expect(mockQueries).toHaveLength(2);
  });

  test('resolves a linked-only secondary email in one projected fallback query', async () => {
    enqueueResult(user_auth_provider, [{ kilo_user_id: '00000000-0000-4000-8000-000000000001' }]);
    enqueueResult(kilocode_users, []);
    enqueueResult(kilocode_users, [
      {
        id: '00000000-0000-4000-8000-000000000001',
        google_user_email: 'primary@example.com',
        hosted_domain: 'example.com',
        providers: [
          { provider: 'github', hosted_domain: null },
          { provider: 'workos', hosted_domain: null },
        ],
      },
    ]);

    await expect(getAllUserProviders('secondary@example.com')).resolves.toEqual({
      kind: 'found',
      user: {
        kiloUserId: '00000000-0000-4000-8000-000000000001',
        providers: ['github', 'workos'],
        primaryEmail: 'primary@example.com',
        workosHostedDomain: undefined,
      },
    });

    expect(mockQueries).toHaveLength(3);
    const userCalls = normalizedUserQueryCalls();
    expect(userCalls).toHaveLength(2);
    assertProjectedUserColumns(userCalls[0]);
    assertProjectedUserColumns(userCalls[1]);
  });

  test('fails closed as ambiguous without additional queries when candidates disagree', async () => {
    enqueueResult(user_auth_provider, [{ kilo_user_id: '00000000-0000-4000-8000-000000000001' }]);
    enqueueResult(kilocode_users, [
      {
        id: '00000000-0000-4000-8000-000000000002',
        google_user_email: 'other@example.com',
        hosted_domain: null,
        providers: [],
      },
    ]);

    await expect(getAllUserProviders('shared@example.com')).resolves.toEqual({
      kind: 'ambiguous',
    });
    expect(mockQueries).toHaveLength(2);
  });

  test('returns not_found for an email that matches no account', async () => {
    await expect(getAllUserProviders('nobody@example.com')).resolves.toEqual({
      kind: 'not_found',
    });
    expect(mockQueries).toHaveLength(2);
  });

  test('returns not_found when a linked provider points at a missing user', async () => {
    enqueueResult(user_auth_provider, [{ kilo_user_id: '00000000-0000-4000-8000-000000000001' }]);
    enqueueResult(kilocode_users, []);
    enqueueResult(kilocode_users, []);

    await expect(getAllUserProviders('dangling@example.com')).resolves.toEqual({
      kind: 'not_found',
    });
    expect(mockQueries).toHaveLength(3);
  });

  test('infers providers for rowless legacy accounts from the projected user row', async () => {
    enqueueResult(user_auth_provider, []);
    enqueueResult(kilocode_users, [
      {
        id: '00000000-0000-4000-8000-000000000001',
        google_user_email: 'rowless@example.com',
        hosted_domain: null,
        providers: [],
      },
    ]);

    await expect(getAllUserProviders('rowless@example.com')).resolves.toEqual({
      kind: 'found',
      user: {
        kiloUserId: '00000000-0000-4000-8000-000000000001',
        providers: ['email'],
        primaryEmail: 'rowless@example.com',
        workosHostedDomain: undefined,
      },
    });
    expect(mockQueries).toHaveLength(2);
  });
});
