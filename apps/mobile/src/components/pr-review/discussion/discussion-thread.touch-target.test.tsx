// Tap geometry of the review thread's resolve toggle: the size audit measures
// the frame a control renders, so this guards the frame that replaced the
// 24.5dp rem-scaled `h-7` box AND the compact 28pt visual inside it.

// The module-mock harness, fixtures, and render/query helpers live in
// discussion-thread.test-helpers. That import MUST stay first: the helper
// registers the module mocks while it is evaluated.
import {
  baseProps,
  findPressableByA11yLabel,
  makeThread,
  render,
  resetDiscussionThreadMocks,
} from './discussion-thread.test-helpers';
import { createElement } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';

import { DiscussionThread } from './discussion-thread';
import { ICON_TARGET_BOX_CLASS, ICON_TARGET_DP } from '@/lib/a11y/tap-target';

beforeEach(() => {
  resetDiscussionThreadMocks();
});

describe('DiscussionThread resolve toggle touch target', () => {
  it('measures the frame, not the 14pt glyph, and the frame alone is the 48dp target', async () => {
    const renderer = await render(
      createElement(DiscussionThread, { ...baseProps, thread: makeThread() })
    );

    const resolveButton = findPressableByA11yLabel(renderer.root, 'Resolve thread');
    if (!resolveButton) {
      throw new Error('Resolve thread button not found');
    }

    // h-7 measured 24.5dp on device (NativeWind's 14pt rem) and was reported as
    // too small to tap; the frame is what a size audit measures.
    expect(resolveButton.props.className).toContain(ICON_TARGET_BOX_CLASS);
    expect(resolveButton.props.className).toContain('items-center');
    expect(resolveButton.props.className).toContain('justify-center');
    expect(resolveButton.props.hitSlop).toBeUndefined();
    expect(ICON_TARGET_DP).toBeGreaterThanOrEqual(48);

    // The visible circle keeps its compact 28pt size inside the frame; one
    // spacing step is 3.5pt at NativeWind's 14pt rem.
    const circle = resolveButton.find(node => {
      const match = /\bh-(\d+) w-(\d+)\b/.exec(String(node.props.className ?? ''));
      return match !== null && match[1] === match[2] && Number(match[1]) * 3.5 === 28;
    });
    expect(circle).toBeDefined();

    renderer.unmount();
  });
});
