import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { ORGANIZATION_EXPORT_ROLES } from '@kilocode/db/organization-export-access';
import {
  DownloadRequestSchema as SharedDownloadRequestSchema,
  DownloadResponseSchema as SharedDownloadResponseSchema,
  EXPORT_MESSAGE_OPERATION,
  EXPORT_MESSAGE_SCHEMA_VERSION,
  ExportQueueMessageSchema as SharedExportQueueMessageSchema,
} from '@kilocode/db/user-data-export-file';
import {
  DownloadRequestSchema,
  DownloadResponseSchema,
  EXPORT_FILE_SCHEMA_VERSION,
  EXPORT_SCHEMA_VERSION,
  ExportQueueMessageSchema,
} from './contracts';
import { __test__ } from './databases';

function renderSql(condition: SQL): string {
  return new PgDialect().sqlToQuery(condition).sql;
}

// The Worker re-authorises an organization download against live membership rather than
// trusting the request path, so it must reach the same verdict as the router. Both now
// build from one shared predicate; this pins the values so a change is a visible
// decision here, and catches a hand-written copy reappearing on this side.
describe('organization export roles', () => {
  it('admits owners and admins only', () => {
    expect([...ORGANIZATION_EXPORT_ROLES]).toEqual(['owner', 'admin']);
  });

  it('builds the membership predicate from the shared list', () => {
    const predicate = new PgDialect().sqlToQuery(__test__.callerMayAccess('user-1'));
    // Every role in the shared list reaches the SQL, and nothing else does. A stale
    // literal would leave 'member' or 'billing_manager' able to download.
    for (const role of ORGANIZATION_EXPORT_ROLES) {
      expect(predicate.params).toContain(role);
    }
    expect(predicate.params).not.toContain('billing_manager');
    expect(predicate.params).not.toContain('member');
  });

  // The inheritance branch is what the Worker's own copy was missing, which is how an
  // export came to generate, show as ready, and refuse every download.
  it('carries the parent-organization branch', () => {
    const rendered = renderSql(__test__.callerMayAccess('user-1'));
    expect(rendered).toContain('parent_organization_id');
    expect(rendered).toContain('"export_access_org"."deleted_at" is null');
    expect(rendered).toContain('"export_access_parent_org"."deleted_at" is null');
  });

  it('excludes suspended and soft-deleted service accounts on both branches', () => {
    const rendered = renderSql(__test__.callerMayAccess('user-1'));
    const statusChecks = rendered.split(`"organization_service_accounts"."status" <> 'active'`);
    const deletedChecks = rendered.split(
      `"organization_service_accounts"."deleted_at" IS NOT NULL`
    );
    expect(statusChecks).toHaveLength(3);
    expect(deletedChecks).toHaveLength(3);
    expect(rendered).toContain(
      `"organization_service_accounts"."kilo_user_id" = "export_access_direct"."kilo_user_id"`
    );
    expect(rendered).toContain(
      `"organization_service_accounts"."kilo_user_id" = "export_access_parent"."kilo_user_id"`
    );
  });
});

// The two versions govern different things and once happened to agree at 1, which read
// as one constant doing both jobs. Raising the message contract dead-letters every
// in-flight message; raising the file version does not, and must not be avoided out of
// fear of the other.
describe('schema versions', () => {
  it('versions the file separately from the message contract', () => {
    expect(EXPORT_FILE_SCHEMA_VERSION).not.toBe(EXPORT_SCHEMA_VERSION);
  });

  it('derives the message contract from the shared database contract', () => {
    expect(EXPORT_SCHEMA_VERSION).toBe(EXPORT_MESSAGE_SCHEMA_VERSION);
    expect(EXPORT_MESSAGE_OPERATION).toBe('generate');
  });

  it('re-exports the shared wire schemas from the database contract', () => {
    expect(ExportQueueMessageSchema).toBe(SharedExportQueueMessageSchema);
    expect(DownloadRequestSchema).toBe(SharedDownloadRequestSchema);
    expect(DownloadResponseSchema).toBe(SharedDownloadResponseSchema);
    expect(
      DownloadResponseSchema.safeParse({
        downloadUrl: 'https://example.test',
        expiresAt: '2026-01-01T00:00:00.000Z',
      }).success
    ).toBe(true);
    expect(
      DownloadResponseSchema.safeParse({
        downloadUrl: 'http://example.test',
        expiresAt: '2026-01-01T00:00:00.000Z',
      }).success
    ).toBe(false);
  });

  it('keeps the message contract at the version in-flight messages carry', () => {
    expect(EXPORT_SCHEMA_VERSION).toBe(1);
    expect(
      ExportQueueMessageSchema.safeParse({
        version: 1,
        operation: 'generate',
        exportId: '1e6c4a2b-6a1a-4a3f-9b3d-2f8f0a1b7c55',
        generation: 0,
      }).success
    ).toBe(true);
  });
});

describe('ExportQueueMessageSchema', () => {
  it('accepts only a versioned durable generation reference', () => {
    expect(
      ExportQueueMessageSchema.safeParse({
        version: 1,
        operation: 'generate',
        exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
        generation: 0,
      }).success
    ).toBe(true);
    expect(
      ExportQueueMessageSchema.safeParse({
        version: 1,
        operation: 'generate',
        exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
        generation: -1,
        prompt: 'must not be present',
      }).success
    ).toBe(false);
  });
});

describe('DownloadRequestSchema', () => {
  it('accepts only export identity and derives user scope from auth', () => {
    expect(
      DownloadRequestSchema.safeParse({
        version: 1,
        exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
      }).success
    ).toBe(true);
    expect(
      DownloadRequestSchema.safeParse({
        version: 1,
        exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
        kiloUserId: 'other-user',
      }).success
    ).toBe(false);
  });
});
