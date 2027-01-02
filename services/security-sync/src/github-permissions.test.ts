import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  hasSecurityReviewDismissPermissionSql,
  hasSecurityReviewPermission,
  hasSecurityReviewPermissionSql,
} from './github-permissions.js';
import { sqlToText } from './sql-to-text-test-helpers.js';

const permissionsColumn = sql`COALESCE(a.permissions, b.permissions)`;

describe('Security Reviews GitHub App permission predicates', () => {
  it('accepts vulnerability_alerts at read or write level in sync eligibility SQL', () => {
    expect(sqlToText(hasSecurityReviewPermissionSql(permissionsColumn))).toBe(
      "COALESCE(a.permissions, b.permissions)->>'vulnerability_alerts' IN ('read', 'write')"
    );
  });

  it('requires vulnerability_alerts at write level in dismissal SQL', () => {
    expect(sqlToText(hasSecurityReviewDismissPermissionSql(permissionsColumn))).toBe(
      "COALESCE(a.permissions, b.permissions)->>'vulnerability_alerts' = 'write'"
    );
  });

  it('accepts exactly read or write in the JS permission check', () => {
    expect(hasSecurityReviewPermission({ vulnerability_alerts: 'read' })).toBe(true);
    expect(hasSecurityReviewPermission({ vulnerability_alerts: 'write' })).toBe(true);
    expect(hasSecurityReviewPermission({ vulnerability_alerts: 'admin' })).toBe(false);
    expect(hasSecurityReviewPermission({ vulnerability_alerts: null })).toBe(false);
    expect(hasSecurityReviewPermission({ contents: 'write' })).toBe(false);
    expect(hasSecurityReviewPermission({})).toBe(false);
    expect(hasSecurityReviewPermission(null)).toBe(false);
    expect(hasSecurityReviewPermission(undefined)).toBe(false);
  });
});
