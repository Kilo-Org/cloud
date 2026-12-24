import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import {
  findEffectiveOrganizationMemberRole,
  hasOrganizationAccess,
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
  const where = vi.fn((_condition: unknown) => ({ limit }));
  const innerJoin = vi.fn((_table: unknown, _condition: unknown) => ({ where }));
  const from = vi.fn(() => ({ innerJoin }));
  const select = vi.fn(() => ({ from }));

  return { select, from, innerJoin, where, limit, rows };
}

describe('findEffectiveOrganizationMemberRole', () => {
  it('reads both roles in one statement and applies the role priority', async () => {
    const limit = vi.fn(async () => [{ directRole: 'member', inheritedRole: 'owner' }]);
    const where = vi.fn(() => ({ limit }));
    const leftJoin = vi.fn(
      (_table: unknown, _condition: unknown): { leftJoin: unknown; where: unknown } => ({
        leftJoin,
        where,
      })
    );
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

  it('excludes inactive service accounts from direct and inherited membership joins', async () => {
    const limit = vi.fn(async () => [{ directRole: null, inheritedRole: null }]);
    const where = vi.fn(() => ({ limit }));
    const leftJoin = vi.fn(
      (_table: unknown, _condition: unknown): { leftJoin: unknown; where: unknown } => ({
        leftJoin,
        where,
      })
    );
    const from = vi.fn(() => ({ leftJoin }));
    const select = vi.fn(() => ({ from }));
    const db = { select, from, leftJoin, where, limit };
    const dialect = new PgDialect();

    await findEffectiveOrganizationMemberRole(db as never, {
      kiloUserId: 'usr_1',
      organizationId: 'org_1',
    });

    const directCondition = dialect.sqlToQuery(db.leftJoin.mock.calls[0]?.[1] as SQL);
    const inheritedCondition = dialect.sqlToQuery(db.leftJoin.mock.calls[2]?.[1] as SQL);
    for (const [query, membershipTable] of [
      [directCondition, 'organization_memberships'],
      [inheritedCondition, 'parent_organization_memberships'],
    ] as const) {
      expect(query.sql).toContain('NOT EXISTS (');
      expect(query.sql).toContain(
        '"organization_service_accounts" AS "active_membership_service_account"'
      );
      expect(query.sql).toContain(
        `"active_membership_service_account"."kilo_user_id" = "${membershipTable}"."kilo_user_id"`
      );
      expect(query.sql).toContain(`"active_membership_service_account"."status" <> 'active'`);
      expect(query.sql).toContain('"active_membership_service_account"."deleted_at" IS NOT NULL');
      expect(query.sql).toContain(
        `"active_membership_service_account"."organization_id" <> "${membershipTable}"."organization_id"`
      );
      expect(query.params).not.toContain('active');
    }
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

    const query = new PgDialect().sqlToQuery(db.where.mock.calls[0]?.[0] as SQL);
    expect(query.sql).toContain('NOT EXISTS (');
    expect(query.sql).toContain(
      '"organization_service_accounts" AS "active_membership_service_account"'
    );
    expect(query.sql).toContain(
      '"active_membership_service_account"."kilo_user_id" = ' +
        '"organization_memberships"."kilo_user_id"'
    );
    expect(query.sql).toContain(`"active_membership_service_account"."status" <> 'active'`);
    expect(query.sql).toContain('"active_membership_service_account"."deleted_at" IS NOT NULL');
    expect(query.sql).toContain(
      '"active_membership_service_account"."organization_id" <> ' +
        '"organization_memberships"."organization_id"'
    );
    expect(query.params).not.toContain('active');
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
