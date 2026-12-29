import {
  type CodeReviewStatus,
  getCodeReviewDisplayBehavior,
  isCodeReviewStatus,
  isInFlightReviewStatus,
  isTerminalReviewStatus,
} from '@kilocode/app-shared/code-review';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type TFunction } from 'i18next';
import {
  type GetSessionMessagesResult,
  type SpectatorRow,
  spectatorRowsFromEntries,
} from '@/components/code-reviewer/review-spectator-rows';

export { getCodeReviewDisplayBehavior } from '@kilocode/app-shared/code-review';

type ReviewDetailResult = inferRouterOutputs<MobileRouter>['codeReviews']['get'];
type ReviewAttemptRecord = Extract<ReviewDetailResult, { success: true }>['attempts'][number];

export type ReviewAttemptSummary = Pick<
  ReviewAttemptRecord,
  | 'id'
  | 'attempt_number'
  | 'status'
  | 'retry_reason'
  | 'session_id'
  | 'cli_session_id'
  | 'terminal_reason'
>;

const ATTEMPT_STATUS_KEY = {
  pending: 'common.pending',
  queued: 'common.queued',
  running: 'common.running',
  completed: 'common.completed',
  failed: 'common.failed',
  cancelled: 'common.cancelled',
  interrupted: 'codeReviewer.status.interrupted',
} satisfies Record<CodeReviewStatus, string>;

function titleCaseStatus(status: string): string {
  return status.slice(0, 1).toLocaleUpperCase() + status.slice(1);
}

/** Localize an attempt status with the same status keys the review rows use. */
export function formatReviewAttemptStatusLabel(status: string, t: TFunction): string {
  return isCodeReviewStatus(status) ? t(ATTEMPT_STATUS_KEY[status]) : titleCaseStatus(status);
}

/** Order attempts from oldest to newest by attempt number. */
export function orderReviewAttempts(
  attempts: readonly ReviewAttemptSummary[]
): ReviewAttemptSummary[] {
  return [...attempts].sort((a, b) => a.attempt_number - b.attempt_number);
}

function resolveDefaultAttemptId(
  orderedAttempts: readonly ReviewAttemptSummary[]
): string | undefined {
  const latestAttempt = orderedAttempts.at(-1);
  if (latestAttempt === undefined) {
    return undefined;
  }
  if (isInFlightReviewStatus(latestAttempt.status)) {
    return latestAttempt.id;
  }
  for (let index = orderedAttempts.length - 1; index >= 0; index -= 1) {
    const attempt = orderedAttempts[index];
    if (attempt?.status === 'completed') {
      return attempt.id;
    }
  }
  return latestAttempt.id;
}

/**
 * Pick the latest attempt while it is in flight, otherwise the latest completed
 * attempt, falling back to the latest attempt when none completed.
 */
export function resolveDefaultReviewAttemptId(
  attempts: readonly ReviewAttemptSummary[]
): string | undefined {
  return resolveDefaultAttemptId(orderReviewAttempts(attempts));
}

/**
 * Resolve the attempt the transcript queries follow: the chosen attempt when it
 * still exists, otherwise the computed default attempt.
 */
export function resolveEffectiveReviewAttemptId(
  attempts: readonly ReviewAttemptSummary[],
  selectedAttemptId: string | undefined
): string | undefined {
  const orderedAttempts = orderReviewAttempts(attempts);
  if (
    selectedAttemptId !== undefined &&
    orderedAttempts.some(attempt => attempt.id === selectedAttemptId)
  ) {
    return selectedAttemptId;
  }
  return resolveDefaultAttemptId(orderedAttempts);
}

