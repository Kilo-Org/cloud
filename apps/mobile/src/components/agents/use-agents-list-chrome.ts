import { useCallback, useMemo, useState } from 'react';
import { type LayoutChangeEvent } from 'react-native';

import { FAB_GUTTER, FAB_MARGIN, FAB_SIZE } from '@/components/ui/fab';
import { REFRESH_PROGRESS_REDUCED_MOTION_HEIGHT } from '@/components/ui/refresh-progress';
import { useProvidedMotionPolicy } from '@/lib/a11y/motion-context';
import {
  getAgentsBottomBands,
  getAgentsListBottomInset,
  getEmptyStatePresentation,
} from '@/lib/agents-bottom-chrome';

/**
 * Bottom-chrome geometry for the Agents live list: the measurement that keeps
 * one row readable in a short window, the reserve the screen's centered states
 * clear, and the empty states' presentation for the room those states keep.
 *
 * The body wrapper is a `flex-1` child of the screen's column, so its height
 * does not depend on the reserve the list carries (no measure loop). `null`
 * until the first layout keeps the pre-measurement reserve.
 */
export function useAgentsListChrome({
  showFab,
  tabBarHeight,
  fontScale,
  left,
  right,
  noMatchSecondaryAction = false,
}: {
  showFab: boolean;
  tabBarHeight: number;
  fontScale: number;
  left: number;
  right: number;
  /** The no-match body carries a Clear control per active cause, so a search and
   *  a filter together can wrap the action row onto a second line. */
  noMatchSecondaryAction?: boolean;
}) {
  const [bodyHeight, setBodyHeight] = useState<number | null>(null);
  const onBodyLayout = useCallback((event: LayoutChangeEvent) => {
    setBodyHeight(Math.round(event.nativeEvent.layout.height));
  }, []);

  // The FAB band is soft chrome: the list's frame yields it in a short window,
  // and the centered states reserve it while the button shows, so a full-width
  // action (the load failure's Retry, the boundary's back-to-profile) cannot
  // run under the corner overlay. The list's own inset splits the band (see
  // `getAgentsListBottomInset`); the centered states keep all of it.
  const { fabBand, centeredBottomInset } = getAgentsBottomBands({
    tabBarHeight,
    showFab,
    fabSize: FAB_SIZE,
    fabMargin: FAB_MARGIN,
  });
  // `CenteredState` publishes the band above the pull-to-refresh line it renders
  // above the children, and under reduced motion that line reserves its `h-9`
  // box whether or not a pull is in flight (`RefreshProgress`). The decision
  // must read the same band, or a reduced-motion user keeps the full form in a
  // band that cannot hold it.
  const reducedMotion = useProvidedMotionPolicy()?.reducedMotion ?? false;
  const refreshReserve = reducedMotion ? REFRESH_PROGRESS_REDUCED_MOTION_HEIGHT : 0;
  const compactEmptyState =
    getEmptyStatePresentation({
      available: bodyHeight,
      bottomInset: centeredBottomInset,
      reservedHeight: refreshReserve,
      fontScale,
      secondaryAction: noMatchSecondaryAction,
    }) === 'compact';
  // The accepted-empty body stacks its See-all history link under the
  // new-session button, so its full form is a row taller than the single-action
  // no-match state: a band that holds one action can still be too short for two,
  // and the decision must compact before the history link sits behind the bar.
  const compactLiveEmptyState =
    getEmptyStatePresentation({
      available: bodyHeight,
      bottomInset: centeredBottomInset,
      reservedHeight: refreshReserve,
      fontScale,
      secondaryAction: true,
    }) === 'compact';

  // The tab bar and the FAB are absolutely-positioned overlays, so scrollable
  // content must clear them. The inset rides on the list's frame as a
  // `marginBottom` (the viewport ends above the band) — the same viewport inset
  // `TabScreenScrollView` uses — never on the list's content and never as
  // `style` padding: a content inset only cleared the end of the list, so every
  // row the user scrolled into the button's band had its right-aligned
  // timestamp and chevron covered, and a scroll view's padding is not part of
  // its scrollable content on iOS, so padding on the frame clipped the last
  // rows under the bar with no way to scroll them clear. In a short window the
  // frame yields the soft FAB band (never the tab bar) as far as one row pitch
  // needs and hands the yielded part to the content, so the first card's branch
  // line is not clipped at rest and the last row can still be scrolled clear of
  // the button. In a tall window the frame keeps the same reserve the screen's
  // `StateSurfaceInsets` hands its centered states (`centeredBottomInset`).
  // The landscape side insets keep row text clear of the sensor housing;
  // portrait insets are 0, keeping the geometry unchanged.
  const listInsets = useMemo(() => {
    const inset = getAgentsListBottomInset({
      available: bodyHeight,
      tabBarHeight,
      fabBand,
    });
    return {
      frame: { marginBottom: inset.frame },
      content: {
        paddingTop: 0,
        paddingBottom: inset.content,
        paddingLeft: left,
        paddingRight: right,
      },
    };
  }, [bodyHeight, fabBand, tabBarHeight, left, right]);

  // The fixed gutter gains the landscape right inset so the FAB clears the
  // sensor area; portrait insets are 0, keeping the geometry unchanged.
  const fabStyle = useMemo(
    () => ({
      bottom: tabBarHeight + FAB_MARGIN,
      right: FAB_GUTTER + right,
      width: FAB_SIZE,
      height: FAB_SIZE,
    }),
    [tabBarHeight, right]
  );

  // The page gutter on the skeleton rows and the status wrapper gains the
  // landscape side insets so they clear the sensor housing too; portrait
  // insets are 0, leaving only the contract's 14pt gutter.
  const sidePadding = useMemo(
    () => ({ paddingLeft: FAB_GUTTER + left, paddingRight: FAB_GUTTER + right }),
    [left, right]
  );

  return {
    bodyHeight,
    onBodyLayout,
    listInsets,
    fabStyle,
    sidePadding,
    centeredBottomInset,
    compactEmptyState,
    compactLiveEmptyState,
  };
}
