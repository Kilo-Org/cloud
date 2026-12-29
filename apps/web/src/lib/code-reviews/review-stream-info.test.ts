import { describe, expect, it } from '@jest/globals';
import { buildReviewStreamInfo, resolveDefaultAttemptId } from './review-stream-info';

type ReviewFixture = {
  session_id: string | null;
  owned_by_organization_id: string | null;
  status: string;
  agent_version: string | null;
  cli_session_id: string | null;
  dispatch_reservation_id: string | null;
};

const REVIEW: ReviewFixture = {
  session_id: 'review-session',
  owned_by_organization_id: '00000000-0000-4000-8000-000000000001',
  status: 'completed',
  agent_version: 'v2',
  cli_session_id: 'raw-cli-session',
  dispatch_reservation_id: 'raw-reservation',
};

function review(overrides: Partial<ReviewFixture> = {}): ReviewFixture {
  return { ...REVIEW, ...overrides };
}

describe('resolveDefaultAttemptId', () => {
  it('returns undefined when there are no attempts', () => {
    expect(resolveDefaultAttemptId([])).toBeUndefined();
  });

  it('selects the latest attempt while it is in flight', () => {
    expect(
      resolveDefaultAttemptId([
        { id: 'attempt-1', status: 'completed' },
        { id: 'attempt-2', status: 'running' },
      ])
    ).toBe('attempt-2');
  });

  it('falls back to the latest completed attempt after a failed latest attempt', () => {
    expect(
      resolveDefaultAttemptId([
        { id: 'attempt-1', status: 'completed' },
        { id: 'attempt-2', status: 'failed' },
      ])
    ).toBe('attempt-1');
  });

  it('uses the latest attempt when no attempt completed', () => {
    expect(
      resolveDefaultAttemptId([
        { id: 'attempt-1', status: 'failed' },
        { id: 'attempt-2', status: 'cancelled' },
      ])
    ).toBe('attempt-2');
  });
});

describe('buildReviewStreamInfo', () => {
  it('builds metadata for the selected attempt', () => {
    expect(
      buildReviewStreamInfo(review(), {
        session_id: 'attempt-session',
        status: 'running',
      })
    ).toEqual({
      cloudAgentSessionId: 'attempt-session',
      organizationId: '00000000-0000-4000-8000-000000000001',
      status: 'running',
      agentVersion: 'v2',
    });
  });

  it('falls back to review metadata when there is no attempt', () => {
    expect(
      buildReviewStreamInfo(review({ owned_by_organization_id: null, session_id: null }), null)
    ).toEqual({
      cloudAgentSessionId: null,
      organizationId: undefined,
      status: 'completed',
      agentVersion: 'v2',
    });
  });

  it('defaults a missing agent version to v1 and exposes only stream metadata fields', () => {
    const info = buildReviewStreamInfo(review({ agent_version: null }), {
      session_id: 'attempt-session',
      status: 'completed',
    });
    expect(info.agentVersion).toBe('v1');
    expect(Object.keys(info).sort()).toEqual([
      'agentVersion',
      'cloudAgentSessionId',
      'organizationId',
      'status',
    ]);
  });

  it('does not mutate the review or attempt rows', () => {
    const rawReview = review();
    const rawAttempt = { session_id: 'attempt-session', status: 'running' };
    buildReviewStreamInfo(rawReview, rawAttempt);
    expect(rawReview).toEqual(review());
    expect(rawAttempt).toEqual({ session_id: 'attempt-session', status: 'running' });
  });
});
