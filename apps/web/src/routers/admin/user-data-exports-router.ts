import { TRPCError } from '@trpc/server';
import { sql, type SQL } from 'drizzle-orm';
import * as z from 'zod';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  EXPORT_FILE_SCHEMA_VERSION,
  EXPORT_MESSAGE_OPERATION,
  type ExportMessageOperation,
} from '@kilocode/db/user-data-export-file';
import {
  isActiveUserDataExportStatus,
  USER_DATA_EXPORT_ACTIVE_STATUS_SQL,
  USER_DATA_EXPORT_DEFAULT_HEALTH_FILTER,
  USER_DATA_EXPORT_EMAIL_STATUSES,
  USER_DATA_EXPORT_HEALTH_FILTERS,
  USER_DATA_EXPORT_MAX_PAGE,
  USER_DATA_EXPORT_MAX_SEARCH_LENGTH,
  USER_DATA_EXPORT_STATUSES,
  userDataExportObjectKey,
} from '@kilocode/uts-contracts';
import { dispatchUserDataExport } from '@/lib/user-data-export-worker-client';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  addAdminAuditMetadata,
  inputFieldTarget,
  setAdminAuditTarget,
  userActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  buildExportHealthSql,
  classifyExportHealth,
  hasLegacyGeneratorState,
  type ExportEmailStatus,
  type ExportHealthInput,
  type ExportStatus,
} from './user-data-export-health';
import { recordDataExportRecovery } from './user-data-export-recovery-audit';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';

const ExportStatusSchema = z.enum(USER_DATA_EXPORT_STATUSES);
const EmailStatusSchema = z.enum(USER_DATA_EXPORT_EMAIL_STATUSES);
const HealthFilterSchema = z.enum(USER_DATA_EXPORT_HEALTH_FILTERS);
const ListInputSchema = z.object({
  page: z.number().int().min(1).max(USER_DATA_EXPORT_MAX_PAGE).default(1),
  limit: z.number().int().min(1).max(100).default(25),
  health: HealthFilterSchema.default(USER_DATA_EXPORT_DEFAULT_HEALTH_FILTER),
  status: ExportStatusSchema.optional(),
  emailStatus: EmailStatusSchema.optional(),
  search: z.string().trim().min(1).max(USER_DATA_EXPORT_MAX_SEARCH_LENGTH).optional(),
});
const DetailInputSchema = z.object({ exportId: z.string().uuid() });
const RecoveryInputSchema = z.object({
  exportId: z.string().uuid(),
  expectedGeneration: z.number().int().min(0).max(2_147_483_646),
});

const activeStatusesSql = sql.raw(USER_DATA_EXPORT_ACTIVE_STATUS_SQL);

type ExportRow = {
  id: string;
  kilo_user_id: string;
  user_email: string;
  user_name: string | null;
  subject_type: 'user' | 'organization';
  organization_id: string | null;
  organization_name: string | null;
  status: ExportStatus;
  schema_version: number;
  snapshot_at: string;
  current_source: string | null;
  has_source_cursor: boolean;
  has_persisted_parts: boolean;
  has_multipart_upload: boolean;
  has_worker_lease: boolean;
  next_part_number: number;
  dispatch_generation: number;
  attempt_count: number;
  row_count: number | string;
  size_bytes: number | string | null;
  lease_expires_at: string | null;
  failure_code: string | null;
  last_error_redacted: string | null;
  requested_at: string;
  started_at: string | null;
  completed_at: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
  email_status: ExportEmailStatus;
  email_attempt_count: number;
  email_lease_expires_at: string | null;
  email_sent_at: string | null;
  has_r2_object: boolean;
  current_outbox_id: string | null;
  current_outbox_available_at: string | null;
  current_outbox_attempt_count: number | null;
  current_outbox_sent_at: string | null;
};

type NeedsAttentionListRow = Omit<ExportRow, 'id'> & {
  id: string | null;
  as_of: string;
  total: number | string;
};

type DetailRow = ExportRow & {
  as_of: string;
  has_other_usable_export: boolean;
  part_count: number | string;
  checkpoint_size_bytes: number | string;
  first_part_number: number | null;
  last_part_number: number | null;
  outbox_generations: number | string;
  pending_generations: number | string;
};

type OutboxRow = {
  id: string;
  generation: number;
  operation: ExportMessageOperation;
  available_at: string;
  attempt_count: number;
  sent_at: string | null;
  created_at: string;
  updated_at: string;
};

type RecoveryTarget = {
  id: string;
  kilo_user_id: string;
  subject_type: 'user' | 'organization';
  organization_id: string | null;
  status: ExportStatus;
  schema_version: number;
  snapshot_at: string;
  requested_at: string;
  dispatch_generation: number;
  lease_expires_at: string | null;
  multipart_upload_id: string | null;
  r2_object_key: string | null;
};

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function iso(value: string): string {
  return new Date(value).toISOString();
}

function nullableIso(value: string | null): string | null {
  return value === null ? null : iso(value);
}

function number(value: number | string | null): number | null {
  if (value === null) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) ? result : null;
}

function conflict(message: string): never {
  throw new TRPCError({ code: 'CONFLICT', message });
}

