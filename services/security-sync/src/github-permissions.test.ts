import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  hasSecurityReviewDismissPermissionSql,
  hasSecurityReviewPermission,
  hasSecurityReviewPermissionSql,
} from './github-permissions.js';

function sqlToText(node: unknown): string {
  const parts: string[] = [];
  collectSqlParts(node, parts);
  return parts.join('');
}

function collectSqlParts(node: unknown, parts: string[]): void {
  if (node == null) return;
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    parts.push(String(node));
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectSqlParts(item, parts);
    return;
  }
  if (typeof node === 'object') {
    const record = node as { queryChunks?: unknown; value?: unknown; name?: unknown };
    if (Array.isArray(record.queryChunks)) {
      collectSqlParts(record.queryChunks, parts);
      return;
    }
    if (Array.isArray(record.value)) {
      collectSqlParts(record.value, parts);
      return;
    }
    if ('value' in record && (record.value == null || typeof record.value !== 'object')) {
      parts.push(String(record.value));
      return;
    }
    if (typeof record.name === 'string') {
      parts.push(record.name);
    }
  }
}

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
