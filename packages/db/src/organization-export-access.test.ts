import { describe, expect, it } from '@jest/globals';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { organization_memberships, organizations } from './schema';
import { ORGANIZATION_EXPORT_ROLES, organizationExportAccess } from './organization-export-access';
import {
  inheritedParentMembershipCondition,
  membershipCondition,
} from './organization-membership-conditions';

const dialect = new PgDialect();

function render(condition: SQL) {
  return dialect.sqlToQuery(condition);
}

function expectActiveServiceAccountExclusion(sqlText: string): void {
  expect(sqlText).toContain('"organization_service_accounts"."kilo_user_id"');
  expect(sqlText).toContain(`"organization_service_accounts"."status" <> 'active'`);
  expect(sqlText).toContain('"organization_service_accounts"."deleted_at" IS NOT NULL');
}

describe('organization export access', () => {
  it('uses prefixed aliases and the shared live-org and service-account predicates', () => {
    const query = render(
      organizationExportAccess({
        kiloUserId: 'user-1',
        organizationId: sql`user_data_exports.organization_id`,
      })
    );

    for (const alias of [
      'export_access_org',
      'export_access_direct',
      'export_access_parent',
      'export_access_parent_org',
    ]) {
      expect(query.sql).toContain(`"${alias}"`);
      expect(query.sql).toMatch(
        new RegExp(
          `(?:FROM|JOIN)\\s+"(?:organizations|organization_memberships)"\\s+AS\\s+"${alias}"`
        )
      );
    }

    expect(query.sql.match(/"export_access_org"\."deleted_at" is null/g)).toHaveLength(1);
    expect(query.sql.match(/"export_access_parent_org"\."deleted_at" is null/g)).toHaveLength(1);
    expect(query.sql.match(/"organization_service_accounts"\."kilo_user_id"/g)).toHaveLength(2);
    expect(query.sql).not.toContain("'member'");
    expect(query.sql).not.toContain("'billing_manager'");
    expect(query.params).toEqual(['user-1', 'owner', 'admin', 'user-1', 'owner', 'admin']);
  });

  it('supports a correlated column reference without alias collisions', () => {
    const query = render(
      organizationExportAccess({
        kiloUserId: 'user-1',
        organizationId: sql`orgs.id`,
      })
    );

    expect(query.sql).toContain('"export_access_org"."id" = orgs.id');
    expect(query.params).toEqual(['user-1', 'owner', 'admin', 'user-1', 'owner', 'admin']);
  });

  it('keeps the export role list restricted to owners and admins', () => {
    expect([...ORGANIZATION_EXPORT_ROLES]).toEqual(['owner', 'admin']);
  });
});

describe('shared membership conditions', () => {
  it('excludes inactive accounts from direct memberships with role filtering', () => {
    const query = render(
      membershipCondition(
        organization_memberships,
        organizations.id,
        'user-1',
        ORGANIZATION_EXPORT_ROLES
      )
    );

    expectActiveServiceAccountExclusion(query.sql);
    expect(query.params).toEqual(['user-1', 'owner', 'admin']);
  });

  it('excludes inactive accounts from inherited memberships with explicit roles', () => {
    const query = render(
      inheritedParentMembershipCondition(
        organization_memberships,
        organizations,
        'user-1',
        ORGANIZATION_EXPORT_ROLES
      )
    );

    expectActiveServiceAccountExclusion(query.sql);
    expect(query.sql).toContain(
      '"organization_memberships"."organization_id" = "organizations"."parent_organization_id"'
    );
    expect(query.params).toEqual(['user-1', 'owner', 'admin']);
  });
});
