import * as z from 'zod';
import { security_audit_log } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  and,
  eq,
  lt,
  gt,
  desc,
  asc,
  count,
  min,
  max,
  gte,
  lte,
  inArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { SecurityAuditLogAction } from '@/lib/security-agent/core/enums';
import { csvLiteral } from '@/lib/admin-csv';
import { escapeLikePattern } from '@/lib/sql-like';
import {
  auditActorEmailFilter,
  logSecurityAudit,
  maskKiloAdminActors,
} from '@/lib/security-agent/services/audit-log-service';

const PAGE_SIZE = 100;
const MAX_EXPORT_ROWS = 10_000;
const EXPORT_BATCH_SIZE = 500;
const MAX_FUZZY_SEARCH_SCAN_ROWS = 5_000;

const CSV_HEADER =
  'id,timestamp,action,actor_id,actor_email,actor_name,resource_type,resource_id,before_state,after_state,metadata';

export type SecurityAuditLogOwner = { userId: string } | { organizationId: string };

export const SecurityAuditLogActionSchema = z.nativeEnum(SecurityAuditLogAction);

export const ListSecurityAuditLogsBaseInputSchema = z.object({
  before: z.string().datetime().optional(),
  after: z.string().datetime().optional(),
  action: z.array(SecurityAuditLogActionSchema).optional(),
  actorEmail: z.string().email().optional(),
  resourceType: z.string().max(100).optional(),
  resourceId: z.string().max(500).optional(),
  fuzzySearch: z.string().max(200).optional(),
  startTime: z.string().datetime().optional(),
  endTime: z.string().datetime().optional(),
});

export const ExportSecurityAuditLogsBaseInputSchema = z.object({
  format: z.enum(['csv', 'json']).default('json'),
  startTime: z.string().datetime().optional(),
  endTime: z.string().datetime().optional(),
  action: z.array(SecurityAuditLogActionSchema).optional(),
});

type ListSecurityAuditLogsInput = z.infer<typeof ListSecurityAuditLogsBaseInputSchema>;
type ExportSecurityAuditLogsInput = z.infer<typeof ExportSecurityAuditLogsBaseInputSchema>;

type FuzzyCandidateScanRow = {
  scanned_count: number;
  min_created_at: string | Date | null;
  max_created_at: string | Date | null;
  matched_ids: string[] | null;
};

const securityAuditLogSelectColumns = {
  id: security_audit_log.id,
  action: security_audit_log.action,
  actor_id: security_audit_log.actor_id,
  actor_email: security_audit_log.actor_email,
  actor_name: security_audit_log.actor_name,
  resource_type: security_audit_log.resource_type,
  resource_id: security_audit_log.resource_id,
  before_state: security_audit_log.before_state,
  after_state: security_audit_log.after_state,
  metadata: security_audit_log.metadata,
  created_at: security_audit_log.created_at,
};

function ownerCondition(owner: SecurityAuditLogOwner): SQL {
  return 'userId' in owner
    ? eq(security_audit_log.owned_by_user_id, owner.userId)
    : eq(security_audit_log.owned_by_organization_id, owner.organizationId);
}

type SecurityAuditLogFilterParams = {
  owner: SecurityAuditLogOwner;
  callerReadsStaffActors: boolean;
  action?: SecurityAuditLogAction[];
  actorEmail?: string;
  resourceType?: string;
  resourceId?: string;
  startTime?: string;
  endTime?: string;
  before?: string;
  after?: string;
};

function buildSecurityAuditLogFilters({
  owner,
  callerReadsStaffActors,
  action,
  actorEmail,
  resourceType,
  resourceId,
  startTime,
  endTime,
  before,
  after,
}: SecurityAuditLogFilterParams): SQL[] {
  const whereConditions: SQL[] = [ownerCondition(owner)];

  if (action && action.length > 0) {
    if (action.length === 1) {
      whereConditions.push(eq(security_audit_log.action, action[0]));
    } else {
      whereConditions.push(inArray(security_audit_log.action, action));
    }
  }
  if (actorEmail) {
    whereConditions.push(
      auditActorEmailFilter(security_audit_log.actor_email, actorEmail, callerReadsStaffActors)
    );
  }
  if (resourceType) whereConditions.push(eq(security_audit_log.resource_type, resourceType));
  if (resourceId) whereConditions.push(eq(security_audit_log.resource_id, resourceId));
  if (startTime) whereConditions.push(gte(security_audit_log.created_at, startTime));
  if (endTime) whereConditions.push(lte(security_audit_log.created_at, endTime));
  if (before) whereConditions.push(lt(security_audit_log.created_at, before));
  if (after) whereConditions.push(gt(security_audit_log.created_at, after));

  return whereConditions;
}

function toIsoTimestamp(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return new Date(value).toISOString();
}

