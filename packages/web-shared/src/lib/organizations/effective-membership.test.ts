import { describe, expect, it, jest } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  loadEffectiveMembershipNames,
  loadEffectiveMembershipRowsForUser,
  loadEffectiveMembershipSsoRows,
} from './effective-membership';

type CapturedSelection = Record<string, unknown>;

function fakeMembershipReader(rows: Record<string, unknown>[]) {
  const selections: CapturedSelection[] = [];
  const orderByCalls: unknown[][] = [];
  const whereConditions: unknown[][] = [];
  const reader = {
    select: jest.fn((selection: CapturedSelection) => {
      selections.push(selection);
      const branch = {
        from: jest.fn(() => branch),
        innerJoin: jest.fn(() => branch),
        where: jest.fn((...args: unknown[]) => {
          whereConditions.push(args);
          return branch;
        }),
        unionAll: jest.fn(() => ({
          orderBy: jest.fn(async (...args: unknown[]) => {
            orderByCalls.push(args);
            return rows;
          }),
        })),
      };
      return branch;
    }),
  };
  return { reader, selections, orderByCalls, whereConditions };
}

function sourceOrderOf(selection: CapturedSelection): string {
  const clause = selection.sourceOrder as SQL & { sql?: SQL };
  return new PgDialect().sqlToQuery(clause.sql ?? clause).sql;
}

describe('loadEffectiveMembershipRowsForUser', () => {
  it('projects only role and organizationId on both UNION ALL branches', async () => {
    const { reader, selections, orderByCalls } = fakeMembershipReader([
      { role: 'owner', organizationId: 'org-1', sourceOrder: 0 },
      { role: 'member', organizationId: 'org-1', sourceOrder: 1 },
      { role: 'admin', organizationId: 'org-2', sourceOrder: 1 },
    ]);

    const rows = await loadEffectiveMembershipRowsForUser('user-1', reader as never);

    expect(selections).toHaveLength(2);
    for (const selection of selections) {
      expect(Object.keys(selection).sort()).toEqual(['organizationId', 'role', 'sourceOrder']);
      expect(selection).not.toHaveProperty('organization');
      expect(selection).not.toHaveProperty('membershipOrganizationId');
    }
    expect(selections.map(sourceOrderOf)).toEqual(['0', '1']);
    expect(orderByCalls).toHaveLength(1);
    expect(rows).toEqual([
      { role: 'owner', organizationId: 'org-1' },
      { role: 'member', organizationId: 'org-1' },
      { role: 'admin', organizationId: 'org-2' },
    ]);
    for (const row of rows) {
      expect(row).not.toHaveProperty('sourceOrder');
    }
  });

  it('excludes suspended or soft-deleted service accounts on the direct branch', async () => {
    const { reader, whereConditions } = fakeMembershipReader([]);

    await loadEffectiveMembershipRowsForUser('user-1', reader as never);

    expect(whereConditions).toHaveLength(2);
    const directWhereSql = new PgDialect().sqlToQuery(
      whereConditions[0]?.[0] as Parameters<PgDialect['sqlToQuery']>[0]
    ).sql;
    expect(directWhereSql).toContain('NOT EXISTS (');
    expect(directWhereSql).toContain(
      `"organization_service_accounts"."kilo_user_id" = "organization_memberships"."kilo_user_id"`
    );
    expect(directWhereSql).toContain(`"organization_service_accounts"."status" <> 'active'`);
    expect(directWhereSql).toContain(`"organization_service_accounts"."deleted_at" IS NOT NULL`);
  });
});

describe('loadEffectiveMembershipNames', () => {
  it('projects only role, organizationId, and name on both UNION ALL branches', async () => {
    const { reader, selections } = fakeMembershipReader([
      { role: 'owner', organizationId: 'org-1', name: 'First', sourceOrder: 0 },
    ]);

    const rows = await loadEffectiveMembershipNames('user-1', undefined, reader as never);

    expect(selections).toHaveLength(2);
    for (const selection of selections) {
      expect(Object.keys(selection).sort()).toEqual([
        'name',
        'organizationId',
        'role',
        'sourceOrder',
      ]);
      expect(selection).not.toHaveProperty('organization');
      expect(selection).not.toHaveProperty('membershipOrganizationId');
    }
    expect(rows).toEqual([{ role: 'owner', organizationId: 'org-1', name: 'First' }]);
  });
});

type CapturedJoin = { type: 'innerJoin' | 'leftJoin'; condition: unknown };
type CapturedBranch = {
  selection: CapturedSelection;
  joins: CapturedJoin[];
  whereConditions: unknown[][];
};

