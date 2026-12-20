import 'server-only';
import { sql, type SQLWrapper } from 'drizzle-orm';
import { uts_account_import_outbox as outbox } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  keyUtsImportSubjects,
  keyUtsImportSubjectsWithKey,
  readUtsImportKey,
  type UtsImportKey,
  type UtsImportSubject,
} from './account-import-key';

const clock = sql`clock_timestamp()`;

/**
 * The secret-backed import key read before an authority transaction opens, scoped strictly to that
 * transaction so no request shares it. A failed read is retained and only thrown if the transaction
 * actually needs to key an unkeyed copy subject.
 */
export type PreparedUtsImportKey = { key: UtsImportKey } | { error: unknown };

const preparedImportKeys = new WeakMap<DrizzleTransaction, PreparedUtsImportKey>();

export async function prepareUtsImportKey(): Promise<PreparedUtsImportKey> {
  try {
    return { key: await readUtsImportKey() };
  } catch (error) {
    return { error };
  }
}

export function attachPreparedUtsImportKey(
  tx: DrizzleTransaction,
  prepared: PreparedUtsImportKey
): void {
  preparedImportKeys.set(tx, prepared);
}

export function webCopySubject(id: SQLWrapper, isBot: SQLWrapper) {
  return sql`NOT ${isBot} AND NOT starts_with(${id}, 'uts_')
    AND NOT starts_with(${id}, 'sales-demo-member-')`;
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
    const prepared = preparedImportKeys.get(tx);
    if (prepared !== undefined) {
      if ('error' in prepared) throw prepared.error;
      for (const key of keyUtsImportSubjectsWithKey(prepared.key, missing))
        keyByUser.set(key.user_id, key.subject_key);
    } else {
      for (const key of await keyUtsImportSubjects(missing))
        keyByUser.set(key.user_id, key.subject_key);
    }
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
