import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import {
  findEffectiveOrganizationMemberRole,
  hasOrganizationAccess,
} from './organization-membership.js';

function renderSql(fragment: unknown): string {
  return new PgDialect().sqlToQuery(fragment as never).sql;
}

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

  it('applies the active service account predicate to direct and inherited joins', async () => {
    const conditions: unknown[] = [];
    const leftJoin = vi.fn((_table: unknown, condition: unknown) => {
      conditions.push(condition);
      return { leftJoin, where, limit };
    });
    const limit = vi.fn(async () => [{ directRole: null, inheritedRole: null }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ leftJoin }));
    const select = vi.fn(() => ({ from }));
    const db = { select, from, leftJoin, where, limit };

    await findEffectiveOrganizationMemberRole(db as never, {
      kiloUserId: 'usr_1',
      organizationId: 'org_1',
    });

    expect(conditions).toHaveLength(3);
    expect(renderSql(conditions[0])).toContain(
      'NOT EXISTS (SELECT 1 FROM "organization_service_accounts" WHERE "organization_service_accounts"."kilo_user_id" = "organization_memberships"."kilo_user_id" AND ("organization_service_accounts"."status" <> \'active\' OR "organization_service_accounts"."deleted_at" IS NOT NULL))'
    );
    expect(renderSql(conditions[2])).toContain(
      'NOT EXISTS (SELECT 1 FROM "organization_service_accounts" WHERE "organization_service_accounts"."kilo_user_id" = "parent_organization_memberships"."kilo_user_id" AND ("organization_service_accounts"."status" <> \'active\' OR "organization_service_accounts"."deleted_at" IS NOT NULL))'
    );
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
    expect(renderSql(db.where.mock.calls[0]?.[0])).toContain(
      'NOT EXISTS (SELECT 1 FROM "organization_service_accounts" WHERE "organization_service_accounts"."kilo_user_id" = "organization_memberships"."kilo_user_id" AND ("organization_service_accounts"."status" <> \'active\' OR "organization_service_accounts"."deleted_at" IS NOT NULL))'
    );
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
