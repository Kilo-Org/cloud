import { sql } from 'drizzle-orm';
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

function envelopeFor(input: AuditWrite, eventId: string) {
  return {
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
}

export async function auditClientId(clientId: string): Promise<string> {
  if (Buffer.byteLength(clientId) <= 512) return clientId;
  return `sha256:${base64url(await sha256(clientId))}`;
}

/** Inserts into the caller's transaction; the database supplies time, xid, identity and shard. */
export async function writeAuditEvent(tx: UtsDb, input: AuditWrite): Promise<string> {
  const eventId = crypto.randomUUID();
  const envelope = envelopeFor(input, eventId);
  await tx.execute(sql`
    INSERT INTO ${auditEvents} (event_id, event_type, account_id, event)
    VALUES (${eventId}, ${input.type}, ${input.accountId},
      jsonb_set(${JSON.stringify(envelope)}::jsonb, '{data,attributes}',
        jsonb_strip_nulls(${JSON.stringify(input.attributes)}::jsonb)) || jsonb_build_object(
          'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )
    )
  `);
  return eventId;
}

/** Inserts several audit events in one `unnest(...)` statement; the database supplies time. */
export async function writeAuditEvents(
  tx: UtsDb,
  inputs: readonly AuditWrite[]
): Promise<string[]> {
  const events = inputs.map(input => {
    const eventId = crypto.randomUUID();
    return {
      eventId,
      type: input.type,
      accountId: input.accountId,
      envelope: JSON.stringify(envelopeFor(input, eventId)),
      attributes: JSON.stringify(input.attributes),
    };
  });
  if (events.length === 0) return [];
  await tx.execute(sql`
    INSERT INTO ${auditEvents} (event_id, event_type, account_id, event)
    SELECT events.event_id::uuid, events.event_type, events.account_id,
      jsonb_set(events.envelope::jsonb, '{data,attributes}',
        jsonb_strip_nulls(events.attributes::jsonb)) || jsonb_build_object(
          'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )
    FROM unnest(
      ${sql.param(events.map(event => event.eventId))}::text[],
      ${sql.param(events.map(event => event.type))}::text[],
      ${sql.param(events.map(event => event.accountId))}::text[],
      ${sql.param(events.map(event => event.envelope))}::text[],
      ${sql.param(events.map(event => event.attributes))}::text[]
    ) AS events(event_id, event_type, account_id, envelope, attributes)
  `);
  return events.map(event => event.eventId);
}
