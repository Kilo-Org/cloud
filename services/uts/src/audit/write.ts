import { SQL, StringChunk, sql, type SQLChunk } from 'drizzle-orm';
import { Buffer } from 'node:buffer';
import type { UtsDb } from '../db/client';
import { auditEvents } from '../db/schema';
import { base64url, sha256 } from '../token/credentials';

type AuditWrite = {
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

const INSERT_PREFIX = sql`INSERT INTO ${auditEvents} (event_id, event_type, account_id, event) VALUES `;
const ROW_OPEN = new StringChunk('(');
const VALUE_SEPARATOR = new StringChunk(', ');
const JSONB_SUFFIX = new StringChunk('::jsonb)');

// Bound parameters are raw chunks in Drizzle's `sql` representation (the tagged template stores
// interpolated primitives that way too); wrapping each in a Param adds per-row compiler overhead.
type AuditChunk = SQLChunk | string | null;

export async function auditClientId(clientId: string): Promise<string> {
  if (Buffer.byteLength(clientId) <= 512) return clientId;
  return `sha256:${base64url(await sha256(clientId))}`;
}

/** Recursively drops null/undefined object fields like `jsonb_strip_nulls`, preserving arrays. */
function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) {
    const entries = value as unknown[];
    let changed = false;
    const result = new Array<unknown>(entries.length);
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const stripped = stripNulls(entry);
      result[index] = stripped;
      if (stripped !== entry) changed = true;
    }
    return changed ? result : value;
  }
  if (value !== null && typeof value === 'object') {
    const prototype = Reflect.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return value;
    let changed = false;
    const result: Record<string, unknown> = {};
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      const entry = (value as Record<string, unknown>)[key];
      if (entry === null || entry === undefined) {
        changed = true;
        continue;
      }
      const stripped = stripNulls(entry);
      result[key] = stripped;
      if (stripped !== entry) changed = true;
    }
    return changed ? result : value;
  }
  return value;
}

function jsonNumber(value: number): string {
  return Number.isFinite(value) ? String(value) : 'null';
}

function serializeAuditEvent(eventId: string, input: AuditWrite, time: string): string {
  const actor = input.actor ?? { kind: 'user', id: input.accountId };
  const outcomeDetail =
    input.outcomeDetail != null ? `,"outcomeDetail":${JSON.stringify(input.outcomeDetail)}` : '';
  return (
    `{"specversion":"1.0","id":${JSON.stringify(eventId)}` +
    `,"source":${JSON.stringify(`kilo:uts:${input.environment}`)}` +
    `,"type":${JSON.stringify(input.type)}` +
    `,"time":"${time}","datacontenttype":"application/json","data":{` +
    `"classUid":${jsonNumber(input.classUid)},"activityId":${jsonNumber(input.activityId)}` +
    `,"outcome":${JSON.stringify(input.outcome)}` +
    `,"actor":{"kind":${JSON.stringify(actor.kind)},"id":${JSON.stringify(actor.id)}}` +
    outcomeDetail +
    `,"attributes":${JSON.stringify(stripNulls(input.attributes))}}}`
  );
}

function appendAuditRow(
  chunks: AuditChunk[],
  eventId: string,
  input: AuditWrite,
  time: string
): void {
  chunks.push(
    ROW_OPEN,
    eventId,
    VALUE_SEPARATOR,
    input.type,
    VALUE_SEPARATOR,
    input.accountId,
    VALUE_SEPARATOR,
    serializeAuditEvent(eventId, input, time),
    JSONB_SUFFIX
  );
}

/** Inserts into the caller's transaction; the database supplies xid, identity and shard. */
export async function writeAuditEvent(tx: UtsDb, input: AuditWrite): Promise<string> {
  const eventId = crypto.randomUUID();
  const chunks: AuditChunk[] = [INSERT_PREFIX];
  appendAuditRow(chunks, eventId, input, new Date().toISOString());
  await tx.execute(new SQL(chunks as SQLChunk[]));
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
  const eventIds: string[] = [];
  for (let start = 0; start < inputs.length; start += AUDIT_BATCH_SIZE) {
    const end = Math.min(start + AUDIT_BATCH_SIZE, inputs.length);
    const time = new Date().toISOString();
    const chunks: AuditChunk[] = [INSERT_PREFIX];
    for (let index = start; index < end; index += 1) {
      const eventId = crypto.randomUUID();
      eventIds.push(eventId);
      if (index > start) chunks.push(VALUE_SEPARATOR);
      appendAuditRow(chunks, eventId, inputs[index], time);
    }
    await tx.execute(new SQL(chunks as SQLChunk[]));
  }
  return eventIds;
}
