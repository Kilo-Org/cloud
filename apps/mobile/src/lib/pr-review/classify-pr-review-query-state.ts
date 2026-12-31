// Pure classification of a tRPC query error for the PR Review Overview /
// Checks surfaces. The PR review surface has a slightly different error
// matrix than the rest of the app: PRECONDITION_FAILED is treated as a
// configuration/connect-state problem (the user must reopen the connect
// flow rather than retry the request), and the App Store rules forbid
// any retryable UI on permanent permission errors.
//
// Lives in `lib/pr-review/` so screens (and their unit tests) can import
// the same decision tree. No React, no react-query, no expo modules —
// that keeps it testable in plain Node.

import { TERMS_REQUIRED_MESSAGE } from '@kilocode/app-shared/pr-review';
import { i18n } from '@/i18n';
import { servedAnswer } from '@/lib/query/read-failure-variant';
import { isControlPlaneTimeout, readTrpcErrorField } from '@/lib/trpc-error';

export type PrReviewQueryState =
  | {
      /**
       * The read never reached the server: the app has confirmed it is offline,
       * or the request failed before any server answer. The caller paints the
       * connection's own wording with Retry — never the server's copy, which
       * would blame the backend for the device's missing network.
       */
      kind: 'offline';
    }
  | {
      /**
       * The fetch failed with a transient error (network, 5xx, etc.). The
       * caller should render `QueryError` with a Retry CTA.
       */
      kind: 'retryable';
    }
  | {
      /**
       * The fetch failed with a tRPC code the user can't recover from by
       * retrying (e.g. they don't have access to this PR). The caller
       * should render a terminal permission message with NO CTA.
       */
      kind: 'permission';
    }
  | {
      /**
       * The PR / checks were not found. The caller should render the
       * "PR unavailable" empty state with a single CTA pointing at the
       * Kilo GitHub App install flow, and NO retry.
       */
      kind: 'not-found';
    }
  | {
      /**
       * The connect gate's own precondition check failed. The reviewer
       * is most likely disconnected or revoked, so the caller should
       * surface a reconnect CTA rather than a generic retry — retrying
       * the same query without fixing the underlying connection will
       * keep failing in the same way.
       */
      kind: 'reconnect';
    }
  | {
      /**
       * The read failed with BAD_GATEWAY: the review read path returned a
       * retryable gateway failure — the authorization layer in front of
       * GitHub is temporarily unavailable, GitHub itself answered 5xx, or
       * the provider read layer reported a retryable transport failure.
       * The caller should render its own unavailable state with a retry
       * CTA instead of the generic server-error copy.
       */
      kind: 'service-unavailable';
    };

export function classifyPrReviewQueryState(error: unknown): PrReviewQueryState {
  const code = readTrpcErrorField(error, 'code');
  // A client-side deadline is a slow but reachable server: it carries no code
  // and no status, so the connection rule below would blame the network for a
  // read the app itself gave up on. Retryable is what a second attempt fixes.
  if (isControlPlaneTimeout(error)) {
    return { kind: 'retryable' };
  }
  // A read that never reached the server is the connection, not the backend.
  // `servedAnswer` is the rule the rest of the app classifies with: a tRPC
  // envelope carrying a code, or an HTTP status, proves the server answered —
  // and a `TRPCClientError` wrapped around a failed fetch has neither. A bare
  // top-level `code` still carries a verdict (`{ code: 'FORBIDDEN' }`), so the
  // code is read first and only a code-less, answer-less error is the
  // connection. Checked before the code table so an offline inbox never reads
  // "Something went wrong on our end".
  if (code === undefined && !servedAnswer(error)) {
    return { kind: 'offline' };
  }
  if (code === 'PRECONDITION_FAILED') {
    return { kind: 'reconnect' };
  }
  if (code === 'NOT_FOUND') {
    return { kind: 'not-found' };
  }
  if (code === 'FORBIDDEN') {
    return { kind: 'permission' };
  }
  if (code === 'UNAUTHORIZED') {
    return { kind: 'reconnect' };
  }
  if (code === 'BAD_GATEWAY') {
    return { kind: 'service-unavailable' };
  }
  return { kind: 'retryable' };
}