/** Build the compact picker label: attempt number, status, and session/reason fallback. */
export function formatReviewAttemptLabel(attempt: ReviewAttemptSummary, t: TFunction): string {
  const parts = [
    t('codeReviewer.reviewDetail.attemptNumber', { number: attempt.attempt_number }),
    formatReviewAttemptStatusLabel(attempt.status, t),
  ];
  const sessionId = attempt.session_id ?? attempt.cli_session_id;
  if (sessionId) {
    parts.push(sessionId.length > 12 ? `${sessionId.slice(0, 12)}...` : sessionId);
  } else if (attempt.terminal_reason) {
    parts.push(attempt.terminal_reason);
  } else if (attempt.retry_reason) {
    parts.push(attempt.retry_reason.replaceAll('_', ' '));
  }
  return parts.join(' · ');
}

type SessionMessageEntry = Extract<GetSessionMessagesResult, { success: true }>['entries'][number];

export type ReviewSpectatorStreamInfo = {
  agentVersion: string;
  status: string;
  organizationId?: string;
  cloudAgentSessionId: string | null;
};

type SessionMessagesWithCursor = Extract<GetSessionMessagesResult, { success: true }> & {
  entries: SessionMessageEntry[];
  nextCursor?: string;
  incremental?: boolean;
  fromIndex?: number;
  streamInfo?: ReviewSpectatorStreamInfo;
};

type SessionMessagesStreamInfoCarrier = {
  streamInfo?: ReviewSpectatorStreamInfo;
};

function readStreamInfo(
  data: GetSessionMessagesResult | undefined
): ReviewSpectatorStreamInfo | undefined {
  return data === undefined ? undefined : (data as SessionMessagesStreamInfoCarrier).streamInfo;
}

/** Extract the latest stream metadata from a transcript success or failure. */
export function readSessionMessagesStreamInfo(
  data: GetSessionMessagesResult | undefined
): ReviewSpectatorStreamInfo | undefined {
  return readStreamInfo(data);
}

function clampFromIndex(fromIndex: number | undefined, length: number): number {
  if (fromIndex === undefined || !Number.isFinite(fromIndex)) {
    return length;
  }
  return Math.min(Math.max(fromIndex, 0), length);
}

function sharedEntryPrefixLength(
  nextEntries: readonly SessionMessageEntry[],
  previousEntries: readonly SessionMessageEntry[],
  maxLength: number
): number {
  const limit = Math.min(nextEntries.length, previousEntries.length, maxLength);
  let index = 0;
  while (index < limit && nextEntries[index] === previousEntries[index]) {
    index += 1;
  }
  return index;
}

/** Extract the incremental cursor from a successful cached transcript response. */
export function readSessionMessagesCursor(
  data: GetSessionMessagesResult | undefined
): string | undefined {
  if (!data?.success) {
    return undefined;
  }
  return (data as SessionMessagesWithCursor).nextCursor;
}

/**
 * Merge an incremental transcript delta onto the cached transcript. Idle polls
 * return the cached result object so memoized consumers do no work, and a
 * transient empty full snapshot keeps the last non-empty transcript and cursor.
 */
export function mergeSessionMessages(
  previous: GetSessionMessagesResult | undefined,
  response: GetSessionMessagesResult
): GetSessionMessagesResult {
  const streamInfo = readStreamInfo(response) ?? readStreamInfo(previous);
  const preserveStreamInfo = (result: GetSessionMessagesResult): GetSessionMessagesResult => {
    if (streamInfo === undefined || readStreamInfo(result) === streamInfo) {
      return result;
    }
    const carrier: SessionMessagesStreamInfoCarrier = { streamInfo };
    return { ...result, ...carrier };
  };
  if (!response.success) {
    return preserveStreamInfo(response);
  }
  const next = response as SessionMessagesWithCursor;
  if (previous === undefined || !previous.success) {
    return preserveStreamInfo(response);
  }
  const cached = previous as SessionMessagesWithCursor;
  if (next.incremental === true) {
    const cachedLength = cached.entries.length;
    const fromIndex = clampFromIndex(next.fromIndex, cachedLength);
    if (next.entries.length === 0) {
      if (next.fromIndex === cachedLength && next.nextCursor === cached.nextCursor) {
        return preserveStreamInfo(previous);
      }
      if (cachedLength > 0) {
        const retained: SessionMessagesWithCursor = { ...next, entries: cached.entries };
        return preserveStreamInfo(retained);
      }
      return preserveStreamInfo(response);
    }
    const merged: SessionMessagesWithCursor = {
      ...next,
      entries: [...cached.entries.slice(0, fromIndex), ...next.entries],
    };
    return preserveStreamInfo(merged);
  }
  if (next.entries.length === 0 && cached.entries.length > 0) {
    return preserveStreamInfo(previous);
  }
  return preserveStreamInfo(response);
}

