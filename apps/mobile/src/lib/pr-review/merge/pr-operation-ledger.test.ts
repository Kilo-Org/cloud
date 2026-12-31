// Pure tests for the PR operation ledger mobile helpers (P1-A-08c).
//
// This suite covers the error classification, the ledger-outcome →
// display-copy mapping, and the toast message selection without any React.
// `useHoistedOperationKey` is React state (useRef) and lives in
// `@/lib/operation-key`, covered by `operation-key.mounted.test.tsx`.

import { describe, expect, it } from 'vitest';

import {
  OPERATION_REPLAY_FAILED_MESSAGE,
  OPERATION_SETTLE_FAILED_MESSAGE,
} from '@kilocode/app-shared/pr-review';
import {
  OPERATION_IN_PROGRESS_MESSAGE,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
} from '@/lib/operation-markers';
import {
  isPrMutationRetryable,
  isPrOperationPersistenceFailed,
  mapPrOperationError,
  PR_OPERATION_AMBIGUOUS_MESSAGE,
  PR_OPERATION_PERSISTENCE_FAILED_MESSAGE,
  prOperationNotAdmittedError,
  prOperationToastMessage,
} from '@/lib/pr-review/merge/pr-operation-ledger';

const IN_PROGRESS = new Error(OPERATION_IN_PROGRESS_MESSAGE);
const AMBIGUOUS = new Error(PR_OPERATION_AMBIGUOUS_MESSAGE);
const PERSISTENCE_FAILED = new Error(PR_OPERATION_PERSISTENCE_FAILED_MESSAGE);

function trpcError(code: string, message: string): Error {
  const error = new Error(message);
  Object.assign(error, { data: { code, message } });
  return error;
}

describe('isPrOperationPersistenceFailed', () => {
  it('detects the persistence-failure marker distinctly from the other markers', () => {
    expect(isPrOperationPersistenceFailed(PERSISTENCE_FAILED)).toBe(true);
    expect(isPrOperationPersistenceFailed(AMBIGUOUS)).toBe(false);
    expect(isPrOperationPersistenceFailed(IN_PROGRESS)).toBe(false);
    expect(isPrOperationPersistenceFailed('string error')).toBe(false);
  });
});

describe('mapPrOperationError', () => {
  it.each([
    ['create-comment', 'Could not post comment.'],
    ['submit-review', 'Could not submit review. Check your connection and try again.'],
    ['reply', 'Could not reply.'],
    // A resolve/unresolve toggle is not a reply: the duplicate-operation toast
    // must name the thread action, never "Could not reply".
    ['resolve', 'Could not complete this action.'],
    ['merge', 'Could not merge pull request.'],
    ['pr-comment', 'Could not post comment.'],
  ] as const)(
    'maps operation_in_progress onto the existing %s retryable copy',
    (surface, expected) => {
      const mapped = mapPrOperationError(IN_PROGRESS, surface);
      expect(mapped).toBeInstanceOf(Error);
      expect(mapped.message).toBe(expected);
    }
  );

  it.each(['create-comment', 'submit-review', 'reply', 'resolve', 'merge', 'pr-comment'] as const)(
    'maps the ambiguous outcome onto the verify-before-retrying copy for %s',
    surface => {
      const mapped = mapPrOperationError(AMBIGUOUS, surface);
      expect(mapped).toBeInstanceOf(Error);
      expect(mapped.message).toBe(PR_OPERATION_AMBIGUOUS_MESSAGE);
    }
  );

  it.each(['create-comment', 'submit-review', 'reply', 'resolve', 'merge', 'pr-comment'] as const)(
    'maps the persistence-failure marker onto the terminal could-not-record copy for %s',
    surface => {
      const mapped = mapPrOperationError(PERSISTENCE_FAILED, surface);
      expect(mapped).toBeInstanceOf(Error);
      expect(mapped.message).toBe(PR_OPERATION_PERSISTENCE_FAILED_MESSAGE);
    }
  );

  it('passes every other error through unchanged (same identity)', () => {
    const original = trpcError('BAD_REQUEST', 'Cannot approve your own pull request');
    expect(mapPrOperationError(original, 'submit-review')).toBe(original);
    const retryable = new Error('Network request failed');
    expect(mapPrOperationError(retryable, 'create-comment')).toBe(retryable);
  });
});

describe('prOperationToastMessage', () => {
  it('returns the mapped surface copy for an in-progress marker', () => {
    expect(prOperationToastMessage(IN_PROGRESS, 'merge')).toBe('Could not merge pull request.');
  });

  it('returns the ambiguous copy for the ambiguous marker', () => {
    expect(prOperationToastMessage(AMBIGUOUS, 'reply')).toBe(PR_OPERATION_AMBIGUOUS_MESSAGE);
  });

  it('returns the terminal could-not-record copy for the persistence-failure marker', () => {
    expect(prOperationToastMessage(PERSISTENCE_FAILED, 'merge')).toBe(
      PR_OPERATION_PERSISTENCE_FAILED_MESSAGE
    );
  });

  it('returns the underlying message for a passthrough error', () => {
    expect(prOperationToastMessage(new Error('boom'), 'merge')).toBe('boom');
  });

  it('returns a fallback for non-Error values', () => {
    expect(prOperationToastMessage('not an error', 'merge')).toBe(
      'Could not complete this action.'
    );
  });
});

