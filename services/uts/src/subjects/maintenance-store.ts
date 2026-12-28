import { inArray, lt, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { ROW_MAINTENANCE_BATCH } from '../audit/row-maintenance';
import { subjectOperations, unconfirmedMailboxReceipts } from '../db/schema';

export async function maintainSubjectOperationRows(tx: UtsDb) {
  const operations = await tx.delete(subjectOperations).where(
    inArray(
      subjectOperations.operationId,
      tx
        .select({ operationId: subjectOperations.operationId })
        .from(subjectOperations)
        .where(lt(subjectOperations.expiresAt, sql`now()`))
        .limit(ROW_MAINTENANCE_BATCH)
    )
  );
  const mailbox = await tx.delete(unconfirmedMailboxReceipts).where(
    inArray(
      unconfirmedMailboxReceipts.operationId,
      tx
        .select({ operationId: unconfirmedMailboxReceipts.operationId })
        .from(unconfirmedMailboxReceipts)
        .where(lt(unconfirmedMailboxReceipts.expiresAt, sql`now()`))
        .orderBy(unconfirmedMailboxReceipts.expiresAt)
        .limit(ROW_MAINTENANCE_BATCH)
    )
  );
  return [
    { kind: 'subject_operations', deleted: operations.rowCount ?? 0 },
    { kind: 'unconfirmed_mailbox_receipts', deleted: mailbox.rowCount ?? 0 },
  ];
}
