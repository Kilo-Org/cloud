import { useCallback, useMemo, useState } from 'react';
import { type LayoutChangeEvent } from 'react-native';

import { FAB_GUTTER, FAB_MARGIN, FAB_SIZE } from '@/components/ui/fab';
import { REFRESH_PROGRESS_REDUCED_MOTION_HEIGHT } from '@/components/ui/refresh-progress';
import { useProvidedMotionPolicy } from '@/lib/a11y/motion-context';
import { getAgentsBottomBands, getEmptyStatePresentation } from '@/lib/agents-bottom-chrome';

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
  // run under the corner overlay. The centered states keep all of it.
  const { centeredBottomInset } = getAgentsBottomBands({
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
    fabStyle,
    sidePadding,
    centeredBottomInset,
    compactEmptyState,
    compactLiveEmptyState,
  };
}
