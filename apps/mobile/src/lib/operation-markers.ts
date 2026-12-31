// Intent-agnostic pieces of the operation ledger (P1-A-08). Every ledgered
// mutation — PR review, security sync, finding dismissal, session spawn —
// hoists one operation key per intent and receives the same raw server markers.
//
// Only the RAW markers live here. The user-facing copy for each marker is
// per-surface by design, so each surface maps these markers onto its own
// message instead of sharing one.
//
// This module is pure on purpose: no React and no native imports, so a pure
// Node test of any ledger helper can load it without a stub.

/**
 * The ledger rejected a same-key request while the first one is still in
 * flight. Re-exported from the shared wire contract so app modules keep one
 * import site for raw ledger markers.
 */
import {
  CREATION_IN_PROGRESS_MESSAGE,
  OPERATION_IN_PROGRESS_MESSAGE,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
} from '@kilocode/session-ingest-contracts';
import {
  OPERATION_PERSISTENCE_FAILED_MESSAGE,
  OPERATION_REPLAY_FAILED_MESSAGE,
  OPERATION_SETTLE_FAILED_MESSAGE,
} from '@kilocode/app-shared/pr-review';

export {
  CREATION_IN_PROGRESS_MESSAGE,
  OPERATION_IN_PROGRESS_MESSAGE,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
};

/** True when the failure is the in-flight duplicate marker. */
export function isOperationInProgress(error: unknown): boolean {
  return error instanceof Error && error.message === OPERATION_IN_PROGRESS_MESSAGE;
}

/**
 * The shared ledger wire markers' retryability decision: true keeps the
 * operation key for a same-key retry, false retires/rotates it, null leaves the
 * decision to the surface (non-Error or surface-specific/unrecognised error).
 */
export function sharedOperationLedgerRetryable(error: unknown): boolean | null {
  if (!(error instanceof Error)) {
    return null;
  }
  switch (error.message) {
    case OPERATION_KEY_REUSE_MISMATCH_MESSAGE:
    case OPERATION_REPLAY_FAILED_MESSAGE:
    case OPERATION_PERSISTENCE_FAILED_MESSAGE: {
      return false;
    }
    case OPERATION_IN_PROGRESS_MESSAGE:
    case OPERATION_SETTLE_FAILED_MESSAGE: {
      return true;
    }
    default: {
      return null;
    }
  }
}
