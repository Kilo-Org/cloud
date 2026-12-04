import { inArray, lt, lte, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import {
  guidedProviderAttempts,
  guidedSigninContinuations,
  subjectOperations,
  unconfirmedMailboxReceipts,
} from '../db/schema';

export async function maintainGuidedAttempts(tx: UtsDb) {
  const stale = tx.$with('stale').as(
    tx
      .select({
        environment: guidedProviderAttempts.environment,
        intentId: guidedProviderAttempts.intentId,
      })
      .from(guidedProviderAttempts)
      .where(lte(guidedProviderAttempts.expiresAt, sql`now()`))
      .orderBy(
        guidedProviderAttempts.expiresAt,
        guidedProviderAttempts.environment,
        guidedProviderAttempts.intentId
      )
      .limit(5000)
      .for('update', { skipLocked: true })
  );
  const attempts = await tx.with(stale).delete(guidedProviderAttempts).where(sql`
    (${guidedProviderAttempts.environment}, ${guidedProviderAttempts.intentId}) IN (
      SELECT ${stale.environment}, ${stale.intentId} FROM ${stale}
    )
  `);
  const continuations = await tx.delete(guidedSigninContinuations).where(
    inArray(
      guidedSigninContinuations.flowId,
      tx
        .select({ flowId: guidedSigninContinuations.flowId })
        .from(guidedSigninContinuations)
        .where(lte(guidedSigninContinuations.expiresAt, sql`now()`))
        .orderBy(guidedSigninContinuations.expiresAt)
        .limit(5000)
    )
  );
  return [
    { kind: 'guided_provider_attempts', deleted: attempts.rowCount ?? 0 },
    { kind: 'guided_signin_continuations', deleted: continuations.rowCount ?? 0 },
  ];
}

export async function maintainSubjectOperationRows(tx: UtsDb) {
  const operations = await tx.delete(subjectOperations).where(
    inArray(
      subjectOperations.operationId,
      tx
        .select({ operationId: subjectOperations.operationId })
        .from(subjectOperations)
        .where(lt(subjectOperations.expiresAt, sql`now()`))
        .limit(5000)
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
        .limit(5000)
    )
  );
  return [
    { kind: 'subject_operations', deleted: operations.rowCount ?? 0 },
    { kind: 'unconfirmed_mailbox_receipts', deleted: mailbox.rowCount ?? 0 },
  ];
}
