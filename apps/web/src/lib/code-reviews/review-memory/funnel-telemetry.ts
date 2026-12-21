import type { ReviewMemoryPlatform } from '@kilocode/db/schema-types';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

export const REVIEW_MEMORY_FUNNEL_EVENTS = {
  proposalViewed: 'proposal_viewed',
  proposalEdited: 'proposal_edited',
  previewRequested: 'preview_requested',
  proposalRejected: 'proposal_rejected',
  changeRequestOpened: 'change_request_opened',
} as const;

export type ReviewMemoryFunnelEvent =
  (typeof REVIEW_MEMORY_FUNNEL_EVENTS)[keyof typeof REVIEW_MEMORY_FUNNEL_EVENTS];

export type ReviewMemoryFunnelOutcome =
  | 'updated'
  | 'already_present'
  | 'opened'
  | 'superseded'
  | 'failed';

export type ReviewMemoryFunnelEventInput = {
  event: ReviewMemoryFunnelEvent;
  ownerType: 'org' | 'user';
  platform: ReviewMemoryPlatform;
  proposalId: string;
  outcome?: ReviewMemoryFunnelOutcome;
};

/**
 * One durable, countable funnel event line carried by the Web structured log
 * drain to Axiom. The event carries identifiers and fixed outcome codes only:
 * no repository name, proposal title, rationale, guidance markdown, evidence
 * excerpt, URL, or user id. Terminal proposal rows are pruned after 14 days,
 * so these lines keep the funnel after the database row is gone.
 */
export function reviewMemoryFunnelEventLog(
  input: ReviewMemoryFunnelEventInput
): Record<string, string> {
  return {
    event: input.event,
    ownerType: input.ownerType,
    platform: input.platform,
    proposalId: input.proposalId,
    ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
  };
}

export function logReviewMemoryFunnelEvent(input: ReviewMemoryFunnelEventInput): void {
  logExceptInTest(JSON.stringify(reviewMemoryFunnelEventLog(input)));
}
