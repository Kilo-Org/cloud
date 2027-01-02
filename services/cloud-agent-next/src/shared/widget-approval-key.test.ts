import { describe, expect, it } from 'vitest';

import { WIDGET_APPROVAL_KEY_BATCH_LIMIT } from './widget-approval-key';

describe('widget approval key contract', () => {
  it('caps one batched approval-key request at 100 sessions', () => {
    expect(WIDGET_APPROVAL_KEY_BATCH_LIMIT).toBe(100);
  });
});
