/**
 * Code Review operation ledger settle (P1-A-07c).
 *
 * The review row is admitted at creation (`createCodeReview`) and settled here
 * once the review reaches a terminal state. `settleCodeReviewLedgerRow` is the
 * best-effort form for sites whose terminalization already committed (the
 * callback); `settleCodeReviewLedgerRowOn` throws so the reaper can roll back
 * its terminalize transaction and retry. A missing admit row skips with a log.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { CODE_REVIEW_SETTLED_EVENT } from '@kilocode/app-shared/analytics';
import {
  settleOperation,
  settleOperations,
  type LedgerDatabase,
  type SettleOperationInput,
  type TerminalOperationStatus,
} from '@kilocode/db/operation-ledger';
import { kilocode_users, operation_ledgers } from '@kilocode/db/schema';
import type { CodeReviewTriggerSource } from '@kilocode/db/schema-types';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

import { isTerminalCodeReviewStatus } from './dispatch/dispatch-constants';

/**
 * The ledger intent for a review's trigger source. `trigger_source` is null
 * for legacy rows, which predate webhook triggers and were always manual.
 */
export function codeReviewLedgerIntent(triggerSource: string | null): CodeReviewTriggerSource {
  return triggerSource === 'webhook' ? 'webhook' : 'manual';
}

/**
 * Maps a review terminal state to a terminal ledger outcome. Non-terminal
 * states map to null, so a settle for a still-running review is a no-op.
 *
 * The status set comes from the shared terminal definition, so a new terminal
 * status reaches the exhaustiveness check below instead of silently mapping to
 * null.
 */
export function codeReviewTerminalOutcome(
  status: string,
  terminalReason: string | null
): TerminalOperationStatus | null {
  if (!isTerminalCodeReviewStatus(status)) return null;
  if (status === 'cancelled') {
    if (terminalReason === 'superseded') return 'superseded';
    if (terminalReason === 'interrupted') return 'interrupted';
    return 'no_op';
  }
  return status;
}

/**
 * Settles the admitted `code_review` ledger row using `database` (a pool or an
 * open transaction), emitting exactly one `code_review_settled` outbox event.
 * The settle is a compare-and-set from a non-terminal state, so a second call
 * is a no-op. A missing admit row skips with a log. A settle failure throws so
 * the caller can roll back an enclosing transaction.
 */
export async function settleCodeReviewLedgerRowOn(
  database: LedgerDatabase,
  params: {
    reviewId: string;
    status: string;
    terminalReason: string | null;
    triggerSource: string | null;
  }
): Promise<void> {
  const outcome = codeReviewTerminalOutcome(params.status, params.terminalReason);
  if (!outcome) return;

  const [row] = await database
    .select({
      id: operation_ledgers.id,
      kilo_user_id: operation_ledgers.kilo_user_id,
      admitted_at: operation_ledgers.admitted_at,
      google_user_email: kilocode_users.google_user_email,
    })
    .from(operation_ledgers)
    .leftJoin(kilocode_users, eq(kilocode_users.id, operation_ledgers.kilo_user_id))
    .where(
      and(
        eq(operation_ledgers.domain, 'code_review'),
        eq(operation_ledgers.operation_key, `review:${params.reviewId}`)
      )
    )
    .limit(1);

  if (!row) {
    logExceptInTest('[code-review-ledger] No admitted ledger row to settle', {
      reviewId: params.reviewId,
    });
    return;
  }

  await settleOperation(database, {
    rowId: row.id,
    status: outcome,
    outboxEvent: {
      eventName: CODE_REVIEW_SETTLED_EVENT,
      // The outbox contract documents `distinctId` as the user's email, so
      // resolve it first and fall back to the raw id, matching the sibling
      // PR and security emitters (`google_user_email ?? id`).
      distinctId: row.google_user_email ?? row.kilo_user_id,
      properties: {
        source: 'web',
        surface: 'code_review',
        phase: 'terminal',
        intent: codeReviewLedgerIntent(params.triggerSource),
        outcome,
        duration_ms: Math.max(0, Date.now() - new Date(row.admitted_at).getTime()),
      },
    },
  });
}

/**
 * Settles the admitted `code_review` ledger row for a review, emitting exactly
 * one `code_review_settled` outbox event. The settle is a compare-and-set from
 * a non-terminal state, so a second call is a no-op. A missing admit row skips
 * with a log; a ledger write failure is logged and never thrown.
 */
