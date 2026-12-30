import 'server-only';

import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';

import { db } from '@kilocode/web-shared/lib/drizzle';
import type { OperationLedgerRow } from '@kilocode/db/schema';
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
import {
  admitOperation,
  markReconcilePending,
  recordOperationAcceptance,
  settleOperation,
} from '@kilocode/db/operation-ledger';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';

/** Shared `pr`-domain identity and lease for every PR review router. */
export const PR_LEDGER_DOMAIN = 'pr' as const;
export const PR_LEDGER_LEASE_SECONDS = 120;

export type ReplayedResult<T> = T & { replayed: true };

/** Hash of the shared intent fingerprint, truncated to the stored 16-hex form. */
export function prLedgerFingerprint(
  intent: PrLedgerIntent,
  input: Record<string, unknown>
): string {
  return createHash('sha256').update(prIntentFingerprint(intent, input)).digest('hex').slice(0, 16);
}

/**
 * The GitHub PR ledger resource identity: `owner/repo#number` plus the intent
 * fingerprint. Exported from the router entrypoint for existing callers/tests.
 */
export function prLedgerResourceKey(
  intent: PrLedgerIntent,
  input: Record<string, unknown>
): string {
  return `${String(input.owner)}/${String(input.repo)}#${String(input.number)}::${prLedgerFingerprint(
    intent,
    input
  )}`;
}

/**
 * Canonical ledger outcome code derived from the classified tRPC error. Every
 * code is named explicitly so an internal failure is recorded as
 * `internal_error`, never as a client rejection, and a failure no layer
 * classified is `unclassified`.
 */
export function outcomeCodeFromTrpcError(
  error: unknown,
  options?: { headMoved?: boolean }
): string {
  if (options?.headMoved) return 'head_moved';
  if (!(error instanceof TRPCError)) return 'unclassified';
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

/**
 * Whether a classified failure leaves the effect's presence unknown. A
 * retryable BAD_GATEWAY may have committed. A merge NOT_FOUND is ambiguous only
 * when the write path ran an authoritative pre-merge read first; a direct merge
 * call's 404 is a deterministic rejection.
 */
export function isAmbiguousPrLedgerFailure(
  error: TRPCError,
  intent: PrLedgerIntent,
  options?: { mergePreRead?: boolean }
): boolean {
  if (error.code === 'BAD_GATEWAY') return true;
  return intent === 'merge' && error.code === 'NOT_FOUND' && options?.mergePreRead === true;
}

function logLedgerFailure(
  message: string,
  error: unknown,
  redactionSecrets: readonly string[]
): void {
  console.error(`${message}: ${sanitizeErrorForTelemetry(error, redactionSecrets).message}`);
}

/**
 * Best-effort ledger write, reserved for FAILED-status settles and
 * reconcile-pending evidence. The caller is already surfacing a typed failure,
 * so a ledger write that fails here must never mask the primary outcome.
 */
export async function bestEffortPrLedgerWrite(
  work: () => Promise<unknown>,
  redactionSecrets: readonly string[] = []
): Promise<void> {
  try {
    await work();
  } catch (error) {
    logLedgerFailure('Failed to write PR operation ledger row', error, redactionSecrets);
  }
}

/**
 * Settles a provider-confirmed outcome as `completed`. A settle failure must
 * never be swallowed: canonical evidence is preserved on the still
 * non-terminal row and a retryable server error is thrown instead of a false
 * "did not complete" for a committed write.
 */
export async function settleCompletedPrLedgerRow(args: {
  row: OperationLedgerRow;
  intent: PrLedgerIntent;
  distinctId: string;
  startedAt: number;
  canonicalResult: Record<string, unknown>;
  providerRef?: string | null;
  reconcileResult?: 'confirmed_completed';
  redactionSecrets?: readonly string[];
}): Promise<void> {
  const redactionSecrets = args.redactionSecrets ?? [];
  try {
    const result = await settleOperation(db, {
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
    if (!result.settled) {
      throw new Error('settleOperation did not persist the completed outcome');
    }
  } catch (error) {
    await bestEffortPrLedgerWrite(
      () =>
        recordOperationAcceptance(db, {
          rowId: args.row.id,
          providerRef: args.providerRef ?? null,
          canonicalResult: args.canonicalResult,
        }),
      redactionSecrets
    );
    logLedgerFailure('Failed to settle completed PR operation ledger row', error, redactionSecrets);
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: OPERATION_SETTLE_FAILED_MESSAGE,
      cause: error,
    });
  }
}

/** Best-effort `failed` settle; the caller is already surfacing a typed rejection. */
export async function settleFailedPrLedgerRow(args: {
  row: OperationLedgerRow;
  intent: PrLedgerIntent;
  distinctId: string;
  startedAt: number;
  outcomeCode: string;
  reconcileResult?: 'confirmed_absent';
  redactionSecrets?: readonly string[];
}): Promise<void> {
  await bestEffortPrLedgerWrite(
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
 * Marks a PR ledger row `reconcile_pending` and then throws the platform's
 * ambiguous CONFLICT — never returns. If persistence fails the row stays
 * `admitted`, so the distinct non-retryable persistence error is thrown
 * instead of the ambiguous marker.
 */
export async function failPrLedgerRowAmbiguous(args: {
  row: OperationLedgerRow;
  intent: PrLedgerIntent;
  distinctId: string;
  startedAt: number;
  ambiguousMessage: string;
  redactionSecrets?: readonly string[];
}): Promise<never> {
  const redactionSecrets = args.redactionSecrets ?? [];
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
      redactionSecrets
    );
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: OPERATION_PERSISTENCE_FAILED_MESSAGE,
      cause: error,
    });
  }
  throw new TRPCError({ code: 'CONFLICT', message: args.ambiguousMessage });
}