async function lockRecoveryTarget(
  tx: DbTransaction,
  input: z.infer<typeof RecoveryInputSchema>
): Promise<RecoveryTarget> {
  const initial = await tx.execute<{
    kilo_user_id: string;
    organization_id: string | null;
  }>(sql`
    SELECT kilo_user_id, organization_id
    FROM user_data_exports
    WHERE id = ${input.exportId}
    LIMIT 1
  `);
  const initialRow = initial.rows[0];
  if (!initialRow) throw new TRPCError({ code: 'NOT_FOUND', message: 'Data export not found' });

  const ownerId = initialRow.kilo_user_id;
  const subjectLockKey = initialRow.organization_id ?? ownerId;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${subjectLockKey}, 0))`);
  if (subjectLockKey !== ownerId) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${ownerId}, 0))`);
  }
  const owner = await tx.execute<{
    id: string;
    blocked_at: string | null;
    blocked_reason: string | null;
  }>(sql`
    SELECT id, blocked_at, blocked_reason FROM kilocode_users WHERE id = ${ownerId} FOR UPDATE
  `);
  const ownerRow = owner.rows[0];
  if (!ownerRow || isBlockedAccount(ownerRow)) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'The export owner is no longer eligible for recovery',
    });
  }

  const target = await tx.execute<RecoveryTarget>(sql`
    SELECT id, kilo_user_id, subject_type, organization_id, status, schema_version,
      snapshot_at, requested_at,
      dispatch_generation, lease_expires_at, multipart_upload_id, r2_object_key
    FROM user_data_exports
    WHERE id = ${input.exportId}
    FOR UPDATE
  `);
  const row = target.rows[0];
  if (!row) conflict('This export changed while the recovery action was being prepared');
  if (row.dispatch_generation !== input.expectedGeneration) {
    conflict('This export changed after the page loaded. Refresh before trying again');
  }
  if (row.r2_object_key !== null && row.r2_object_key !== userDataExportObjectKey(row.id)) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'The export has an unexpected artifact key and requires investigation',
    });
  }
  return row;
}

async function scheduleCleanup(
  tx: DbTransaction,
  target: RecoveryTarget,
  reason: 'admin_cancel' | 'admin_replace'
): Promise<boolean> {
  const hasLiveLease =
    target.lease_expires_at !== null && new Date(target.lease_expires_at).getTime() > Date.now();
  if (target.r2_object_key === null && target.multipart_upload_id === null && !hasLiveLease)
    return false;
  await tx.execute(sql`
    INSERT INTO user_data_export_object_deletions (
      object_key, multipart_upload_id, reason, available_at
    ) VALUES (
      ${userDataExportObjectKey(target.id)}, ${target.multipart_upload_id}, ${reason},
      GREATEST(now(), COALESCE(${target.lease_expires_at}::timestamptz + interval '5 minutes', now()))
    )
    ON CONFLICT (object_key) DO UPDATE
    SET multipart_upload_id = COALESCE(
          EXCLUDED.multipart_upload_id,
          user_data_export_object_deletions.multipart_upload_id
        ),
        available_at = GREATEST(
          user_data_export_object_deletions.available_at,
          EXCLUDED.available_at
        ),
        updated_at = now()
  `);
  return true;
}

async function dispatchAfterCommit(input: {
  exportId: string;
  generation: number;
  kiloUserId: string;
}) {
  try {
    const result = await dispatchUserDataExport(input);
    return { dispatch: result.kind === 'accepted' ? ('sent' as const) : ('pending' as const) };
  } catch {
    return { dispatch: 'pending' as const };
  }
}

function healthInput(row: ExportRow): ExportHealthInput {
  return {
    status: row.status,
    attemptCount: row.attempt_count,
    leaseExpiresAt: nullableIso(row.lease_expires_at),
    hasWorkerLease: row.has_worker_lease,
    currentOutboxId: row.current_outbox_id,
    currentOutboxAvailableAt: nullableIso(row.current_outbox_available_at),
    currentOutboxSentAt: nullableIso(row.current_outbox_sent_at),
    currentOutboxAttemptCount: row.current_outbox_attempt_count,
    hasMultipartUpload: row.has_multipart_upload,
    hasLegacyGeneratorState: hasLegacyGeneratorState({
      currentSource: row.current_source,
      hasSourceCursor: row.has_source_cursor,
      nextPartNumber: row.next_part_number,
      hasPersistedParts: row.has_persisted_parts,
    }),
    hasR2Object: row.has_r2_object,
    expiresAt: nullableIso(row.expires_at),
    emailStatus: row.email_status,
    emailAttemptCount: row.email_attempt_count,
    emailLeaseExpiresAt: nullableIso(row.email_lease_expires_at),
  };
}

function serializeSubject(row: ExportRow) {
  if (row.subject_type === 'user') return { type: 'user' as const, organization: null };
  if (!row.organization_id) throw new Error('Organization export is missing its subject ID');
  return {
    type: 'organization' as const,
    organization: { id: row.organization_id, name: row.organization_name },
  };
}

