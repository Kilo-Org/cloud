// Tap geometry of the comment row's overflow (moderation) control: the size
// audit measures the frame a control renders, so this guards the frame that
// replaced the 24.5dp rem-scaled `h-7` box AND the compact 28pt visual inside
// it. See `comment-trailing-controls.ts` for the shared arithmetic.

import { makeComment, renderCommentRow } from './comment-row.test-helpers';
import { type TestRenderer } from '@/test/renderer';
import { describe, expect, it } from 'vitest';

import { ICON_TARGET_BOX_CLASS, ICON_TARGET_DP } from '@/lib/a11y/tap-target';
import {
  COMMENT_ACTIONS_FRAME_DP,
  COMMENT_ACTIONS_HIT_SLOP,
  COMMENT_ACTIONS_VISUAL_DP,
} from '@/lib/pr-review/comment-trailing-controls';

function render(): Promise<TestRenderer.ReactTestRenderer> {
  return renderCommentRow(makeComment({ reactions: [] }));
}

describe('CommentRow overflow touch target', () => {
  it('measures the frame, not the 16pt glyph, and the frame alone is the 48dp target', async () => {
    const renderer = await render();

    const overflow = renderer.root.find(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Pressable' &&
        node.props.accessibilityLabel === 'Comment actions'
    );

    // h-7 measured 24.5dp on device (NativeWind's 14pt rem) and was reported as
    // too small to tap; the frame is what a size audit measures.
    expect(overflow.props.className).toContain(ICON_TARGET_BOX_CLASS);
    expect(overflow.props.hitSlop).toEqual(COMMENT_ACTIONS_HIT_SLOP);
    expect(COMMENT_ACTIONS_FRAME_DP).toBeGreaterThanOrEqual(ICON_TARGET_DP);

    // The visible circle keeps its compact size inside the frame. NativeWind's
    // 14pt rem makes one spacing step 3.5pt, so the shown square has to resolve
    // back to COMMENT_ACTIONS_VISUAL_DP rather than the 48dp box.
    const circle = overflow.find(node => {
      const match = /\bh-(\d+) w-(\d+)\b/.exec(String(node.props.className ?? ''));
      if (match === null || match[1] !== match[2]) {
        return false;
      }
      return Number(match[1]) * 3.5 === COMMENT_ACTIONS_VISUAL_DP;
    });
    expect(circle).toBeDefined();

    renderer.unmount();
  });
});
