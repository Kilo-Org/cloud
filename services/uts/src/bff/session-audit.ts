import { sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { auditEvents } from '../db/schema';

export async function writeSessionAudit(tx: UtsDb, event: {
  environment: string;
  type: string;
  classUid?: 3002;
  activity: number;
  accountId: string;
  attributes: Record<string, string | string[] | boolean | number | null>;
  detail?: string;
  system?: true;
}) {
  const id = crypto.randomUUID();
  const outcome = event.detail === undefined ? 'success' : 'denied';
  const envelope = {
    specversion: '1.0',
    id,
    source: `kilo:uts:${event.environment}`,
    type: event.type,
    datacontenttype: 'application/json',
    data: {
      classUid: event.classUid ?? 6003,
      activityId: event.activity,
      outcome,
      actor: event.system ? { kind: 'system', id: 'uts' } : { kind: 'user', id: event.accountId },
      attributes: Object.fromEntries(Object.entries(event.attributes).filter(([, value]) => value !== null)),
      ...(event.detail === undefined ? {} : { outcomeDetail: event.detail }),
    },
  };
  await tx.execute(sql`INSERT INTO ${auditEvents} (event_id, event_type, account_id, event)
    VALUES (${id}, ${event.type}, ${event.accountId}, ${JSON.stringify(envelope)}::jsonb ||
      jsonb_build_object('time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))`);
}