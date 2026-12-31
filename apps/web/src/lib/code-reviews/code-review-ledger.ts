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
  settleOperationsBatch,
  type LedgerDatabase,
  type OutboxEventInput,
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
    outboxEvent: codeReviewSettleOutboxEvent({
      outcome,
      // The outbox contract documents `distinctId` as the user's email, so
      // resolve it first and fall back to the raw id, matching the sibling
      // PR and security emitters (`google_user_email ?? id`).
      distinctId: row.google_user_email ?? row.kilo_user_id,
      triggerSource: params.triggerSource,
      admittedAt: row.admitted_at,
      now: Date.now(),
    }),
  });
}

type CodeReviewLedgerSettleParams = {
  reviewId: string;
  status: string;
  terminalReason: string | null;
  triggerSource: string | null;
};

function codeReviewSettleOutboxEvent(params: {
  outcome: TerminalOperationStatus;
  distinctId: string;
  triggerSource: string | null;
  admittedAt: string;
  now: number;
}): OutboxEventInput {
  return {
    eventName: CODE_REVIEW_SETTLED_EVENT,
    distinctId: params.distinctId,
    properties: {
      source: 'web' as const,
      surface: 'code_review' as const,
      phase: 'terminal' as const,
      intent: codeReviewLedgerIntent(params.triggerSource),
      outcome: params.outcome,
      duration_ms: Math.max(0, params.now - new Date(params.admittedAt).getTime()),
    },
  };
}

/**
 * Settles multiple admitted `code_review` ledger rows with one batched lookup
 * and one atomic settle-plus-outbox statement. Terminal rows are resolved per
 * review, `trigger_source` is preserved per row, and a missing admit row skips
 * with a log. Settle failures throw so a caller transaction rolls back.
 */
export async function settleCodeReviewLedgerRowsOn(
  database: LedgerDatabase,
  params: CodeReviewLedgerSettleParams[]
): Promise<void> {
  if (params.length === 0) return;

  const pending = params.flatMap(param => {
    const outcome = codeReviewTerminalOutcome(param.status, param.terminalReason);
    return outcome ? [{ ...param, outcome }] : [];
  });
  if (pending.length === 0) return;

  const operationKeys = pending.map(param => `review:${param.reviewId}`);
  const rows = await database
    .select({
      id: operation_ledgers.id,
      operation_key: operation_ledgers.operation_key,
      kilo_user_id: operation_ledgers.kilo_user_id,
      admitted_at: operation_ledgers.admitted_at,
      google_user_email: kilocode_users.google_user_email,
    })
    .from(operation_ledgers)
    .leftJoin(kilocode_users, eq(kilocode_users.id, operation_ledgers.kilo_user_id))
    .where(
      and(
        eq(operation_ledgers.domain, 'code_review'),
        inArray(operation_ledgers.operation_key, operationKeys)
      )
    );

  const rowByKey = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (!rowByKey.has(row.operation_key)) rowByKey.set(row.operation_key, row);
  }

  const now = Date.now();
  const settleInputs: SettleOperationInput[] = [];
  for (const param of pending) {
    const row = rowByKey.get(`review:${param.reviewId}`);
    if (!row) {
      logExceptInTest('[code-review-ledger] No admitted ledger row to settle', {
        reviewId: param.reviewId,
      });
      continue;
    }
    settleInputs.push({
      rowId: row.id,
      status: param.outcome,
      outboxEvent: codeReviewSettleOutboxEvent({
        outcome: param.outcome,
        distinctId: row.google_user_email ?? row.kilo_user_id,
        triggerSource: param.triggerSource,
        admittedAt: row.admitted_at,
        now,
      }),
    });
  }
  if (settleInputs.length === 0) return;

  await settleOperationsBatch(database, settleInputs);
}

/**
 * Best-effort batch form of {@link settleCodeReviewLedgerRowsOn}: a ledger
 * write failure is logged and never thrown.
 */
export async function settleCodeReviewLedgerRows(
  params: CodeReviewLedgerSettleParams[]
): Promise<void> {
  try {
    await settleCodeReviewLedgerRowsOn(db, params);
  } catch (error) {
    logExceptInTest('[code-review-ledger] Failed to settle code review ledger rows', {
      reviewIds: params.map(param => param.reviewId),
      error: error instanceof Error ? error.message : String(error),
    });
    for (const param of params) {
      await settleCodeReviewLedgerRow(param);
    }
  }
}

/**
 * Settles the admitted `code_review` ledger row for a review, emitting exactly
 * one `code_review_settled` outbox event. The settle is a compare-and-set from
 * a non-terminal state, so a second call is a no-op. A missing admit row skips
 * with a log; a ledger write failure is logged and never thrown.
 */
export async function settleCodeReviewLedgerRow(
  params: CodeReviewLedgerSettleParams
): Promise<void> {
  try {
    await settleCodeReviewLedgerRowOn(db, params);
  } catch (error) {
    logExceptInTest('[code-review-ledger] Failed to settle code review ledger row', {
      reviewId: params.reviewId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
