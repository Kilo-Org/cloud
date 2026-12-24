import { describe, expect, it, jest } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  loadEffectiveMembershipNames,
  loadEffectiveMembershipRowsForUser,
} from './effective-membership';

type CapturedSelection = Record<string, unknown>;

function fakeMembershipReader(rows: Record<string, unknown>[]) {
  const selections: CapturedSelection[] = [];
  const orderByCalls: unknown[][] = [];
  const whereConditions: unknown[] = [];
  const joinConditions: unknown[] = [];
  const reader = {
    select: jest.fn((selection: CapturedSelection) => {
      selections.push(selection);
      const branch = {
        from: jest.fn(() => branch),
        innerJoin: jest.fn((_table: unknown, condition: unknown) => {
          joinConditions.push(condition);
          return branch;
        }),
        where: jest.fn((condition: unknown) => {
          whereConditions.push(condition);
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
  return { reader, selections, orderByCalls, whereConditions, joinConditions };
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

  it('applies the active service-account predicate to direct and inherited branches', async () => {
    const { reader, whereConditions, joinConditions } = fakeMembershipReader([]);

    await loadEffectiveMembershipRowsForUser('user-1', reader as never);

    const dialect = new PgDialect();
    const directWhere = dialect.sqlToQuery(whereConditions[0] as SQL);
    const inheritedJoin = dialect.sqlToQuery(joinConditions[2] as SQL);
    for (const query of [directWhere, inheritedJoin]) {
      expect(query.sql).toContain('NOT EXISTS (');
      expect(query.sql).toContain(
        '"organization_service_accounts" AS "active_membership_service_account"'
      );
      expect(query.sql).toContain(`"active_membership_service_account"."status" <> 'active'`);
    }
    expect(directWhere.sql).toContain(
      '"active_membership_service_account"."kilo_user_id" = ' +
        '"organization_memberships"."kilo_user_id"'
    );
    expect(inheritedJoin.sql).toContain(
      '"active_membership_service_account"."kilo_user_id" = ' +
        '"organization_memberships"."kilo_user_id"'
    );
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
