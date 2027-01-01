import { describe, expect, it } from 'vitest';

import {
  SUPPORT_ACCESS_REASONS,
  SUPPORT_ACTION_CLASSES,
  SUPPORT_ACTION_CLASS_SQL,
  SUPPORT_GRANT_LOOKUP_FAILED_REASON,
  isSupportAccessReason,
} from '../support';

describe('support-access reason contract', () => {
  it('keeps the lookup-failure wire value stable', () => {
    expect(SUPPORT_GRANT_LOOKUP_FAILED_REASON).toBe('support_grant_lookup_failed');
  });

  it('lists the lookup-failure reason in the canonical reason set', () => {
    expect(SUPPORT_ACCESS_REASONS).toContain(SUPPORT_GRANT_LOOKUP_FAILED_REASON);
  });

  it('recognises canonical reasons and rejects unknown values', () => {
    for (const reason of SUPPORT_ACCESS_REASONS) {
      expect(isSupportAccessReason(reason)).toBe(true);
    }
    expect(isSupportAccessReason('support_grant_lookup_error')).toBe(false);
    expect(isSupportAccessReason(undefined)).toBe(false);
    expect(isSupportAccessReason(42)).toBe(false);
  });
});

describe('support-access action class contract', () => {
  it('keeps the canonical action classes stable and ordered', () => {
    expect(SUPPORT_ACTION_CLASSES).toEqual(['support_read', 'support_write']);
  });

  it('derives the SQL list literal from the canonical action classes', () => {
    expect(SUPPORT_ACTION_CLASS_SQL).toBe("'support_read', 'support_write'");
  });
});
