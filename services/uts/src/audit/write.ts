import { sql, type SQL } from 'drizzle-orm';
import { Buffer } from 'node:buffer';
import type { UtsDb } from '../db/client';
import { auditEvents } from '../db/schema';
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

/**
 * The `audit_events` column values for one event, so a caller combining the audit insert with
 * another statement reuses the exact same envelope construction.
 */
export function auditEventValues(input: AuditWrite): { eventId: string; values: SQL } {
  const eventId = crypto.randomUUID();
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
  return {
    eventId,
    values: sql`${eventId}, ${input.type}, ${input.accountId},
      jsonb_set(${JSON.stringify(envelope)}::jsonb, '{data,attributes}',
        jsonb_strip_nulls(${JSON.stringify(input.attributes)}::jsonb)) || jsonb_build_object(
          'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )`,
  };
}

export async function auditClientId(clientId: string): Promise<string> {
  if (Buffer.byteLength(clientId) <= 512) return clientId;
  return `sha256:${base64url(await sha256(clientId))}`;
}

/** Inserts into the caller's transaction; the database supplies time, xid, identity and shard. */
export async function writeAuditEvent(tx: UtsDb, input: AuditWrite): Promise<string> {
  const { eventId, values } = auditEventValues(input);
  await tx.execute(sql`
    INSERT INTO ${auditEvents} (event_id, event_type, account_id, event)
    VALUES (${values})
  `);
  return eventId;
}
