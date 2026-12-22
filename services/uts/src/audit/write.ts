import { utsSource } from '@kilocode/sts-contracts';
import { SQL, StringChunk, sql, type SQLChunk } from 'drizzle-orm';
import { Buffer } from 'node:buffer';
import type { UtsDb } from '../db/client';
import { auditEvents, notices } from '../db/schema';
import { base64url, sha256 } from '../token/credentials';

export type AuditWrite = {
  environment: string;
  type: string;
  classUid: number;
  activityId: number;
  outcome: string;
  outcomeDetail?: string | null;
  accountId: string | null;
  actor?: { kind: 'system' | 'workload'; id: string };
  attributes: Record<string, unknown>;
};

// 4 bind parameters per row: 1,000 rows stays well below PostgreSQL's 65,535 bind-parameter limit.
const AUDIT_BATCH_SIZE = 1000;

export async function auditClientId(clientId: string): Promise<string> {
  if (Buffer.byteLength(clientId) <= 512) return clientId;
  return `sha256:${base64url(await sha256(clientId))}`;
}

/**
 * Mirrors JSON.stringify followed by PostgreSQL jsonb_strip_nulls: applies toJSON() like
 * JSON.stringify, converts non-finite numbers to null so object fields drop while array entries
 * stay null, drops null/undefined object fields, and preserves arrays.
 */
function stripNulls(value: unknown): unknown {
  return stripNullsValue(value, true);
}

function stripNullsValue(value: unknown, applyToJSON: boolean): unknown {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'number' && !Number.isFinite(value) ? null : value;
  }
  if (applyToJSON && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return stripNullsValue((value as { toJSON: () => unknown }).toJSON(), false);
  }
  if (Array.isArray(value)) {
    const entries = value as unknown[];
    const result = new Array<unknown>(entries.length);
    for (let index = 0; index < entries.length; index += 1) {
      result[index] = stripNullsValue(entries[index], true);
    }
    return result;
  }
  const result: Record<string, unknown> = {};
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const entry = stripNullsValue((value as Record<string, unknown>)[key], true);
    if (entry === null || entry === undefined) continue;
    result[key] = entry;
  }
  return result;
}

export type AuditInsertRow = {
  eventId: string;
  type: string;
  accountId: string | null;
  event: string;
};

export function auditInsertRow(eventId: string, input: AuditWrite, time: string): AuditInsertRow {
  const envelope = {
    specversion: '1.0',
    id: eventId,
    source: utsSource(input.environment),
    type: input.type,
    time,
    datacontenttype: 'application/json',
    data: {
      classUid: input.classUid,
      activityId: input.activityId,
      outcome: input.outcome,
      actor: input.actor ?? { kind: 'user', id: input.accountId },
      ...(input.outcomeDetail != null ? { outcomeDetail: input.outcomeDetail } : {}),
      attributes: stripNulls(input.attributes),
    },
  };
  return {
    eventId,
    type: input.type,
    accountId: input.accountId,
    event: JSON.stringify(envelope),
  };
}

/** Builds one audit event's JSON envelope for inserts batched inside another statement's CTE. */
export function auditEventJson(eventId: string, input: AuditWrite, time: string): string {
  return auditInsertRow(eventId, input, time).event;
}

const AUDIT_INSERT_PREFIX = sql`INSERT INTO ${auditEvents} (event_id, event_type, account_id, event) VALUES `;
const FIRST_ROW_OPEN = new StringChunk(['(']);
const NEXT_ROW_OPEN = new StringChunk([', (']);
const VALUE_SEPARATOR = new StringChunk([', ']);
const ROW_CLOSE = new StringChunk(['::jsonb)']);

/** Builds one flat SQL chunk list so Drizzle compiles a batch without per-row recursion. */
function auditInsertQuery(rows: readonly AuditInsertRow[]): SQL {
  const chunks: unknown[] = [...AUDIT_INSERT_PREFIX.queryChunks];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    chunks.push(
      index === 0 ? FIRST_ROW_OPEN : NEXT_ROW_OPEN,
      row.eventId,
      VALUE_SEPARATOR,
      row.type,
      VALUE_SEPARATOR,
      row.accountId,
      VALUE_SEPARATOR,
      row.event,
      ROW_CLOSE
    );
  }
  // Drizzle binds raw (non-chunk) values in queryChunks as parameters, as its sql template does.
  return new SQL(chunks as SQLChunk[]);
}

/** Inserts into the caller's transaction; the database supplies xid, identity and shard. */
export async function writeAuditEvent(tx: UtsDb, input: AuditWrite): Promise<string> {
  const eventId = crypto.randomUUID();
  await tx.execute(auditInsertQuery([auditInsertRow(eventId, input, new Date().toISOString())]));
  return eventId;
}

/**
 * Inserts an audit event and the notice naming it in one statement, so the notice's audit link
 * needs no round trip between the two inserts.
 */
export async function writeAuditEventWithNotice(
  tx: UtsDb,
  input: AuditWrite,
  notice: { accountId: string; kind: string; details: Record<string, unknown> }
): Promise<string> {
  const eventId = crypto.randomUUID();
  const envelope = {
    specversion: '1.0',
    id: eventId,
    source: utsSource(input.environment),
    type: input.type,
    datacontenttype: 'application/json',
    data: {
      classUid: input.classUid,
      activityId: input.activityId,
      outcome: input.outcome,
      actor: input.actor ?? { kind: 'user', id: input.accountId },
      ...(input.outcomeDetail != null ? { outcomeDetail: input.outcomeDetail } : {}),
    },
  };
  await tx.execute(sql`
    WITH audit_event AS (
      INSERT INTO ${auditEvents} (event_id, event_type, account_id, event)
      VALUES (${eventId}, ${input.type}, ${input.accountId},
        jsonb_set(${JSON.stringify(envelope)}::jsonb, '{data,attributes}',
          jsonb_strip_nulls(${JSON.stringify(input.attributes)}::jsonb)) || jsonb_build_object(
            'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ))
      RETURNING event_id
    )
    INSERT INTO ${notices} (account_id, kind, details, audit_event_id)
    SELECT ${notice.accountId}::text, ${notice.kind}::uts.notice_kind,
      ${JSON.stringify(notice.details)}::jsonb, audit_event.event_id
    FROM audit_event
  `);
  return eventId;
}

/**
 * Inserts multiple events into the caller's transaction with one multi-row INSERT per bounded
 * batch, returning the generated event ids in input order.
 */
export async function writeAuditEvents(
  tx: UtsDb,
  inputs: readonly AuditWrite[]
): Promise<string[]> {
  if (inputs.length === 0) return [];
  const time = new Date().toISOString();
  const eventIds: string[] = [];
  for (let start = 0; start < inputs.length; start += AUDIT_BATCH_SIZE) {
    const end = Math.min(start + AUDIT_BATCH_SIZE, inputs.length);
    const rows = new Array<AuditInsertRow>(end - start);
    for (let index = start; index < end; index += 1) {
      const eventId = crypto.randomUUID();
      eventIds.push(eventId);
      rows[index - start] = auditInsertRow(eventId, inputs[index], time);
    }
    await tx.execute(auditInsertQuery(rows));
  }
  return eventIds;
}