async function scanFuzzySearchCandidates({
  fuzzySearch,
  whereConditions,
  after,
}: {
  fuzzySearch: string;
  whereConditions: SQL[];
  after: string | undefined;
}): Promise<FuzzyCandidateScanRow> {
  const direction = after ? sql`ASC` : sql`DESC`;
  const pattern = `%${escapeLikePattern(fuzzySearch)}%`;
  const result = await db.execute<FuzzyCandidateScanRow>(sql`
    WITH candidates AS MATERIALIZED (
      SELECT
        ${security_audit_log.id} AS id,
        ${security_audit_log.created_at} AS created_at,
        ${security_audit_log.metadata} AS metadata
      FROM ${security_audit_log}
      WHERE ${and(...whereConditions)}
      ORDER BY ${security_audit_log.created_at} ${direction}
      LIMIT ${MAX_FUZZY_SEARCH_SCAN_ROWS}
    ),
    matched AS (
      SELECT candidates.id, candidates.created_at
      FROM candidates
      WHERE candidates.metadata IS NOT NULL
        AND candidates.metadata::text ILIKE ${pattern}
      ORDER BY candidates.created_at ${direction}
      LIMIT ${PAGE_SIZE + 1}
    )
    SELECT
      (SELECT COUNT(*)::int FROM candidates) AS scanned_count,
      (SELECT MIN(candidates.created_at) FROM candidates) AS min_created_at,
      (SELECT MAX(candidates.created_at) FROM candidates) AS max_created_at,
      COALESCE(
        (SELECT array_agg(matched.id ORDER BY matched.created_at ${direction}) FROM matched),
        ARRAY[]::uuid[]
      ) AS matched_ids
  `);

  return (
    result.rows[0] ?? {
      scanned_count: 0,
      min_created_at: null,
      max_created_at: null,
      matched_ids: [],
    }
  );
}

async function listFuzzySecurityAuditLogs({
  input,
  callerReadsStaffActors,
  fuzzySearch,
  whereConditions,
}: {
  input: ListSecurityAuditLogsInput;
  callerReadsStaffActors: boolean;
  fuzzySearch: string;
  whereConditions: SQL[];
}) {
  const { before, after } = input;
  const scan = await scanFuzzySearchCandidates({ fuzzySearch, whereConditions, after });
  const matchedIds = scan.matched_ids ?? [];
  const matchesTruncated = matchedIds.length > PAGE_SIZE;
  const pageIds = matchesTruncated ? matchedIds.slice(0, PAGE_SIZE) : matchedIds;

  const orderBy = after ? asc(security_audit_log.created_at) : desc(security_audit_log.created_at);
  const logs =
    pageIds.length === 0
      ? []
      : await db
          .select(securityAuditLogSelectColumns)
          .from(security_audit_log)
          .where(inArray(security_audit_log.id, pageIds))
          .orderBy(orderBy);

  if (after) {
    logs.reverse();
  }

  const maskedLogs = maskKiloAdminActors(logs, callerReadsStaffActors);
  const hitScanWindow = !matchesTruncated && scan.scanned_count === MAX_FUZZY_SEARCH_SCAN_ROWS;

  let hasNext = matchesTruncated;
  if (hitScanWindow && !after) {
    hasNext = true;
  }
  const hasPrevious = !!after || (!!before && logs.length > 0);

  let oldestTimestamp =
    maskedLogs.length > 0
      ? new Date(maskedLogs[maskedLogs.length - 1].created_at).toISOString()
      : null;
  let newestTimestamp =
    maskedLogs.length > 0 ? new Date(maskedLogs[0].created_at).toISOString() : null;

  if (hitScanWindow) {
    if (!after) {
      oldestTimestamp = toIsoTimestamp(scan.min_created_at) ?? oldestTimestamp;
    } else {
      newestTimestamp = toIsoTimestamp(scan.max_created_at) ?? newestTimestamp;
    }
  }

  return {
    logs: maskedLogs,
    hasNext,
    hasPrevious,
    oldestTimestamp,
    newestTimestamp,
  };
}

export async function listSecurityAuditLogs(
  owner: SecurityAuditLogOwner,
  input: ListSecurityAuditLogsInput,
  callerReadsStaffActors: boolean
) {
  const { fuzzySearch, ...filters } = input;
  const whereConditions = buildSecurityAuditLogFilters({
    owner,
    callerReadsStaffActors,
    ...filters,
  });

  if (fuzzySearch) {
    return listFuzzySecurityAuditLogs({
      input,
      callerReadsStaffActors,
      fuzzySearch,
      whereConditions,
    });
  }

  const { before, after } = input;
  const orderBy = after ? asc(security_audit_log.created_at) : desc(security_audit_log.created_at);

  const logs = await db
    .select(securityAuditLogSelectColumns)
    .from(security_audit_log)
    .where(and(...whereConditions))
    .orderBy(orderBy)
    .limit(PAGE_SIZE + 1);

  const hasMore = logs.length > PAGE_SIZE;
  const resultLogs = hasMore ? logs.slice(0, PAGE_SIZE) : logs;

  if (after) {
    resultLogs.reverse();
  }

  const maskedLogs = maskKiloAdminActors(resultLogs, callerReadsStaffActors);

  const hasNext = hasMore;
  const hasPrevious = !!after || (!!before && logs.length > 0);

  const oldestTimestamp =
    maskedLogs.length > 0
      ? new Date(maskedLogs[maskedLogs.length - 1].created_at).toISOString()
      : null;
  const newestTimestamp =
    maskedLogs.length > 0 ? new Date(maskedLogs[0].created_at).toISOString() : null;

  return {
    logs: maskedLogs,
    hasNext,
    hasPrevious,
    oldestTimestamp,
    newestTimestamp,
  };
}

