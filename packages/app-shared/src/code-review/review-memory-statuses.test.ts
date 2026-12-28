import { describe, expect, it } from 'vitest';

import { REVIEW_MEMORY_PROPOSAL_LIMITS } from './review-memory-proposals';
import {
  REVIEW_MEMORY_ACTIVE_PROPOSAL_STATUSES,
  REVIEW_MEMORY_DASHBOARD_PROPOSAL_STATUSES,
  REVIEW_MEMORY_EDITABLE_PROPOSAL_STATUSES,
  REVIEW_MEMORY_PROPOSAL_STATUSES,
  REVIEW_MEMORY_TERMINAL_PRUNABLE_PROPOSAL_STATUSES,
  isReviewMemoryProposalEditable,
} from './review-memory-statuses';

describe('REVIEW_MEMORY_PROPOSAL_STATUSES', () => {
  it('keeps the canonical status list and order', () => {
    expect([...REVIEW_MEMORY_PROPOSAL_STATUSES]).toEqual([
      'open',
      'edited',
      'rejected',
      'opening_change_request',
      'change_request_opened',
      'change_request_failed',
      'superseded',
    ]);
  });

  it('keeps the canonical dashboard status list and order', () => {
    expect([...REVIEW_MEMORY_DASHBOARD_PROPOSAL_STATUSES]).toEqual([
      'open',
      'edited',
      'opening_change_request',
      'change_request_opened',
      'change_request_failed',
    ]);
  });

  it('keeps the active, editable, and terminal-prunable subsets', () => {
    expect([...REVIEW_MEMORY_ACTIVE_PROPOSAL_STATUSES]).toEqual([
      'open',
      'edited',
      'opening_change_request',
      'change_request_failed',
    ]);
    expect([...REVIEW_MEMORY_EDITABLE_PROPOSAL_STATUSES]).toEqual([
      'open',
      'edited',
      'change_request_failed',
    ]);
    expect([...REVIEW_MEMORY_TERMINAL_PRUNABLE_PROPOSAL_STATUSES]).toEqual([
      'rejected',
      'change_request_opened',
      'superseded',
    ]);
  });

  it('derives editability from the canonical editable status list', () => {
    const editable = new Set<string>(REVIEW_MEMORY_EDITABLE_PROPOSAL_STATUSES);
    for (const status of REVIEW_MEMORY_PROPOSAL_STATUSES) {
      expect(isReviewMemoryProposalEditable(status)).toBe(editable.has(status));
    }
  });
});

describe('REVIEW_MEMORY_PROPOSAL_LIMITS', () => {
  it('keeps the canonical draft limits', () => {
    expect(REVIEW_MEMORY_PROPOSAL_LIMITS).toEqual({
      titleChars: 140,
      rationaleChars: 1_500,
      proposedMarkdownChars: 4_000,
      evidenceEventIds: 20,
    });
  });
});
