import 'server-only';
import { sql, type SQLWrapper } from 'drizzle-orm';
import { uts_account_import_outbox as outbox } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { keyUtsImportSubjects } from './account-import-key';

const clock = sql`clock_timestamp()`;

export function webCopySubject(id: SQLWrapper, isBot: SQLWrapper) {
  return sql`NOT ${isBot} AND NOT starts_with(${id}, 'uts_')
    AND NOT starts_with(${id}, 'sales-demo-member-')`;
}

/** Replace only an older marker. A claimed row retains its lease until settlement. */
export async function markUtsAccountCopy(
  tx: DrizzleTransaction,
  versions: readonly { subject: string; source_version: number; deleted: boolean }[]
): Promise<void> {
  if (versions.length === 0) return;
  const keys = await keyUtsImportSubjects(versions.map(row => row.subject));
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
