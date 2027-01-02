import { eq, inArray, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  EXPORT_FILE_SCHEMA_VERSION,
  EXPORT_MESSAGE_OPERATION,
} from '@kilocode/db/user-data-export-file';
import { isActiveUserDataExportStatus } from '@kilocode/uts-contracts';
import { dispatchUserDataExport } from '@/lib/user-data-export-worker-client';
import {
  buildExportHealthSql,
  classifyExportHealth,
  hasLegacyGeneratorState,
  type ExportEmailStatus,
  type ExportHealthInput,
  type ExportStatus,
} from './user-data-export-health';
import {
  buildExportSummarySql,
  buildNeedsAttentionListSql,
  listConditions,
} from './user-data-exports-router';
import {
  setDataExportRecoveryAuditSinkForTest,
  type DataExportRecoveryAuditEvent,
} from './user-data-export-recovery-audit';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { adminUserDataExportsRouter } from './user-data-exports-router';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  kilocode_users,
  user_data_export_outbox,
  user_data_export_object_deletions,
  user_data_export_parts,
  user_data_exports,
  organizations,
  organization_memberships,
  type User,
} from '@kilocode/db/schema';

const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ userDataExports: adminUserDataExportsRouter }),
});
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

jest.mock('@/lib/user-data-export-worker-client', () => ({
  dispatchUserDataExport: jest.fn(),
}));

const mockDispatchUserDataExport = jest.mocked(dispatchUserDataExport);

