import { sqliteTable } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import {
  auditEvent as canonicalAuditEvent,
  auditEventColumns,
  sqliteTableSpec,
} from '../../src/db/audit-tables';
import { auditEvent as bundleAuditEvent } from '../../src/db/bundle-schema';

describe('BundleDO audit schema', () => {
  it('derives audit_event from the canonical columns and adds only the created_at index', () => {
    const canonical = sqliteTableSpec(canonicalAuditEvent);
    expect(sqliteTableSpec(bundleAuditEvent)).toEqual({
      ...canonical,
      indexes: [{ name: 'audit_event_created_at', columns: ['created_at'] }],
    });
    expect(sqliteTableSpec(sqliteTable('audit_event', auditEventColumns()))).toEqual(canonical);
  });
});
