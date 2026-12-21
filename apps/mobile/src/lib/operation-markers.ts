// Intent-agnostic pieces of the operation ledger (P1-A-08). Every ledgered
// mutation — PR review, security sync, finding dismissal, session spawn —
// hoists one operation key per intent and receives the same raw server markers.
//
// The RAW markers are canonical in `@kilocode/app-shared` and re-exported
// here. The user-facing copy for each marker is per-surface by design, so each
// surface maps these markers onto its own message instead of sharing one.
//
// This module is pure on purpose: no React and no native imports, so a pure
// Node test of any ledger helper can load it without a stub.

import {
  OPERATION_IN_PROGRESS_MESSAGE,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
} from '@kilocode/app-shared/pr-review';

export { OPERATION_IN_PROGRESS_MESSAGE, OPERATION_KEY_REUSE_MISMATCH_MESSAGE };

/** True when the failure is the in-flight duplicate marker. */
export function isOperationInProgress(error: unknown): boolean {
  return error instanceof Error && error.message === OPERATION_IN_PROGRESS_MESSAGE;
}
