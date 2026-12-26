import { useMemo } from 'react';

import { FAB_MARGIN, FAB_SIZE } from '@/components/ui/fab';
import { getAgentsBottomBands } from '@/lib/agents-bottom-chrome';

/**
 * Fixed overlay clearance left after the native keyboard container resizes the
 * body by `keyboardPad`, the screen's own clamped keyboard pad.
 */
export function useAgentsBottomBands(tabBarHeight: number, showFab: boolean, keyboardPad: number) {
  return useMemo(
    () =>
      getAgentsBottomBands({
        tabBarHeight,
        showFab,
        fabSize: FAB_SIZE,
        fabMargin: FAB_MARGIN,
        keyboardPad,
      }),
    [keyboardPad, tabBarHeight, showFab]
  );
}

/**
 * The rows list's frame and content insets.
 *
 * The band shrinks the list's frame (`marginBottom`) so no row can scroll under
 * the button. It rides on the frame rather than the content: a content inset
 * only cleared the end of the list, so every row the user scrolled into the
 * button's band had its right-aligned timestamp and chevron covered, and a
 * scroll view's padding is not part of its scrollable content on iOS, so padding
 * on the frame clipped the last rows under the bar with no way to scroll them
 * clear. The band (`bottomBand`) is the caller's rows frame band
 * (`rowsFrameBand` from `useAgentsBottomBands`): the part of the rows list's
 * total band that the keyboard container does not already cover.
 */
export function useSessionListInsets({
  bottomBand,
  left,
  right,
}: {
  bottomBand: number;
  left: number;
  right: number;
}) {
  return useMemo(
    () => ({
      frame: { marginBottom: bottomBand },
      content: { paddingTop: 0, paddingBottom: 0, paddingLeft: left, paddingRight: right },
    }),
    [bottomBand, left, right]
  );
}
