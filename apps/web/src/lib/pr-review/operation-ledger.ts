import 'server-only';

import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';

import { buildPrOperationSettledOutboxEvent } from '@kilocode/app-shared/analytics';
import {
  OPERATION_IN_PROGRESS_MESSAGE,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
  OPERATION_PERSISTENCE_FAILED_MESSAGE,
  OPERATION_REPLAY_FAILED_MESSAGE,
  OPERATION_RESULT_UNREADABLE_MESSAGE,
  OPERATION_SETTLE_FAILED_MESSAGE,
  prIntentFingerprint,
  type PrLedgerIntent,
} from '@kilocode/app-shared/pr-review';
import { providerPrRefKey, type ProviderPrRef } from '@kilocode/app-shared/provider-review';
import type { OperationLedgerRow } from '@kilocode/db/schema';
import {
  admitOperation,
  markReconcilePending,
  recordOperationAcceptance,
  settleOperation,
} from '@kilocode/db/operation-ledger';
import { db } from '@kilocode/web-shared/lib/drizzle';

import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';

// Shared per-intent ledger plumbing for the `pr` domain. Both the GitHub and
// provider review routers admit into the same domain with the same lease and
// admission state machine; only the provider-specific effects, messages, and
// resource-key prefixes differ.
const PR_LEDGER_DOMAIN = 'pr' as const;
const PR_LEDGER_LEASE_SECONDS = 120;

export type ReplayedResult<T> = T & { replayed: true };

function intentFingerprint(intent: PrLedgerIntent, input: Record<string, unknown>): string {
  return createHash('sha256').update(prIntentFingerprint(intent, input)).digest('hex').slice(0, 16);
}

/**
 * GitHub ledger resource identity: `owner/repo#number` plus a hash of the
 * shared intent fingerprint. Stored verbatim in `resource_key` and compared on
 * every admission so a key reused for a different intent/resource/request is
 * rejected instead of replayed.
 */
export function prLedgerResourceKey(
  intent: PrLedgerIntent,
  input: Record<string, unknown>
): string {
  const fingerprint = intentFingerprint(intent, input);
  return `${String(input.owner)}/${String(input.repo)}#${String(input.number)}::${fingerprint}`;
}

/**
 * Provider ledger resource identity: the s1 canonical ref key (platform +
 * normalized instance origin + repository path + number) plus the same intent
 * fingerprint hash.
 */
export function providerLedgerResourceKey(
  intent: PrLedgerIntent,
  ref: ProviderPrRef,
  fingerprintInput: Record<string, unknown>
): string {
  return `${providerPrRefKey(ref)}::${intentFingerprint(intent, fingerprintInput)}`;
}

function logLedgerFailure(
  message: string,
  error: unknown,
  redactionSecrets: readonly string[] = []
): void {
  console.error(`${message}: ${sanitizeErrorForTelemetry(error, redactionSecrets).message}`);
}

/**
 * Best-effort ledger write, reserved for FAILED-status settles only: the caller
 * is already receiving a typed rejection, so a ledger write failure must never
 * mask the provider outcome. Completed settles and reconcile-pending marks
 * must NOT use it — they gate the caller-visible outcome.
 */
async function bestEffortLedgerWrite(
  work: () => Promise<unknown>,
  redactionSecrets: readonly string[] = []
): Promise<void> {
  try {
    await work();
  } catch (error) {
    logLedgerFailure('Failed to write PR operation ledger row', error, redactionSecrets);
  }
}

function providerRefFromCanonical(canonical: Record<string, unknown>): string | null {
  if (typeof canonical.commentId === 'number') return String(canonical.commentId);
  if (typeof canonical.reviewId === 'number') return String(canonical.reviewId);
  return null;
}

