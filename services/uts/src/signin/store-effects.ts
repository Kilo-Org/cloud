import { sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import { notices } from '../db/schema';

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
  details: Record<string, unknown>,
  auditId: string | null = null
) {
  const n = notices;
  await tx.execute(sql`
    insert into ${n} (${sql.identifier(n.accountId.name)}, ${sql.identifier(n.kind.name)},
      ${sql.identifier(n.details.name)}, ${sql.identifier(n.auditEventId.name)})
    values (${accountId}, ${kind}, ${JSON.stringify(details)}::jsonb, ${auditId})
  `);
}