export async function getSecurityAuditLogSummary(owner: SecurityAuditLogOwner) {
  const [summary] = await db
    .select({
      totalEvents: count(security_audit_log.id),
      earliestEvent: min(security_audit_log.created_at),
      latestEvent: max(security_audit_log.created_at),
    })
    .from(security_audit_log)
    .where(ownerCondition(owner));

  return {
    totalEvents: summary.totalEvents || 0,
    earliestEvent: summary.earliestEvent,
    latestEvent: summary.latestEvent,
  };
}

type SecurityAuditLogRow = Awaited<ReturnType<typeof listSecurityAuditLogs>>['logs'][number];

function csvCell(value: unknown): string {
  return `"${csvLiteral(String(value)).replace(/"/g, '""')}"`;
}

function formatSecurityAuditLogCsvRow(log: SecurityAuditLogRow): string {
  return (
    `${csvCell(log.id)},` +
    `${csvCell(log.created_at)},` +
    `${csvCell(log.action)},` +
    `${csvCell(log.actor_id ?? '')},` +
    `${csvCell(log.actor_email ?? '')},` +
    `${csvCell(log.actor_name ?? '')},` +
    `${csvCell(log.resource_type)},` +
    `${csvCell(log.resource_id)},` +
    `${csvCell(log.before_state ? JSON.stringify(log.before_state) : '')},` +
    `${csvCell(log.after_state ? JSON.stringify(log.after_state) : '')},` +
    `${csvCell(log.metadata ? JSON.stringify(log.metadata) : '')}`
  );
}

export function formatSecurityAuditLogsCsv(logs: SecurityAuditLogRow[]): string {
  const lines = [CSV_HEADER];
  for (const log of logs) {
    lines.push(formatSecurityAuditLogCsvRow(log));
  }
  return lines.join('\n');
}

type ExportSecurityAuditLogsParams = {
  owner: SecurityAuditLogOwner;
  input: ExportSecurityAuditLogsInput;
  callerReadsStaffActors: boolean;
  actor: {
    id: string;
    google_user_email: string | null;
    google_user_name: string | null;
  };
};

export async function exportSecurityAuditLogs({
  owner,
  input,
  callerReadsStaffActors,
  actor,
}: ExportSecurityAuditLogsParams) {
  const { format, startTime, endTime, action } = input;

  const whereConditions = buildSecurityAuditLogFilters({
    owner,
    callerReadsStaffActors,
    startTime,
    endTime,
    action,
  });

  const jsonChunks: string[] = [];
  const csvLines = [CSV_HEADER];
  let rowCount = 0;
  let last: { id: string; created_at: string } | null = null;

  while (rowCount < MAX_EXPORT_ROWS) {
    const batchLimit = Math.min(EXPORT_BATCH_SIZE, MAX_EXPORT_ROWS - rowCount);
    const batchConditions = [...whereConditions];
    if (last) {
      const cursorCondition = or(
        lt(security_audit_log.created_at, last.created_at),
        and(eq(security_audit_log.created_at, last.created_at), lt(security_audit_log.id, last.id))
      );
      if (cursorCondition) batchConditions.push(cursorCondition);
    }

    const batch = await db
      .select(securityAuditLogSelectColumns)
      .from(security_audit_log)
      .where(and(...batchConditions))
      .orderBy(desc(security_audit_log.created_at), desc(security_audit_log.id))
      .limit(batchLimit);

    if (batch.length === 0) break;

    const maskedBatch = maskKiloAdminActors(batch, callerReadsStaffActors);
    if (format === 'csv') {
      for (const log of maskedBatch) {
        csvLines.push(formatSecurityAuditLogCsvRow(log));
      }
    } else {
      jsonChunks.push(maskedBatch.map(log => JSON.stringify(log)).join(','));
    }

    rowCount += maskedBatch.length;
    const lastRow = batch[batch.length - 1];
    last = { id: lastRow.id, created_at: lastRow.created_at };

    if (batch.length < batchLimit) break;
  }

  logSecurityAudit({
    owner,
    actor_id: actor.id,
    actor_email: actor.google_user_email,
    actor_name: actor.google_user_name,
    action: SecurityAuditLogAction.AuditLogExported,
    resource_type: 'audit_log',
    resource_id: 'userId' in owner ? owner.userId : owner.organizationId,
    metadata: { format, rowCount, startTime, endTime },
  });

  if (format === 'csv') {
    return {
      format: 'csv' as const,
      data: csvLines.join('\n'),
      rowCount,
    };
  }

  return {
    format: 'json' as const,
    data: `[${jsonChunks.join(',')}]`,
    rowCount,
  };
}

export function getSecurityAuditLogActionTypes() {
  return Object.values(SecurityAuditLogAction);
}
