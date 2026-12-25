import { isTerminalReviewStatus } from '@kilocode/app-shared/code-review';
import {
  type GetSessionMessagesResult,
  type SpectatorRow,
  spectatorRowsFromEntries,
} from '@/components/code-reviewer/review-spectator-rows';

type SessionMessageEntry = Extract<GetSessionMessagesResult, { success: true }>['entries'][number];

type SessionMessagesWithCursor = Extract<GetSessionMessagesResult, { success: true }> & {
  entries: SessionMessageEntry[];
  nextCursor?: string;
  incremental?: boolean;
  fromIndex?: number;
};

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
  if (!response.success) {
    return response;
  }
  const next = response as SessionMessagesWithCursor;
  if (previous === undefined || !previous.success) {
    return response;
  }
  const cached = previous as SessionMessagesWithCursor;
  if (next.incremental === true) {
    const cachedLength = cached.entries.length;
    const fromIndex = clampFromIndex(next.fromIndex, cachedLength);
    if (next.entries.length === 0) {
      if (next.fromIndex === cachedLength && next.nextCursor === cached.nextCursor) {
        return previous;
      }
      if (cachedLength > 0) {
        const retained: SessionMessagesWithCursor = { ...next, entries: cached.entries };
        return retained;
      }
      return response;
    }
    const merged: SessionMessagesWithCursor = {
      ...next,
      entries: [...cached.entries.slice(0, fromIndex), ...next.entries],
    };
    return merged;
  }
  if (next.entries.length === 0 && cached.entries.length > 0) {
    return previous;
  }
  return response;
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

type CodeReviewStreamSnapshot = {
  agentVersion: string;
  status: string;
  organizationId?: string;
};

type CodeReviewDisplayBehavior = {
  isHistorical: boolean;
  isTerminal: boolean;
  shouldLoadMessages: boolean;
  shouldPollMessages: boolean;
  shouldPollStatus: boolean;
};

/**
 * Same gates as apps/web `getCodeReviewDisplayBehavior`. Org reviews run as
 * bot-owned sessions, so a stream ticket is creator-only (web #5781). In-flight
 * org transcripts must poll `getSessionMessages` instead of opening a socket.
 */
export function getCodeReviewDisplayBehavior(
  snapshot: CodeReviewStreamSnapshot
): CodeReviewDisplayBehavior {
  const isHistorical = snapshot.agentVersion !== 'v2';
  const isTerminal = isTerminalReviewStatus(snapshot.status);
  const shouldPollStatus = !isHistorical && !isTerminal;
  const shouldPollMessages = shouldPollStatus && Boolean(snapshot.organizationId);

  return {
    isHistorical,
    isTerminal,
    shouldLoadMessages: isHistorical || isTerminal || shouldPollMessages,
    shouldPollMessages,
    shouldPollStatus,
  };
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

type StreamInfo = {
  agentVersion: string;
  status: string;
  organizationId?: string;
  cloudAgentSessionId: string | null;
};

export function reviewSpectatorStreamInfoInterval(
  data: ({ success?: boolean } & Partial<StreamInfo>) | undefined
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
  info: StreamInfo | null,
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
  return {
    isTerminal: displayBehavior.isTerminal,
    shouldPollMessages: displayBehavior.shouldPollMessages,
    shouldLoadHistory: displayBehavior.shouldLoadMessages && liveRowCount === 0,
    liveCloudId:
      displayBehavior.shouldLoadMessages || info.cloudAgentSessionId === null
        ? null
        : info.cloudAgentSessionId,
  };
}
