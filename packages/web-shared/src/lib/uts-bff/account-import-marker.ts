import 'server-only';
import { sql, type SQLWrapper } from 'drizzle-orm';
import { uts_account_import_outbox as outbox } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { keyUtsImportSubjects, type UtsImportSubject } from './account-import-key';

const clock = sql`clock_timestamp()`;

export const UTS_SUBJECT_PREFIX = 'uts_';
export const SALES_DEMO_MEMBER_ID_PREFIX = 'sales-demo-member-';

/** Whether a Web account is eligible to be copied or mirrored to UTS. */
export function isWebCopySubject({ id, is_bot }: { id: string; is_bot: boolean }): boolean {
  return (
    !is_bot && !id.startsWith(UTS_SUBJECT_PREFIX) && !id.startsWith(SALES_DEMO_MEMBER_ID_PREFIX)
  );
}

export function webCopySubject(id: SQLWrapper, isBot: SQLWrapper) {
  return sql`NOT ${isBot} AND NOT starts_with(${id}, ${UTS_SUBJECT_PREFIX})
    AND NOT starts_with(${id}, ${SALES_DEMO_MEMBER_ID_PREFIX})`;
}

/** Replace only an older marker. A claimed row retains its lease until settlement. */
export async function markUtsAccountCopy(
  tx: DrizzleTransaction,
  versions: readonly { subject: string; source_version: number; deleted: boolean }[],
  precomputedKeys?: readonly UtsImportSubject[]
): Promise<void> {
  if (versions.length === 0) return;
  // A caller that already keyed a subject outside its transaction supplies that key, so the
  // secret read never runs under a row lock; any subject it did not key is keyed here.
  const keyByUser = new Map((precomputedKeys ?? []).map(key => [key.user_id, key.subject_key]));
  const missing = versions.map(row => row.subject).filter(subject => !keyByUser.has(subject));
  if (missing.length > 0) {
    for (const key of await keyUtsImportSubjects(missing))
      keyByUser.set(key.user_id, key.subject_key);
  }
  const keys = versions.map(row => {
    const subject_key = keyByUser.get(row.subject);
    if (subject_key === undefined) throw new Error('UTS import subject key unavailable');
    return { user_id: row.subject, subject_key };
  });
  const values = versions.map(({ source_version, deleted }, index) => ({
    ...keys[index],
    user_id: deleted ? null : keys[index].user_id,
    status: deleted ? ('deleted' as const) : ('pending' as const),
    source_version,
    last_outcome: deleted ? 'account_deleted' : null,
  }));
  const release = sql`${outbox.claim_id} IS NULL OR excluded.status = 'deleted'`;
  await tx
    .insert(outbox)
    .values(values)
    .onConflictDoUpdate({
      target: outbox.subject_key,
      setWhere: sql`(${outbox.status} <> 'deleted' OR excluded.status = 'deleted')
        AND (${outbox.source_version} IS NULL OR ${outbox.source_version} < excluded.source_version)`,
      set: {
        status: sql`excluded.status`,
        user_id: sql`excluded.user_id`,
        source_version: sql`excluded.source_version`,
        claim_id: sql`CASE WHEN ${release} THEN NULL ELSE ${outbox.claim_id} END`,
        signaled_during_claim: sql`NOT (${release})`,
        available_at: sql`CASE WHEN ${release} THEN ${clock} ELSE ${outbox.available_at} END`,
        enqueued_at: sql`CASE WHEN ${outbox.status} = 'pending' THEN ${outbox.enqueued_at} ELSE ${clock} END`,
        attempts: sql`CASE WHEN ${release} THEN 0 ELSE ${outbox.attempts} END`,
        last_outcome: sql`excluded.last_outcome`,
      },
    });
}
