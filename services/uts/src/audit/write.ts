import { sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { auditEvents } from '../db/schema';
import { base64url } from '../token/credentials';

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
  const bytes = new TextEncoder().encode(clientId);
  if (bytes.length <= 512) return clientId;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return `sha256:${base64url(new Uint8Array(digest))}`;
}

/** Inserts into the caller's transaction; the database supplies time, xid, identity and shard. */
export async function writeAuditEvent(tx: UtsDb, input: AuditWrite): Promise<string> {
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