describe('isPrMutationRetryable (operation-key rotation policy)', () => {
  it('keeps the key on retryable ledger outcomes (in-progress, ambiguous)', () => {
    expect(isPrMutationRetryable(IN_PROGRESS)).toBe(true);
    expect(isPrMutationRetryable(AMBIGUOUS)).toBe(true);
  });

  it('keeps the key on network / 5xx / rate-limit retryable failures', () => {
    expect(isPrMutationRetryable(new Error('Network request failed'))).toBe(true);
    expect(isPrMutationRetryable(trpcError('INTERNAL_SERVER_ERROR', 'boom'))).toBe(true);
    expect(isPrMutationRetryable(trpcError('TIMEOUT', 'timeout'))).toBe(true);
    expect(isPrMutationRetryable(trpcError('TOO_MANY_REQUESTS', 'slow down'))).toBe(true);
  });

  it('regenerates the key on non-retryable failures (bad-request, forbidden, reconnect)', () => {
    expect(
      isPrMutationRetryable(trpcError('BAD_REQUEST', 'Cannot approve your own pull request'))
    ).toBe(false);
    expect(isPrMutationRetryable(trpcError('FORBIDDEN', 'no permission'))).toBe(false);
    expect(isPrMutationRetryable(trpcError('PRECONDITION_FAILED', 'reconnect'))).toBe(false);
    expect(isPrMutationRetryable(trpcError('UNAUTHORIZED', 'bad credentials'))).toBe(false);
  });

  it('regenerates the key on the persistence-failure marker even though it is INTERNAL_SERVER_ERROR', () => {
    // The server signals reconcile-pending persistence failure with an
    // INTERNAL_SERVER_ERROR marker. It must NOT be treated as a generic
    // retryable failure: the same key was never marked reconcile-pending, so a
    // same-key retry could re-execute a possibly-committed write.
    const persistenceError = trpcError(
      'INTERNAL_SERVER_ERROR',
      PR_OPERATION_PERSISTENCE_FAILED_MESSAGE
    );
    expect(isPrMutationRetryable(persistenceError)).toBe(false);
  });

  it('regenerates the key on a stale-head rejection, which the ledger has already settled', () => {
    // The provider router settles that row as `head_moved` / `already_closed`
    // with `confirmed_absent`, so the intent is over even though the code is a
    // CONFLICT; a generic conflict, e.g. a merge already running, is retryable.
    expect(
      isPrMutationRetryable(
        trpcError(
          'CONFLICT',
          'The merge request changed since it was loaded. Reload the merge request and try again.'
        )
      )
    ).toBe(false);
    expect(
      isPrMutationRetryable(trpcError('CONFLICT', 'The merge request was closed without merging.'))
    ).toBe(false);
    expect(isPrMutationRetryable(trpcError('CONFLICT', 'A merge is already running'))).toBe(true);
  });

  it('regenerates the key on the GitHub router’s settled-merge conflict', () => {
    // The GitHub reconcile settles the row the same way and throws this one
    // message (`github-pr-review-router.ts:829`, `:1481-1488`).
    expect(
      isPrMutationRetryable(trpcError('CONFLICT', 'GitHub reported a conflict for this PR'))
    ).toBe(false);
    // GitHub's own 405/409 text arrives unchanged (`errors.ts:162-163`) and the
    // same CONFLICT code also carries the live-lease and ambiguous markers, so a
    // raw conflict must keep its intent.
    expect(
      isPrMutationRetryable(
        trpcError('CONFLICT', 'Head branch was modified. Review and try the merge again.')
      )
    ).toBe(true);
  });

  it('regenerates the key on a refused admission, which no retry can satisfy', () => {
    const refusal = prOperationNotAdmittedError('Could not merge this pull request.');
    expect(isPrMutationRetryable(refusal)).toBe(false);
  });

  it('regenerates the key on shared ledger markers that retire the intent', () => {
    expect(isPrMutationRetryable(trpcError('CONFLICT', OPERATION_KEY_REUSE_MISMATCH_MESSAGE))).toBe(
      false
    );
    expect(isPrMutationRetryable(new Error(OPERATION_KEY_REUSE_MISMATCH_MESSAGE))).toBe(false);
    expect(
      isPrMutationRetryable(trpcError('INTERNAL_SERVER_ERROR', OPERATION_REPLAY_FAILED_MESSAGE))
    ).toBe(false);
  });

  it('keeps the key on the shared settle-failed marker', () => {
    expect(
      isPrMutationRetryable(trpcError('INTERNAL_SERVER_ERROR', OPERATION_SETTLE_FAILED_MESSAGE))
    ).toBe(true);
  });
});
