import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';

import { unblockedAccountSql } from './account-blocked';
import {
  activeOrganizationOwnerSql,
  unblockedOrganizationOwnerRecipientSql,
} from './organization-owner-recipient';

const dialect = new PgDialect();

describe('activeOrganizationOwnerSql', () => {
  it('requires the owner role on a non-deleted organization', () => {
    const query = dialect.sqlToQuery(activeOrganizationOwnerSql());
    expect(query.sql).toBe(
      '("organization_memberships"."role" = $1 and "organizations"."deleted_at" is null)'
    );
    expect(query.params).toEqual(['owner']);
  });
});

describe('unblockedOrganizationOwnerRecipientSql', () => {
  it('composes the active owner predicate with the canonical unblocked account predicate', () => {
    const activeOwner = dialect.sqlToQuery(activeOrganizationOwnerSql());
    const unblockedAccount = dialect.sqlToQuery(unblockedAccountSql());
    const query = dialect.sqlToQuery(unblockedOrganizationOwnerRecipientSql());

    expect(query.sql).toBe(`(${activeOwner.sql} and ${unblockedAccount.sql})`);
    expect(query.sql).toBe(
      '(("organization_memberships"."role" = $1 and "organizations"."deleted_at" is null) and ("kilocode_users"."blocked_at" is null and ("kilocode_users"."blocked_reason" is null or "kilocode_users"."blocked_reason" = \'\')))'
    );
    expect(query.params).toEqual(['owner']);
  });
});
