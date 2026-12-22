import { describe, expect, it, jest } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  loadEffectiveMembershipNames,
  loadEffectiveMembershipRows,
  loadEffectiveMembershipRowsForUser,
} from './effective-membership';

type CapturedSelection = Record<string, unknown>;

function fakeMembershipReader(rows: Record<string, unknown>[]) {
  const selections: CapturedSelection[] = [];
  const whereConditions: SQL[] = [];
  const orderByCalls: unknown[][] = [];
  const reader = {
    select: jest.fn((selection: CapturedSelection) => {
      selections.push(selection);
      const branch = {
        from: jest.fn(() => branch),
        innerJoin: jest.fn(() => branch),
        where: jest.fn((condition: unknown) => {
          whereConditions.push(condition as SQL);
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
  return { reader, selections, whereConditions, orderByCalls };
}

function sourceOrderOf(selection: CapturedSelection): string {
  const clause = selection.sourceOrder as SQL & { sql?: SQL };
  return new PgDialect().sqlToQuery(clause.sql ?? clause).sql;
}

describe('loadEffectiveMembershipRows', () => {
  it('excludes suspended and soft-deleted service accounts from the direct branch', async () => {
    const { reader, whereConditions } = fakeMembershipReader([]);

    await loadEffectiveMembershipRows('user-1', 'org-1', reader as never);

    const directWhere = new PgDialect().sqlToQuery(whereConditions[0]!);
    expect(directWhere.sql).toContain('NOT EXISTS');
    expect(directWhere.sql).toContain(
      '"membership_service_account"."kilo_user_id" = "organization_memberships"."kilo_user_id"'
    );
    expect(directWhere.sql).toContain(`"membership_service_account"."status" <> 'active'`);
    expect(directWhere.sql).toContain('"membership_service_account"."deleted_at" IS NOT NULL');
    expect(directWhere.params).toEqual(['user-1', 'org-1']);
  });
});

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
