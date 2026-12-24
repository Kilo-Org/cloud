import { organization_memberships } from '@kilocode/db/schema';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import {
  activeOrganizationAccessSql,
  findEffectiveOrganizationMemberRole,
  hasOrganizationAccess,
} from './organization-membership.js';

function renderSql(fragment: unknown) {
  return new PgDialect().sqlToQuery(fragment as SQL).sql;
}

function expectInactiveServiceAccountPredicate(sqlText: string) {
  expect(sqlText).toContain('NOT EXISTS');
  expect(sqlText).toContain('"organization_service_accounts" AS "inactive_service_account"');
  expect(sqlText).toContain(
    `"inactive_service_account"."status" <> 'active' or "inactive_service_account"."deleted_at" is not null`
  );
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
  const where = vi.fn((_condition?: unknown) => ({ limit }));
  const innerJoin = vi.fn((_table?: unknown, _condition?: unknown) => ({ where }));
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

  it('excludes suspended and deleted service accounts from direct and inherited joins', async () => {
    const limit = vi.fn(async () => []);
    const where = vi.fn((_condition?: unknown) => ({ limit }));
    const leftJoin = vi.fn(
      (_table?: unknown, _condition?: unknown): { leftJoin: unknown; where: unknown } => ({
        leftJoin,
        where,
      })
    );
    const from = vi.fn(() => ({ leftJoin }));
    const select = vi.fn(() => ({ from }));
    const db = { select, from, leftJoin, where, limit };

    await findEffectiveOrganizationMemberRole(db as never, {
      kiloUserId: 'usr_1',
      organizationId: 'org_1',
    });

    const directJoin = db.leftJoin.mock.calls[0]?.[1];
    const inheritedJoin = db.leftJoin.mock.calls[2]?.[1];
    expectInactiveServiceAccountPredicate(renderSql(directJoin));
    expectInactiveServiceAccountPredicate(renderSql(inheritedJoin));
  });
});

describe('activeOrganizationAccessSql', () => {
  it('applies the inactive service-account predicate to direct and inherited access', () => {
    const rendered = renderSql(
      activeOrganizationAccessSql(organization_memberships.organization_id, 'usr_1')
    );
    expect(
      rendered.match(/NOT EXISTS \(SELECT 1 FROM "organization_service_accounts"/g)
    ).toHaveLength(2);
    expect(
      rendered.match(
        /"inactive_service_account"\."status" <> 'active' or "inactive_service_account"\."deleted_at" is not null/g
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
    expectInactiveServiceAccountPredicate(renderSql(db.where.mock.calls[0]?.[0]));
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

  it('excludes suspended and soft-deleted service accounts in the lookup predicate', async () => {
    const db = createMembershipDb({ kind: 'member' });

    await hasOrganizationAccess(db as never, {
      kiloUserId: 'usr_1',
      organizationId: 'org_1',
    });

    expectInactiveServiceAccountPredicate(renderSql(db.where.mock.calls[0]?.[0]));
  });
});
