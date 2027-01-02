import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { organization_memberships, organizations } from '@kilocode/db/schema';
import { describe, expect, it, vi } from 'vitest';

// The shared predicates are imported through the lightweight
// `@kilocode/db/organization-export-access` entrypoint. Importing the package
// root would drag its Node `pg` client into Worker bundles and tests.
vi.mock('@kilocode/db', () => {
  throw new Error('@kilocode/db root entrypoint must not be imported');
});

import {
  activeMembershipAccountCondition,
  findEffectiveOrganizationMemberRole,
  hasOrganizationAccess,
  inheritedParentMembershipJoinCondition,
  liveOrganizationCondition,
  organizationMembershipJoinCondition,
} from './organization-membership.js';

describe('shared membership predicate exports', () => {
  it('exposes the shared predicates from the lightweight db entrypoint', () => {
    expect(typeof activeMembershipAccountCondition).toBe('function');
    expect(typeof inheritedParentMembershipJoinCondition).toBe('function');
    expect(typeof liveOrganizationCondition).toBe('function');
  });
});

function renderSql(condition: unknown): string {
  return new PgDialect().sqlToQuery(condition as SQL).sql;
}

function expectServiceAccountExclusion(sql: string, membershipTable: string): void {
  expect(sql).toContain('NOT EXISTS (');
  expect(sql).toContain(
    `"organization_service_accounts"."kilo_user_id" = "${membershipTable}"."kilo_user_id"`
  );
  expect(sql).toContain(`"organization_service_accounts"."status" <> 'active'`);
  expect(sql).toContain(`"organization_service_accounts"."deleted_at" IS NOT NULL`);
}

type MembershipFixture = { kind: 'member' } | { kind: 'non-member' };

function createMembershipDb(fixture: MembershipFixture) {
  const rows = fixture.kind === 'member' ? [{ id: 'mem_1' }] : [];

  const limit = vi.fn(async () => rows);
  const where = vi.fn((_condition?: unknown) => ({ limit }));
  const innerJoin = vi.fn((_table: unknown, _condition?: unknown) => ({ where }));
  const from = vi.fn(() => ({ innerJoin }));
  const select = vi.fn(() => ({ from }));

  return { select, from, innerJoin, where, limit, rows };
}

describe('findEffectiveOrganizationMemberRole', () => {
  it('reads both roles in one statement and applies the role priority', async () => {
    const limit = vi.fn(async () => [{ directRole: 'member', inheritedRole: 'owner' }]);
    const where = vi.fn(() => ({ limit }));
    const leftJoin = vi.fn((): { leftJoin: unknown; where: unknown } => ({ leftJoin, where }));
    const from = vi.fn(() => ({ leftJoin }));
    const select = vi.fn(() => ({ from }));
    const db = { select, from, leftJoin, where, limit };

    await expect(
      findEffectiveOrganizationMemberRole(db as never, {
        kiloUserId: 'usr_1',
        organizationId: 'org_1',
      })
    ).resolves.toBe('owner');

    expect(db.select).toHaveBeenCalledOnce();
    expect(db.leftJoin).toHaveBeenCalledTimes(3);
    expect(db.limit).toHaveBeenCalledWith(1);
  });
});

describe('hasOrganizationAccess', () => {
  it('returns true when the user has a direct membership in a live org', async () => {
    const db = createMembershipDb({ kind: 'member' });

    await expect(
      hasOrganizationAccess(db as never, { kiloUserId: 'usr_1', organizationId: 'org_1' })
    ).resolves.toBe(true);

    expect(db.select).toHaveBeenCalledOnce();
    expect(db.from).toHaveBeenCalledOnce();
    expect(db.innerJoin).toHaveBeenCalledOnce();
    expect(db.where).toHaveBeenCalledOnce();
    expect(db.limit).toHaveBeenCalledWith(1);
  });

  it('returns false when the user has no membership row', async () => {
    const db = createMembershipDb({ kind: 'non-member' });

    await expect(
      hasOrganizationAccess(db as never, { kiloUserId: 'usr_1', organizationId: 'org_1' })
    ).resolves.toBe(false);
  });

  it('returns false when the user is a member of a soft-deleted org', async () => {
    const db = createMembershipDb({ kind: 'non-member' });

    await expect(
      hasOrganizationAccess(db as never, {
        kiloUserId: 'usr_1',
        organizationId: 'org_deleted',
      })
    ).resolves.toBe(false);

    const [joinedTable, joinCondition] = db.innerJoin.mock.calls[0] ?? [];
    expect(joinedTable).toBe(organizations);
    const joinSql = renderSql(joinCondition);
    expect(joinSql).toContain(
      '"organizations"."id" = "organization_memberships"."organization_id"'
    );
    expect(joinSql).toContain('"organizations"."deleted_at" is null');
  });

  it('excludes suspended or soft-deleted service accounts in the direct lookup', async () => {
    const db = createMembershipDb({ kind: 'member' });

    await hasOrganizationAccess(db as never, {
      kiloUserId: 'usr_1',
      organizationId: 'org_1',
    });

    const whereCondition = db.where.mock.calls[0]?.[0];
    expectServiceAccountExclusion(renderSql(whereCondition), 'organization_memberships');
  });
});

describe('shared membership join conditions', () => {
  it('excludes suspended or soft-deleted service accounts from direct memberships', () => {
    const query = new PgDialect().sqlToQuery(
      organizationMembershipJoinCondition({
        kiloUserId: 'usr_1',
        organizationIdColumn: organizations.id,
      })
    );

    expectServiceAccountExclusion(query.sql, 'organization_memberships');
    expect(query.params).toEqual(['usr_1']);
  });

  it('excludes suspended or soft-deleted service accounts from inherited memberships', () => {
    const query = new PgDialect().sqlToQuery(
      inheritedParentMembershipJoinCondition(organization_memberships, organizations, 'usr_1')
    );

    expectServiceAccountExclusion(query.sql, 'organization_memberships');
    expect(query.params).toEqual(['usr_1', 'owner', 'admin', 'billing_manager']);
  });
});