function serialize(row: ExportRow, asOf: string) {
  return {
    id: row.id,
    user: { id: row.kilo_user_id, email: row.user_email, name: row.user_name },
    subject: serializeSubject(row),
    status: row.status,
    schemaVersion: row.schema_version,
    currentSource: row.current_source,
    nextPartNumber: row.next_part_number,
    dispatchGeneration: row.dispatch_generation,
    attemptCount: row.attempt_count,
    rowCount: number(row.row_count) ?? 0,
    sizeBytes: number(row.size_bytes),
    requestedAt: iso(row.requested_at),
    startedAt: nullableIso(row.started_at),
    completedAt: nullableIso(row.completed_at),
    expiresAt: nullableIso(row.expires_at),
    updatedAt: iso(row.updated_at),
    leaseExpiresAt: nullableIso(row.lease_expires_at),
    failureCode: row.failure_code,
    failureMessage: row.last_error_redacted,
    emailStatus: row.email_status,
    emailAttemptCount: row.email_attempt_count,
    health: classifyExportHealth(healthInput(row), asOf),
  };
}

const healthSql = buildExportHealthSql(sql`now()`);

type ExportHealthSql = ReturnType<typeof buildExportHealthSql>;

function activeNeedsAttentionSql(health: ExportHealthSql): SQL {
  return sql`(${sql.join(
    [
      health.staleLease,
      health.processingWithoutLease,
      health.activeOutboxMissing,
      health.activeOutboxRetry,
      health.legacyGeneratorState,
      health.finalizingWithoutLease,
      health.queuedWithHeldLease,
    ],
    sql` OR `
  )})`;
}

function inactiveNeedsAttentionSql(health: ExportHealthSql): SQL {
  return sql`(${sql.join(
    [
      health.failed,
      health.failedMultipartCleanupDue,
      health.legacyGeneratorState,
      health.expiryCleanupDue,
      health.emailUnhealthy,
      health.terminalWithWorkerLease,
    ],
    sql` OR `
  )})`;
}

const legacyPartExportsCte = sql`
  legacy_part_exports(export_id) AS (
    (
      SELECT p.export_id
      FROM user_data_export_parts p
      ORDER BY p.export_id
      LIMIT 1
    )
    UNION ALL
    SELECT next_part.export_id
    FROM legacy_part_exports l
    CROSS JOIN LATERAL (
      SELECT p.export_id
      FROM user_data_export_parts p
      WHERE p.export_id > l.export_id
      ORDER BY p.export_id
      LIMIT 1
    ) next_part
  )
`;

const legacyPartExportsPredicate = sql`e.id IN (SELECT legacy_part_exports.export_id FROM legacy_part_exports)`;

const activeSubjectScopeSql = sql`(
  (e.status IN (${activeStatusesSql}) AND e.subject_type = 'user')
  OR (e.status IN (${activeStatusesSql}) AND e.subject_type = 'organization')
)`;

const outboxJoinSql = sql`
  LEFT JOIN user_data_export_outbox o
    ON o.export_id = e.id
    AND o.generation = e.dispatch_generation
    AND o.operation = ${sql.raw(`'${EXPORT_MESSAGE_OPERATION}'`)}
`;

const canonicalUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function buildExportSummarySql(): SQL {
  const asOf = sql`clock.as_of`;
  const queryHealth = buildExportHealthSql(asOf, {
    hasPersistedPartsSql: legacyPartExportsPredicate,
  });
  return sql`
    WITH RECURSIVE clock AS (SELECT now() AS as_of),
    ${legacyPartExportsCte},
    active_summary AS (
      SELECT
        count(*) FILTER (WHERE ${activeSubjectScopeSql})::text AS active,
        count(*) FILTER (WHERE ${activeNeedsAttentionSql(queryHealth)})::text AS needs_attention,
        count(*) FILTER (WHERE ${queryHealth.staleLease})::text AS stale_leases,
        count(*) FILTER (WHERE ${queryHealth.pendingDispatch})::text AS pending_dispatches,
        min(o.available_at) FILTER (WHERE ${queryHealth.pendingDispatch}) AS oldest_pending_at
      FROM user_data_exports e
      CROSS JOIN clock
      ${outboxJoinSql}
      WHERE ${activeSubjectScopeSql}
    ),
    inactive_summary AS (
      SELECT
        count(*) FILTER (WHERE e.status = 'ready')::text AS ready,
        count(*) FILTER (WHERE e.status = 'expired')::text AS expired,
        count(*) FILTER (WHERE ${inactiveNeedsAttentionSql(queryHealth)})::text AS needs_attention,
        count(*) FILTER (WHERE ${queryHealth.failed})::text AS failed,
        count(*) FILTER (WHERE ${queryHealth.cleanupDue})::text AS cleanup_due,
        count(*) FILTER (WHERE ${queryHealth.emailUnhealthy})::text AS email_unhealthy
      FROM user_data_exports e
      CROSS JOIN clock
      WHERE e.status NOT IN (${activeStatusesSql})
    )
    SELECT
      clock.as_of,
      a.active,
      i.ready,
      i.expired,
      (a.needs_attention::bigint + i.needs_attention::bigint)::text AS needs_attention,
      a.stale_leases,
      a.pending_dispatches,
      i.failed,
      i.cleanup_due,
      i.email_unhealthy,
      a.oldest_pending_at
    FROM clock
    CROSS JOIN active_summary a
    CROSS JOIN inactive_summary i
  `;
}