/**
 * Error kinds that may keep previously loaded PR data on screen when a
 * background refetch fails. Every other kind is terminal for the current
 * query state, even if an earlier read left data behind.
 */
const CACHED_DATA_RETAINED_KINDS: ReadonlySet<PrReviewQueryState['kind']> = new Set([
  'retryable',
  'service-unavailable',
  'offline',
]);

/**
 * Whether a failed PR query of the given kind may keep previously loaded data
 * on screen. The single source of truth for cached-data retention, shared by
 * `resolvePrReviewQueryFailure` and the PR review tabs.
 */
export function prReviewQueryKeepsCachedData(kind: PrReviewQueryState['kind']): boolean {
  return CACHED_DATA_RETAINED_KINDS.has(kind);
}

export type PrReviewQueryFailure = {
  readonly state: PrReviewQueryState;
  /** Whether the failure may keep cached data rendered instead of an error body. */
  readonly keepsCachedData: boolean;
  /**
   * Whether the failure replaces the loaded body and disables request-dependent
   * controls (header actions, Files/Discussion tabs).
   */
  readonly loadFailed: boolean;
};

/**
 * Single decision for a failed PR overview query, shared by the screen shell
 * and the overview body so header actions, tabs, and error rendering always
 * agree on whether cached data is retained and whether the load failed.
 */
export function resolvePrReviewQueryFailure(
  error: unknown,
  hasCachedData: boolean
): PrReviewQueryFailure {
  const state = classifyPrReviewQueryState(error);
  const keepsCachedData = prReviewQueryKeepsCachedData(state.kind);
  return {
    state,
    keepsCachedData,
    loadFailed: !hasCachedData || !keepsCachedData,
  };
}

type PrReviewMutationErrorState =
  | {
      /**
       * The mutation failed with a transient error (network, 5xx, rate
       * limit, etc.). The caller should keep the retry affordance
       * available.
       */
      kind: 'retryable';
    }
  | {
      /**
       * The mutation failed with a validation / 422-class error (e.g.
       * approving your own PR or a stale comment line). The caller should
       * show a specific inline message and remove the retry affordance;
       * the user must change the input or event before submitting again.
       */
      kind: 'bad-request';
      /** Original error message, suitable for logging but not the UI. */
      message: string;
    }
  | {
      /**
       * The mutation failed with a permanent permission error. The
       * caller should show a specific inline message and remove the
       * retry affordance; no retry can succeed.
       */
      kind: 'forbidden';
      message: string;
    }
  | {
      /**
       * The mutation failed because the GitHub authorization is no
       * longer valid. The caller should remove the retry affordance and
       * surface a reconnect CTA that invalidates the gate's auth query.
       */
      kind: 'reconnect';
      message: string;
    }
  | {
      /**
       * The mutation failed because the user has not accepted the current
       * UGC Terms. The caller should surface the Terms gate (not a
       * reconnect CTA) so the user can accept and retry.
       */
      kind: 'terms-required';
      message: string;
    };

export function classifyPrReviewMutationError(error: unknown): PrReviewMutationErrorState {
  const code = readTrpcErrorField(error, 'code');
  if (code === 'BAD_REQUEST') {
    return {
      kind: 'bad-request',
      message: error instanceof Error ? error.message : 'Bad request',
    };
  }
  if (code === 'FORBIDDEN') {
    return {
      kind: 'forbidden',
      message: error instanceof Error ? error.message : i18n.t('prReview.operation.forbidden'),
    };
  }
  if (
    code === 'PRECONDITION_FAILED' &&
    readTrpcErrorField(error, 'message') === TERMS_REQUIRED_MESSAGE
  ) {
    return { kind: 'terms-required', message: TERMS_REQUIRED_MESSAGE };
  }
  if (code === 'PRECONDITION_FAILED' || code === 'UNAUTHORIZED') {
    return {
      kind: 'reconnect',
      message: error instanceof Error ? error.message : 'GitHub connection expired',
    };
  }
  return { kind: 'retryable' };
}
