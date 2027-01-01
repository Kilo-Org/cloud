import { describe, expect, it } from 'vitest';

import { COMMENT_KINDS, CommentKindSchema } from './mutation-schemas';

describe('PR review comment kind vocabulary', () => {
  it('accepts exactly review and conversation and rejects unknown values', () => {
    expect(COMMENT_KINDS).toEqual(['review', 'conversation']);
    expect(CommentKindSchema.options).toEqual(['review', 'conversation']);
    expect(CommentKindSchema.parse('review')).toBe('review');
    expect(CommentKindSchema.parse('conversation')).toBe('conversation');
    expect(CommentKindSchema.safeParse('thread').success).toBe(false);
    expect(CommentKindSchema.safeParse('').success).toBe(false);
  });
});
