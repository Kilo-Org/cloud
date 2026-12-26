import { describe, expect, it } from 'vitest';

import { CODE_REVIEW_DISPATCH_SERVICE_UNAVAILABLE_MESSAGE } from './dispatch-failure-messages';

describe('CODE_REVIEW_DISPATCH_SERVICE_UNAVAILABLE_MESSAGE', () => {
  it('keeps the persisted dispatch diagnostic byte-for-byte stable', () => {
    expect(CODE_REVIEW_DISPATCH_SERVICE_UNAVAILABLE_MESSAGE).toBe(
      'Dispatch failed: could not reach the code review service. It may be offline — retry the review once it is running.'
    );
  });
});
