import { sql } from 'drizzle-orm';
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

export async function auditClientId(clientId: string): Promise<string> {
  if (Buffer.byteLength(clientId) <= 512) return clientId;
  return `sha256:${base64url(await sha256(clientId))}`;
}

function envelopeOf(input: AuditWrite, eventId: string) {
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

/** Inserts into the caller's transaction; the database supplies time, xid, identity and shard. */
export async function writeAuditEvent(tx: UtsDb, input: AuditWrite): Promise<string> {
  const eventId = crypto.randomUUID();
  const envelope = envelopeOf(input, eventId);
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

/** Inserts many audit events in one statement with the same envelope as {@link writeAuditEvent}. */
export async function writeAuditEvents(
  tx: UtsDb,
  inputs: readonly AuditWrite[]
): Promise<string[]> {
  if (inputs.length === 0) return [];
  const eventIds = inputs.map(() => crypto.randomUUID());
  const types = inputs.map(input => input.type);
  const accountIds = inputs.map(input => input.accountId);
  const envelopes = inputs.map((input, index) =>
    JSON.stringify(envelopeOf(input, eventIds[index] ?? ''))
  );
  const attributes = inputs.map(input => JSON.stringify(input.attributes));
  await tx.execute(sql`
    INSERT INTO ${auditEvents} (event_id, event_type, account_id, event)
    SELECT rows.event_id, rows.event_type, rows.account_id,
      jsonb_set(rows.envelope, '{data,attributes}', jsonb_strip_nulls(rows.attributes)) || jsonb_build_object(
        'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
    FROM unnest(
      ${sql.param(eventIds)}::uuid[],
      ${sql.param(types)}::text[],
      ${sql.param(accountIds)}::text[],
      ${sql.param(envelopes)}::jsonb[],
      ${sql.param(attributes)}::jsonb[]
    ) AS rows(event_id, event_type, account_id, envelope, attributes)
  `);
  return eventIds;
}
