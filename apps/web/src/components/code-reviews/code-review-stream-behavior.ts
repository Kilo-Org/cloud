import { isInFlightReviewStatus, isTerminalReviewStatus } from '@kilocode/app-shared/code-review';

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

export function getCodeReviewDisplayBehavior(
  snapshot: CodeReviewStreamSnapshot
): CodeReviewDisplayBehavior {
  const isHistorical = snapshot.agentVersion !== 'v2';
  const isTerminal = isTerminalReviewStatus(snapshot.status);
  const isActiveV2 = !isHistorical && !isTerminal;
  const shouldPollMessages = isActiveV2 && !!snapshot.organizationId;
  // Organization transcripts carry the latest stream metadata on each poll,
  // so active organization reviews do not need a second stream-info poll.
  const shouldPollStatus = isActiveV2 && !snapshot.organizationId;

  return {
    isHistorical,
    isTerminal,
    shouldLoadMessages: isHistorical || isTerminal || shouldPollMessages,
    shouldPollMessages,
    shouldPollStatus,
  };
}

export const CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS = 2000;
export const CODE_REVIEW_TRANSCRIPT_POLL_MAX_INTERVAL_MS = 16_000;

export function getCodeReviewTranscriptPollInterval(idlePollCount: number): number {
  const exponent = Number.isFinite(idlePollCount)
    ? Math.max(0, Math.min(3, Math.floor(idlePollCount)))
    : 0;
  return Math.min(
    CODE_REVIEW_TRANSCRIPT_POLL_MAX_INTERVAL_MS,
    CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS * 2 ** exponent
  );
}

export const CODE_REVIEW_DETAIL_POLL_INTERVAL_MS = 5000;
export const CODE_REVIEW_DETAIL_FALLBACK_POLL_INTERVAL_MS = 30_000;

export function getCodeReviewDetailPollInterval(
  status: string,
  agentVersion: string | null | undefined
): number | false {
  if (!isInFlightReviewStatus(status)) return false;
  // Pending reviews do not render CodeReviewStreamView.
  if (status === 'pending') return CODE_REVIEW_DETAIL_POLL_INTERVAL_MS;
  // Running/queued v2 reviews rely on the stream's 2s status poll and
  // transition invalidation. Keep a slow fallback so a missed or stale
  // invalidation still converges, including while a historical attempt is shown.
  if (agentVersion === 'v2') return CODE_REVIEW_DETAIL_FALLBACK_POLL_INTERVAL_MS;
  return CODE_REVIEW_DETAIL_POLL_INTERVAL_MS;
}

export function shouldPollCodeReviewDetail(
  status: string,
  agentVersion: string | null | undefined
): boolean {
  return getCodeReviewDetailPollInterval(status, agentVersion) !== false;
}
