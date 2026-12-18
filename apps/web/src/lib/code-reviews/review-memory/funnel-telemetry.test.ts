jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: jest.fn(),
}));

import {
  logReviewMemoryFunnelEvent,
  REVIEW_MEMORY_FUNNEL_EVENTS,
  reviewMemoryFunnelEventLog,
} from './funnel-telemetry';

describe('review memory funnel telemetry', () => {
  it('uses the five durable funnel event names', () => {
    expect(Object.values(REVIEW_MEMORY_FUNNEL_EVENTS)).toEqual([
      'proposal_viewed',
      'proposal_edited',
      'preview_requested',
      'proposal_rejected',
      'change_request_opened',
    ]);
  });

  it('logs identifiers and a fixed outcome without proposal content', () => {
    expect(
      reviewMemoryFunnelEventLog({
        event: REVIEW_MEMORY_FUNNEL_EVENTS.previewRequested,
        ownerType: 'org',
        platform: 'github',
        proposalId: 'proposal-1',
        outcome: 'updated',
      })
    ).toEqual({
      event: 'preview_requested',
      ownerType: 'org',
      platform: 'github',
      proposalId: 'proposal-1',
      outcome: 'updated',
    });
  });

  it('omits the outcome when none applies', () => {
    expect(
      reviewMemoryFunnelEventLog({
        event: REVIEW_MEMORY_FUNNEL_EVENTS.proposalViewed,
        ownerType: 'user',
        platform: 'github',
        proposalId: 'proposal-2',
      })
    ).toEqual({
      event: 'proposal_viewed',
      ownerType: 'user',
      platform: 'github',
      proposalId: 'proposal-2',
    });
  });

  it('writes one JSON line through the structured logger', () => {
    const { logExceptInTest } = jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
      logExceptInTest: jest.Mock;
    };
    logExceptInTest.mockClear();

    logReviewMemoryFunnelEvent({
      event: REVIEW_MEMORY_FUNNEL_EVENTS.changeRequestOpened,
      ownerType: 'user',
      platform: 'github',
      proposalId: 'proposal-3',
      outcome: 'opened',
    });

    expect(logExceptInTest).toHaveBeenCalledTimes(1);
    const [line] = logExceptInTest.mock.calls[0] as [string];
    expect(JSON.parse(line)).toEqual({
      event: 'change_request_opened',
      ownerType: 'user',
      platform: 'github',
      proposalId: 'proposal-3',
      outcome: 'opened',
    });
  });
});
