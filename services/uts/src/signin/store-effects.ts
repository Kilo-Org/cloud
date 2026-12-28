import { sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import { notices } from '../db/schema';
import type { NoticeDetails } from '../notices/kinds';

export function writeSignInAudit(
  tx: UtsDb,
  environment: string,
  type: string,
  classUid: number,
  activityId: number,
  outcome: string,
  outcomeDetail: string | null,
  accountId: string,
  attributes: Record<string, unknown>
) {
  return writeAuditEvent(tx, {
    environment,
    type,
    classUid,
    activityId,
    outcome,
    outcomeDetail,
    accountId,
    attributes,
  });
}

export async function writeSignInNotice(
  tx: UtsDb,
  accountId: string,
  kind: typeof notices.$inferInsert.kind,
  details: NoticeDetails & Record<string, unknown>,
  auditId: string | null = null
) {
  const n = notices;
  await tx.execute(sql`
    insert into ${n} (${sql.identifier(n.accountId.name)}, ${sql.identifier(n.kind.name)},
      ${sql.identifier(n.details.name)}, ${sql.identifier(n.auditEventId.name)})
    values (${accountId}, ${kind}, ${JSON.stringify(details)}::jsonb, ${auditId})
  `);
}

export async function writeCodeStopNotice(
  tx: UtsDb,
  environment: string,
  accountId: string,
  reason: 'failed_entries' | 'code_cap'
) {
  const details = { reason };
  const eventId = await writeSignInAudit(
    tx,
    environment,
    'ai.kilo.uts.sign_in_code.stopped',
    3002,
    99,
    'success',
    null,
    accountId,
    details
  );
  await writeSignInNotice(tx, accountId, 'sign_in_code_stopped', details, eventId);
}
