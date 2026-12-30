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
const EXPORT_BATCH_SIZE = 500;
const MAX_FUZZY_SEARCH_SCAN_ROWS = 5_000;

// Keep cursor grammar aligned with the shared timestamp-cursor conventions used
// elsewhere in the web routers: valid Gregorian UTC ISO 8601 (PostgreSQL rejects
// year 0000 on timestamptz casts), optionally followed by `|` and the row's UUID.
const NON_ZERO_YEAR_SOURCE = '(?:[1-9]\\d{3}|0[1-9]\\d{2}|00[1-9]\\d|000[1-9])';
const NON_ZERO_LEAP_YEAR_SOURCE =
  '(?:\\d\\d(?:[2468][048]|[13579][26]|0[48])|(?:[2468][048]|[13579][26]|0[48])00)';
const UTC_ISO_DATETIME_SOURCE = `(?:${NON_ZERO_LEAP_YEAR_SOURCE}-02-29|${NON_ZERO_YEAR_SOURCE}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|02-(?:0[1-9]|1\\d|2[0-8])))T(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d+)?Z`;
const UUID_SOURCE =
  '(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)';
const LEGACY_CURSOR_PATTERN = new RegExp(`^${UTC_ISO_DATETIME_SOURCE}$`);
const COMPOSITE_CURSOR_PATTERN = new RegExp(`^${UTC_ISO_DATETIME_SOURCE}\\|${UUID_SOURCE}$`);
const SecurityAuditLogCursorSchema = z.union([
  z.string().regex(LEGACY_CURSOR_PATTERN, 'Invalid pagination cursor'),
  z.string().regex(COMPOSITE_CURSOR_PATTERN, 'Invalid pagination cursor'),
]);

const CSV_HEADER =
  'id,timestamp,action,actor_id,actor_email,actor_name,resource_type,resource_id,before_state,after_state,metadata';

export type SecurityAuditLogOwner = { userId: string } | { organizationId: string };

export const SecurityAuditLogActionSchema = z.nativeEnum(SecurityAuditLogAction);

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

