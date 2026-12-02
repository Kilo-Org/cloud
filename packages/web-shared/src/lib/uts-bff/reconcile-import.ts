import 'server-only';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { uts_account_import_outbox as outbox } from '@kilocode/db/schema';
import type { AuthorityImportReceipt } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';

export type ReceiptDecision = 'completed' | 'retry' | 'mismatch';

/**
 * Settle only from a receipt that proves this exact snapshot import committed. An absent
 * receipt is retry-eligible; a different digest is never accepted.
 */
export function decideReceipt(
  receipt: Pick<AuthorityImportReceipt, 'applied' | 'snapshotDigest'> | null,
  expectedDigest: string
): ReceiptDecision {
  if (receipt === null || !receipt.applied) return 'retry';
  return receipt.snapshotDigest === expectedDigest ? 'completed' : 'mismatch';
}

/** Apply the decision to the parked row; a mismatch stays parked for an operator. */
export async function settleReconciledImport(
  subject: string,
  expectedDigest: string,
  receipt: AuthorityImportReceipt | null
): Promise<ReceiptDecision> {
  const decision = decideReceipt(receipt, expectedDigest);
  if (decision === 'mismatch') return decision;
  await db
    .update(outbox)
    .set(
      decision === 'completed'
        ? { status: 'completed', last_outcome: 'reconciled' }
        : {
            status: 'pending',
            available_at: sql`clock_timestamp()`,
            last_outcome: 'reconciled_retry',
          }
    )
    .where(
      and(
        eq(outbox.user_id, subject),
        inArray(outbox.last_outcome, [`needs_reconciliation:${expectedDigest}`])
      )
    );
  return decision;
}
