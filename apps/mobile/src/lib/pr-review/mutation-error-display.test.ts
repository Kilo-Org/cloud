import { describe, expect, it, vi } from 'vitest';

import { classifyPrReviewMutationError } from '@/lib/pr-review/classify-pr-review-query-state';
import {
  mutationErrorDisplay,
  mutationErrorDisplayFromError,
} from '@/lib/pr-review/mutation-error-display';
import {
  PR_OPERATION_AMBIGUOUS_MESSAGE,
  PR_OPERATION_PERSISTENCE_FAILED_MESSAGE,
} from '@/lib/pr-review/merge/pr-operation-ledger';

// `mutation-error-display` imports the ambiguous-marker constant from the PR
// operation-ledger helpers, which import `expo-crypto` (and transitively
// react-native). Mock it so this pure suite stays node-only, same as the
// other ledger pure tests.
vi.mock('expo-crypto', () => ({
  randomUUID: () => 'not-used-in-pure-tests',
}));

function makeError(code: string, message: string): Error {
  const error = new Error(message);
  Object.assign(error, { data: { code } });
  return error;
}

describe('mutationErrorDisplay', () => {
  it('passes the server-provided forbidden message through verbatim on both surfaces', () => {
    const serverMessage =
      "The Kilo GitHub App can't write to this repository. An owner of the repository's organization must install the Kilo app (or approve its updated permissions), then try again.";
    const classification = classifyPrReviewMutationError(makeError('FORBIDDEN', serverMessage));
    expect(mutationErrorDisplay('composer', classification)).toEqual({
      kind: 'forbidden',
      message: serverMessage,
    });
    expect(mutationErrorDisplay('submit', classification)).toEqual({
      kind: 'forbidden',
      message: serverMessage,
    });
  });

  it('shows the verify-before-retry copy inline (no generic retryable message) for an ambiguous submit-review', () => {
    // The ledger's ambiguous outcome means the effect may have committed: the
    // inline error must pass the marker through verbatim — NOT the generic
    // "check your connection" retryable copy — on both surfaces.
    const ambiguous = new Error(PR_OPERATION_AMBIGUOUS_MESSAGE);
    const classification = classifyPrReviewMutationError(ambiguous);
    expect(classification).toEqual({ kind: 'retryable' });
    expect(mutationErrorDisplay('submit', classification, { rawError: ambiguous })).toEqual({
      kind: 'retryable',
      message: PR_OPERATION_AMBIGUOUS_MESSAGE,
    });
    expect(mutationErrorDisplay('composer', classification, { rawError: ambiguous })).toEqual({
      kind: 'retryable',
      message: PR_OPERATION_AMBIGUOUS_MESSAGE,
    });
    // The convenience wrapper classifies then selects the same inline copy.
    expect(mutationErrorDisplayFromError('submit', ambiguous)).toEqual({
      kind: 'retryable',
      message: PR_OPERATION_AMBIGUOUS_MESSAGE,
    });
  });

  it('maps the persistence-failure marker to the retry-blocking kind with the localized copy', () => {
    // The reconcile-pending persistence failure must never offer a retry CTA:
    // it maps to the retry-blocking bad-request kind with the localized
    // not-recorded copy (NOT the raw wire marker or surface validation copy), on
    // both surfaces.
    const persistenceFailed = new Error(PR_OPERATION_PERSISTENCE_FAILED_MESSAGE);
    const classification = classifyPrReviewMutationError(persistenceFailed);
    expect(classification).toEqual({ kind: 'retryable' });
    expect(
      mutationErrorDisplay('composer', classification, { rawError: persistenceFailed })
    ).toEqual({
      kind: 'bad-request',
      message: 'We could not record this action. Please try again later.',
    });
    expect(mutationErrorDisplay('submit', classification, { rawError: persistenceFailed })).toEqual(
      {
        kind: 'bad-request',
        message: 'We could not record this action. Please try again later.',
      }
    );
    expect(mutationErrorDisplayFromError('submit', persistenceFailed)).toEqual({
      kind: 'bad-request',
      message: 'We could not record this action. Please try again later.',
    });
  });

  it('uses the surface-specific bad-request inline message', () => {
    const classification = classifyPrReviewMutationError(
      makeError('BAD_REQUEST', 'Cannot approve your own pull request')
    );
    expect(mutationErrorDisplay('composer', classification)).toEqual({
      kind: 'bad-request',
      message:
        "This comment can't be posted. The selected line may have changed, or the PR may have been updated.",
    });
    expect(mutationErrorDisplay('submit', classification)).toEqual({
      kind: 'bad-request',
      message:
        "This review can't be submitted as is. The PR may have changed, or you can't review your own pull request.",
    });
  });

  it('uses the edit-comment bad-request copy for the own-comment edit surface', () => {
    // The own-comment edit sheet rejects a body the server will no longer
    // accept with the "can't be edited" copy, not the composer's post copy.
    const classification = classifyPrReviewMutationError(
      makeError('BAD_REQUEST', 'Comment is too long')
    );
    expect(mutationErrorDisplay('edit-comment', classification)).toEqual({
      kind: 'bad-request',
      message: "This comment can't be edited. It may have been deleted.",
    });
    expect(
      mutationErrorDisplayFromError('edit-comment', makeError('BAD_REQUEST', 'Comment is too long'))
    ).toEqual({
      kind: 'bad-request',
      message: "This comment can't be edited. It may have been deleted.",
    });
  });

  it('maps a provider 404 to the terminal edit-comment copy', () => {
    // GitHub 404s a comment that no longer exists. The edit sheet must show
    // the deleted-comment copy with Save down (the `not-found` kind), not the
    // retryable fall-through its classifier yields for NOT_FOUND.
    const gone = makeError('NOT_FOUND', 'PR not found, you do not have access');
    expect(classifyPrReviewMutationError(gone)).toEqual({ kind: 'retryable' });
    expect(mutationErrorDisplayFromError('edit-comment', gone)).toEqual({
      kind: 'not-found',
      message: "This comment can't be edited. It may have been deleted.",
    });
    // Other surfaces keep the retryable fall-through: their 404s are outside
    // the own-comment edit slice, and the localized copy replaces the raw text.
    expect(mutationErrorDisplayFromError('composer', gone)).toEqual({
      kind: 'retryable',
      message: 'Could not post comment.',
    });
  });

  it('words the submit bad-request copy after the connected provider when a term rides', () => {
    // s6f: a rejected review submit on a GitLab merge request must never read
    // "pull request". The provider arm passes the translated noun as `term`;
    // GitHub (no term) keeps the exact pre-s6 copy asserted above.
    const classification = classifyPrReviewMutationError(
      makeError('BAD_REQUEST', 'You cannot perform the requested action')
    );
    expect(mutationErrorDisplay('submit', classification, { term: 'merge request' })).toEqual({
      kind: 'bad-request',
      message:
        "This review can't be submitted as is. The merge request may have changed, or you can't review your own merge request.",
    });
    // The convenience wrapper forwards the term too.
    expect(
      mutationErrorDisplayFromError(
        'submit',
        makeError('BAD_REQUEST', 'You cannot perform the requested action'),
        'merge request'
      )
    ).toEqual({
      kind: 'bad-request',
      message:
        "This review can't be submitted as is. The merge request may have changed, or you can't review your own merge request.",
    });
    // The composer surface keeps its own copy even with a term.
    expect(mutationErrorDisplay('composer', classification, { term: 'merge request' })).toEqual({
      kind: 'bad-request',
      message:
        "This comment can't be posted. The selected line may have changed, or the PR may have been updated.",
    });
  });

  it('keeps reconnect copy fixed on both surfaces', () => {
    const classification = classifyPrReviewMutationError(
      makeError('PRECONDITION_FAILED', 'revoked')
    );
    expect(mutationErrorDisplay('composer', classification)).toEqual({
      kind: 'reconnect',
      message: 'GitHub connection expired.',
    });
    expect(mutationErrorDisplay('submit', classification)).toEqual({
      kind: 'reconnect',
      message: 'GitHub connection expired.',
    });
  });

  it('keeps retryable kinds with surface-appropriate messages', () => {
    const networkError = new Error('Network request failed');
    const classification = classifyPrReviewMutationError(networkError);
    // The raw transport text never reaches the inline box: the retryable
    // fall-through shows the surface's localized copy.
    expect(mutationErrorDisplay('composer', classification, { rawError: networkError })).toEqual({
      kind: 'retryable',
      message: 'Could not post comment.',
    });
    expect(mutationErrorDisplay('composer', classification)).toEqual({
      kind: 'retryable',
      message: 'Could not post comment.',
    });
    expect(mutationErrorDisplay('submit', classification, { rawError: networkError })).toEqual({
      kind: 'retryable',
      message: 'Could not submit review. Check your connection and try again.',
    });
    expect(
      mutationErrorDisplay('edit-comment', classification, { rawError: networkError })
    ).toEqual({
      kind: 'retryable',
      message: "Couldn't save your comment. Check your connection and try again.",
    });
  });

  it('maps a typed rate limit to the localized wait copy on every surface', () => {
    // The server's "try again in about N minutes" line is English-only; the
    // inline box shows the localized wait copy instead, on every surface.
    const rateLimited = makeError('TOO_MANY_REQUESTS', 'GitHub rate limit reached. Try again.');
    expect(mutationErrorDisplayFromError('composer', rateLimited)).toEqual({
      kind: 'retryable',
      message: 'Too many requests. Please try again later.',
    });
    expect(mutationErrorDisplayFromError('edit-comment', rateLimited)).toEqual({
      kind: 'retryable',
      message: 'Too many requests. Please try again later.',
    });
    expect(mutationErrorDisplayFromError('submit', rateLimited)).toEqual({
      kind: 'retryable',
      message: 'Too many requests. Please try again later.',
    });
  });

  it('shows the localized edit-comment copy for a typed gateway failure', () => {
    // BAD_GATEWAY carries raw provider text; the edit sheet shows the
    // localized copy instead.
    const gateway = makeError(
      'BAD_GATEWAY',
      'The connected provider could not be reached. Try again.'
    );
    expect(mutationErrorDisplayFromError('edit-comment', gateway)).toEqual({
      kind: 'retryable',
      message: "Couldn't save your comment. Check your connection and try again.",
    });
  });

  it('maps a typed conflict to the localized conflict copy', () => {
    // A conflict means the PR moved under the writer, not a transport
    // problem: connection copy would misdiagnose it.
    const conflict = makeError('CONFLICT', 'GitHub reported a conflict for this PR');
    expect(mutationErrorDisplayFromError('composer', conflict)).toEqual({
      kind: 'retryable',
      message: 'This changed while you were working on it. Reload it and try again.',
    });
    expect(mutationErrorDisplayFromError('edit-comment', conflict)).toEqual({
      kind: 'retryable',
      message: 'This changed while you were working on it. Reload it and try again.',
    });
    expect(mutationErrorDisplayFromError('submit', conflict)).toEqual({
      kind: 'retryable',
      message: 'This changed while you were working on it. Reload it and try again.',
    });
  });

  it('mutationErrorDisplayFromError classifies then selects', () => {
    const serverMessage = 'Repository was archived so is read-only.';
    expect(
      mutationErrorDisplayFromError('composer', makeError('FORBIDDEN', serverMessage))
    ).toEqual({
      kind: 'forbidden',
      message: serverMessage,
    });
  });

  it('names the connected provider in the reconnect copy', () => {
    const revoked = makeError('PRECONDITION_FAILED', 'revoked');
    const classification = classifyPrReviewMutationError(revoked);
    expect(classification.kind).toBe('reconnect');

    // GitHub (and a surface that carries no platform) keeps the exact copy.
    expect(mutationErrorDisplay('submit', classification)).toEqual({
      kind: 'reconnect',
      message: 'GitHub connection expired.',
    });
    expect(mutationErrorDisplay('submit', classification, { platform: 'github' })).toEqual({
      kind: 'reconnect',
      message: 'GitHub connection expired.',
    });

    // A provider surface names its own connection, matching the notice it
    // renders below the status.
    expect(mutationErrorDisplay('submit', classification, { platform: 'gitlab' })).toEqual({
      kind: 'reconnect',
      message: 'GitLab connection expired',
    });
    expect(mutationErrorDisplay('composer', classification, { platform: 'bitbucket' })).toEqual({
      kind: 'reconnect',
      message: 'Bitbucket connection expired',
    });
  });
});