function pagedExportIdsCte(input: z.infer<typeof ListInputSchema>, columns: SQL): SQL {
  const limitLiteral = sql.raw(String(input.limit));
  if (input.page === 1) {
    return sql`
      paged_ids AS MATERIALIZED (
        SELECT ${columns}
        FROM filtered
        ORDER BY created_at DESC, id DESC
        LIMIT ${limitLiteral}
      )
    `;
  }
  const offsetLiteral = sql.raw(String((input.page - 1) * input.limit));
  return sql`
    paged_ids AS MATERIALIZED (
      (
        SELECT ${columns}
        FROM filtered
        WHERE ${offsetLiteral}::bigint < (SELECT m.total FROM meta m)
        ORDER BY created_at DESC, id DESC
        LIMIT ${limitLiteral} OFFSET ${offsetLiteral}
      )
      UNION ALL
      (
        SELECT ${columns}
        FROM filtered
        WHERE ${offsetLiteral}::bigint >= (SELECT m.total FROM meta m)
        ORDER BY created_at DESC, id DESC
        LIMIT ${limitLiteral} OFFSET 0
      )
    )
  `;
}

export function buildNeedsAttentionListSql(input: z.infer<typeof ListInputSchema>): SQL {
  if (input.status === 'failed') {
    const filters: SQL[] = [sql`e.status = 'failed'`];
    if (input.emailStatus) filters.push(sql`e.email_status = ${input.emailStatus}`);
    return sql`
      WITH clock AS (SELECT now() AS as_of),
      filtered AS MATERIALIZED (
        SELECT e.id, e.created_at
        FROM user_data_exports e
        WHERE ${sql.join(filters, sql` AND `)}
      ),
      meta AS (SELECT count(*)::bigint AS total FROM filtered),
      ${pagedExportIdsCte(input, sql`id, created_at`)},
      page_rows AS (
        SELECT ${baseSelectColumns},
          EXISTS (
            SELECT 1 FROM user_data_export_parts persisted_parts
            WHERE persisted_parts.export_id = e.id
          ) AS has_persisted_parts
        FROM paged_ids p
        INNER JOIN user_data_exports e ON e.id = p.id
        INNER JOIN kilocode_users u ON u.id = e.kilo_user_id
        LEFT JOIN organizations org ON org.id = e.organization_id
        ${outboxJoinSql}
      )
      SELECT clock.as_of, meta.total::text AS total, page_rows.*
      FROM clock
      CROSS JOIN meta
      LEFT JOIN page_rows ON true
      ORDER BY page_rows.created_at DESC, page_rows.id DESC
    `;
  }

  const asOf = sql`clock.as_of`;
  const queryHealth = buildExportHealthSql(asOf, {
    hasPersistedPartsSql: sql`lp.export_id IS NOT NULL`,
  });
  const includeActive = !input.status || isActiveUserDataExportStatus(input.status);
  const includeInactive = !input.status || !isActiveUserDataExportStatus(input.status);
  const statusFilter = input.status ? sql` AND e.status = ${input.status}` : sql``;
  const emailFilter = input.emailStatus ? sql` AND e.email_status = ${input.emailStatus}` : sql``;
  const branches: SQL[] = [];
  if (includeActive) {
    branches.push(sql`
      SELECT e.id, e.created_at, (lp.export_id IS NOT NULL) AS has_persisted_parts
      FROM user_data_exports e
      CROSS JOIN clock
      ${outboxJoinSql}
      LEFT JOIN legacy_part_exports lp ON lp.export_id = e.id
      WHERE ${activeSubjectScopeSql}${statusFilter}${emailFilter}
        AND ${activeNeedsAttentionSql(queryHealth)}
    `);
  }
  if (includeInactive) {
    branches.push(sql`
      SELECT e.id, e.created_at, (lp.export_id IS NOT NULL) AS has_persisted_parts
      FROM user_data_exports e
      CROSS JOIN clock
      LEFT JOIN legacy_part_exports lp ON lp.export_id = e.id
      WHERE e.status NOT IN (${activeStatusesSql})${statusFilter}${emailFilter}
        AND ${inactiveNeedsAttentionSql(queryHealth)}
    `);
  }

  return sql`
    WITH RECURSIVE clock AS (SELECT now() AS as_of),
    ${legacyPartExportsCte},
    filtered AS MATERIALIZED (${sql.join(branches, sql` UNION ALL `)}),
    meta AS (SELECT count(*)::bigint AS total FROM filtered),
    ${pagedExportIdsCte(input, sql`id, created_at, has_persisted_parts`)},
    page_rows AS (
      SELECT ${baseSelectColumns}, p.has_persisted_parts
      FROM paged_ids p
      INNER JOIN user_data_exports e ON e.id = p.id
      INNER JOIN kilocode_users u ON u.id = e.kilo_user_id
      LEFT JOIN organizations org ON org.id = e.organization_id
      ${outboxJoinSql}
    )
    SELECT clock.as_of, meta.total::text AS total, page_rows.*
    FROM clock
    CROSS JOIN meta
    LEFT JOIN page_rows ON true
    ORDER BY page_rows.created_at DESC, page_rows.id DESC
  `;
}