describe('adminUserDataExportsRouter', () => {
  let admin: User;
  let regularUser: User;
  let owner: User;
  let leaseLessOwner: User;
  let recoveryOwner: User;
  let uuidSearchUser: User;
  let emailAtUserIdSearchUser: User;
  let oauthUserIdSearchUser: User;
  let exportIds: string[] = [];
  let deletionKeys: string[] = [];
  let failedExportId: string;
  let leasedProcessingExportId: string;
  let organizationExportId: string;
  let subjectOrganizationId: string;
  let organizationIds: string[] = [];
  let cleanupDueBaseline = 0;
  let recoveryAuditEvents: DataExportRecoveryAuditEvent[] = [];

  beforeAll(async () => {
    const suffix = `${Date.now()}-${crypto.randomUUID()}`;
    admin = await insertTestUser({
      google_user_email: `data-export-health-admin-${suffix}@example.com`,
      is_admin: true,
    });
    regularUser = await insertTestUser({
      google_user_email: `data-export-health-regular-${suffix}@example.com`,
    });
    owner = await insertTestUser({
      google_user_email: `data-export-health-owner-${suffix}@example.com`,
      google_user_name: 'Export Owner',
    });
    leaseLessOwner = await insertTestUser({
      google_user_email: `data-export-lease-less-owner-${suffix}@example.com`,
    });
    recoveryOwner = await insertTestUser({
      google_user_email: `data-export-recovery-owner-${suffix}@example.com`,
      google_user_name: 'Recovery Owner',
    });
    uuidSearchUser = await insertTestUser({ id: crypto.randomUUID() });
    emailAtUserIdSearchUser = await insertTestUser({
      id: `literal-${crypto.randomUUID()}@example.com`,
    });
    oauthUserIdSearchUser = await insertTestUser({ id: `oauth/${crypto.randomUUID()}` });
  });

  beforeEach(async () => {
    recoveryAuditEvents = [];
    setDataExportRecoveryAuditSinkForTest(event => recoveryAuditEvents.push(event));
    mockDispatchUserDataExport.mockResolvedValue({ kind: 'accepted' });
    const dueCleanup = await db.execute<{ count: string }>(sql`
      SELECT count(*)::text AS count
      FROM user_data_export_object_deletions
      WHERE available_at <= now()
    `);
    cleanupDueBaseline = Number(dueCleanup.rows[0]?.count ?? 0);
    const now = Date.now();
    const subjectOrganization = await createTestOrganization(
      `Data Export Subject ${crypto.randomUUID()}`,
      owner.id,
      0
    );
    subjectOrganizationId = subjectOrganization.id;
    organizationIds.push(subjectOrganization.id);
    const rows = await db
      .insert(user_data_exports)
      .values([
        {
          kilo_user_id: owner.id,
          status: 'failed',
          snapshot_at: new Date(now - 86_400_000).toISOString(),
          multipart_upload_id: 'multipart-failed',
          failure_code: 'queue_delivery_exhausted',
          last_error_redacted: 'The export could not be completed after multiple attempts.',
          requested_at: new Date(now - 3_600_000).toISOString(),
        },
        {
          kilo_user_id: leaseLessOwner.id,
          status: 'processing',
          snapshot_at: new Date(now - 86_400_000).toISOString(),
          current_source: 'kilocode_users',
          multipart_upload_id: 'multipart-processing',
          next_part_number: 2,
          dispatch_generation: 1,
          lease_token: crypto.randomUUID(),
          lease_expires_at: new Date(now - 60_000).toISOString(),
          attempt_count: 2,
          row_count: 17,
          requested_at: new Date(now - 1_800_000).toISOString(),
          started_at: new Date(now - 1_700_000).toISOString(),
        },
        {
          kilo_user_id: owner.id,
          status: 'ready',
          snapshot_at: new Date(now - 86_400_000).toISOString(),
          r2_object_key: `exports/${crypto.randomUUID()}/kilo-data-export.jsonl.gz`,
          size_bytes: 2048,
          completed_at: new Date(now - 1_200_000).toISOString(),
          expires_at: new Date(now + 86_400_000).toISOString(),
          email_status: 'sending',
          email_attempt_count: 2,
          email_lease_token: crypto.randomUUID(),
          email_lease_expires_at: new Date(now - 60_000).toISOString(),
          requested_at: new Date(now - 1_500_000).toISOString(),
        },
        {
          kilo_user_id: owner.id,
          status: 'expired',
          snapshot_at: new Date(now - 172_800_000).toISOString(),
          completed_at: new Date(now - 86_400_000).toISOString(),
          expires_at: new Date(now - 60_000).toISOString(),
          requested_at: new Date(now - 90_000_000).toISOString(),
        },
        {
          kilo_user_id: owner.id,
          subject_type: 'organization',
          organization_id: subjectOrganization.id,
          status: 'processing',
          snapshot_at: new Date(now - 86_400_000).toISOString(),
          dispatch_generation: 0,
          lease_token: null,
          lease_expires_at: null,
          requested_at: new Date(now - 900_000).toISOString(),
          started_at: new Date(now - 850_000).toISOString(),
        },
      ])
      .returning({
        id: user_data_exports.id,
        status: user_data_exports.status,
        kiloUserId: user_data_exports.kilo_user_id,
      });
    exportIds = rows.map(row => row.id);
    const processing = rows.find(
      row => row.status === 'processing' && row.kiloUserId === leaseLessOwner.id
    );
    const failed = rows.find(row => row.status === 'failed');
    const processingWithoutLease = rows.find(
      row => row.status === 'processing' && row.kiloUserId === owner.id
    );
    if (!processing || !failed || !processingWithoutLease)
      throw new Error('Expected export fixtures');
    leasedProcessingExportId = processing.id;
    failedExportId = failed.id;
    organizationExportId = processingWithoutLease.id;
    await db.insert(user_data_export_outbox).values([
      {
        export_id: processing.id,
        generation: 1,
        available_at: new Date(now - 120_000).toISOString(),
        attempt_count: 1,
      },
      {
        export_id: failed.id,
        generation: 0,
        sent_at: new Date(now - 3_500_000).toISOString(),
      },
      {
        export_id: processingWithoutLease.id,
        generation: 0,
        sent_at: new Date(now - 800_000).toISOString(),
      },
    ]);
    await db.insert(user_data_export_parts).values({
      export_id: processing.id,
      part_number: 1,
      etag: 'safe-etag',
      size_bytes: 1024,
    });
  });

  afterEach(async () => {
    if (exportIds.length > 0)
      await db.delete(user_data_exports).where(inArray(user_data_exports.id, exportIds));
    exportIds = [];
    if (deletionKeys.length > 0)
      await db
        .delete(user_data_export_object_deletions)
        .where(inArray(user_data_export_object_deletions.object_key, deletionKeys));
    deletionKeys = [];
    if (organizationIds.length > 0) {
      await db
        .delete(organization_memberships)
        .where(inArray(organization_memberships.organization_id, organizationIds));
      await db.delete(organizations).where(inArray(organizations.id, organizationIds));
    }
    organizationIds = [];
    setDataExportRecoveryAuditSinkForTest(null);
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await db
      .delete(kilocode_users)
      .where(
        inArray(kilocode_users.id, [
          admin.id,
          regularUser.id,
          owner.id,
          leaseLessOwner.id,
          recoveryOwner.id,
          uuidSearchUser.id,
          emailAtUserIdSearchUser.id,
          oauthUserIdSearchUser.id,
        ])
      );
  });

  it('requires admin access', async () => {
    const caller = await createSessionCallerForUser(regularUser.id);

    await expect(caller.admin.userDataExports.summary()).rejects.toThrow('Admin access required');
    await expect(caller.admin.userDataExports.list({})).rejects.toThrow('Admin access required');
    await expect(caller.admin.userDataExports.detail({ exportId: exportIds[0]! })).rejects.toThrow(
      'Admin access required'
    );
    for (const mutation of [
      () =>
        caller.admin.userDataExports.redispatch({ exportId: exportIds[0]!, expectedGeneration: 0 }),
      () =>
        caller.admin.userDataExports.cancelAndPurge({
          exportId: exportIds[0]!,
          expectedGeneration: 0,
        }),
      () =>
        caller.admin.userDataExports.cancelAndRetry({
          exportId: exportIds[0]!,
          expectedGeneration: 0,
        }),
    ]) {
      await expect(mutation()).rejects.toThrow('Admin access required');
    }
  });

  it('summarizes persisted failure, lease, dispatch, cleanup, and email health', async () => {
    const result = await (
      await createSessionCallerForUser(admin.id)
    ).admin.userDataExports.summary();

    expect(result).toMatchObject({
      active: 2,
      ready: 1,
      expired: 1,
      needsAttention: 4,
      staleLeases: 1,
      pendingDispatches: 1,
      failed: 1,
      cleanupDue: cleanupDueBaseline + 1,
      emailUnhealthy: 1,
    });
    expect(result.asOf).toMatch(/Z$/);
    expect(result.oldestPendingAt).toMatch(/Z$/);
  });

  it('lists needs-attention exports and supports exact owner email search', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const all = await caller.admin.userDataExports.list({ health: 'needs_attention' });
    const searched = await caller.admin.userDataExports.list({
      health: 'all',
      search: owner.google_user_email,
    });

    expect(all.pagination.total).toBe(4);
    expect(all.rows).toHaveLength(4);
    expect(all.rows.map(row => row.health.severity)).toEqual(
      expect.arrayContaining(['error', 'degraded'])
    );
    expect(searched.pagination.total).toBe(4);
    expect(searched.rows.every(row => row.user.id === owner.id)).toBe(true);
    expect(searched.rows.every(row => row.requestedAt.endsWith('Z'))).toBe(true);
    expect(searched.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ subject: { type: 'user', organization: null } }),
        expect.objectContaining({
          subject: {
            type: 'organization',
            organization: {
              id: subjectOrganizationId,
              name: expect.stringContaining('Data Export Subject'),
            },
          },
        }),
      ])
    );
    expect(searched.rows.find(row => row.status === 'ready')?.health).toMatchObject({
      severity: 'degraded',
      email: 'retry_due',
      reasons: expect.arrayContaining(['email_retry_due']),
    });
    expect(
      all.rows.find(row => row.status === 'processing' && row.health.execution === 'inconsistent')
        ?.health
    ).toMatchObject({
      severity: 'error',
      dispatch: 'published',
      reasons: expect.arrayContaining(['processing_without_lease']),
    });
  });

  it('normalizes out-of-range pages to the first page', async () => {
    const result = await (
      await createSessionCallerForUser(admin.id)
    ).admin.userDataExports.list({
      health: 'all',
      page: 400,
      limit: 2,
    });

    expect(result.pagination).toMatchObject({ page: 1, limit: 2, total: 5, totalPages: 3 });
    expect(result.rows).toHaveLength(2);
  });

  it('rejects pages beyond the bounded offset window', async () => {
    await expect(
      (await createSessionCallerForUser(admin.id)).admin.userDataExports.list({
        health: 'all',
        page: 401,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('pages and clamps needs-attention lists with snapshot totals', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const first = await caller.admin.userDataExports.list({
      health: 'needs_attention',
      page: 1,
      limit: 2,
    });
    const second = await caller.admin.userDataExports.list({
      health: 'needs_attention',
      page: 2,
      limit: 2,
    });
    const clamped = await caller.admin.userDataExports.list({
      health: 'needs_attention',
      page: 3,
      limit: 2,
    });

    expect(first.pagination).toMatchObject({ page: 1, limit: 2, total: 4, totalPages: 2 });
    expect(first.rows).toHaveLength(2);
    expect(second.pagination).toMatchObject({ page: 2, limit: 2, total: 4, totalPages: 2 });
    expect(second.rows).toHaveLength(2);
    const firstIds = first.rows.map(row => row.id);
    const secondIds = second.rows.map(row => row.id);
    expect(new Set([...firstIds, ...secondIds]).size).toBe(4);
    expect(clamped.pagination).toMatchObject({ page: 1, limit: 2, total: 4, totalPages: 2 });
    expect(clamped.rows.map(row => row.id)).toEqual(firstIds);

    const empty = await caller.admin.userDataExports.list({
      health: 'needs_attention',
      status: 'expired',
      emailStatus: 'failed',
    });
    expect(empty.pagination).toMatchObject({ page: 1, total: 0, totalPages: 0 });
    expect(empty.rows).toEqual([]);
    expect(Number.isNaN(Date.parse(empty.asOf))).toBe(false);
  });

  it('returns legacy part aggregates, outbox history, and redacted failure details', async () => {
    const caller = await createSessionCallerForUser(admin.id);

    const processingDetail = await caller.admin.userDataExports.detail({
      exportId: leasedProcessingExportId,
    });
    const failedDetail = await caller.admin.userDataExports.detail({ exportId: failedExportId });

    expect(processingDetail.parts).toEqual({
      count: 1,
      checkpointSizeBytes: 1024,
      firstPartNumber: 1,
      lastPartNumber: 1,
    });
    expect(processingDetail.outbox.items[0]).toMatchObject({
      generation: 1,
      attemptCount: 1,
      isCurrentGeneration: true,
    });
    expect(processingDetail.health.execution).toBe('lease_recovery_due');
    expect(processingDetail.health.reasons).toContain('retired_generator_state');
    expect(failedDetail.failureCode).toBe('queue_delivery_exhausted');
    expect(failedDetail.failureMessage).toBe(
      'The export could not be completed after multiple attempts.'
    );
    expect(JSON.stringify(failedDetail)).not.toContain('multipart-failed');
    expect(JSON.stringify(processingDetail)).not.toContain('safe-etag');
  });

  it('returns the organization subject separately from the requester in detail', async () => {
    const detail = await (
      await createSessionCallerForUser(admin.id)
    ).admin.userDataExports.detail({ exportId: organizationExportId });

    expect(detail.user).toMatchObject({ id: owner.id, email: owner.google_user_email });
    expect(detail.subject).toEqual({
      type: 'organization',
      organization: {
        id: subjectOrganizationId,
        name: expect.stringContaining('Data Export Subject'),
      },
    });
    expect(detail.actions.cancelAndRetry).toEqual({ eligible: true, disabledReason: null });
  });

  it('dispatches search predicates by input shape without dropping exact matches', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    let canonicalId = crypto.randomUUID();
    while (!/[a-f]/.test(canonicalId)) {
      canonicalId = crypto.randomUUID();
    }
    const rolloutAt = new Date(Date.now() - 86_400_000).toISOString();
    const inserted = await db
      .insert(user_data_exports)
      .values([
        {
          id: canonicalId,
          kilo_user_id: owner.id,
          status: 'expired',
          snapshot_at: rolloutAt,
          expires_at: rolloutAt,
        },
        {
          kilo_user_id: uuidSearchUser.id,
          status: 'expired',
          snapshot_at: rolloutAt,
          expires_at: rolloutAt,
        },
        {
          kilo_user_id: emailAtUserIdSearchUser.id,
          status: 'expired',
          snapshot_at: rolloutAt,
          expires_at: rolloutAt,
        },
        {
          kilo_user_id: oauthUserIdSearchUser.id,
          status: 'expired',
          snapshot_at: rolloutAt,
          expires_at: rolloutAt,
        },
      ])
      .returning({ id: user_data_exports.id, kiloUserId: user_data_exports.kilo_user_id });
    exportIds = [...exportIds, ...inserted.map(row => row.id)];

    const byExportId = await caller.admin.userDataExports.list({
      health: 'all',
      search: canonicalId,
    });
    expect(byExportId.pagination.total).toBe(1);
    expect(byExportId.rows.map(row => row.id)).toEqual([canonicalId]);

    const byUppercaseExportId = await caller.admin.userDataExports.list({
      health: 'all',
      search: canonicalId.toUpperCase(),
    });
    expect(byUppercaseExportId.pagination.total).toBe(0);
    expect(byUppercaseExportId.rows).toEqual([]);

    const byUuidUserId = await caller.admin.userDataExports.list({
      health: 'all',
      search: uuidSearchUser.id,
    });
    expect(byUuidUserId.pagination.total).toBe(1);
    expect(byUuidUserId.rows.map(row => row.user.id)).toEqual([uuidSearchUser.id]);

    const byEmailShapedUserId = await caller.admin.userDataExports.list({
      health: 'all',
      search: emailAtUserIdSearchUser.id,
    });
    expect(byEmailShapedUserId.pagination.total).toBe(1);
    expect(byEmailShapedUserId.rows.map(row => row.user.id)).toEqual([emailAtUserIdSearchUser.id]);

    const byOauthUserId = await caller.admin.userDataExports.list({
      health: 'all',
      search: oauthUserIdSearchUser.id,
    });
    expect(byOauthUserId.pagination.total).toBe(1);
    expect(byOauthUserId.rows.map(row => row.user.id)).toEqual([oauthUserIdSearchUser.id]);
  });

  it('matches email searches case-insensitively', async () => {
    const result = await (
      await createSessionCallerForUser(admin.id)
    ).admin.userDataExports.list({
      health: 'all',
      search: owner.google_user_email.toUpperCase(),
    });

    expect(result.pagination.total).toBe(4);
    expect(result.rows).toHaveLength(4);
    expect(result.rows.every(row => row.user.id === owner.id)).toBe(true);
  });

  it('flags exports whose only legacy generator state is persisted parts', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const before = await caller.admin.userDataExports.summary();
    const now = Date.now();
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        status: 'queued',
        snapshot_at: new Date(now - 86_400_000).toISOString(),
        requested_at: new Date(now - 60_000).toISOString(),
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id);
    await db.insert(user_data_export_outbox).values({
      export_id: target.id,
      generation: 0,
      sent_at: new Date(now - 60_000).toISOString(),
    });
    await db.insert(user_data_export_parts).values({
      export_id: target.id,
      part_number: 1,
      etag: 'part-only-etag',
      size_bytes: 128,
    });

    const after = await caller.admin.userDataExports.summary();
    expect(after.needsAttention).toBe(before.needsAttention + 1);

    const listed = await caller.admin.userDataExports.list({
      health: 'needs_attention',
      search: target.id,
    });
    expect(listed.pagination.total).toBe(1);
    expect(listed.rows).toHaveLength(1);
    expect(listed.rows[0]?.health.reasons).toContain('retired_generator_state');

    const listedAll = await caller.admin.userDataExports.list({
      health: 'all',
      search: target.id,
    });
    expect(listedAll.rows).toHaveLength(1);
    expect(listedAll.rows[0]?.health.reasons).toContain('retired_generator_state');

    const detail = await caller.admin.userDataExports.detail({ exportId: target.id });
    expect(detail.health.reasons).toContain('retired_generator_state');
    expect(detail.integrityWarnings).toContain('retired_generator_state');
    expect(detail.parts).toMatchObject({ count: 1, checkpointSizeBytes: 128 });
    expect(detail.actions.cancelAndRetry).toEqual({ eligible: true, disabledReason: null });
  });
  it('does not flag a zero-part export as having retired generator state in detail', async () => {
    const now = Date.now();
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: regularUser.id,
        status: 'queued',
        snapshot_at: new Date(now - 86_400_000).toISOString(),
        requested_at: new Date(now - 60_000).toISOString(),
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id);
    await db.insert(user_data_export_outbox).values({
      export_id: target.id,
      generation: 0,
      sent_at: new Date(now - 60_000).toISOString(),
    });

    const detail = await (
      await createSessionCallerForUser(admin.id)
    ).admin.userDataExports.detail({ exportId: target.id });

    expect(detail.parts).toEqual({
      count: 0,
      checkpointSizeBytes: 0,
      firstPartNumber: null,
      lastPartNumber: null,
    });
    expect(detail.health.reasons).not.toContain('retired_generator_state');
    expect(detail.integrityWarnings).not.toContain('retired_generator_state');
  });

  it('disables personal export retry in detail when the user has another active export', async () => {
    const now = Date.now();
    const [target, blocker] = await db
      .insert(user_data_exports)
      .values([
        {
          kilo_user_id: regularUser.id,
          status: 'failed',
          snapshot_at: new Date(now - 86_400_000).toISOString(),
          requested_at: new Date(now - 60_000).toISOString(),
        },
        {
          kilo_user_id: regularUser.id,
          status: 'queued',
          snapshot_at: new Date(now - 86_400_000).toISOString(),
          requested_at: new Date(now - 30_000).toISOString(),
        },
      ])
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id, blocker.id);

    const detail = await (
      await createSessionCallerForUser(admin.id)
    ).admin.userDataExports.detail({ exportId: target.id });

    expect(detail.subject.type).toBe('user');
    expect(detail.actions.cancelAndRetry).toEqual({
      eligible: false,
      disabledReason: 'This user already has another active or downloadable export.',
    });
  });

  it('allows an organization retry when its requester has a usable personal export', async () => {
    const result = await (
      await createSessionCallerForUser(admin.id)
    ).admin.userDataExports.cancelAndRetry({
      exportId: organizationExportId,
      expectedGeneration: 0,
    });
    exportIds.push(result.replacementExportId);

    const replacement = await db.query.user_data_exports.findFirst({
      where: eq(user_data_exports.id, result.replacementExportId),
    });
    expect(replacement).toMatchObject({
      kilo_user_id: owner.id,
      subject_type: 'organization',
      organization_id: subjectOrganizationId,
    });
  });

  it('rejects an organization retry when another requester has a usable export for it', async () => {
    await db
      .update(user_data_exports)
      .set({ status: 'failed' })
      .where(eq(user_data_exports.id, organizationExportId));
    const [blocker] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        subject_type: 'organization',
        organization_id: subjectOrganizationId,
        status: 'ready',
        snapshot_at: '2026-08-03T00:00:00.000Z',
        r2_object_key: `exports/${crypto.randomUUID()}/kilo-data-export.jsonl.gz`,
        size_bytes: 1024,
        completed_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(blocker.id);

    const detail = await (
      await createSessionCallerForUser(admin.id)
    ).admin.userDataExports.detail({ exportId: organizationExportId });
    expect(detail.actions.cancelAndRetry).toEqual({
      eligible: false,
      disabledReason: 'This organization already has another active or downloadable export.',
    });

    await expect(
      (await createSessionCallerForUser(admin.id)).admin.userDataExports.cancelAndRetry({
        exportId: organizationExportId,
        expectedGeneration: 0,
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'This organization already has another active or downloadable export',
    });
  });

  it('returns not found for an unknown export', async () => {
    await expect(
      (await createSessionCallerForUser(admin.id)).admin.userDataExports.detail({
        exportId: crypto.randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('redispatches an active export as a clean one-shot run with a fenced generation', async () => {
    expect(admin.is_super_admin).toBe(false);
    const requestedAt = new Date(Date.now() - 3_600_000).toISOString();
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        status: 'processing',
        snapshot_at: '2026-08-03T00:00:00.000Z',
        requested_at: requestedAt,
        current_source: 'kilocode_users',
        multipart_upload_id: 'recovery-upload',
        next_part_number: 2,
        dispatch_generation: 3,
        lease_token: crypto.randomUUID(),
        lease_expires_at: new Date(Date.now() - 60_000).toISOString(),
        attempt_count: 2,
        row_count: 42,
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id);
    await db.insert(user_data_export_parts).values({
      export_id: target.id,
      part_number: 1,
      etag: 'checkpoint-etag',
      size_bytes: 512,
    });
    await db.insert(user_data_export_outbox).values({
      export_id: target.id,
      generation: 3,
      attempt_count: 2,
      sent_at: null,
    });

    const result = await (
      await createSessionCallerForUser(admin.id)
    ).admin.userDataExports.redispatch({
      exportId: target.id,
      expectedGeneration: 3,
    });

    expect(result).toMatchObject({ exportId: target.id, generation: 4, dispatch: 'sent' });
    const updated = await db.query.user_data_exports.findFirst({
      where: eq(user_data_exports.id, target.id),
    });
    expect(updated).toMatchObject({
      status: 'queued',
      current_source: null,
      multipart_upload_id: 'recovery-upload',
      next_part_number: 1,
      dispatch_generation: 4,
      lease_token: null,
      lease_expires_at: null,
      attempt_count: 0,
      row_count: 0,
    });
    expect(
      await db.query.user_data_export_parts.findMany({
        where: eq(user_data_export_parts.export_id, target.id),
      })
    ).toHaveLength(0);
    const outbox = await db.query.user_data_export_outbox.findMany({
      where: eq(user_data_export_outbox.export_id, target.id),
    });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ generation: 4, sent_at: null });
    expect(mockDispatchUserDataExport).toHaveBeenCalledWith({
      exportId: target.id,
      generation: 4,
      kiloUserId: recoveryOwner.id,
    });
    expect(recoveryAuditEvents).toContainEqual({
      event: 'admin_data_export_recovery',
      action: 'redispatch',
      actorAdminId: admin.id,
      exportOwnerId: recoveryOwner.id,
      exportId: target.id,
      expectedGeneration: 3,
      resultingGeneration: 4,
      replacementExportId: null,
      cleanupQueued: false,
    });
  });

  it('rejects recovery when the expected generation is stale', async () => {
    const target = await db.query.user_data_exports.findFirst({
      where: (exports, { and, eq }) =>
        and(eq(exports.kilo_user_id, owner.id), eq(exports.status, 'failed')),
      columns: { id: true },
    });
    if (!target) throw new Error('Expected export fixture');

    await expect(
      (await createSessionCallerForUser(admin.id)).admin.userDataExports.cancelAndPurge({
        exportId: target.id,
        expectedGeneration: 99,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(
      await db.query.user_data_exports.findFirst({ where: eq(user_data_exports.id, target.id) })
    ).toBeDefined();
  });

  it('rejects recovery for a blocked owner', async () => {
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        status: 'failed',
        snapshot_at: '2026-08-03T00:00:00.000Z',
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id);
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'manual_security_block' })
      .where(eq(kilocode_users.id, recoveryOwner.id));
    try {
      await expect(
        (await createSessionCallerForUser(admin.id)).admin.userDataExports.cancelAndPurge({
          exportId: target.id,
          expectedGeneration: 0,
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    } finally {
      await db
        .update(kilocode_users)
        .set({ blocked_reason: null })
        .where(eq(kilocode_users.id, recoveryOwner.id));
    }
  });

  it('refuses recovery for an owner whose block timestamp is set', async () => {
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        status: 'failed',
        snapshot_at: '2026-08-03T00:00:00.000Z',
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id);
    await db
      .update(kilocode_users)
      .set({ blocked_at: '2026-01-15T12:00:00.000Z' })
      .where(eq(kilocode_users.id, recoveryOwner.id));
    try {
      await expect(
        (await createSessionCallerForUser(admin.id)).admin.userDataExports.cancelAndPurge({
          exportId: target.id,
          expectedGeneration: 0,
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    } finally {
      await db
        .update(kilocode_users)
        .set({ blocked_at: null })
        .where(eq(kilocode_users.id, recoveryOwner.id));
    }
  });

  it('rejects recovery when the artifact key is not canonical', async () => {
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        status: 'failed',
        snapshot_at: '2026-08-03T00:00:00.000Z',
        r2_object_key: 'exports/unexpected/kilo-data-export.jsonl.gz',
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id);

    await expect(
      (await createSessionCallerForUser(admin.id)).admin.userDataExports.cancelAndPurge({
        exportId: target.id,
        expectedGeneration: 0,
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('rejects redispatch while the worker lease is live', async () => {
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        status: 'processing',
        snapshot_at: '2026-08-03T00:00:00.000Z',
        lease_token: crypto.randomUUID(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id);

    await expect(
      (await createSessionCallerForUser(admin.id)).admin.userDataExports.redispatch({
        exportId: target.id,
        expectedGeneration: 0,
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('rejects redispatch when the export already records an artifact', async () => {
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        status: 'queued',
        snapshot_at: '2026-08-03T00:00:00.000Z',
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id);
    await db
      .update(user_data_exports)
      .set({ r2_object_key: `exports/${target.id}/kilo-data-export.jsonl.gz` })
      .where(eq(user_data_exports.id, target.id));

    await expect(
      (await createSessionCallerForUser(admin.id)).admin.userDataExports.redispatch({
        exportId: target.id,
        expectedGeneration: 0,
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('cancels an export, cascades checkpoint state, and persists cleanup work', async () => {
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        status: 'processing',
        snapshot_at: '2026-08-03T00:00:00.000Z',
        multipart_upload_id: 'purge-upload',
        dispatch_generation: 2,
        lease_token: crypto.randomUUID(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id);
    const key = `exports/${target.id}/kilo-data-export.jsonl.gz`;
    deletionKeys.push(key);
    await db.insert(user_data_export_parts).values({
      export_id: target.id,
      part_number: 1,
      etag: 'purge-etag',
      size_bytes: 256,
    });
    await db.insert(user_data_export_outbox).values({ export_id: target.id, generation: 2 });

    await expect(
      (await createSessionCallerForUser(admin.id)).admin.userDataExports.cancelAndPurge({
        exportId: target.id,
        expectedGeneration: 2,
      })
    ).resolves.toMatchObject({ exportId: target.id, cleanup: 'queued' });

    expect(
      await db.query.user_data_exports.findFirst({ where: eq(user_data_exports.id, target.id) })
    ).toBeUndefined();
    expect(
      await db.query.user_data_export_parts.findMany({
        where: eq(user_data_export_parts.export_id, target.id),
      })
    ).toHaveLength(0);
    expect(
      await db.query.user_data_export_outbox.findMany({
        where: eq(user_data_export_outbox.export_id, target.id),
      })
    ).toHaveLength(0);
    expect(
      await db.query.user_data_export_object_deletions.findFirst({
        where: eq(user_data_export_object_deletions.object_key, key),
      })
    ).toMatchObject({
      object_key: key,
      multipart_upload_id: 'purge-upload',
      reason: 'admin_cancel',
    });
    expect(recoveryAuditEvents).toContainEqual(
      expect.objectContaining({
        event: 'admin_data_export_recovery',
        action: 'cancel_and_purge',
        actorAdminId: admin.id,
        exportOwnerId: recoveryOwner.id,
        exportId: target.id,
        expectedGeneration: 2,
        cleanupQueued: true,
      })
    );
  });

  it('skips cleanup work for a pristine lease-free export', async () => {
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        status: 'queued',
        snapshot_at: '2026-08-03T00:00:00.000Z',
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id);
    const key = `exports/${target.id}/kilo-data-export.jsonl.gz`;

    await expect(
      (await createSessionCallerForUser(admin.id)).admin.userDataExports.cancelAndPurge({
        exportId: target.id,
        expectedGeneration: 0,
      })
    ).resolves.toMatchObject({ exportId: target.id, cleanup: 'not_needed' });
    expect(
      await db.query.user_data_export_object_deletions.findFirst({
        where: eq(user_data_export_object_deletions.object_key, key),
      })
    ).toBeUndefined();
  });

  it('queues deferred cleanup for a pristine export with a live lease', async () => {
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        status: 'processing',
        snapshot_at: '2026-08-03T00:00:00.000Z',
        lease_token: crypto.randomUUID(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id);
    const key = `exports/${target.id}/kilo-data-export.jsonl.gz`;
    deletionKeys.push(key);

    await expect(
      (await createSessionCallerForUser(admin.id)).admin.userDataExports.cancelAndPurge({
        exportId: target.id,
        expectedGeneration: 0,
      })
    ).resolves.toMatchObject({ cleanup: 'queued' });
    expect(
      await db.query.user_data_export_object_deletions.findFirst({
        where: eq(user_data_export_object_deletions.object_key, key),
      })
    ).toBeDefined();
  });

  // The replacement inherits the column defaults for anything the insert does not name.
  // Those defaults are 'user' and NULL, so an organization export retried here came back
  // as a personal export for whoever originally requested it, regenerating one person's
  // data under a recovery action meant to reproduce the organization's.
  it('keeps an organization export an organization export when retried', async () => {
    const organization = await createTestOrganization('Recovery Org', recoveryOwner.id, 0);
    organizationIds.push(organization.id);
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        subject_type: 'organization',
        organization_id: organization.id,
        status: 'failed',
        snapshot_at: '2026-08-03T00:00:00.000Z',
        requested_at: new Date(Date.now() - 3_600_000).toISOString(),
        failure_code: 'queue_delivery_exhausted',
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id);

    const result = await (
      await createSessionCallerForUser(admin.id)
    ).admin.userDataExports.cancelAndRetry({ exportId: target.id, expectedGeneration: 0 });
    exportIds.push(result.replacementExportId);

    const replacement = await db.query.user_data_exports.findFirst({
      where: eq(user_data_exports.id, result.replacementExportId),
    });
    expect(replacement).toMatchObject({
      subject_type: 'organization',
      organization_id: organization.id,
      kilo_user_id: recoveryOwner.id,
    });
  });

  it('creates a pristine replacement from the same logical snapshot and durable outbox', async () => {
    const requestedAt = new Date(Date.now() - 7_200_000).toISOString();
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        status: 'failed',
        schema_version: 1,
        snapshot_at: '2026-08-03T00:00:00.000Z',
        requested_at: requestedAt,
        multipart_upload_id: 'replace-upload',
        dispatch_generation: 5,
        current_source: 'kilocode_users',
        next_part_number: 4,
        attempt_count: 5,
        row_count: 123,
        failure_code: 'queue_delivery_exhausted',
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id);
    const key = `exports/${target.id}/kilo-data-export.jsonl.gz`;
    deletionKeys.push(key);
    mockDispatchUserDataExport.mockRejectedValueOnce(new Error('token signing failed'));

    const result = await (
      await createSessionCallerForUser(admin.id)
    ).admin.userDataExports.cancelAndRetry({
      exportId: target.id,
      expectedGeneration: 5,
    });
    exportIds.push(result.replacementExportId);

    expect(result).toMatchObject({ generation: 0, dispatch: 'pending', cleanup: 'queued' });
    expect(result.replacementExportId).not.toBe(target.id);
    expect(
      await db.query.user_data_exports.findFirst({ where: eq(user_data_exports.id, target.id) })
    ).toBeUndefined();
    const replacement = await db.query.user_data_exports.findFirst({
      where: eq(user_data_exports.id, result.replacementExportId),
    });
    if (!replacement) throw new Error('Expected replacement export');
    expect(replacement).toMatchObject({
      kilo_user_id: recoveryOwner.id,
      status: 'queued',
      // The replacement records the format the Worker will write now, not the
      // original's: a retry regenerates the file with today's code.
      schema_version: EXPORT_FILE_SCHEMA_VERSION,
      snapshot_at: expect.any(String),
      requested_at: expect.any(String),
      current_source: null,
      multipart_upload_id: null,
      next_part_number: 1,
      dispatch_generation: 0,
      attempt_count: 0,
      row_count: 0,
      failure_code: null,
      email_status: 'pending',
    });
    expect(new Date(replacement.snapshot_at).toISOString()).toBe('2026-08-03T00:00:00.000Z');
    expect(new Date(replacement.requested_at).toISOString()).toBe(
      new Date(requestedAt).toISOString()
    );
    expect(
      await db.query.user_data_export_outbox.findFirst({
        where: eq(user_data_export_outbox.export_id, result.replacementExportId),
      })
    ).toMatchObject({ generation: 0, sent_at: null });
    expect(
      await db.query.user_data_export_object_deletions.findFirst({
        where: eq(user_data_export_object_deletions.object_key, key),
      })
    ).toMatchObject({ reason: 'admin_replace', multipart_upload_id: 'replace-upload' });
    expect(recoveryAuditEvents).toContainEqual(
      expect.objectContaining({
        event: 'admin_data_export_recovery',
        action: 'cancel_and_retry',
        actorAdminId: admin.id,
        exportOwnerId: recoveryOwner.id,
        exportId: target.id,
        replacementExportId: result.replacementExportId,
        cleanupQueued: true,
      })
    );
  });

  it('rejects replacement when another usable export exists for the owner', async () => {
    const [target] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        status: 'failed',
        snapshot_at: '2026-08-03T00:00:00.000Z',
      })
      .returning({ id: user_data_exports.id });
    const [blocker] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: recoveryOwner.id,
        status: 'ready',
        snapshot_at: '2026-08-03T00:00:00.000Z',
        r2_object_key: `exports/${crypto.randomUUID()}/kilo-data-export.jsonl.gz`,
        size_bytes: 1024,
        completed_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      })
      .returning({ id: user_data_exports.id });
    exportIds.push(target.id, blocker.id);

    await expect(
      (await createSessionCallerForUser(admin.id)).admin.userDataExports.cancelAndRetry({
        exportId: target.id,
        expectedGeneration: 0,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(
      await db.query.user_data_exports.findFirst({ where: eq(user_data_exports.id, target.id) })
    ).toBeDefined();
    expect(mockDispatchUserDataExport).not.toHaveBeenCalled();
  });

  it('builds SARGable search predicates and indexed health SQL', () => {
    const dialect = new PgDialect();
    const query = (search: string) =>
      dialect.sqlToQuery(listConditions({ page: 1, limit: 25, health: 'all', search }));
    const canonical = '00000000-0000-4000-8000-000000000001';
    const uuidQuery = query(canonical);
    expect(uuidQuery.sql).toBe('WHERE (e.id = $1::uuid OR e.kilo_user_id = $2)');
    expect(uuidQuery.params).toEqual([canonical, canonical]);
    expect(uuidQuery.sql).not.toContain('e.id::text');
    expect(uuidQuery.sql).not.toContain('kilocode_users');

    const email = 'Owner@Example.COM';
    const emailQuery = query(email);
    expect(emailQuery.sql).toBe(
      'WHERE e.kilo_user_id = ANY(ARRAY(SELECT id FROM kilocode_users WHERE lower(google_user_email) = lower($1)) || ARRAY[$2]::text[])'
    );
    expect(emailQuery.params).toEqual([email, email]);
    expect(emailQuery.sql).not.toContain('e.id::text');

    const other = 'oauth/subject';
    const otherQuery = query(other);
    expect(otherQuery.sql).toBe('WHERE e.kilo_user_id = $1');
    expect(otherQuery.params).toEqual([other]);

    // Deterministic structural work model: a cast on e.id or a cross-table OR
    // forces a full scan; dispatched predicates request one indexed lookup each.
    const searchWork = (whereSql: string): number => {
      let work = 0;
      if (whereSql.includes('e.id::text')) work += 20_000;
      if (whereSql.includes('lower(u.google_user_email)')) work += 20_000;
      if (whereSql.includes('ARRAY(SELECT id FROM kilocode_users')) work += 2;
      if (/e\.id = \$1::uuid/.test(whereSql)) work += 1;
      if (/e\.kilo_user_id = \$(?:1|2)\b/.test(whereSql)) work += 1;
      return work;
    };
    expect(searchWork(uuidQuery.sql)).toBeLessThan(10);
    expect(searchWork(emailQuery.sql)).toBeLessThan(10);
    expect(searchWork(otherQuery.sql)).toBeLessThan(10);

    // A correlated EXISTS probes the (export_id, part_number) primary key per
    // export; an uncorrelated DISTINCT scan reads and deduplicates the whole
    // parts table before applying outer filters or pagination.
    const persistedPartsLookup =
      /EXISTS\s*\(\s*SELECT 1 FROM user_data_export_parts legacy_parts WHERE legacy_parts\.export_id = e\.id\s*\)/;
    const healthSql = buildExportHealthSql(sql`now()`);
    const defaultHealthSql = dialect.sqlToQuery(healthSql.needsAttention).sql;
    expect(defaultHealthSql).toMatch(persistedPartsLookup);
    expect(defaultHealthSql).not.toContain('SELECT DISTINCT export_id FROM user_data_export_parts');

    const needsAttentionWhere = listConditions({ page: 1, limit: 25, health: 'needs_attention' });
    const needsAttentionSql = dialect.sqlToQuery(needsAttentionWhere).sql;
    expect(needsAttentionSql).toMatch(persistedPartsLookup);
    expect(needsAttentionSql).not.toContain(
      'SELECT DISTINCT export_id FROM user_data_export_parts'
    );
    expect(needsAttentionSql).not.toContain('lp.export_id');
  });

  it('splits summary and consolidates needs-attention lists into one snapshot query', () => {
    const dialect = new PgDialect();
    const legacyPartsLookup =
      /EXISTS\s*\(\s*SELECT 1 FROM user_data_export_parts legacy_parts WHERE legacy_parts\.export_id = e\.id\s*\)/;

    const summary = dialect.sqlToQuery(buildExportSummarySql());
    expect(summary.sql).not.toMatch(legacyPartsLookup);
    expect(summary.sql).not.toContain('SELECT DISTINCT export_id FROM user_data_export_parts');
    expect(summary.sql).toContain('legacy_part_exports');
    expect(summary.sql).toMatch(/p\.export_id > l\.export_id/);
    const activeSummaryAt = summary.sql.indexOf('active_summary AS');
    const inactiveSummaryAt = summary.sql.indexOf('inactive_summary AS');
    const summaryOutboxAt = summary.sql.indexOf('LEFT JOIN user_data_export_outbox');
    expect(summaryOutboxAt).toBeGreaterThan(activeSummaryAt);
    expect(summaryOutboxAt).toBeLessThan(inactiveSummaryAt);
    expect(summary.sql.indexOf('LEFT JOIN user_data_export_outbox', summaryOutboxAt + 1)).toBe(-1);

    const list = dialect.sqlToQuery(
      buildNeedsAttentionListSql({ page: 1, limit: 25, health: 'needs_attention' })
    );
    expect(list.sql).not.toMatch(legacyPartsLookup);
    expect(list.sql).not.toContain('SELECT DISTINCT export_id FROM user_data_export_parts');
    expect(list.sql).toContain('legacy_part_exports');
    expect(list.sql).toMatch(/p\.export_id > l\.export_id/);
    expect(list.sql).toContain('filtered AS MATERIALIZED');
    expect(list.sql).toContain('p.has_persisted_parts');
    expect(list.sql).toContain('LIMIT 25');
    expect(list.sql).not.toContain('OFFSET');
    const filteredStart = list.sql.indexOf('filtered AS MATERIALIZED');
    const metaStart = list.sql.indexOf('meta AS (SELECT count(*)', filteredStart);
    const filteredSql = list.sql.slice(filteredStart, metaStart);
    expect(filteredSql).toContain('LEFT JOIN legacy_part_exports lp ON lp.export_id = e.id');
    expect(filteredSql).toContain('(lp.export_id IS NOT NULL) AS has_persisted_parts');
    const listOutboxAt = filteredSql.indexOf('LEFT JOIN user_data_export_outbox');
    const inactiveAt = filteredSql.indexOf('WHERE e.status NOT IN');
    expect(listOutboxAt).toBeGreaterThan(-1);
    expect(listOutboxAt).toBeLessThan(inactiveAt);
    expect(filteredSql.indexOf('LEFT JOIN user_data_export_outbox', listOutboxAt + 1)).toBe(-1);

    const page2 = dialect.sqlToQuery(
      buildNeedsAttentionListSql({ page: 2, limit: 25, health: 'needs_attention' })
    );
    expect(page2.sql).toContain('25::bigint < (SELECT m.total FROM meta m)');
    expect(page2.sql).toContain('25::bigint >= (SELECT m.total FROM meta m)');
    expect(page2.sql).toContain('LIMIT 25 OFFSET 25');
    expect(page2.sql).toContain('LIMIT 25 OFFSET 0');

    const inactiveOnly = dialect.sqlToQuery(
      buildNeedsAttentionListSql({
        page: 1,
        limit: 25,
        health: 'needs_attention',
        status: 'expired',
      })
    );
    const inactiveFilteredStart = inactiveOnly.sql.indexOf('filtered AS MATERIALIZED');
    const inactiveMetaStart = inactiveOnly.sql.indexOf(
      'meta AS (SELECT count(*)',
      inactiveFilteredStart
    );
    const inactiveFilteredSql = inactiveOnly.sql.slice(inactiveFilteredStart, inactiveMetaStart);
    expect(inactiveFilteredSql).not.toContain('user_data_export_outbox');
    expect(inactiveFilteredSql).not.toContain('UNION ALL');
    expect(inactiveOnly.sql).not.toMatch(legacyPartsLookup);

    const failedOnly = dialect.sqlToQuery(
      buildNeedsAttentionListSql({
        page: 1,
        limit: 25,
        health: 'needs_attention',
        status: 'failed',
      })
    );
    const failedFilteredStart = failedOnly.sql.indexOf('filtered AS MATERIALIZED');
    const failedMetaStart = failedOnly.sql.indexOf('meta AS (SELECT count(*)', failedFilteredStart);
    const failedFilteredSql = failedOnly.sql.slice(failedFilteredStart, failedMetaStart);
    expect(failedFilteredSql).not.toContain('user_data_export_outbox');
    expect(failedFilteredSql).not.toContain('legacy_part_exports');
    expect(failedOnly.sql).not.toContain('legacy_part_exports');
    expect(failedOnly.sql.match(/user_data_export_parts/g)).toHaveLength(1);
    expect(failedOnly.sql.indexOf('user_data_export_parts')).toBeGreaterThan(
      failedOnly.sql.indexOf('page_rows AS')
    );
  });

  it('matches legacy needs-attention totals across export state combinations', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const now = Date.now();
    const past = new Date(now - 86_400_000).toISOString();
    const future = new Date(now + 86_400_000).toISOString();
    const sentAt = new Date(now - 60_000).toISOString();
    const inserted = await db
      .insert(user_data_exports)
      .values([
        {
          kilo_user_id: owner.id,
          status: 'ready',
          snapshot_at: past,
          r2_object_key: `exports/${crypto.randomUUID()}/kilo-data-export.jsonl.gz`,
          size_bytes: 512,
          completed_at: past,
          expires_at: future,
          email_status: 'sent',
          email_sent_at: sentAt,
          requested_at: past,
        },
        {
          kilo_user_id: owner.id,
          status: 'ready',
          snapshot_at: past,
          r2_object_key: `exports/${crypto.randomUUID()}/kilo-data-export.jsonl.gz`,
          size_bytes: 512,
          completed_at: past,
          expires_at: future,
          email_status: 'sent',
          email_sent_at: sentAt,
          requested_at: past,
        },
        {
          kilo_user_id: owner.id,
          status: 'ready',
          snapshot_at: past,
          r2_object_key: `exports/${crypto.randomUUID()}/kilo-data-export.jsonl.gz`,
          size_bytes: 512,
          completed_at: past,
          expires_at: future,
          email_status: 'failed',
          requested_at: past,
        },
        {
          kilo_user_id: owner.id,
          status: 'expired',
          snapshot_at: past,
          expires_at: past,
          requested_at: past,
        },
        {
          kilo_user_id: owner.id,
          status: 'expired',
          snapshot_at: past,
          expires_at: past,
          requested_at: past,
        },
        {
          kilo_user_id: owner.id,
          status: 'failed',
          snapshot_at: past,
          requested_at: past,
        },
        {
          kilo_user_id: owner.id,
          status: 'failed',
          snapshot_at: past,
          requested_at: past,
        },
        {
          kilo_user_id: regularUser.id,
          status: 'queued',
          snapshot_at: past,
          requested_at: past,
        },
        {
          kilo_user_id: recoveryOwner.id,
          status: 'queued',
          snapshot_at: past,
          requested_at: past,
        },
      ])
      .returning({ id: user_data_exports.id });
    exportIds = [...exportIds, ...inserted.map(row => row.id)];
    const [
      readyWithParts,
      readyWithoutParts,
      readyFailedEmail,
      expiredWithParts,
      expiredWithoutParts,
      failedWithParts,
      failedWithoutParts,
      queuedWithParts,
      queuedWithoutParts,
    ] = inserted;
    if (
      !readyWithParts ||
      !readyWithoutParts ||
      !readyFailedEmail ||
      !expiredWithParts ||
      !expiredWithoutParts ||
      !failedWithParts ||
      !failedWithoutParts ||
      !queuedWithParts ||
      !queuedWithoutParts
    )
      throw new Error('Expected parity export fixtures');
    await db.insert(user_data_export_outbox).values([
      { export_id: queuedWithParts.id, generation: 0, sent_at: sentAt },
      { export_id: queuedWithoutParts.id, generation: 0, sent_at: sentAt },
    ]);
    await db.insert(user_data_export_parts).values([
      { export_id: readyWithParts.id, part_number: 1, etag: 'ready-part', size_bytes: 64 },
      { export_id: expiredWithParts.id, part_number: 1, etag: 'expired-part', size_bytes: 64 },
      { export_id: failedWithParts.id, part_number: 1, etag: 'failed-part', size_bytes: 64 },
      { export_id: queuedWithParts.id, part_number: 1, etag: 'queued-part', size_bytes: 64 },
    ]);

    const summary = await caller.admin.userDataExports.summary();
    const summaryHealth = buildExportHealthSql(sql`${summary.asOf}::timestamptz`);
    const legacySummary = await db.execute<{
      active: number | string;
      ready: number | string;
      expired: number | string;
      needs_attention: number | string;
      stale_leases: number | string;
      pending_dispatches: number | string;
      failed: number | string;
      cleanup_due: number | string;
      email_unhealthy: number | string;
      oldest_pending_at: string | Date | null;
    }>(sql`
      SELECT
        count(*) FILTER (WHERE ${summaryHealth.active})::text AS active,
        count(*) FILTER (WHERE e.status = 'ready')::text AS ready,
        count(*) FILTER (WHERE e.status = 'expired')::text AS expired,
        count(*) FILTER (WHERE ${summaryHealth.needsAttention})::text AS needs_attention,
        count(*) FILTER (WHERE ${summaryHealth.staleLease})::text AS stale_leases,
        count(*) FILTER (WHERE ${summaryHealth.pendingDispatch})::text AS pending_dispatches,
        count(*) FILTER (WHERE ${summaryHealth.failed})::text AS failed,
        count(*) FILTER (WHERE ${summaryHealth.cleanupDue})::text AS cleanup_due,
        count(*) FILTER (WHERE ${summaryHealth.emailUnhealthy})::text AS email_unhealthy,
        min(o.available_at) FILTER (WHERE ${summaryHealth.pendingDispatch}) AS oldest_pending_at
      FROM user_data_exports e
      LEFT JOIN user_data_export_outbox o
        ON o.export_id = e.id
        AND o.generation = e.dispatch_generation
        AND o.operation = ${EXPORT_MESSAGE_OPERATION}
    `);
    const legacyRow = legacySummary.rows[0];
    const dueDeletions = await db.execute<{ due: string }>(sql`
      SELECT count(*)::text AS due
      FROM user_data_export_object_deletions
      WHERE available_at <= now()
    `);
    expect({
      active: summary.active,
      ready: summary.ready,
      expired: summary.expired,
      needsAttention: summary.needsAttention,
      staleLeases: summary.staleLeases,
      pendingDispatches: summary.pendingDispatches,
      failed: summary.failed,
      cleanupDue: summary.cleanupDue - Number(dueDeletions.rows[0]?.due ?? 0),
      emailUnhealthy: summary.emailUnhealthy,
      oldestPendingAt: summary.oldestPendingAt,
    }).toEqual({
      active: Number(legacyRow?.active ?? 0),
      ready: Number(legacyRow?.ready ?? 0),
      expired: Number(legacyRow?.expired ?? 0),
      needsAttention: Number(legacyRow?.needs_attention ?? 0),
      staleLeases: Number(legacyRow?.stale_leases ?? 0),
      pendingDispatches: Number(legacyRow?.pending_dispatches ?? 0),
      failed: Number(legacyRow?.failed ?? 0),
      cleanupDue: Number(legacyRow?.cleanup_due ?? 0),
      emailUnhealthy: Number(legacyRow?.email_unhealthy ?? 0),
      oldestPendingAt: legacyRow?.oldest_pending_at
        ? new Date(legacyRow.oldest_pending_at).toISOString()
        : null,
    });

    const statuses: (ExportStatus | undefined)[] = [
      undefined,
      'queued',
      'processing',
      'finalizing',
      'ready',
      'failed',
      'expired',
    ];
    const emailStatuses: (ExportEmailStatus | undefined)[] = [
      undefined,
      'pending',
      'sending',
      'sent',
      'failed',
    ];
    const searches: (string | undefined)[] = [
      undefined,
      owner.google_user_email,
      readyWithParts.id,
    ];
    const dialect = new PgDialect();
    for (const status of statuses) {
      for (const emailStatus of emailStatuses) {
        for (const search of searches) {
          const input = {
            page: 1,
            limit: 25,
            health: 'needs_attention' as const,
            ...(status ? { status } : {}),
            ...(emailStatus ? { emailStatus } : {}),
            ...(search ? { search } : {}),
          };
          const listed = await caller.admin.userDataExports.list(input);
          const legacyHealth = buildExportHealthSql(sql`${listed.asOf}::timestamptz`);
          const filterWhere = listConditions({ ...input, health: 'all' });
          const filterSql = dialect.sqlToQuery(filterWhere).sql;
          const whereClause = filterSql
            ? sql`${filterWhere} AND ${legacyHealth.needsAttention}`
            : sql`WHERE ${legacyHealth.needsAttention}`;
          const baseline = await db.execute<{ total: string }>(sql`
            SELECT count(*)::text AS total
            FROM user_data_exports e
            LEFT JOIN user_data_export_outbox o
              ON o.export_id = e.id
              AND o.generation = e.dispatch_generation
              AND o.operation = ${EXPORT_MESSAGE_OPERATION}
            ${whereClause}
          `);
          expect({
            status: status ?? null,
            emailStatus: emailStatus ?? null,
            search: search ? 'set' : 'none',
            total: listed.pagination.total,
          }).toEqual({
            status: status ?? null,
            emailStatus: emailStatus ?? null,
            search: search ? 'set' : 'none',
            total: Number(baseline.rows[0]?.total ?? 0),
          });
        }
      }
    }
  });

  it('keeps SQL export-health predicates in exact parity with classifyExportHealth', async () => {
    const asOf = '2026-08-09T19:00:00.000Z';
    const published = {
      attemptCount: 0,
      availableAt: '2026-08-09T18:58:00.000Z',
      sentAt: '2026-08-09T18:59:00.000Z',
    };
    const due = { attemptCount: 0, availableAt: '2026-08-09T18:59:00.000Z', sentAt: null };
    const backoff = { attemptCount: 0, availableAt: '2026-08-09T19:01:00.000Z', sentAt: null };
    type ParityCase = {
      label: string;
      id?: string;
      status: ExportStatus;
      attemptCount?: number;
      leaseExpiresAt?: string | null;
      hasWorkerLease?: boolean;
      currentSource?: string | null;
      hasSourceCursor?: boolean;
      nextPartNumber?: number;
      hasPersistedParts?: boolean;
      expiresAt?: string | null;
      hasR2Object?: boolean;
      hasMultipartUpload?: boolean;
      emailStatus?: ExportEmailStatus;
      emailAttemptCount?: number;
      emailLeaseExpiresAt?: string | null;
      outbox?: { attemptCount: number; availableAt: string; sentAt: string | null } | null;
    };

    const rows: ParityCase[] = [
      { label: 'healthy queued export', status: 'queued', outbox: published },
      { label: 'queued export with due dispatch', status: 'queued', outbox: due },
      { label: 'queued export with backoff dispatch', status: 'queued', outbox: backoff },
      { label: 'queued export missing outbox', status: 'queued', outbox: null },
      {
        label: 'queued export holding a lease',
        status: 'queued',
        hasWorkerLease: true,
        outbox: published,
      },
      {
        label: 'processing export with live lease',
        status: 'processing',
        hasWorkerLease: true,
        outbox: published,
      },
      {
        label: 'processing export with stale lease below max attempts',
        status: 'processing',
        hasWorkerLease: true,
        attemptCount: 4,
        leaseExpiresAt: '2026-08-09T18:59:00.000Z',
        outbox: published,
      },
      {
        label: 'processing export with stale lease at max attempts',
        status: 'processing',
        hasWorkerLease: true,
        attemptCount: 5,
        leaseExpiresAt: '2026-08-09T18:59:00.000Z',
        outbox: { attemptCount: 1, availableAt: '2026-08-09T18:58:00.000Z', sentAt: null },
      },
      {
        label: 'processing export with lease expiring at the as-of boundary',
        status: 'processing',
        hasWorkerLease: true,
        attemptCount: 5,
        leaseExpiresAt: asOf,
        outbox: published,
      },
      { label: 'processing export without a lease', status: 'processing', outbox: published },
      {
        label: 'finalizing export with live lease',
        status: 'finalizing',
        hasWorkerLease: true,
        hasMultipartUpload: true,
        outbox: published,
      },
      {
        label: 'finalizing export without a lease',
        status: 'finalizing',
        hasMultipartUpload: true,
        outbox: published,
      },
      {
        label: 'ready export with sent email',
        status: 'ready',
        hasR2Object: true,
        expiresAt: '2026-08-16T19:00:00.000Z',
        emailStatus: 'sent',
        outbox: published,
      },
      {
        label: 'ready export with failed email',
        status: 'ready',
        hasR2Object: true,
        expiresAt: '2026-08-16T19:00:00.000Z',
        emailStatus: 'failed',
        outbox: published,
      },
      {
        label: 'ready export with untouched pending email',
        status: 'ready',
        hasR2Object: true,
        expiresAt: '2026-08-16T19:00:00.000Z',
        emailStatus: 'pending',
        outbox: published,
      },
      {
        label: 'ready export with retryable email',
        status: 'ready',
        hasR2Object: true,
        expiresAt: '2026-08-16T19:00:00.000Z',
        emailStatus: 'sending',
        emailAttemptCount: 2,
        emailLeaseExpiresAt: '2026-08-09T18:50:00.000Z',
        outbox: published,
      },
      {
        label: 'ready export with stranded email',
        status: 'ready',
        hasR2Object: true,
        expiresAt: '2026-08-16T19:00:00.000Z',
        emailStatus: 'sending',
        emailAttemptCount: 4,
        emailLeaseExpiresAt: '2026-08-09T18:50:00.000Z',
        outbox: published,
      },
      {
        label: 'ready export with sending email lease at the as-of boundary',
        status: 'ready',
        hasR2Object: true,
        expiresAt: '2026-08-16T19:00:00.000Z',
        emailStatus: 'sending',
        emailAttemptCount: 1,
        emailLeaseExpiresAt: asOf,
        outbox: published,
      },
      {
        label: 'ready export with failed email at the expiry boundary',
        status: 'ready',
        hasR2Object: true,
        expiresAt: asOf,
        emailStatus: 'failed',
        outbox: published,
      },
      {
        label: 'ready export with retained object past expiry',
        status: 'ready',
        hasR2Object: true,
        expiresAt: '2026-08-09T18:00:00.000Z',
        emailStatus: 'sent',
        outbox: published,
      },
      {
        label: 'ready export with retained object and null expiry',
        status: 'ready',
        hasR2Object: true,
        expiresAt: null,
        emailStatus: 'pending',
        outbox: published,
      },
      {
        label: 'ready export with null expiry and no retained object',
        status: 'ready',
        hasR2Object: false,
        expiresAt: null,
        emailStatus: 'pending',
        outbox: published,
      },
      {
        label: 'failed export with multipart upload cleanup',
        status: 'failed',
        hasMultipartUpload: true,
        outbox: {
          attemptCount: 0,
          availableAt: '2026-08-09T18:58:00.000Z',
          sentAt: '2026-08-09T18:59:00.000Z',
        },
      },
      { label: 'healthy expired export', status: 'expired', outbox: published },
      {
        label: 'expired export with a held lease',
        status: 'expired',
        hasWorkerLease: true,
        outbox: published,
      },
      {
        label: 'ready export with a held lease',
        status: 'ready',
        hasWorkerLease: true,
        hasR2Object: false,
        expiresAt: null,
        outbox: published,
      },
      {
        label: 'legacy current source state',
        status: 'queued',
        currentSource: 'kilocode_users',
        outbox: published,
      },
      {
        label: 'legacy source cursor state',
        status: 'queued',
        hasSourceCursor: true,
        outbox: published,
      },
      {
        label: 'legacy next part number state',
        status: 'queued',
        nextPartNumber: 2,
        outbox: published,
      },
      {
        label: 'legacy persisted parts state',
        id: leasedProcessingExportId,
        status: 'queued',
        hasPersistedParts: true,
        outbox: published,
      },
    ];
    const cases = rows.map((row, index) => ({
      ...row,
      id: row.id ?? `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    }));

    const healthSql = buildExportHealthSql(sql`${asOf}::timestamptz`);
    const exportValues = sql.join(
      cases.map(
        row =>
          sql`(
          ${row.id}::uuid, ${row.status}::text, ${row.attemptCount ?? 0}::int,
          ${row.leaseExpiresAt ?? null}::timestamptz,
          ${row.hasWorkerLease ? 'lease-token' : null}::text,
          ${row.currentSource ?? null}::text,
          ${row.hasSourceCursor ? 'cursor-1' : null}::text,
          ${row.nextPartNumber ?? 1}::int,
          ${row.hasMultipartUpload ? 'multipart-upload' : null}::text,
          ${row.expiresAt ?? null}::timestamptz,
          ${row.hasR2Object ? 'exports/object.jsonl.gz' : null}::text,
          ${row.emailStatus ?? 'pending'}::text,
          ${row.emailAttemptCount ?? 0}::int,
          ${row.emailLeaseExpiresAt ?? null}::timestamptz,
          ${row.outbox ? row.id : null}::uuid
        )`
      ),
      sql`, `
    );
    const outboxValues = sql.join(
      cases
        .filter(row => row.outbox)
        .map(row => {
          const outbox = row.outbox!;
          return sql`(
            ${row.id}::uuid, ${outbox.attemptCount}::int,
            ${outbox.availableAt}::timestamptz, ${outbox.sentAt}::timestamptz
          )`;
        }),
      sql`, `
    );
    const result = await db.execute<{
      id: string;
      needs_attention: boolean;
      active: boolean;
      stale_lease: boolean;
      pending_dispatch: boolean;
      failed: boolean;
      cleanup_due: boolean;
      email_unhealthy: boolean;
    }>(sql`
      SELECT
        e.id::text AS id,
        (${healthSql.needsAttention})::boolean AS needs_attention,
        (${healthSql.active})::boolean AS active,
        (${healthSql.staleLease})::boolean AS stale_lease,
        (${healthSql.pendingDispatch})::boolean AS pending_dispatch,
        (${healthSql.failed})::boolean AS failed,
        (${healthSql.cleanupDue})::boolean AS cleanup_due,
        (${healthSql.emailUnhealthy})::boolean AS email_unhealthy
      FROM (VALUES ${exportValues}) AS e(
        id, status, attempt_count, lease_expires_at, lease_token, current_source,
        source_cursor, next_part_number, multipart_upload_id, expires_at, r2_object_key,
        email_status, email_attempt_count, email_lease_expires_at, current_outbox_id
      )
      LEFT JOIN (VALUES ${outboxValues}) AS o(id, attempt_count, available_at, sent_at)
        ON o.id = e.current_outbox_id
    `);

    const byId = new Map(result.rows.map(row => [row.id, row]));
    for (const row of cases) {
      const input: ExportHealthInput = {
        status: row.status,
        attemptCount: row.attemptCount ?? 0,
        leaseExpiresAt: row.leaseExpiresAt ?? null,
        hasWorkerLease: row.hasWorkerLease ?? false,
        currentOutboxId: row.outbox ? row.id : null,
        currentOutboxAvailableAt: row.outbox?.availableAt ?? null,
        currentOutboxSentAt: row.outbox?.sentAt ?? null,
        currentOutboxAttemptCount: row.outbox?.attemptCount ?? null,
        hasMultipartUpload: row.hasMultipartUpload ?? false,
        hasLegacyGeneratorState: hasLegacyGeneratorState({
          currentSource: row.currentSource ?? null,
          hasSourceCursor: row.hasSourceCursor ?? false,
          nextPartNumber: row.nextPartNumber ?? 1,
          hasPersistedParts: row.hasPersistedParts ?? false,
        }),
        hasR2Object: row.hasR2Object ?? false,
        expiresAt: row.expiresAt ?? null,
        emailStatus: row.emailStatus ?? 'pending',
        emailAttemptCount: row.emailAttemptCount ?? 0,
        emailLeaseExpiresAt: row.emailLeaseExpiresAt ?? null,
      };
      const health = classifyExportHealth(input, asOf);
      const actual = byId.get(row.id)!;
      expect({ label: row.label, ...actual }).toEqual({
        label: row.label,
        id: row.id,
        needs_attention: health.reasons.length > 0,
        active: isActiveUserDataExportStatus(row.status),
        stale_lease:
          health.execution === 'lease_recovery_due' ||
          health.execution === 'lease_attempts_exhausted',
        pending_dispatch: input.currentOutboxId !== null && health.dispatch === 'due',
        failed: health.reasons.includes('export_failed'),
        cleanup_due:
          health.reasons.includes('failed_multipart_cleanup_due') ||
          health.reasons.includes('expiry_cleanup_due'),
        email_unhealthy: ['failed', 'stranded', 'retry_due'].includes(health.email),
      });
    }
  });
});
