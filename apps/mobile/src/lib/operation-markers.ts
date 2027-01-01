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
 * True when the ledger rejected a reused operation key whose stored row belongs
 * to a different intent. The key can never be replayed, so it must be retired.
 */
export function isOperationKeyReuseMismatch(error: unknown): boolean {
  return error instanceof Error && error.message === OPERATION_KEY_REUSE_MISMATCH_MESSAGE;
}
