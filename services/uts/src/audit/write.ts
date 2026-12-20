import { sql, type SQL } from 'drizzle-orm';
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

// 5 bind parameters per row: 1,000 rows stays well below PostgreSQL's 65,535 bind-parameter limit.
const AUDIT_BATCH_SIZE = 1000;

export async function auditClientId(clientId: string): Promise<string> {
  if (Buffer.byteLength(clientId) <= 512) return clientId;
  return `sha256:${base64url(await sha256(clientId))}`;
}

export function auditEventJson(
  eventId: string,
  input: AuditWrite,
  attributes: SQL = sql`${JSON.stringify(input.attributes)}::jsonb`
) {
  const envelope = {
    specversion: '1.0',
    id: eventId,
    source: `kilo:uts:${input.environment}`,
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
  return sql`jsonb_set(${JSON.stringify(envelope)}::jsonb, '{data,attributes}',
        jsonb_strip_nulls(${attributes})) || jsonb_build_object(
          'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )`;
}

function auditInsertRow(eventId: string, input: AuditWrite) {
  return sql`(${eventId}, ${input.type}, ${input.accountId}, ${auditEventJson(eventId, input)})`;
}

/** Inserts into the caller's transaction; the database supplies time, xid, identity and shard. */
export async function writeAuditEvent(tx: UtsDb, input: AuditWrite): Promise<string> {
  const eventId = crypto.randomUUID();
  await tx.execute(
    sql`INSERT INTO ${auditEvents} (event_id, event_type, account_id, event) VALUES ${auditInsertRow(eventId, input)}`
  );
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
    const batch = inputs.slice(start, start + AUDIT_BATCH_SIZE);
    const rows = batch.map(input => {
      const eventId = crypto.randomUUID();
      eventIds.push(eventId);
      return auditInsertRow(eventId, input);
    });
    await tx.execute(
      sql`INSERT INTO ${auditEvents} (event_id, event_type, account_id, event) VALUES ${sql.join(rows, sql`, `)}`
    );
  }
  return eventIds;
}