export function listConditions(input: z.infer<typeof ListInputSchema>) {
  const conditions: SQL[] = [];
  if (input.health === 'needs_attention') {
    conditions.push(
      input.status && !isActiveUserDataExportStatus(input.status)
        ? inactiveNeedsAttentionSql(healthSql)
        : healthSql.needsAttention
    );
  }
  if (input.health === 'active') conditions.push(sql`e.status IN (${activeStatusesSql})`);
  if (input.health === 'terminal') conditions.push(sql`e.status IN ('ready', 'failed', 'expired')`);
  if (input.status) conditions.push(sql`e.status = ${input.status}`);
  if (input.emailStatus) conditions.push(sql`e.email_status = ${input.emailStatus}`);
  if (input.search) {
    const search = input.search;
    if (canonicalUuidPattern.test(search)) {
      conditions.push(sql`(e.id = ${search}::uuid OR e.kilo_user_id = ${search})`);
    } else if (search.includes('@')) {
      conditions.push(
        sql`e.kilo_user_id = ANY(ARRAY(SELECT id FROM kilocode_users WHERE lower(google_user_email) = lower(${search})) || ARRAY[${search}]::text[])`
      );
    } else {
      conditions.push(sql`e.kilo_user_id = ${search}`);
    }
  }
  return conditions.length === 0 ? sql`` : sql`WHERE ${sql.join(conditions, sql` AND `)}`;
}

// Keep these fragments clause-free; callers append their own SELECT and WHERE/ORDER/LIMIT clauses.
const baseSelectColumns = sql`
  e.id, e.kilo_user_id, u.google_user_email AS user_email,
  u.google_user_name AS user_name, e.subject_type, e.organization_id,
  org.name AS organization_name, e.status, e.schema_version, e.snapshot_at,
  e.current_source, e.source_cursor IS NOT NULL AS has_source_cursor,
  e.multipart_upload_id IS NOT NULL AS has_multipart_upload,
  e.lease_token IS NOT NULL AS has_worker_lease,
  e.next_part_number, e.dispatch_generation, e.attempt_count,
  e.row_count::text AS row_count, e.size_bytes::text AS size_bytes,
  e.lease_expires_at, e.failure_code, e.last_error_redacted,
  e.requested_at, e.started_at, e.completed_at, e.expires_at, e.created_at, e.updated_at,
  e.email_status, e.email_attempt_count, e.email_lease_expires_at, e.email_sent_at,
  e.r2_object_key IS NOT NULL AS has_r2_object,
  o.id AS current_outbox_id, o.available_at AS current_outbox_available_at,
  o.attempt_count AS current_outbox_attempt_count, o.sent_at AS current_outbox_sent_at
`;

const baseFrom = sql`
  FROM user_data_exports e
  INNER JOIN kilocode_users u ON u.id = e.kilo_user_id
  LEFT JOIN organizations org ON org.id = e.organization_id
  LEFT JOIN user_data_export_outbox o
    ON o.export_id = e.id
    AND o.generation = e.dispatch_generation
    AND o.operation = ${sql.raw(`'${EXPORT_MESSAGE_OPERATION}'`)}
`;

