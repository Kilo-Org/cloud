import { describe, expect, it } from 'vitest';

import {
  REVIEW_MEMORY_ACTIVE_PROPOSAL_STATUSES,
  REVIEW_MEMORY_EDITABLE_PROPOSAL_STATUSES,
  REVIEW_MEMORY_LISTED_PROPOSAL_STATUSES,
  REVIEW_MEMORY_PROPOSAL_LIMITS,
  REVIEW_MEMORY_PROPOSAL_STATUSES,
  isReviewMemoryProposalEditable,
} from './review-memory';

describe('review memory proposal contract', () => {
  it('keeps the canonical proposal statuses unique', () => {
    expect(new Set(REVIEW_MEMORY_PROPOSAL_STATUSES).size).toBe(
      REVIEW_MEMORY_PROPOSAL_STATUSES.length
    );
  });

  it('keeps the scope-active statuses in sync with the database unique index semantics', () => {
    expect([...REVIEW_MEMORY_ACTIVE_PROPOSAL_STATUSES].sort()).toEqual(
      ['change_request_failed', 'edited', 'open', 'opening_change_request'].sort()
    );
  });

  it('keeps editable statuses a subset of active statuses', () => {
    expect([...REVIEW_MEMORY_EDITABLE_PROPOSAL_STATUSES].sort()).toEqual(
      ['change_request_failed', 'edited', 'open'].sort()
    );
    for (const status of REVIEW_MEMORY_EDITABLE_PROPOSAL_STATUSES) {
      expect(REVIEW_MEMORY_ACTIVE_PROPOSAL_STATUSES).toContain(status);
    }
  });

  it('keeps listed statuses open-proposal visible while hiding rejected and superseded', () => {
    expect([...REVIEW_MEMORY_LISTED_PROPOSAL_STATUSES].sort()).toEqual(
      [
        'change_request_failed',
        'change_request_opened',
        'edited',
        'open',
        'opening_change_request',
      ].sort()
    );
    for (const status of REVIEW_MEMORY_ACTIVE_PROPOSAL_STATUSES) {
      expect(REVIEW_MEMORY_LISTED_PROPOSAL_STATUSES).toContain(status);
    }
    expect(REVIEW_MEMORY_LISTED_PROPOSAL_STATUSES).not.toContain('rejected');
    expect(REVIEW_MEMORY_LISTED_PROPOSAL_STATUSES).not.toContain('superseded');
  });

  it('keeps draft field limits stable', () => {
    expect(REVIEW_MEMORY_PROPOSAL_LIMITS).toEqual({
      titleChars: 140,
      rationaleChars: 1_500,
      proposedMarkdownChars: 4_000,
      evidenceEventIds: 20,
    });
  });

  it('matches the editable predicate to the editable status group', () => {
    for (const status of REVIEW_MEMORY_PROPOSAL_STATUSES) {
      expect(isReviewMemoryProposalEditable(status)).toBe(
        (REVIEW_MEMORY_EDITABLE_PROPOSAL_STATUSES as readonly string[]).includes(status)
      );
    }
  });
});
