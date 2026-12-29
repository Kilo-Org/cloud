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
const FUZZY_SEARCH_MAX_SCAN_ROWS = 5_000;
const EXPORT_CHUNK_SIZE = 500;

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

type SecurityAuditLogListRow = Pick<
  typeof security_audit_log.$inferSelect,
  keyof typeof securityAuditLogSelectColumns
>;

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

type FuzzyCandidateRow = {
  id: string | null;
  candidate_count: number;
  oldest_created_at: string | Date | null;
  newest_created_at: string | Date | null;
};

function timestampToIso(value: string | Date | null): string | null {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function scanFuzzySecurityAuditLogs({
  whereConditions,
  fuzzySearch,
  after,
}: {
  whereConditions: SQL[];
  fuzzySearch: string;
  after?: string;
}) {
  const orderDirection = after ? sql`ASC` : sql`DESC`;
  const pattern = `%${escapeLikePattern(fuzzySearch)}%`;
  const result = await db.execute<FuzzyCandidateRow>(sql`
    WITH fuzzy_candidates AS MATERIALIZED (
      SELECT
        ${security_audit_log.id} AS id,
        ${security_audit_log.created_at} AS created_at,
        ${security_audit_log.metadata} AS metadata
      FROM ${security_audit_log}
      WHERE ${sql.join(whereConditions, sql` AND `)}
      ORDER BY ${security_audit_log.created_at} ${orderDirection}
      LIMIT ${FUZZY_SEARCH_MAX_SCAN_ROWS + 1}
    ),
    fuzzy_scan AS (
      SELECT
        count(*)::int AS candidate_count,
        min(created_at) AS oldest_created_at,
        max(created_at) AS newest_created_at
      FROM fuzzy_candidates
    )
    SELECT
      matched.id AS id,
      scan.candidate_count AS candidate_count,
      scan.oldest_created_at AS oldest_created_at,
      scan.newest_created_at AS newest_created_at
    FROM fuzzy_scan scan
    LEFT JOIN LATERAL (
      SELECT candidate.id, candidate.created_at
      FROM fuzzy_candidates candidate
      WHERE candidate.metadata IS NOT NULL
        AND candidate.metadata::text ILIKE ${pattern}
      ORDER BY candidate.created_at ${orderDirection}
      LIMIT ${PAGE_SIZE + 1}
    ) matched ON true
    ORDER BY matched.created_at ${orderDirection}
  `);

  const rows = result.rows;
  if (rows.length === 0) {
    return {
      matchedIds: [] as string[],
      scanTruncated: false,
      oldestScannedTimestamp: null as string | null,
      newestScannedTimestamp: null as string | null,
    };
  }

  const first = rows[0];
  const matchedIds: string[] = [];
  for (const row of rows) {
    if (row.id !== null) matchedIds.push(row.id);
  }
  return {
    matchedIds,
    scanTruncated: Number(first.candidate_count) > FUZZY_SEARCH_MAX_SCAN_ROWS,
    oldestScannedTimestamp: timestampToIso(first.oldest_created_at),
    newestScannedTimestamp: timestampToIso(first.newest_created_at),
  };
}

export async function listSecurityAuditLogs(
  owner: SecurityAuditLogOwner,
  input: ListSecurityAuditLogsInput,
  callerReadsStaffActors: boolean
) {
  const { before, after, fuzzySearch, ...filterInput } = input;
  const whereConditions = buildSecurityAuditLogFilters({
    owner,
    callerReadsStaffActors,
    ...filterInput,
    before,
    after,
  });

  const orderBy = after ? asc(security_audit_log.created_at) : desc(security_audit_log.created_at);

  let logs: SecurityAuditLogListRow[];
  let hasMore: boolean;
  let scanBoundary: { oldest: string | null; newest: string | null } | null = null;

  if (fuzzySearch) {
    const fuzzyScan = await scanFuzzySecurityAuditLogs({ whereConditions, fuzzySearch, after });
    hasMore = fuzzyScan.matchedIds.length > PAGE_SIZE;
    const pageIds = hasMore ? fuzzyScan.matchedIds.slice(0, PAGE_SIZE) : fuzzyScan.matchedIds;
    logs =
      pageIds.length === 0
        ? []
        : await db
            .select(securityAuditLogSelectColumns)
            .from(security_audit_log)
            .where(and(ownerCondition(owner), inArray(security_audit_log.id, pageIds)))
            .orderBy(orderBy);
    if (fuzzyScan.scanTruncated && !hasMore) {
      scanBoundary = {
        oldest: fuzzyScan.oldestScannedTimestamp,
        newest: fuzzyScan.newestScannedTimestamp,
      };
    }
  } else {
    logs = await db
      .select(securityAuditLogSelectColumns)
      .from(security_audit_log)
      .where(and(...whereConditions))
      .orderBy(orderBy)
      .limit(PAGE_SIZE + 1);
    hasMore = logs.length > PAGE_SIZE;
  }

  const resultLogs = logs.length > PAGE_SIZE ? logs.slice(0, PAGE_SIZE) : logs;

  if (after) {
    resultLogs.reverse();
  }

  const maskedLogs = maskKiloAdminActors(resultLogs, callerReadsStaffActors);

  const hasNext = hasMore || scanBoundary !== null;
  const hasPrevious = !!after || (!!before && logs.length > 0);

  let oldestTimestamp =
    maskedLogs.length > 0
      ? new Date(maskedLogs[maskedLogs.length - 1].created_at).toISOString()
      : null;
  let newestTimestamp =
    maskedLogs.length > 0 ? new Date(maskedLogs[0].created_at).toISOString() : null;

  if (scanBoundary) {
    if (after) {
      newestTimestamp = scanBoundary.newest;
    } else {
      oldestTimestamp = scanBoundary.oldest;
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

function formatSecurityAuditLogsCsvCell(value: string): string {
  const literal = csvLiteral(value);
  return literal.includes('"') ? `"${literal.replace(/"/g, '""')}"` : `"${literal}"`;
}

function formatSecurityAuditLogsCsvRow(log: SecurityAuditLogListRow): string {
  return (
    formatSecurityAuditLogsCsvCell(log.id) +
    ',' +
    formatSecurityAuditLogsCsvCell(log.created_at) +
    ',' +
    formatSecurityAuditLogsCsvCell(log.action) +
    ',' +
    formatSecurityAuditLogsCsvCell(log.actor_id ?? '') +
    ',' +
    formatSecurityAuditLogsCsvCell(log.actor_email ?? '') +
    ',' +
    formatSecurityAuditLogsCsvCell(log.actor_name ?? '') +
    ',' +
    formatSecurityAuditLogsCsvCell(log.resource_type) +
    ',' +
    formatSecurityAuditLogsCsvCell(log.resource_id) +
    ',' +
    formatSecurityAuditLogsCsvCell(log.before_state ? JSON.stringify(log.before_state) : '') +
    ',' +
    formatSecurityAuditLogsCsvCell(log.after_state ? JSON.stringify(log.after_state) : '') +
    ',' +
    formatSecurityAuditLogsCsvCell(log.metadata ? JSON.stringify(log.metadata) : '')
  );
}

export function formatSecurityAuditLogsCsv(
  logs: Awaited<ReturnType<typeof listSecurityAuditLogs>>['logs']
): string {
  let csv = CSV_HEADER;
  for (const log of logs) {
    csv += `\n${formatSecurityAuditLogsCsvRow(log)}`;
  }
  return csv;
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

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

export async function exportSecurityAuditLogs({
  owner,
  input,
  callerReadsStaffActors,
  actor,
}: ExportSecurityAuditLogsParams): Promise<
  | { format: 'csv'; data: string; rowCount: number }
  | { format: 'json'; data: string; rowCount: number }
> {
  const { format, startTime, endTime, action } = input;

  const whereConditions = buildSecurityAuditLogFilters({
    owner,
    callerReadsStaffActors,
    startTime,
    endTime,
    action,
  });

  let cursor: { created_at: string; id: string } | null = null;
  let totalRows = 0;
  let data = format === 'csv' ? CSV_HEADER : '[';
  let firstJsonChunk = true;

  while (totalRows < MAX_EXPORT_ROWS) {
    const chunkLimit = Math.min(EXPORT_CHUNK_SIZE, MAX_EXPORT_ROWS - totalRows);
    const chunkWhere: SQL | undefined = cursor
      ? and(
          ...whereConditions,
          sql`(${security_audit_log.created_at}, ${security_audit_log.id}) < (${cursor.created_at}::timestamptz, ${cursor.id}::uuid)`
        )
      : and(...whereConditions);
    const chunk: SecurityAuditLogListRow[] = await db
      .select(securityAuditLogSelectColumns)
      .from(security_audit_log)
      .where(chunkWhere)
      .orderBy(desc(security_audit_log.created_at), desc(security_audit_log.id))
      .limit(chunkLimit);

    if (chunk.length === 0) break;

    const maskedChunk = maskKiloAdminActors(chunk, callerReadsStaffActors);

    if (format === 'csv') {
      for (const log of maskedChunk) {
        data += `\n${formatSecurityAuditLogsCsvRow(log)}`;
      }
    } else {
      const serialized = JSON.stringify(maskedChunk).slice(1, -1);
      if (serialized.length > 0) {
        data += `${firstJsonChunk ? '' : ','}${serialized}`;
        firstJsonChunk = false;
      }
    }

    totalRows += chunk.length;
    const last: SecurityAuditLogListRow = chunk[chunk.length - 1];
    cursor = { created_at: last.created_at, id: last.id };

    if (totalRows >= MAX_EXPORT_ROWS || chunk.length < chunkLimit) break;

    await yieldToEventLoop();
  }

  if (format === 'json') {
    data += ']';
  }

  logSecurityAudit({
    owner,
    actor_id: actor.id,
    actor_email: actor.google_user_email,
    actor_name: actor.google_user_name,
    action: SecurityAuditLogAction.AuditLogExported,
    resource_type: 'audit_log',
    resource_id: 'userId' in owner ? owner.userId : owner.organizationId,
    metadata: { format, rowCount: totalRows, startTime, endTime },
  });

  if (format === 'csv') {
    return {
      format: 'csv' as const,
      data,
      rowCount: totalRows,
    };
  }

  return {
    format: 'json' as const,
    data,
    rowCount: totalRows,
  };
}

export function getSecurityAuditLogActionTypes() {
  return Object.values(SecurityAuditLogAction);
}
