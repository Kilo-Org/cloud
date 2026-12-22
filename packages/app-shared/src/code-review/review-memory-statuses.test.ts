import { describe, expect, it } from 'vitest';

import { REVIEW_MEMORY_DASHBOARD_PROPOSAL_STATUSES } from './review-memory-statuses';

describe('REVIEW_MEMORY_DASHBOARD_PROPOSAL_STATUSES', () => {
  it('keeps the canonical dashboard status list and order', () => {
    expect([...REVIEW_MEMORY_DASHBOARD_PROPOSAL_STATUSES]).toEqual([
      'open',
      'edited',
      'opening_change_request',
      'change_request_opened',
      'change_request_failed',
    ]);
  });
});
