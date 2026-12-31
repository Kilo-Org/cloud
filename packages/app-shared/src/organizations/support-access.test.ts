import { describe, expect, it } from 'vitest';

import {
  SUPPORT_ACTION_CLASSES,
  SUPPORT_ACTION_CLASS_SQL,
  SUPPORT_ACCESS_REASONS,
  SUPPORT_GRANT_LOOKUP_FAILED_REASON,
  isSupportAccessReason,
} from '../support';

describe('support-access reason contract', () => {
  it('exposes the canonical support action classes and literal SQL predicate', () => {
    expect(SUPPORT_ACTION_CLASSES).toEqual(['support_read', 'support_write']);
    expect(SUPPORT_ACTION_CLASS_SQL).toBe("'support_read', 'support_write'");
  });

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