export const adminUserDataExportsRouter = createTRPCRouter({
  summary: adminProcedure.query(async () => {
    const result = await readDb.execute<{
      as_of: string;
      active: number | string;
      ready: number | string;
      expired: number | string;
      needs_attention: number | string;
      stale_leases: number | string;
      pending_dispatches: number | string;
      failed: number | string;
      cleanup_due: number | string;
      email_unhealthy: number | string;
      oldest_pending_at: string | null;
    }>(buildExportSummarySql());
    const row = result.rows[0];
    const deletionResult = await readDb.execute<{ due: number | string }>(sql`
      SELECT count(*)::text AS due
      FROM user_data_export_object_deletions
      WHERE available_at <= now()
    `);
    return {
      asOf: row ? iso(row.as_of) : new Date().toISOString(),
      active: number(row?.active ?? 0) ?? 0,
      ready: number(row?.ready ?? 0) ?? 0,
      expired: number(row?.expired ?? 0) ?? 0,
      needsAttention: number(row?.needs_attention ?? 0) ?? 0,
      staleLeases: number(row?.stale_leases ?? 0) ?? 0,
      pendingDispatches: number(row?.pending_dispatches ?? 0) ?? 0,
      failed: number(row?.failed ?? 0) ?? 0,
      cleanupDue:
        (number(row?.cleanup_due ?? 0) ?? 0) + (number(deletionResult.rows[0]?.due ?? 0) ?? 0),
      emailUnhealthy: number(row?.email_unhealthy ?? 0) ?? 0,
      oldestPendingAt: row ? nullableIso(row.oldest_pending_at) : null,
    };
  }),

  list: adminProcedure.input(ListInputSchema).query(async ({ input }) => {
    const where = listConditions(input);
    const needsAttention = input.health === 'needs_attention';
    let asOf: string;
    let total: number;
    if (needsAttention && !input.search) {
      const result = await readDb.execute<NeedsAttentionListRow>(buildNeedsAttentionListSql(input));
      const firstRow = result.rows[0];
      asOf = iso(firstRow?.as_of ?? new Date().toISOString());
      total = number(firstRow?.total ?? 0) ?? 0;
      const totalPages = Math.ceil(total / input.limit);
      const page = totalPages === 0 || input.page > totalPages ? 1 : input.page;
      const rows = result.rows.filter(
        (row): row is NeedsAttentionListRow & { id: string } => row.id !== null
      );
      return {
        asOf,
        rows: rows.map(row => serialize(row, asOf)),
        pagination: {
          page,
          limit: input.limit,
          total,
          totalPages,
        },
      };
    } else {
      const countJoins =
        needsAttention && (!input.status || isActiveUserDataExportStatus(input.status))
          ? sql`
              LEFT JOIN user_data_export_outbox o
                ON o.export_id = e.id
                AND o.generation = e.dispatch_generation
                AND o.operation = ${sql.raw(`'${EXPORT_MESSAGE_OPERATION}'`)}
            `
          : sql``;
      const [asOfResult, totalResult] = await Promise.all([
        readDb.execute<{ as_of: string }>(sql`SELECT now() AS as_of`),
        readDb.execute<{ total: number | string }>(sql`
          SELECT count(*)::text AS total
          FROM user_data_exports e
          ${countJoins}
          ${where}
        `),
      ]);
      asOf = iso(asOfResult.rows[0]?.as_of ?? new Date().toISOString());
      total = number(totalResult.rows[0]?.total ?? 0) ?? 0;
    }
    const totalPages = Math.ceil(total / input.limit);
    const page = totalPages === 0 || input.page > totalPages ? 1 : input.page;
    const offset = (page - 1) * input.limit;
    const rowsResult = await readDb.execute<ExportRow>(sql`
      SELECT narrowed.*,
        EXISTS (
          SELECT 1 FROM user_data_export_parts persisted_parts
          WHERE persisted_parts.export_id = narrowed.id
        ) AS has_persisted_parts
      FROM (
        SELECT ${baseSelectColumns}
        ${baseFrom}
        ${where}
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT ${input.limit} OFFSET ${offset}
      ) narrowed
      ORDER BY narrowed.created_at DESC, narrowed.id DESC
    `);
    return {
      asOf,
      rows: rowsResult.rows.map(row => serialize(row, asOf)),
      pagination: {
        page,
        limit: input.limit,
        total,
        totalPages,
      },
    };
  }),

  detail: adminProcedure.input(DetailInputSchema).query(async ({ input }) => {
    const [detailResult, outboxResult] = await Promise.all([
      readDb.execute<DetailRow>(sql`
        WITH part_stats AS (
          SELECT export_id, count(*)::text AS part_count,
            COALESCE(sum(size_bytes), 0)::text AS checkpoint_size_bytes,
            min(part_number) AS first_part_number, max(part_number) AS last_part_number
          FROM user_data_export_parts WHERE export_id = ${input.exportId}
          GROUP BY export_id
        ), outbox_stats AS (
          SELECT export_id, count(*)::text AS outbox_generations,
            count(*) FILTER (WHERE sent_at IS NULL)::text AS pending_generations
          FROM user_data_export_outbox WHERE export_id = ${input.exportId}
          GROUP BY export_id
        )
        SELECT base.*,
          now() AS as_of,
          COALESCE(ps.part_count, '0')::bigint > 0 AS has_persisted_parts,
          EXISTS (
            SELECT 1 FROM user_data_exports other
            WHERE other.id <> base.id
              AND other.subject_type = base.subject_type
              AND (
                (base.subject_type = 'user' AND other.kilo_user_id = base.kilo_user_id)
                OR (
                  base.subject_type = 'organization'
                  AND other.organization_id = base.organization_id
                )
              )
              AND (
                other.status IN (${activeStatusesSql})
                OR (other.status = 'ready' AND other.expires_at > now())
              )
          ) AS has_other_usable_export,
          COALESCE(ps.part_count, '0') AS part_count,
          COALESCE(ps.checkpoint_size_bytes, '0') AS checkpoint_size_bytes,
          ps.first_part_number, ps.last_part_number,
          COALESCE(os.outbox_generations, '0') AS outbox_generations,
          COALESCE(os.pending_generations, '0') AS pending_generations
        FROM (
          SELECT ${baseSelectColumns}
          ${baseFrom}
          WHERE e.id = ${input.exportId}
        ) base
        LEFT JOIN part_stats ps ON ps.export_id = base.id
        LEFT JOIN outbox_stats os ON os.export_id = base.id
        LIMIT 1
      `),
      readDb.execute<OutboxRow>(sql`
        SELECT id, generation, operation, available_at, attempt_count, sent_at, created_at, updated_at
        FROM user_data_export_outbox
        WHERE export_id = ${input.exportId}
        ORDER BY generation DESC
        LIMIT 50
      `),
    ]);
    const row = detailResult.rows[0];
    if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Data export not found' });
    const asOf = iso(row.as_of);
    const serialized = serialize(row, asOf);
    const partCount = number(row.part_count) ?? 0;
    const integrityWarnings: string[] = [];
    if (row.status === 'finalizing' && !row.has_multipart_upload)
      integrityWarnings.push('finalizing_without_multipart');
    if (row.has_worker_lease && !row.lease_expires_at)
      integrityWarnings.push('worker_lease_shape_invalid');
    if (
      hasLegacyGeneratorState({
        currentSource: row.current_source,
        hasSourceCursor: row.has_source_cursor,
        nextPartNumber: row.next_part_number,
        hasPersistedParts: row.has_persisted_parts,
      })
    )
      integrityWarnings.push('retired_generator_state');
    if (serialized.health.dispatch === 'missing') integrityWarnings.push('current_outbox_missing');

    const active = isActiveUserDataExportStatus(row.status);
    const liveLease =
      row.lease_expires_at !== null &&
      new Date(row.lease_expires_at).getTime() > new Date(asOf).getTime();
    const actions = {
      redispatch: {
        eligible: active && !liveLease && !row.has_r2_object,
        disabledReason: !active
          ? 'Only active exports can be redispatched.'
          : liveLease
            ? `A worker lease is active until ${iso(row.lease_expires_at ?? asOf)}.`
            : row.has_r2_object
              ? 'This export already records a completed artifact. Cancel and retry it instead.'
              : null,
      },
      cancelAndPurge: { eligible: true, disabledReason: null },
      cancelAndRetry: {
        eligible: !row.has_other_usable_export,
        disabledReason: row.has_other_usable_export
          ? `This ${row.subject_type === 'organization' ? 'organization' : 'user'} already has another active or downloadable export.`
          : null,
      },
    };

    return {
      ...serialized,
      snapshotAt: iso(row.snapshot_at),
      hasSourceCursor: row.has_source_cursor,
      hasMultipartUpload: row.has_multipart_upload,
      hasR2Object: row.has_r2_object,
      emailLeaseExpiresAt: nullableIso(row.email_lease_expires_at),
      emailSentAt: nullableIso(row.email_sent_at),
      parts: {
        count: partCount,
        checkpointSizeBytes: number(row.checkpoint_size_bytes) ?? 0,
        firstPartNumber: row.first_part_number,
        lastPartNumber: row.last_part_number,
      },
      outbox: {
        generations: number(row.outbox_generations) ?? 0,
        pendingGenerations: number(row.pending_generations) ?? 0,
        items: outboxResult.rows.map(item => ({
          id: item.id,
          generation: item.generation,
          operation: item.operation,
          attemptCount: item.attempt_count,
          availableAt: iso(item.available_at),
          sentAt: nullableIso(item.sent_at),
          createdAt: iso(item.created_at),
          updatedAt: iso(item.updated_at),
          isCurrentGeneration: item.generation === row.dispatch_generation,
        })),
      },
      integrityWarnings,
      actions,
    };
  }),

  redispatch: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'user_data_export.redispatch',
        target: inputFieldTarget('other', 'exportId'),
      },
    })
    .input(RecoveryInputSchema)
    .mutation(async ({ ctx, input }) => {
      const result = await db.transaction(async tx => {
        const target = await lockRecoveryTarget(tx, input);
        if (!isActiveUserDataExportStatus(target.status)) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Only active exports can be redispatched',
          });
        }
        if (target.lease_expires_at && new Date(target.lease_expires_at).getTime() > Date.now()) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'A worker is still processing this export',
          });
        }
        if (target.r2_object_key !== null) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Exports with completed artifacts must be canceled and retried',
          });
        }
        const nextGeneration = target.dispatch_generation + 1;
        await tx.execute(sql`
        DELETE FROM user_data_export_outbox
        WHERE export_id = ${target.id} AND sent_at IS NULL
      `);
        const updated = await tx.execute<{ id: string }>(sql`
        UPDATE user_data_exports
        SET status = 'queued', dispatch_generation = ${nextGeneration},
          current_source = NULL, source_cursor = NULL, next_part_number = 1,
          lease_token = NULL, lease_expires_at = NULL, attempt_count = 0,
          row_count = 0, size_bytes = NULL, r2_object_key = NULL, r2_etag = NULL,
          failure_code = NULL, last_error_redacted = NULL,
          started_at = NULL, completed_at = NULL, expires_at = NULL,
          email_status = 'pending', email_attempt_count = 0,
          email_lease_token = NULL, email_lease_expires_at = NULL, email_sent_at = NULL,
          updated_at = now()
        WHERE id = ${target.id} AND dispatch_generation = ${target.dispatch_generation}
        RETURNING id
      `);
        if (!updated.rows[0]) conflict('This export changed while it was being redispatched');
        await tx.execute(sql`DELETE FROM user_data_export_parts WHERE export_id = ${target.id}`);
        await tx.execute(sql`
        INSERT INTO user_data_export_outbox (export_id, generation, operation, available_at)
        VALUES (${target.id}, ${nextGeneration}, ${sql.raw(`'${EXPORT_MESSAGE_OPERATION}'`)}, now())
      `);
        return { exportId: target.id, kiloUserId: target.kilo_user_id, generation: nextGeneration };
      });
      recordDataExportRecovery({
        action: 'redispatch',
        actorAdminId: ctx.user.id,
        exportOwnerId: result.kiloUserId,
        exportId: result.exportId,
        expectedGeneration: input.expectedGeneration,
        resultingGeneration: result.generation,
        replacementExportId: null,
        cleanupQueued: false,
      });
      setAdminAuditTarget(userActionTarget(result.kiloUserId));
      addAdminAuditMetadata({ exportId: result.exportId, generation: result.generation });
      return {
        exportId: result.exportId,
        generation: result.generation,
        ...(await dispatchAfterCommit(result)),
      };
    }),

  cancelAndPurge: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'user_data_export.cancel_and_purge',
        target: inputFieldTarget('other', 'exportId'),
      },
    })
    .input(RecoveryInputSchema)
    .mutation(async ({ ctx, input }) => {
      const result = await db.transaction(async tx => {
        const target = await lockRecoveryTarget(tx, input);
        const cleanupQueued = await scheduleCleanup(tx, target, 'admin_cancel');
        const deleted = await tx.execute<{ id: string }>(sql`
        DELETE FROM user_data_exports
        WHERE id = ${target.id} AND dispatch_generation = ${target.dispatch_generation}
        RETURNING id
      `);
        if (!deleted.rows[0]) conflict('This export changed while it was being canceled');
        return { exportId: target.id, kiloUserId: target.kilo_user_id, cleanupQueued };
      });
      recordDataExportRecovery({
        action: 'cancel_and_purge',
        actorAdminId: ctx.user.id,
        exportOwnerId: result.kiloUserId,
        exportId: result.exportId,
        expectedGeneration: input.expectedGeneration,
        resultingGeneration: null,
        replacementExportId: null,
        cleanupQueued: result.cleanupQueued,
      });
      setAdminAuditTarget(userActionTarget(result.kiloUserId));
      addAdminAuditMetadata({ exportId: result.exportId, cleanupQueued: result.cleanupQueued });
      return {
        exportId: result.exportId,
        cleanup: result.cleanupQueued ? ('queued' as const) : ('not_needed' as const),
      };
    }),

  cancelAndRetry: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'user_data_export.cancel_and_retry',
        target: inputFieldTarget('other', 'exportId'),
      },
    })
    .input(RecoveryInputSchema)
    .mutation(async ({ ctx, input }) => {
      const result = await db.transaction(async tx => {
        const target = await lockRecoveryTarget(tx, input);
        const blocker = await tx.execute<{ id: string }>(sql`
        SELECT id FROM user_data_exports
        WHERE id <> ${target.id}
          AND subject_type = ${target.subject_type}
          AND (
            (subject_type = 'user' AND kilo_user_id = ${target.kilo_user_id})
            OR (
              subject_type = 'organization'
              AND organization_id = ${target.organization_id}::uuid
            )
          )
          AND (
            status IN (${activeStatusesSql})
            OR (status = 'ready' AND expires_at > now())
          )
        LIMIT 1
      `);
        if (blocker.rows[0]) {
          conflict(
            `This ${target.subject_type === 'organization' ? 'organization' : 'user'} already has another active or downloadable export`
          );
        }
        const cleanupQueued = await scheduleCleanup(tx, target, 'admin_replace');
        const deleted = await tx.execute<{ id: string }>(sql`
        DELETE FROM user_data_exports
        WHERE id = ${target.id} AND dispatch_generation = ${target.dispatch_generation}
        RETURNING id
      `);
        if (!deleted.rows[0]) conflict('This export changed while it was being replaced');
        const replacement = await tx.execute<{
          id: string;
          kilo_user_id: string;
          dispatch_generation: number;
        }>(sql`
        INSERT INTO user_data_exports (
          kilo_user_id, subject_type, organization_id, schema_version, snapshot_at, requested_at
        )
        VALUES (
          ${target.kilo_user_id},
          -- Carried, not defaulted. Without these an organization export retried here came
          -- back as a personal export for whoever originally requested it, because the
          -- column defaults are 'user' and NULL.
          ${target.subject_type},
          ${target.organization_id}::uuid,
          -- The current format, not the original's: a retry regenerates the file with
          -- today's code, so copying the old value would describe a file that never existed.
          ${EXPORT_FILE_SCHEMA_VERSION},
          ${target.snapshot_at}::timestamptz, ${target.requested_at}::timestamptz
        )
        RETURNING id, kilo_user_id, dispatch_generation
      `);
        const row = replacement.rows[0];
        if (!row) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Retry failed' });
        await tx.execute(sql`
        INSERT INTO user_data_export_outbox (export_id, generation, operation, available_at)
        VALUES (${row.id}, ${row.dispatch_generation}, ${sql.raw(`'${EXPORT_MESSAGE_OPERATION}'`)}, now())
      `);
        return {
          exportId: row.id,
          replacementExportId: row.id,
          kiloUserId: row.kilo_user_id,
          generation: row.dispatch_generation,
          cleanupQueued,
        };
      });
      recordDataExportRecovery({
        action: 'cancel_and_retry',
        actorAdminId: ctx.user.id,
        exportOwnerId: result.kiloUserId,
        exportId: input.exportId,
        expectedGeneration: input.expectedGeneration,
        resultingGeneration: result.generation,
        replacementExportId: result.replacementExportId,
        cleanupQueued: result.cleanupQueued,
      });
      setAdminAuditTarget(userActionTarget(result.kiloUserId));
      addAdminAuditMetadata({
        exportId: input.exportId,
        replacementExportId: result.replacementExportId,
        cleanupQueued: result.cleanupQueued,
      });
      return {
        exportId: result.exportId,
        replacementExportId: result.replacementExportId,
        generation: result.generation,
        cleanup: result.cleanupQueued ? ('queued' as const) : ('not_needed' as const),
        ...(await dispatchAfterCommit(result)),
      };
    }),
});
