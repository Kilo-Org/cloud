import { describe, expect, it, jest } from '@jest/globals';
import type * as BulkBlockRouterModule from './bulk-block-router';

jest.doMock('@kilocode/web-shared/lib/trpc/init', () => {
  const procedure = {
    meta: () => procedure,
    input: () => procedure,
    query: (resolver: unknown) => resolver,
    mutation: (resolver: unknown) => resolver,
  };
  return { adminProcedure: procedure, createTRPCRouter: (routes: unknown) => routes };
});

jest.doMock('@/lib/abuse/bulkBlock', () => ({
  unblockBulkBlockedUsers: jest.fn(),
}));

jest.doMock('@kilocode/web-shared/lib/admin/admin-action-audit', () => ({
  recordAdminActions: jest.fn(),
  userActionTarget: jest.fn(),
}));

type QueryBuilder = {
  calls: string[];
  fromTable: unknown;
  groupByArgs: unknown[];
  limitValue: unknown;
  from: (table: unknown) => QueryBuilder;
  where: () => QueryBuilder;
  leftJoin: () => QueryBuilder;
  groupBy: (...args: unknown[]) => QueryBuilder;
  orderBy: () => QueryBuilder;
  limit: (value: unknown) => QueryBuilder;
  as: (name: string) => { __subquery: string; builder: QueryBuilder };
  then: (resolve: (value: unknown[]) => void, reject?: (reason: unknown) => void) => void;
};

const builders: QueryBuilder[] = [];
let queryRows: unknown[] = [];

function createQueryBuilder(): QueryBuilder {
  const builder: QueryBuilder = {
    calls: [],
    fromTable: null,
    groupByArgs: [],
    limitValue: null,
    from(table: unknown) {
      builder.calls.push('from');
      builder.fromTable = table;
      return builder;
    },
    where() {
      builder.calls.push('where');
      return builder;
    },
    leftJoin() {
      builder.calls.push('leftJoin');
      return builder;
    },
    groupBy(...args: unknown[]) {
      builder.calls.push('groupBy');
      builder.groupByArgs = args;
      return builder;
    },
    orderBy() {
      builder.calls.push('orderBy');
      return builder;
    },
    limit(value: unknown) {
      builder.calls.push('limit');
      builder.limitValue = value;
      return builder;
    },
    as(name: string) {
      builder.calls.push(`as:${name}`);
      return { __subquery: name, builder };
    },
    then(resolve, reject) {
      builder.calls.push('await');
      return Promise.resolve(queryRows).then(resolve, reject);
    },
  };
  return builder;
}

type SelectProjection = Record<string, unknown>;
const projections: SelectProjection[] = [];
const select = jest.fn((projection: SelectProjection) => {
  projections.push(projection);
  const builder = createQueryBuilder();
  builders.push(builder);
  return builder;
});

jest.doMock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select },
}));

const { adminBulkBlockRouter } =
  jest.requireActual<typeof BulkBlockRouterModule>('./bulk-block-router');
const recentBlocks = adminBulkBlockRouter.recentBlocks as unknown as () => Promise<
  Array<{
    blocked_reason: string;
    date: string;
    blocked_by_kilo_user_id: string | null;
    blocked_by_email: string | null;
    blocked_count: number;
  }>
>;

describe('admin.bulkBlock.recentBlocks query shape', () => {
  it('groups, orders, and limits before joining blocked_by_user', async () => {
    builders.length = 0;
    projections.length = 0;
    queryRows = [
      {
        blocked_reason: 'spam wave',
        date: '2026-01-15',
        blocked_by_kilo_user_id: 'admin-1',
        blocked_by_email: 'admin@example.com',
        blocked_count: 2,
      },
      {
        blocked_reason: null,
        date: '2026-01-14',
        blocked_by_kilo_user_id: null,
        blocked_by_email: null,
        blocked_count: 1,
      },
    ];

    const rows = await recentBlocks();

    expect(rows).toEqual([
      {
        blocked_reason: 'spam wave',
        date: '2026-01-15',
        blocked_by_kilo_user_id: 'admin-1',
        blocked_by_email: 'admin@example.com',
        blocked_count: 2,
      },
      {
        blocked_reason: '',
        date: '2026-01-14',
        blocked_by_kilo_user_id: null,
        blocked_by_email: null,
        blocked_count: 1,
      },
    ]);

    expect(builders).toHaveLength(2);
    const grouped = builders[0];
    const outer = builders[1];
    if (grouped === undefined || outer === undefined) {
      throw new Error('expected two query builders');
    }

    const outerProjection = projections[1];
    if (outerProjection === undefined) throw new Error('expected outer select projection');
    const blockedCount = outerProjection.blocked_count as {
      decoder?: { mapFromDriverValue: (value: unknown) => unknown };
    };
    expect(blockedCount.decoder?.mapFromDriverValue('2')).toBe(2);

    // The grouped subquery must never join before grouping and limiting.
    expect(grouped.calls).toEqual([
      'from',
      'where',
      'groupBy',
      'orderBy',
      'limit',
      'as:recent_blocks',
    ]);
    expect(grouped.calls).not.toContain('leftJoin');
    expect(grouped.groupByArgs).toHaveLength(3);
    expect(grouped.limitValue).toBe(200);

    // The self-join resolves emails only after the 200-row subquery is limited.
    expect(outer.calls).toEqual(['from', 'leftJoin', 'orderBy', 'await']);
    expect(outer.fromTable).toEqual({ __subquery: 'recent_blocks', builder: grouped });
  });
});
