import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { organizations } from '@kilocode/db/schema';

import {
  activeOrganizationAccessSql,
  activeServiceAccountMembershipCondition,
  directOrganizationMembershipCondition,
  findEffectiveOrganizationMemberRole,
  hasOrganizationAccess,
  inheritedParentMembershipJoinCondition,
  organizationMembershipJoinCondition,
  parentOrganizationMembershipsTable,
} from './organization-membership.js';

type MembershipFixture = { kind: 'member' } | { kind: 'non-member' } | { kind: 'soft-deleted' };

function createMembershipDb(fixture: MembershipFixture) {
  const rows =
    fixture.kind === 'member'
      ? [{ id: 'mem_1' }]
      : // non-member and soft-deleted org both yield no row: the join requires
        // membership + organizations.deleted_at IS NULL.
        [];

  const limit = vi.fn(async () => rows);
  const where = vi.fn(() => ({ limit }));
  const innerJoin = vi.fn(() => ({ where }));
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

describe('service account exclusion', () => {
  const dialect = new PgDialect();

  it('excludes suspended and soft-deleted service accounts without adding bind parameters', () => {
    const direct = dialect.sqlToQuery(
      directOrganizationMembershipCondition({ organizationId: 'org_1', kiloUserId: 'usr_1' })
    );

    expect(direct.sql).toContain('NOT EXISTS');
    expect(direct.sql).toContain('"inactive_service_account"');
    expect(direct.sql).toContain(
      '"inactive_service_account"."kilo_user_id" = "organization_memberships"."kilo_user_id"'
    );
    expect(direct.sql).toContain(`"inactive_service_account"."status" <> 'active'`);
    expect(direct.sql).toContain('"inactive_service_account"."deleted_at" IS NOT NULL');
    expect(direct.params).toEqual(['org_1', 'usr_1']);
    expect(direct.params).not.toContain('active');
  });

  it('applies the exclusion to the shared membership join condition', () => {
    const join = dialect.sqlToQuery(
      organizationMembershipJoinCondition({
        kiloUserId: 'usr_1',
        organizationIdColumn: organizations.id,
      })
    );

    expect(join.sql).toContain('"inactive_service_account"');
    expect(join.sql).toContain(`"inactive_service_account"."status" <> 'active'`);
    expect(join.params).toEqual(['usr_1']);
  });

  it('applies the exclusion to inherited parent memberships', () => {
    const inherited = dialect.sqlToQuery(
      inheritedParentMembershipJoinCondition(
        parentOrganizationMembershipsTable,
        organizations,
        'usr_1'
      )
    );

    expect(inherited.sql).toContain('"inactive_service_account"');
    expect(inherited.sql).toContain(`"inactive_service_account"."status" <> 'active'`);
  });

  it('embeds the predicate helper for service account checks', () => {
    const query = dialect.sqlToQuery(
      activeServiceAccountMembershipCondition({
        kilo_user_id: organizations.id,
      })
    );

    expect(query.sql).toContain('"inactive_service_account"');
    expect(query.params).toEqual([]);
  });

  it('applies the exclusion to both branches of the active access predicate', () => {
    const access = dialect.sqlToQuery(activeOrganizationAccessSql(organizations.id, 'usr_1'));

    expect(access.sql.match(/NOT EXISTS/g)?.length).toBeGreaterThanOrEqual(2);
    expect(access.sql.match(/"inactive_service_account"/g)?.length).toBeGreaterThanOrEqual(2);
    expect(access.params).not.toContain('active');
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
    // Soft-deleted orgs are filtered by isNull(organizations.deleted_at) on the
    // join, so the query returns no row — same as non-membership to the caller.
    const db = createMembershipDb({ kind: 'soft-deleted' });

    await expect(
      hasOrganizationAccess(db as never, {
        kiloUserId: 'usr_1',
        organizationId: 'org_deleted',
      })
    ).resolves.toBe(false);
  });
});
