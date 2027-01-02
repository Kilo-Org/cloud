import { describe, expect, it } from 'vitest';
import { AUTO_COMMIT_PUSH_STATUSES as CANONICAL_PUSH_STATUSES } from '@kilocode/app-shared/cloud-agent';

import { AUTO_COMMIT_PUSH_STATUSES } from './protocol.js';

describe('auto-commit contract parity', () => {
  it('keeps the wrapper push-status list equal to the canonical contract', () => {
    expect(AUTO_COMMIT_PUSH_STATUSES).toEqual(CANONICAL_PUSH_STATUSES);
  });
});
