import { describe, expect, it } from 'vitest';

import { MAX_DISMISS_COMMENT_LENGTH, truncateDismissComment } from './dismissal-comment';

describe('truncateDismissComment', () => {
  it('pins the GitHub dismissal comment limit at 280 characters', () => {
    expect(MAX_DISMISS_COMMENT_LENGTH).toBe(280);
  });

  it('returns undefined unchanged', () => {
    expect(truncateDismissComment(undefined)).toBeUndefined();
  });

  it('returns empty and under-limit comments unchanged', () => {
    expect(truncateDismissComment('')).toBe('');
    expect(truncateDismissComment('short comment')).toBe('short comment');
  });

  it('returns exact-limit comments unchanged', () => {
    const exact = 'x'.repeat(280);
    expect(truncateDismissComment(exact)).toBe(exact);
  });

  it('truncates over-limit comments to 279 characters plus an ellipsis', () => {
    const result = truncateDismissComment('x'.repeat(281));
    expect(result).toHaveLength(280);
    expect(result).toBe(`${'x'.repeat(279)}…`);
  });
});
