import 'server-only';
import { and, eq, sql } from 'drizzle-orm';
import { uts_account_import_outbox as outbox } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { readUtsImportReceipt } from './account-operator';
import {
  encodeUtsBulkDispatch,
  hasUtsBulkDispatch,
  importAuthorityGap,
} from './account-import-outbox';
import { readLockedImportVersions } from './web-authority-admission';

export async function reconcileUtsBulkImport(subject: string) {
  // A crashed sender leaves the marker on a pending row. Wait out its claim window in either
  // case so an in-flight credential POST has already used or expired its shorter reservation.
  const parked = and(
    eq(outbox.user_id, subject),
    hasUtsBulkDispatch,
    sql`${outbox.available_at} <= clock_timestamp()`
  );
  const [row] = await db
    .select({ key: outbox.subject_key, record: outbox.last_outcome, attempts: outbox.attempts })
    .from(outbox)
    .where(parked);
  if (!row?.record) return { outcome: 'not_parked' } as const;
  const { record } = row;

  const answer = await readUtsImportReceipt(subject).catch(() => null);
  if (answer === null) return { outcome: 'unavailable' } as const;
  const receipt = answer.kind === 'present' ? answer.receipt : null;
  if (receipt?.applied && encodeUtsBulkDispatch(receipt) !== record) {
    return { outcome: 'mismatch' } as const;
  }

  return db.transaction(async tx => {
    const advanced =
      receipt?.applied &&
      ((await readLockedImportVersions(tx, [subject])).get(subject) ?? 0) > receipt.sourceVersion;
    const { rowCount } = await tx
      .update(outbox)
      .set({
        status: receipt?.applied ? 'completed' : 'pending',
        last_outcome: advanced
          ? importAuthorityGap.reason
          : receipt?.applied
            ? 'reconciled'
            : 'reconciled_retry',
        available_at: sql`clock_timestamp()`,
        claim_id: null,
        signaled_during_claim: false,
      })
      .where(
        and(
          parked,
          eq(outbox.subject_key, row.key),
          eq(outbox.last_outcome, record),
          eq(outbox.attempts, row.attempts)
        )
      );
    if (rowCount !== 1) return { outcome: 'changed' } as const;
    return {
      outcome: advanced ? importAuthorityGap.reason : receipt?.applied ? 'completed' : 'requeued',
    } as const;
  });
}
