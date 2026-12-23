import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { organization_memberships, organizations } from '@kilocode/db/schema';

import {
  activeOrganizationAccessSql,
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

describe('service-account membership conditions', () => {
  const dialect = new PgDialect();

  function expectActiveServiceAccountCheck(
    condition: ReturnType<typeof directOrganizationMembershipCondition>
  ) {
    const query = dialect.sqlToQuery(condition);
    expect(query.sql).toContain('NOT EXISTS');
    expect(query.sql).toContain(
      'FROM "organization_service_accounts" AS "active_service_account_membership"'
    );
    expect(query.sql).toContain('"active_service_account_membership"."kilo_user_id" =');
    expect(query.sql).toContain('"active_service_account_membership"."organization_id" =');
    expect(query.sql).toContain(`"active_service_account_membership"."status" <> 'active'`);
    expect(query.sql).toContain('"active_service_account_membership"."deleted_at" is not null');
    return query;
  }

  it('applies the active service-account check to direct membership predicates', () => {
    const query = expectActiveServiceAccountCheck(
      directOrganizationMembershipCondition({
        organizationId: 'org_1',
        kiloUserId: 'usr_1',
      })
    );
    expect(query.params).toEqual(['org_1', 'usr_1']);
  });

  it('applies the active service-account check to inherited parent membership conditions', () => {
    const condition = inheritedParentMembershipJoinCondition(
      organization_memberships,
      organizations,
      'usr_1'
    );
    const query = expectActiveServiceAccountCheck(condition);
    expect(query.params).toEqual(['usr_1', 'owner', 'admin', 'billing_manager']);
  });

  it('applies the active service-account check in the EXISTS access SQL', () => {
    const condition = activeOrganizationAccessSql(organizations.id, 'usr_1');
    const query = expectActiveServiceAccountCheck(condition);
    expect(query.sql.match(/NOT EXISTS/g)).toHaveLength(2);
    expect(
      query.sql.match(
        /FROM "organization_service_accounts" AS "active_service_account_membership"/g
      )
    ).toHaveLength(2);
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
