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

const SecurityAuditLogCursorSchema = z.union([
  z.string().datetime(),
  z
    .string()
    .regex(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z\|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    ),
]);

export const ListSecurityAuditLogsBaseInputSchema = z.object({
  before: SecurityAuditLogCursorSchema.optional(),
  after: SecurityAuditLogCursorSchema.optional(),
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

const securityAuditLogCursorSelectColumns = {
  ...securityAuditLogSelectColumns,
  cursor_timestamp: sql<string>`to_char(${security_audit_log.created_at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
};

type SecurityAuditLogListRow = Pick<
  typeof security_audit_log.$inferSelect,
  keyof typeof securityAuditLogSelectColumns
>;

type SecurityAuditLogCursorRow = SecurityAuditLogListRow & { cursor_timestamp: string };

type SecurityAuditLogCursor = { timestamp: string; id?: string };

function parseSecurityAuditLogCursor(cursor: string): SecurityAuditLogCursor {
  const separator = cursor.lastIndexOf('|');
  if (separator === -1) return { timestamp: cursor };
  const timestamp = cursor.slice(0, separator);
  const id = cursor.slice(separator + 1);
  if (!timestamp || !id) return { timestamp: cursor };
  return { timestamp, id };
}

function encodeSecurityAuditLogCursor(row: { id: string; cursor_timestamp: string }): string {
  return `${row.cursor_timestamp}|${row.id}`;
}

function toSecurityAuditLogListRow(row: SecurityAuditLogCursorRow): SecurityAuditLogListRow {
  const { cursor_timestamp, ...log } = row;
  void cursor_timestamp;
  return log;
}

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
  if (before) {
    const cursor = parseSecurityAuditLogCursor(before);
    whereConditions.push(
      cursor.id
        ? sql`(${security_audit_log.created_at} < ${cursor.timestamp}::timestamptz OR (${security_audit_log.created_at} = ${cursor.timestamp}::timestamptz AND ${security_audit_log.id} < ${cursor.id}::uuid))`
        : lt(security_audit_log.created_at, cursor.timestamp)
    );
  }
  if (after) {
    const cursor = parseSecurityAuditLogCursor(after);
    whereConditions.push(
      cursor.id
        ? sql`(${security_audit_log.created_at} > ${cursor.timestamp}::timestamptz OR (${security_audit_log.created_at} = ${cursor.timestamp}::timestamptz AND ${security_audit_log.id} > ${cursor.id}::uuid))`
        : gt(security_audit_log.created_at, cursor.timestamp)
    );
  }

  return whereConditions;
}

type FuzzyCandidateRow = {
  id: string | null;
  candidate_count: number;
  oldest_timestamp: string | null;
  oldest_id: string | null;
  newest_timestamp: string | null;
  newest_id: string | null;
};

function cursorFromBoundary(timestamp: string | null, id: string | null): string | null {
  return timestamp && id ? `${timestamp}|${id}` : null;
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
      ORDER BY ${security_audit_log.created_at} ${orderDirection}, ${security_audit_log.id} ${orderDirection}
      LIMIT ${FUZZY_SEARCH_MAX_SCAN_ROWS + 1}
    ),
    fuzzy_scan AS (
      SELECT
        count(*)::int AS candidate_count,
        (
          SELECT to_char(candidate.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          FROM fuzzy_candidates candidate
          ORDER BY candidate.created_at ASC, candidate.id ASC
          LIMIT 1
        ) AS oldest_timestamp,
        (
          SELECT candidate.id
          FROM fuzzy_candidates candidate
          ORDER BY candidate.created_at ASC, candidate.id ASC
          LIMIT 1
        ) AS oldest_id,
        (
          SELECT to_char(candidate.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          FROM fuzzy_candidates candidate
          ORDER BY candidate.created_at DESC, candidate.id DESC
          LIMIT 1
        ) AS newest_timestamp,
        (
          SELECT candidate.id
          FROM fuzzy_candidates candidate
          ORDER BY candidate.created_at DESC, candidate.id DESC
          LIMIT 1
        ) AS newest_id
      FROM fuzzy_candidates
    )
    SELECT
      matched.id AS id,
      scan.candidate_count AS candidate_count,
      scan.oldest_timestamp AS oldest_timestamp,
      scan.oldest_id AS oldest_id,
      scan.newest_timestamp AS newest_timestamp,
      scan.newest_id AS newest_id
    FROM fuzzy_scan scan
    LEFT JOIN LATERAL (
      SELECT candidate.id, candidate.created_at
      FROM fuzzy_candidates candidate
      WHERE candidate.metadata IS NOT NULL
        AND candidate.metadata::text ILIKE ${pattern}
      ORDER BY candidate.created_at ${orderDirection}, candidate.id ${orderDirection}
      LIMIT ${PAGE_SIZE + 1}
    ) matched ON true
    ORDER BY matched.created_at ${orderDirection}, matched.id ${orderDirection}
  `);

  const rows = result.rows;
  if (rows.length === 0) {
    return {
      matchedIds: [] as string[],
      scanTruncated: false,
      oldestScannedCursor: null as string | null,
      newestScannedCursor: null as string | null,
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
    oldestScannedCursor: cursorFromBoundary(first.oldest_timestamp, first.oldest_id),
    newestScannedCursor: cursorFromBoundary(first.newest_timestamp, first.newest_id),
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

  const orderBy = after
    ? [asc(security_audit_log.created_at), asc(security_audit_log.id)]
    : [desc(security_audit_log.created_at), desc(security_audit_log.id)];

  let logs: SecurityAuditLogCursorRow[];
  let hasMore: boolean;
  let scanBoundary: string | null = null;

  if (fuzzySearch) {
    const fuzzyScan = await scanFuzzySecurityAuditLogs({ whereConditions, fuzzySearch, after });
    hasMore = fuzzyScan.matchedIds.length > PAGE_SIZE;
    const pageIds = hasMore ? fuzzyScan.matchedIds.slice(0, PAGE_SIZE) : fuzzyScan.matchedIds;
    logs =
      pageIds.length === 0
        ? []
        : await db
            .select(securityAuditLogCursorSelectColumns)
            .from(security_audit_log)
            .where(and(ownerCondition(owner), inArray(security_audit_log.id, pageIds)))
            .orderBy(...orderBy);
    if (fuzzyScan.scanTruncated && !hasMore) {
      scanBoundary = after ? fuzzyScan.newestScannedCursor : fuzzyScan.oldestScannedCursor;
    }
  } else {
    logs = await db
      .select(securityAuditLogCursorSelectColumns)
      .from(security_audit_log)
      .where(and(...whereConditions))
      .orderBy(...orderBy)
      .limit(PAGE_SIZE + 1);
    hasMore = logs.length > PAGE_SIZE;
  }

  const resultLogs = logs.length > PAGE_SIZE ? logs.slice(0, PAGE_SIZE) : logs;

  if (after) {
    resultLogs.reverse();
  }

  let oldestTimestamp =
    resultLogs.length > 0 ? encodeSecurityAuditLogCursor(resultLogs[resultLogs.length - 1]) : null;
  let newestTimestamp = resultLogs.length > 0 ? encodeSecurityAuditLogCursor(resultLogs[0]) : null;

  if (scanBoundary) {
    if (after) {
      newestTimestamp = scanBoundary;
    } else {
      oldestTimestamp = scanBoundary;
    }
  }

  const maskedLogs = maskKiloAdminActors(
    resultLogs.map(toSecurityAuditLogListRow),
    callerReadsStaffActors
  );

  const hasNext = hasMore || scanBoundary !== null;
  const hasPrevious = !!after || (!!before && (logs.length > 0 || scanBoundary !== null));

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
