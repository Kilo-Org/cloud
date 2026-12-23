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
  const shouldPollStatus = !isHistorical && !isTerminal;
  const shouldPollMessages = shouldPollStatus && !!snapshot.organizationId;

  return {
    isHistorical,
    isTerminal,
    shouldLoadMessages: isHistorical || isTerminal || shouldPollMessages,
    shouldPollMessages,
    shouldPollStatus,
  };
}

export function shouldPollCodeReviewDetail(
  status: string,
  agentVersion: string | null | undefined
): boolean {
  if (!isInFlightReviewStatus(status)) return false;
  // Pending reviews do not render CodeReviewStreamView. Running/queued v2
  // reviews rely on its 2s stream status poll and transition invalidation.
  if (status !== 'pending' && agentVersion === 'v2') return false;
  return true;
}
