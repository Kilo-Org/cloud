import { isInFlightReviewStatus } from '@kilocode/app-shared/code-review';

export type ReviewStreamInfoPayload = {
  cloudAgentSessionId: string | null;
  organizationId: string | undefined;
  status: string;
  agentVersion: string;
};

export type PrefetchableAttempt = {
  id: string;
  status: string;
};

type ReviewStreamInfoReview = {
  session_id: string | null;
  owned_by_organization_id: string | null;
  status: string;
  agent_version: string | null;
};

type ReviewStreamInfoAttempt = {
  session_id: string | null;
  status: string;
};

export function resolveDefaultAttemptId(
  attempts: readonly PrefetchableAttempt[]
): string | undefined {
  const latestAttempt = attempts.at(-1);
  if (!latestAttempt) return undefined;
  if (isInFlightReviewStatus(latestAttempt.status)) return latestAttempt.id;
  const latestCompletedAttempt = [...attempts]
    .reverse()
    .find(attempt => attempt.status === 'completed');
  return latestCompletedAttempt?.id ?? latestAttempt.id;
}

export function buildReviewStreamInfo(
  review: ReviewStreamInfoReview,
  attempt: ReviewStreamInfoAttempt | null
): ReviewStreamInfoPayload {
  return {
    cloudAgentSessionId: attempt ? (attempt.session_id ?? null) : review.session_id,
    organizationId: review.owned_by_organization_id ?? undefined,
    status: attempt?.status ?? review.status,
    agentVersion: review.agent_version ?? 'v1',
  };
}
