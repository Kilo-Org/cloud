import { describe, expect, it } from '@jest/globals';
import {
  StripeDisputeCaseStatus,
  StripeDisputeOwnerClassification,
} from '@kilocode/db/schema-types';

import {
  ACCEPTABLE_DISPUTE_CASE_STATUSES,
  DISPUTE_ACTION_RETRY_DELAY_MS,
  DISPUTE_OWNER_FILTER_VALUES,
  DISPUTE_STATUS_FILTER_VALUES,
  canAcceptDisputeCase,
  isProcessingDisputeRetryable,
  parseDisputeOwnerFilter,
  parseDisputeStatusFilter,
} from './dispute-policy';

const NOW = Date.parse('2026-01-01T12:00:00.000Z');

function iso(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

const personalOwner = { user: { id: '00000000-0000-4000-8000-000000000001' }, organization: null };
const organizationOwner = {
  user: null,
  organization: { id: '00000000-0000-4000-8000-000000000002' },
};

describe('dispute filter values and parsers', () => {
  it('derives status filter values from the canonical status enum', () => {
    expect(DISPUTE_STATUS_FILTER_VALUES).toEqual([
      'all',
      ...Object.values(StripeDisputeCaseStatus),
    ]);
  });

  it('derives owner filter values from the canonical owner enum', () => {
    expect(DISPUTE_OWNER_FILTER_VALUES).toEqual([
      'all',
      ...Object.values(StripeDisputeOwnerClassification),
    ]);
  });

  it('parses known values and falls back to defaults', () => {
    expect(parseDisputeStatusFilter('acceptance_failed')).toBe(
      StripeDisputeCaseStatus.AcceptanceFailed
    );
    expect(parseDisputeStatusFilter('all')).toBe('all');
    expect(parseDisputeStatusFilter(null)).toBe(StripeDisputeCaseStatus.NeedsAction);
    expect(parseDisputeStatusFilter('bogus')).toBe(StripeDisputeCaseStatus.NeedsAction);
    expect(parseDisputeOwnerFilter('organization')).toBe(
      StripeDisputeOwnerClassification.Organization
    );
    expect(parseDisputeOwnerFilter(null)).toBe('all');
    expect(parseDisputeOwnerFilter('bogus')).toBe('all');
  });
});

describe('isProcessingDisputeRetryable', () => {
  it('allows retry only when nextRetryAt is strictly in the past', () => {
    expect(
      isProcessingDisputeRetryable({ nextRetryAt: iso(-1), acceptanceStartedAt: iso(-1) }, NOW)
    ).toBe(true);
    expect(
      isProcessingDisputeRetryable({ nextRetryAt: iso(0), acceptanceStartedAt: null }, NOW)
    ).toBe(false);
  });

  it('allows retry when acceptanceStartedAt is older than the retry delay', () => {
    expect(
      isProcessingDisputeRetryable(
        {
          nextRetryAt: iso(60_000),
          acceptanceStartedAt: iso(-DISPUTE_ACTION_RETRY_DELAY_MS - 1),
        },
        NOW
      )
    ).toBe(true);
    expect(
      isProcessingDisputeRetryable(
        {
          nextRetryAt: iso(60_000),
          acceptanceStartedAt: iso(-DISPUTE_ACTION_RETRY_DELAY_MS),
        },
        NOW
      )
    ).toBe(false);
  });

  it('ignores invalid timestamps', () => {
    expect(
      isProcessingDisputeRetryable({ nextRetryAt: 'not-a-date', acceptanceStartedAt: null }, NOW)
    ).toBe(false);
  });
});

describe('canAcceptDisputeCase', () => {
  it('accepts every acceptable non-processing status for a linked owner', () => {
    expect(ACCEPTABLE_DISPUTE_CASE_STATUSES).toContain(StripeDisputeCaseStatus.AcceptanceFailed);
    expect(ACCEPTABLE_DISPUTE_CASE_STATUSES).toContain(StripeDisputeCaseStatus.NeedsAction);
    expect(ACCEPTABLE_DISPUTE_CASE_STATUSES).toContain(StripeDisputeCaseStatus.EnforcementFailed);

    for (const status of ACCEPTABLE_DISPUTE_CASE_STATUSES) {
      expect(
        canAcceptDisputeCase(
          {
            ...personalOwner,
            status,
            ownerClassification: StripeDisputeOwnerClassification.Personal,
            nextRetryAt: null,
            acceptanceStartedAt: null,
          },
          NOW
        )
      ).toBe(true);
    }

    expect(
      canAcceptDisputeCase(
        {
          ...organizationOwner,
          status: StripeDisputeCaseStatus.Accepted,
          ownerClassification: StripeDisputeOwnerClassification.Organization,
          nextRetryAt: null,
          acceptanceStartedAt: null,
        },
        NOW
      )
    ).toBe(false);
  });

  it('requires the matched owner link to exist', () => {
    expect(
      canAcceptDisputeCase(
        {
          user: null,
          organization: null,
          status: StripeDisputeCaseStatus.NeedsAction,
          ownerClassification: StripeDisputeOwnerClassification.Personal,
          nextRetryAt: null,
          acceptanceStartedAt: null,
        },
        NOW
      )
    ).toBe(false);
    expect(
      canAcceptDisputeCase(
        {
          user: null,
          organization: null,
          status: StripeDisputeCaseStatus.NeedsAction,
          ownerClassification: StripeDisputeOwnerClassification.Organization,
          nextRetryAt: null,
          acceptanceStartedAt: null,
        },
        NOW
      )
    ).toBe(false);
    expect(
      canAcceptDisputeCase(
        {
          ...organizationOwner,
          status: StripeDisputeCaseStatus.NeedsAction,
          ownerClassification: StripeDisputeOwnerClassification.Ambiguous,
          nextRetryAt: null,
          acceptanceStartedAt: null,
        },
        NOW
      )
    ).toBe(false);
  });

  it('uses the processing retry window for processing cases', () => {
    const base = {
      ...personalOwner,
      status: StripeDisputeCaseStatus.Processing,
      ownerClassification: StripeDisputeOwnerClassification.Personal,
    };

    expect(
      canAcceptDisputeCase({ ...base, nextRetryAt: iso(-1), acceptanceStartedAt: iso(-1) }, NOW)
    ).toBe(true);
    expect(
      canAcceptDisputeCase({ ...base, nextRetryAt: iso(60_000), acceptanceStartedAt: iso(0) }, NOW)
    ).toBe(false);
  });
});