function fakeMembershipSsoReader(rows: Record<string, unknown>[]) {
  const branches: CapturedBranch[] = [];
  const orderByCalls: unknown[][] = [];
  const reader = {
    select: jest.fn((selection: CapturedSelection) => {
      const branch: CapturedBranch = { selection, joins: [], whereConditions: [] };
      const query = {
        from: jest.fn(() => query),
        innerJoin: jest.fn((_table: unknown, condition: unknown) => {
          branch.joins.push({ type: 'innerJoin', condition });
          return query;
        }),
        leftJoin: jest.fn((_table: unknown, condition: unknown) => {
          branch.joins.push({ type: 'leftJoin', condition });
          return query;
        }),
        where: jest.fn((...args: unknown[]) => {
          branch.whereConditions.push(args);
          return query;
        }),
        unionAll: jest.fn(() => ({
          orderBy: jest.fn(async (...args: unknown[]) => {
            orderByCalls.push(args);
            return rows;
          }),
        })),
      };
      branches.push(branch);
      return query;
    }),
  };
  return { reader, branches, orderByCalls };
}

function compiledSql(value: unknown): string {
  return new PgDialect().sqlToQuery(value as Parameters<PgDialect['sqlToQuery']>[0]).sql;
}

describe('loadEffectiveMembershipSsoRows', () => {
  const ssoRow = {
    role: 'owner',
    organizationId: 'org-1',
    name: 'First',
    deletedAt: null,
    domains: ['first.example'],
    parentOrganizationId: null,
    parentId: null,
    parentDeletedAt: null,
    parentDomains: [],
    parentParentOrganizationId: null,
    workosOrganizationId: 'org_workos_first',
    parentWorkosOrganizationId: null,
    authorityRows: [],
    sourceOrder: 0,
  };

  it('projects membership and SSO inputs in the same order on both branches', async () => {
    const { reader, branches, orderByCalls } = fakeMembershipSsoReader([ssoRow]);

    const rows = await loadEffectiveMembershipSsoRows('user-1', undefined, reader as never);

    expect(branches).toHaveLength(2);
    const [direct, inherited] = branches as [CapturedBranch, CapturedBranch];
    expect(Object.keys(direct.selection)).toEqual(Object.keys(inherited.selection));
    expect(Object.keys(direct.selection).sort()).toEqual(
      [
        'authorityRows',
        'deletedAt',
        'domains',
        'name',
        'organizationId',
        'parentDeletedAt',
        'parentDomains',
        'parentId',
        'parentOrganizationId',
        'parentParentOrganizationId',
        'parentWorkosOrganizationId',
        'role',
        'sourceOrder',
        'workosOrganizationId',
      ].sort()
    );
    expect(orderByCalls).toHaveLength(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('sourceOrder');
    expect(rows[0]).toMatchObject({
      role: 'owner',
      organizationId: 'org-1',
      name: 'First',
      domains: ['first.example'],
    });
  });

  it('keeps the direct parent join unfiltered while the inherited join stays live', async () => {
    const { reader, branches } = fakeMembershipSsoReader([]);

    await loadEffectiveMembershipSsoRows('user-1', undefined, reader as never);

    const [direct, inherited] = branches as [CapturedBranch, CapturedBranch];
    const directParentJoin = direct.joins.find(join => join.type === 'leftJoin');
    expect(directParentJoin).toBeDefined();
    expect(compiledSql(directParentJoin?.condition).toLowerCase()).not.toContain('deleted_at');
    expect(direct.joins.every(join => join.type !== 'leftJoin' || join === directParentJoin)).toBe(
      true
    );

    expect(inherited.joins.map(join => join.type)).toEqual(['innerJoin', 'innerJoin']);
    expect(compiledSql(inherited.joins[0]?.condition).toLowerCase()).toContain(
      '"parent_organizations"."deleted_at" is null'
    );

    const directWhere = compiledSql(direct.whereConditions[0]?.[0]).toLowerCase();
    expect(directWhere).toContain('not exists');
    const inheritedWhere = compiledSql(inherited.whereConditions[0]?.[0]).toLowerCase();
    expect(inheritedWhere).toContain('deleted_at');
    expect(inheritedWhere).toContain('is null');
  });

  it('applies a named organization filter to both UNION ALL branches', async () => {
    const { reader, branches } = fakeMembershipSsoReader([]);

    await loadEffectiveMembershipSsoRows('user-1', 'org-9', reader as never);

    const [direct, inherited] = branches as [CapturedBranch, CapturedBranch];
    expect(compiledSql(direct.whereConditions[0]?.[0])).toContain(
      '"organization_memberships"."organization_id" ='
    );
    expect(compiledSql(inherited.whereConditions[0]?.[0])).toContain('"organizations"."id" =');
  });
});
