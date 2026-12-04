import { writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';

export async function writeSessionAudit(
  tx: UtsDb,
  event: {
    environment: string;
    type: string;
    classUid?: 3002;
    activity: number;
    accountId: string;
    attributes: Record<string, string | string[] | boolean | number | null>;
    detail?: string;
    system?: true;
  }
) {
  await writeAuditEvent(tx, {
    environment: event.environment,
    type: event.type,
    accountId: event.accountId,
    classUid: event.classUid ?? 6003,
    activityId: event.activity,
    outcome: event.detail === undefined ? 'success' : 'denied',
    ...(event.detail === undefined ? {} : { outcomeDetail: event.detail }),
    ...(event.system ? { actor: { kind: 'system', id: 'uts' } } : {}),
    attributes: event.attributes,
  });
}