type FuzzyCandidateScanRow = {
  scanned_count: number;
  min_created_at: string | Date | null;
  min_id: string | null;
  max_created_at: string | Date | null;
  max_id: string | null;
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

// Timestamps are read through a text conversion so keyset cursors keep
// PostgreSQL's microsecond precision; the mapped `created_at` above stays the
// display value callers already receive.
const securityAuditLogSelectColumnsWithCursor = {
  ...securityAuditLogSelectColumns,
  cursor_created_at: sql<string>`to_char(${security_audit_log.created_at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
};

function stripCursorTimestamp<T extends { cursor_created_at: string }>(
  row: T
): Omit<T, 'cursor_created_at'> {
  const { cursor_created_at: _cursor_created_at, ...log } = row;
  return log;
}

type ParsedAuditLogCursor = { timestamp: string; id: string | null };

function parseCursor(cursor: string): ParsedAuditLogCursor {
  const separator = cursor.indexOf('|');
  if (separator === -1) return { timestamp: cursor, id: null };
  return { timestamp: cursor.slice(0, separator), id: cursor.slice(separator + 1) };
}

/**
 * Normalize a PostgreSQL timestamptz value to UTC ISO 8601 without losing
 * sub-millisecond microseconds (`Date#toISOString` truncates to milliseconds).
 * Keeps at least millisecond digits so timestamp-only cursors retain their
 * existing shape for existing callers.
 */
function toUtcIsoTimestamp(value: string | Date): string {
  if (value instanceof Date) return value.toISOString();
  const match =
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)$/.exec(
      value.trim()
    );
  if (!match) return new Date(value).toISOString();
  const [, datePart, timePart, fractionalPart, rawOffset] = match;
  let offset = rawOffset;
  if (/^[+-]\d{2}$/.test(offset)) {
    offset = `${offset}:00`;
  } else if (/^[+-]\d{4}$/.test(offset)) {
    offset = `${offset.slice(0, 3)}:${offset.slice(3)}`;
  }
  const wholeSecondUtc = new Date(`${datePart}T${timePart}${offset}`).toISOString().slice(0, 19);
  const trimmedFraction = fractionalPart ? fractionalPart.slice(0, 6).replace(/0+$/, '') : '';
  const displayFraction = trimmedFraction.padEnd(3, '0');
  return `${wholeSecondUtc}.${displayFraction}Z`;
}

function encodeCursor(
  timestamp: string | Date | null | undefined,
  id: string | null | undefined
): string | null {
  if (timestamp === null || timestamp === undefined) return null;
  const iso = toUtcIsoTimestamp(timestamp);
  return id ? `${iso}|${id}` : iso;
}

function cursorFromRow(row: {
  id: string;
  cursor_created_at?: string | null;
  created_at?: string | Date | null;
}): string | null {
  return encodeCursor(row.cursor_created_at ?? row.created_at, row.id);
}

function cursorCondition(cursor: string, direction: 'before' | 'after'): SQL {
  const parsed = parseCursor(cursor);
  if (parsed.id) {
    return direction === 'before'
      ? sql`(${security_audit_log.created_at}, ${security_audit_log.id}) < (${parsed.timestamp}::timestamptz, ${parsed.id}::uuid)`
      : sql`(${security_audit_log.created_at}, ${security_audit_log.id}) > (${parsed.timestamp}::timestamptz, ${parsed.id}::uuid)`;
  }
  return direction === 'before'
    ? lt(security_audit_log.created_at, parsed.timestamp)
    : gt(security_audit_log.created_at, parsed.timestamp);
}

function listOrderBy(after: boolean | undefined) {
  return after
    ? [asc(security_audit_log.created_at), asc(security_audit_log.id)]
    : [desc(security_audit_log.created_at), desc(security_audit_log.id)];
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
  if (before) whereConditions.push(cursorCondition(before, 'before'));
  if (after) whereConditions.push(cursorCondition(after, 'after'));

  return whereConditions;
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
      ORDER BY created_at ${direction}, id ${direction}
      LIMIT ${MAX_FUZZY_SEARCH_SCAN_ROWS + 1}
    ),
    windowed AS MATERIALIZED (
      SELECT id, created_at, metadata
      FROM candidates
      ORDER BY created_at ${direction}, id ${direction}
      LIMIT ${MAX_FUZZY_SEARCH_SCAN_ROWS}
    ),
    matched AS (
      SELECT id, created_at
      FROM windowed
      WHERE metadata IS NOT NULL
        AND metadata::text ILIKE ${pattern}
      ORDER BY created_at ${direction}, id ${direction}
      LIMIT ${PAGE_SIZE + 1}
    )
    SELECT
      (SELECT COUNT(*)::int FROM candidates) AS scanned_count,
      (
        SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        FROM windowed
        ORDER BY created_at ASC, id ASC
        LIMIT 1
      ) AS min_created_at,
      (SELECT id FROM windowed ORDER BY created_at ASC, id ASC LIMIT 1) AS min_id,
      (
        SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        FROM windowed
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      ) AS max_created_at,
      (SELECT id FROM windowed ORDER BY created_at DESC, id DESC LIMIT 1) AS max_id,
      COALESCE(
        (
          SELECT array_agg(matched.id::text ORDER BY matched.created_at ${direction}, matched.id ${direction})
          FROM matched
        ),
        ARRAY[]::text[]
      ) AS matched_ids
  `);

  return (
    result.rows[0] ?? {
      scanned_count: 0,
      min_created_at: null,
      min_id: null,
      max_created_at: null,
      max_id: null,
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

  const rows =
    pageIds.length === 0
      ? []
      : await db
          .select(securityAuditLogSelectColumnsWithCursor)
          .from(security_audit_log)
          .where(inArray(security_audit_log.id, pageIds))
          .orderBy(...listOrderBy(!!after));

  const orderedRows = after ? rows.reverse() : rows;
  const logs = orderedRows.map(stripCursorTimestamp);
  const maskedLogs = maskKiloAdminActors(logs, callerReadsStaffActors);
  const hitScanWindow = scan.scanned_count > MAX_FUZZY_SEARCH_SCAN_ROWS;

  const hasNext = matchesTruncated || hitScanWindow;
  const hasPrevious = !!after || !!before;

  const oldestRow = orderedRows[orderedRows.length - 1];
  const newestRow = orderedRows[0];
  let oldestTimestamp = oldestRow ? cursorFromRow(oldestRow) : null;
  let newestTimestamp = newestRow ? cursorFromRow(newestRow) : null;

  if (hitScanWindow && !matchesTruncated) {
    if (!after) {
      oldestTimestamp = encodeCursor(scan.min_created_at, scan.min_id) ?? oldestTimestamp;
    } else {
      newestTimestamp = encodeCursor(scan.max_created_at, scan.max_id) ?? newestTimestamp;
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
  const rows = await db
    .select(securityAuditLogSelectColumnsWithCursor)
    .from(security_audit_log)
    .where(and(...whereConditions))
    .orderBy(...listOrderBy(!!after))
    .limit(PAGE_SIZE + 1);

  const hasMore = rows.length > PAGE_SIZE;
  const pageRows = hasMore ? rows.slice(0, PAGE_SIZE) : rows;
  const orderedRows = after ? pageRows.reverse() : pageRows;
  const logs = orderedRows.map(stripCursorTimestamp);

  const maskedLogs = maskKiloAdminActors(logs, callerReadsStaffActors);

  const hasNext = hasMore;
  const hasPrevious = !!after || !!before;

  const oldestRow = orderedRows[orderedRows.length - 1];
  const newestRow = orderedRows[0];
  const oldestTimestamp = oldestRow ? cursorFromRow(oldestRow) : null;
  const newestTimestamp = newestRow ? cursorFromRow(newestRow) : null;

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
      batchConditions.push(
        sql`(${security_audit_log.created_at}, ${security_audit_log.id}) < (${last.created_at}::timestamptz, ${last.id}::uuid)`
      );
    }

    const batch = await db
      .select(securityAuditLogSelectColumnsWithCursor)
      .from(security_audit_log)
      .where(and(...batchConditions))
      .orderBy(desc(security_audit_log.created_at), desc(security_audit_log.id))
      .limit(batchLimit);

    if (batch.length === 0) break;

    const lastRow = batch[batch.length - 1];
    last = { id: lastRow.id, created_at: lastRow.cursor_created_at };

    const maskedBatch = maskKiloAdminActors(
      batch.map(stripCursorTimestamp),
      callerReadsStaffActors
    );
    if (format === 'csv') {
      for (const log of maskedBatch) {
        csvLines.push(formatSecurityAuditLogCsvRow(log));
      }
    } else {
      jsonChunks.push(maskedBatch.map(log => JSON.stringify(log)).join(','));
    }

    rowCount += maskedBatch.length;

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
