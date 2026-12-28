import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

import {
  billingOrganizationJoin,
  organizationRootIdSql,
  resolveOrganizationRootId,
} from './organization-entitlement';

const dialect = new PgDialect();

describe('organizationRootIdSql', () => {
  it('uses the canonical organizations columns by default', () => {
    expect(dialect.sqlToQuery(organizationRootIdSql())).toEqual({
      sql: 'coalesce("organizations"."parent_organization_id", "organizations"."id")',
      params: [],
    });
  });

  it('supports explicit table alias columns', () => {
    expect(
      dialect.sqlToQuery(organizationRootIdSql(sql`holder.parent_organization_id`, sql`holder.id`))
    ).toEqual({
      sql: 'coalesce(holder.parent_organization_id, holder.id)',
      params: [],
    });
  });
});

describe('resolveOrganizationRootId', () => {
  it('returns the parent when present', () => {
    expect(resolveOrganizationRootId({ id: 'child', parent_organization_id: 'root' })).toBe('root');
  });

  it('falls back to the organization id when the parent is null', () => {
    expect(resolveOrganizationRootId({ id: 'root', parent_organization_id: null })).toBe('root');
  });
});

describe('billingOrganizationJoin', () => {
  it('joins to the root organization and excludes soft-deleted parents by default', () => {
    const query = dialect.sqlToQuery(billingOrganizationJoin());
    expect(query.sql).toBe(
      '("billing_organization"."id" = coalesce("organizations"."parent_organization_id", "organizations"."id") and "billing_organization"."deleted_at" is null)'
    );
    expect(query.params).toEqual([]);
  });

  it('omits the soft-deleted filter when includeDeleted is true', () => {
    const query = dialect.sqlToQuery(billingOrganizationJoin({ includeDeleted: true }));
    expect(query.sql).toBe(
      '"billing_organization"."id" = coalesce("organizations"."parent_organization_id", "organizations"."id")'
    );
    expect(query.params).toEqual([]);
  });
});