/** Replays a terminal row: only `completed`/`no_op` may replay a canonical result. */
export function replaySettledPrLedgerRow<T>(
  row: OperationLedgerRow,
  parseCanonical: (raw: unknown) => T
): ReplayedResult<T> {
  if (row.status === 'completed' || row.status === 'no_op') {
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

export type PrLedgerMutationArgs<T> = {
  userId: string;
  /** Organization scope for organization-owned provider writes. */
  orgId?: string | null;
  intent: PrLedgerIntent;
  operationKey: string;
  /** Domain resource identity. Never enters analytics. */
  resourceKey: string;
  /** Runs the effect under an already-admitted row. */
  execute: (row: OperationLedgerRow) => Promise<T>;
  /** Reconciles a same-key retry before any effect. */
  reconcile: (row: OperationLedgerRow) => Promise<T | ReplayedResult<T>>;
  /** Validates a settled row's stored canonical result into this intent's result. */
  parseCanonical: (raw: unknown) => T;
};

/**
 * Ledger admission state machine shared by every PR mutation:
 * - `admitted`: run the effect and settle completed / failed / reconcile-pending.
 * - `duplicate_settled`: replay the sanitized canonical result marked replayed.
 * - `duplicate_in_flight` / `duplicate_reconcile_in_progress`: CONFLICT
 *   `operation_in_progress` (never re-execute).
 * - `takeover` / `duplicate_reconcile_pending`: reconcile before any effect.
 * - `organization_mismatch` / `identity_mismatch`: CONFLICT
 *   `operation_key_reuse_mismatch`; the row is refused before any lease claim.
 *
 * Before ANY outcome is honored the row is compared against the request's
 * intent and resource identity; a mismatch refuses the key reuse with no
 * effect and no replay of the old canonical result.
 */
export async function runPrLedgerMutation<T>(
  args: PrLedgerMutationArgs<T>
): Promise<T | ReplayedResult<T>> {
  const admission = await admitOperation(db, {
    userId: args.userId,
    orgId: args.orgId ?? null,
    domain: PR_LEDGER_DOMAIN,
    intent: args.intent,
    operationKey: args.operationKey,
    resourceKey: args.resourceKey,
    expectedIdentity: { intent: args.intent, resourceKey: args.resourceKey },
    taxonomy: 'reconcile-first',
    leaseSeconds: PR_LEDGER_LEASE_SECONDS,
  });

  if (
    admission.admission === 'organization_mismatch' ||
    admission.admission === 'identity_mismatch'
  ) {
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
      return replaySettledPrLedgerRow(admission.row, args.parseCanonical);
    case 'duplicate_in_flight':
    case 'duplicate_reconcile_in_progress':
      throw new TRPCError({ code: 'CONFLICT', message: OPERATION_IN_PROGRESS_MESSAGE });
    case 'takeover':
    case 'duplicate_reconcile_pending':
      return args.reconcile(admission.row);
  }
}