export async function settleCompletedPrRow(args: {
  row: OperationLedgerRow;
  intent: PrLedgerIntent;
  distinctId: string;
  startedAt: number;
  canonicalResult: Record<string, unknown>;
  reconcileResult?: 'confirmed_completed';
  /**
   * `null` when the provider layer has no external reference; omitted derives
   * one from the canonical result.
   */
  providerRef?: string | null;
  redactionSecrets?: readonly string[];
}): Promise<void> {
  try {
    await settleOperation(db, {
      rowId: args.row.id,
      status: 'completed',
      outcomeCode: 'ok',
      canonicalResult: args.canonicalResult,
      outboxEvent: buildPrOperationSettledOutboxEvent({
        distinctId: args.distinctId,
        intent: args.intent,
        outcome: 'completed',
        reconcileResult: args.reconcileResult,
        startedAt: args.startedAt,
      }),
    });
  } catch (error) {
    await bestEffortLedgerWrite(
      () =>
        recordOperationAcceptance(db, {
          rowId: args.row.id,
          providerRef:
            args.providerRef === undefined
              ? providerRefFromCanonical(args.canonicalResult)
              : args.providerRef,
          canonicalResult: args.canonicalResult,
        }),
      args.redactionSecrets
    );
    logLedgerFailure(
      'Failed to settle completed PR operation ledger row',
      error,
      args.redactionSecrets
    );
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: OPERATION_SETTLE_FAILED_MESSAGE,
      cause: error,
    });
  }
}

export async function settleFailedPrRow(args: {
  row: OperationLedgerRow;
  intent: PrLedgerIntent;
  distinctId: string;
  startedAt: number;
  outcomeCode: string;
  reconcileResult?: 'confirmed_absent';
  redactionSecrets?: readonly string[];
}): Promise<void> {
  await bestEffortLedgerWrite(
    () =>
      settleOperation(db, {
        rowId: args.row.id,
        status: 'failed',
        outcomeCode: args.outcomeCode,
        outboxEvent: buildPrOperationSettledOutboxEvent({
          distinctId: args.distinctId,
          intent: args.intent,
          outcome: 'failed',
          reconcileResult: args.reconcileResult,
          startedAt: args.startedAt,
        }),
      }),
    args.redactionSecrets
  );
}

/**
 * Marks the row `reconcile_pending` and then throws the ambiguous CONFLICT —
 * never returns. If persistence fails the row stays `admitted` and a same-key
 * retry could re-execute a possibly-committed write, so the distinct
 * non-retryable persistence error is thrown instead of the ambiguous marker.
 */
export async function failPrRowAmbiguous(args: {
  row: OperationLedgerRow;
  intent: PrLedgerIntent;
  distinctId: string;
  startedAt: number;
  ambiguousMessage: string;
  redactionSecrets?: readonly string[];
}): Promise<never> {
  try {
    const updated = await markReconcilePending(db, {
      rowId: args.row.id,
      outboxEvent: buildPrOperationSettledOutboxEvent({
        distinctId: args.distinctId,
        intent: args.intent,
        outcome: 'ambiguous',
        reconcileResult: 'unresolved',
        startedAt: args.startedAt,
      }),
    });
    if (!updated || updated.status !== 'reconcile_pending') {
      throw new Error('markReconcilePending did not leave the row reconcile_pending');
    }
  } catch (error) {
    logLedgerFailure(
      'Failed to mark PR operation ledger row reconcile-pending',
      error,
      args.redactionSecrets
    );
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: OPERATION_PERSISTENCE_FAILED_MESSAGE,
      cause: error,
    });
  }
  throw new TRPCError({ code: 'CONFLICT', message: args.ambiguousMessage });
}

/**
 * Coarse ledger outcome code derived from the classified tRPC error. Internal
 * failures are recorded as `internal_error` and genuinely unknown codes as
 * `unclassified` — never as a client rejection.
 */
export function outcomeCodeFromTrpcError(error: unknown): string {
  if (error instanceof TRPCError) {
    switch (error.code) {
      case 'NOT_FOUND':
        return 'not_found';
      case 'PRECONDITION_FAILED':
        return 'precondition_failed';
      case 'TOO_MANY_REQUESTS':
        return 'too_many_requests';
      case 'FORBIDDEN':
        return 'forbidden';
      case 'CONFLICT':
        return 'conflict';
      case 'BAD_REQUEST':
        return 'bad_request';
      case 'INTERNAL_SERVER_ERROR':
        return 'internal_error';
      default:
        return 'unclassified';
    }
  }
  return 'unclassified';
}

