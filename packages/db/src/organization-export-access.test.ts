import { describe, expect, it } from '@jest/globals';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { ORGANIZATION_EXPORT_ROLES, organizationExportAccess } from './organization-export-access';

function render(condition: SQL): { sql: string; params: unknown[] } {
  return new PgDialect().sqlToQuery(condition);
}

function countMatches(value: string, needle: string): number {
  return value.split(needle).length - 1;
}

describe('organizationExportAccess', () => {
  it('admits only the organization export roles', () => {
    expect([...ORGANIZATION_EXPORT_ROLES]).toEqual(['owner', 'admin']);
  });

  it('requires live target and parent organizations on both branches', () => {
    const { sql: rendered } = render(
      organizationExportAccess({
        kiloUserId: 'user-1',
        organizationId: sql`user_data_exports.organization_id`,
      })
    );

    expect(rendered).toContain('"export_access_org"."deleted_at" is null');
    expect(rendered).toContain('"export_access_parent_org"."deleted_at" is null');
    expect(rendered).toContain('export_access_org');
    expect(rendered).toContain('export_access_parent_org');
  });

  it('restricts both direct and inherited branches to the export roles', () => {
    const { sql: rendered, params } = render(
      organizationExportAccess({
        kiloUserId: 'user-1',
        organizationId: sql`user_data_exports.organization_id`,
      })
    );

    const renderedParams = params.map(String);
    expect(renderedParams.filter(param => param === 'user-1')).toHaveLength(2);
    for (const role of ORGANIZATION_EXPORT_ROLES) {
      expect(renderedParams.filter(param => param === role)).toHaveLength(2);
    }
    expect(renderedParams).not.toContain('member');
    expect(renderedParams).not.toContain('billing_manager');
    expect(rendered).toContain('"export_access_direct"."role" in');
    expect(rendered).toContain('"export_access_parent"."role" in');
  });

  it('excludes suspended and soft-deleted service accounts on both branches', () => {
    const { sql: rendered } = render(
      organizationExportAccess({
        kiloUserId: 'user-1',
        organizationId: sql`user_data_exports.organization_id`,
      })
    );

    expect(
      countMatches(
        rendered,
        `"organization_service_accounts"."kilo_user_id" = "export_access_direct"."kilo_user_id"`
      )
    ).toBe(1);
    expect(
      countMatches(
        rendered,
        `"organization_service_accounts"."kilo_user_id" = "export_access_parent"."kilo_user_id"`
      )
    ).toBe(1);
    expect(countMatches(rendered, `"organization_service_accounts"."status" <> 'active'`)).toBe(2);
    expect(countMatches(rendered, `"organization_service_accounts"."deleted_at" IS NOT NULL`)).toBe(
      2
    );
  });
});
