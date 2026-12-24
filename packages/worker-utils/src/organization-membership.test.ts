import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { organization_memberships, organizations } from '@kilocode/db/schema';

import {
  activeServiceAccountMembershipCondition,
  directOrganizationMembershipCondition,
  findEffectiveOrganizationMemberRole,
  hasOrganizationAccess,
  inheritedParentMembershipJoinCondition,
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

describe('active service account membership guard', () => {
  it('renders literal service-account status and identity checks without bind parameters', () => {
    const query = new PgDialect().sqlToQuery(
      activeServiceAccountMembershipCondition(organization_memberships)
    );
    const normalizedSql = query.sql.replace(/\s+/g, ' ');

    expect(query.params).toEqual([]);
    expect(normalizedSql).toContain('SELECT 1 FROM "organization_service_accounts" AS sa_guard');
    expect(normalizedSql).toContain(
      'sa_guard.kilo_user_id = "organization_memberships"."kilo_user_id"'
    );
    expect(normalizedSql).toContain(
      'sa_guard.organization_id <> "organization_memberships"."organization_id"'
    );
    expect(normalizedSql).toContain("sa_guard.status <> 'active'");
    expect(normalizedSql).toContain('sa_guard.deleted_at IS NOT NULL');
    expect(normalizedSql).toContain(
      '"organization_memberships"."kilo_user_id" NOT LIKE \'bot-sa-%\''
    );
    expect(normalizedSql).toContain(
      'sa_guard_active.organization_id = "organization_memberships"."organization_id"'
    );
    expect(normalizedSql).toContain("sa_guard_active.status = 'active'");
    expect(normalizedSql).toContain('sa_guard_active.deleted_at IS NULL');
  });

  it('guards direct and inherited membership predicates', () => {
    const dialect = new PgDialect();
    const direct = dialect.sqlToQuery(
      directOrganizationMembershipCondition({
        organizationId: 'org_1',
        kiloUserId: 'bot-sa-1',
      })
    );
    const inherited = dialect.sqlToQuery(
      inheritedParentMembershipJoinCondition(organization_memberships, organizations, 'bot-sa-1')
    );

    expect(direct.sql).toContain('FROM "organization_service_accounts" AS sa_guard');
    expect(direct.params).toEqual(['org_1', 'bot-sa-1']);
    expect(inherited.sql).toContain('FROM "organization_service_accounts" AS sa_guard');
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