export async function settleCodeReviewLedgerRow(params: {
  reviewId: string;
  status: string;
  terminalReason: string | null;
  triggerSource: string | null;
}): Promise<void> {
  try {
    await settleCodeReviewLedgerRowOn(db, params);
  } catch (error) {
    logExceptInTest('[code-review-ledger] Failed to settle code review ledger row', {
      reviewId: params.reviewId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export type CodeReviewLedgerSettleRow = {
  reviewId: string;
  status: string;
  terminalReason: string | null;
  triggerSource: string | null;
};

/**
 * Best-effort batch settles the admitted ledger rows for several reviews,
 * emitting one `code_review_settled` outbox event per settled review. Review
 * ids are deduplicated; the admitted ledger rows and user emails are read in
 * one batched query and settled in one set-based call. A single review still
 * settles through the single-row path, and any failure is logged without
 * throwing.
 */
export async function settleCodeReviewLedgerRows(
  rows: readonly CodeReviewLedgerSettleRow[]
): Promise<void> {
  const unique: (CodeReviewLedgerSettleRow & { outcome: TerminalOperationStatus })[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const outcome = codeReviewTerminalOutcome(row.status, row.terminalReason);
    if (!outcome) continue;
    if (seen.has(row.reviewId)) continue;
    seen.add(row.reviewId);
    unique.push({ ...row, outcome });
  }
  if (unique.length === 0) return;
  if (unique.length === 1) {
    const single = unique[0];
    if (!single) return;
    await settleCodeReviewLedgerRow({
      reviewId: single.reviewId,
      status: single.status,
      terminalReason: single.terminalReason,
      triggerSource: single.triggerSource,
    });
    return;
  }

  try {
    const keys = unique.map(row => `review:${row.reviewId}`);
    const ledgerRows = await db
      .select({
        id: operation_ledgers.id,
        kilo_user_id: operation_ledgers.kilo_user_id,
        operation_key: operation_ledgers.operation_key,
        admitted_at: operation_ledgers.admitted_at,
        google_user_email: kilocode_users.google_user_email,
      })
      .from(operation_ledgers)
      .leftJoin(kilocode_users, eq(kilocode_users.id, operation_ledgers.kilo_user_id))
      .where(
        and(
          eq(operation_ledgers.domain, 'code_review'),
          inArray(operation_ledgers.operation_key, keys)
        )
      );

    const ledgerByKey = new Map(ledgerRows.map(row => [row.operation_key, row]));
    const now = Date.now();
    const inputs: SettleOperationInput[] = [];
    for (const row of unique) {
      const ledger = ledgerByKey.get(`review:${row.reviewId}`);
      if (!ledger) {
        logExceptInTest('[code-review-ledger] No admitted ledger row to settle', {
          reviewId: row.reviewId,
        });
        continue;
      }
      inputs.push({
        rowId: ledger.id,
        status: row.outcome,
        outboxEvent: {
          eventName: CODE_REVIEW_SETTLED_EVENT,
          // The outbox contract documents `distinctId` as the user's email, so
          // resolve it first and fall back to the raw id, matching the sibling
          // PR and security emitters (`google_user_email ?? id`).
          distinctId: ledger.google_user_email ?? ledger.kilo_user_id,
          properties: {
            source: 'web',
            surface: 'code_review',
            phase: 'terminal',
            intent: codeReviewLedgerIntent(row.triggerSource),
            outcome: row.outcome,
            duration_ms: Math.max(0, now - new Date(ledger.admitted_at).getTime()),
          },
        },
      });
    }
    if (inputs.length > 0) {
      await settleOperations(db, inputs);
    }
  } catch (error) {
    logExceptInTest('[code-review-ledger] Failed to settle code review ledger rows', {
      reviewIds: unique.map(row => row.reviewId),
      error: error instanceof Error ? error.message : String(error),
    });
    for (const row of unique) {
      try {
        await settleCodeReviewLedgerRowOn(db, {
          reviewId: row.reviewId,
          status: row.status,
          terminalReason: row.terminalReason,
          triggerSource: row.triggerSource,
        });
      } catch (rowError) {
        logExceptInTest('[code-review-ledger] Failed to settle code review ledger row', {
          reviewId: row.reviewId,
          error: rowError instanceof Error ? rowError.message : String(rowError),
        });
      }
    }
  }
}