/**
 * Map incremental transcript deltas to rows, reusing the cached prefix rows so
 * an appended delta only maps the incoming entries.
 */
export function mergeSpectatorRows(
  previousRows: SpectatorRow[],
  previous: GetSessionMessagesResult | undefined,
  response: GetSessionMessagesResult
): SpectatorRow[] {
  if (!response.success) {
    return [];
  }
  const next = response as SessionMessagesWithCursor;
  if (previous?.success) {
    if (response === previous) {
      return previousRows;
    }
    const cached = previous as SessionMessagesWithCursor;
    if (next.incremental === true) {
      const prefixLength = sharedEntryPrefixLength(
        next.entries,
        cached.entries,
        previousRows.length
      );
      const prefix = previousRows.slice(0, prefixLength);
      const deltaRows = spectatorRowsFromEntries(next.entries.slice(prefixLength), prefixLength);
      return [...prefix, ...deltaRows];
    }
  }
  return spectatorRowsFromEntries(next.entries);
}

/** Keep the last non-empty poll so an empty ingest snapshot cannot blank the log. */
export function retainPolledSpectatorRows<T>(
  latest: readonly T[],
  retained: readonly T[],
  shouldPoll: boolean
): readonly T[] {
  if (shouldPoll && latest.length === 0 && retained.length > 0) {
    return retained;
  }
  return latest;
}

export function reviewSpectatorStreamInfoInterval(
  data: ({ success?: boolean } & Partial<ReviewSpectatorStreamInfo>) | undefined
): number | false {
  if (!data?.success || data.agentVersion === undefined || data.status === undefined) {
    return 2000;
  }
  return getCodeReviewDisplayBehavior({
    agentVersion: data.agentVersion,
    status: data.status,
    organizationId: data.organizationId,
  }).shouldPollStatus
    ? 2000
    : false;
}

type ReviewSpectatorMode = {
  isTerminal: boolean;
  shouldPollMessages: boolean;
  shouldLoadHistory: boolean;
  liveCloudId: string | null;
};

export function resolveReviewSpectatorMode(
  info: ReviewSpectatorStreamInfo | null,
  parentStatus: string,
  liveRowCount: number
): ReviewSpectatorMode {
  const parentIsTerminal = isTerminalReviewStatus(parentStatus);
  if (info === null) {
    return {
      isTerminal: parentIsTerminal,
      shouldPollMessages: false,
      shouldLoadHistory: false,
      liveCloudId: null,
    };
  }
  const displayBehavior = getCodeReviewDisplayBehavior({
    agentVersion: info.agentVersion,
    status: parentIsTerminal ? parentStatus : info.status,
    organizationId: info.organizationId,
  });
  const cloudAgentSessionId = info.cloudAgentSessionId ?? null;
  return {
    isTerminal: displayBehavior.isTerminal,
    shouldPollMessages: displayBehavior.shouldPollMessages,
    shouldLoadHistory: displayBehavior.shouldLoadMessages && liveRowCount === 0,
    liveCloudId:
      displayBehavior.shouldLoadMessages || cloudAgentSessionId === null
        ? null
        : cloudAgentSessionId,
  };
}
