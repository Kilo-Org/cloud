import { describe, expect, it } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { organization_memberships } from '@kilocode/db/schema';
import { ORGANIZATION_SEAT_EXEMPT_ROLES } from '@kilocode/app-shared/organizations';
import { isSeatConsumingRoleSql } from './seat-roles';

const dialect = new PgDialect();

function render(roleColumn: Parameters<typeof isSeatConsumingRoleSql>[0]) {
  return dialect.sqlToQuery(isSeatConsumingRoleSql(roleColumn));
}

describe('isSeatConsumingRoleSql', () => {
  it('excludes every canonical seat-exempt role', () => {
    expect(ORGANIZATION_SEAT_EXEMPT_ROLES).toEqual(['billing_manager']);
    const rendered = render(organization_memberships.role);
    expect(rendered.sql).toBe('"organization_memberships"."role" not in ($1)');
    expect(rendered.params).toEqual([...ORGANIZATION_SEAT_EXEMPT_ROLES]);
  });

  it('renders identically for an aliased raw SQL column expression', () => {
    const column = render(organization_memberships.role);
    const raw = render(sql`om.role`);
    expect(raw.sql).toBe('om.role not in ($1)');
    expect(raw.params).toEqual(column.params);
  });
});