/**
 * Whether a classified failure leaves the effect's presence unknown. A
 * retryable failure (BAD_GATEWAY) may have committed; for merge, a NOT_FOUND
 * is a read failure (the merge begins with an authoritative read), never a
 * confirmed rejection.
 */
export function isAmbiguousPrLedgerFailure(error: TRPCError, intent: PrLedgerIntent): boolean {
  if (error.code === 'BAD_GATEWAY') return true;
  return intent === 'merge' && error.code === 'NOT_FOUND';
}

/** Replays a terminal row: only `completed`/`no_op` may replay a canonical result. */
export function replaySettledPrRow<T>(
  row: OperationLedgerRow,
  parseCanonical?: (raw: unknown) => T
): ReplayedResult<T> {
  if (row.status === 'completed' || row.status === 'no_op') {
    if (!parseCanonical) {
      return { ...(row.canonical_result ?? {}), replayed: true } as ReplayedResult<T>;
    }
    let parsed: T;
    try {
      parsed = parseCanonical(row.canonical_result);
    } catch (error) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: OPERATION_RESULT_UNREADABLE_MESSAGE,
        cause: error,
      });
    }
    return Object.assign({}, parsed, { replayed: true } as const);
  }
  // A settled `failed` row cannot be recovered under the same key: surface a
  // non-retryable typed rejection so the client starts a fresh intent.
  throw new TRPCError({ code: 'BAD_REQUEST', message: OPERATION_REPLAY_FAILED_MESSAGE });
}

/**
 * Ledger orchestration for a PR mutation:
 * - `admitted`: run the effect and settle completed / failed / reconcile-pending.
 * - `duplicate_settled`: replay the canonical result marked replayed.
 * - `duplicate_in_flight` / `duplicate_reconcile_in_progress`: CONFLICT
 *   `operation_in_progress` (never re-execute).
 * - `takeover` / `duplicate_reconcile_pending`: reconcile before any effect.
 * - `organization_mismatch`: CONFLICT `operation_key_reuse_mismatch`.
 *
 * The ledger identity is `(user, domain, operation_key)`, so the row is
 * compared against the request's intent and resource identity before ANY
 * outcome is honored; a mismatch refuses key reuse with no effect and no
 * replay of the old canonical result.
 */
export async function runPrLedgerMutation<T>(args: {
  userId: string;
  intent: PrLedgerIntent;
  operationKey: string;
  resourceKey: string;
  execute: (row: OperationLedgerRow) => Promise<T>;
  reconcile: (row: OperationLedgerRow) => Promise<T | ReplayedResult<T>>;
  parseCanonical?: (raw: unknown) => T;
}): Promise<T | ReplayedResult<T>> {
  const admission = await admitOperation(db, {
    userId: args.userId,
    domain: PR_LEDGER_DOMAIN,
    intent: args.intent,
    operationKey: args.operationKey,
    resourceKey: args.resourceKey,
    taxonomy: 'reconcile-first',
    leaseSeconds: PR_LEDGER_LEASE_SECONDS,
  });

  if (admission.admission === 'organization_mismatch') {
    throw new TRPCError({ code: 'CONFLICT', message: OPERATION_KEY_REUSE_MISMATCH_MESSAGE });
  }

  if (admission.row.intent !== args.intent || admission.row.resource_key !== args.resourceKey) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
    });
  }

  switch (admission.admission) {
    case 'admitted':
      return args.execute(admission.row);
    case 'duplicate_settled':
      return replaySettledPrRow(admission.row, args.parseCanonical);
    case 'duplicate_in_flight':
    case 'duplicate_reconcile_in_progress':
      throw new TRPCError({ code: 'CONFLICT', message: OPERATION_IN_PROGRESS_MESSAGE });
    case 'takeover':
    case 'duplicate_reconcile_pending':
      return args.reconcile(admission.row);
  }
}
