import { STATE_ACTION_TARGET_DP, STATE_ACTION_VERTICAL_PADDING_DP } from '@/lib/a11y/tap-target';
import {
  EMPTY_STATE_ACTION_SLOT_GAP_DP,
  EMPTY_STATE_COPY_GAP_DP,
  EMPTY_STATE_ICON_BUBBLE_DP,
  EMPTY_STATE_SECONDARY_ACTION_GAP_DP,
  EMPTY_STATE_STACK_GAP_DP,
  TEXT_LARGE_LINE_HEIGHT_DP,
  TEXT_SMALL_LINE_HEIGHT_DP,
} from '@/lib/layout';

/**
 * The Agents live list's bottom overlay bands (the tab bar is a hard overlay
 * and the FAB band is a soft 56dp corner overlay).
 *
 * - `fabBand` is the FAB's own band (its height plus its margin above the tab
 *   bar) while it shows, and `0` while it is hidden.
 * - `centeredBottomInset` is the hard reserve the centered states clear: the
 *   tab bar plus the FAB band while the button shows, the tab bar alone when
 *   hidden.
 * - `surfaceBand` is the overlay the visible surface must clear: the keyboard
 *   pad while the keyboard is up, the tab bar otherwise.
 * - `listBand` is the total band the rows list must clear: the larger of the
 *   surface band and the centered inset while the button shows.
 * - `rowsFrameBand` is the part of `listBand` the keyboard container does not
 *   already cover, i.e. the remainder the rows frame keeps while the keyboard
 *   is up. A short-window clamped pad subtracts only the pad the body actually
 *   gave up.
 * - `keyboardUp` is true exactly while the reserved keyboard pad is positive.
 */
export function getAgentsBottomBands({
  tabBarHeight,
  showFab,
  fabSize,
  fabMargin,
  keyboardPad = 0,
}: {
  tabBarHeight: number;
  showFab: boolean;
  fabSize: number;
  fabMargin: number;
  keyboardPad?: number;
}) {
  const fabBand = showFab ? fabSize + fabMargin : 0;
  const centeredBottomInset = tabBarHeight + fabBand;
  const keyboardUp = keyboardPad > 0;
  const surfaceBand = keyboardUp ? keyboardPad : tabBarHeight;
  const listBand = Math.max(surfaceBand, showFab ? centeredBottomInset : 0);
  return {
    fabBand,
    centeredBottomInset,
    surfaceBand,
    listBand,
    rowsFrameBand: Math.max(0, listBand - keyboardPad),
    keyboardUp,
  };
}

/**
 * The full empty-state stack's fixed chrome and its `fontScale === 1` text
 * metrics: the icon bubble, the full stack gap, a `text-lg` title line, the
 * copy gap, a `text-sm` description line per wrapped line, the action slot's
 * top gap (`pt-3`, 10.5dp), and the action's `min-h-[48px]` floor plus its
 * compact `py-1.5` padding (10.5dp total).
 *
 * The class and dp pairs live in `layout.ts` and `a11y/tap-target.ts`, beside
 * the primitives that render them; the parity test compiles the utilities to
 * hold these values to the rendered classes.
 */

/**
 * Height the full empty-state presentation needs at `fontScale`. The text parts
 * scale with Dynamic Type: the app renders large text (`Button` uses `min-h`
 * exactly so a scaled label is not clipped, and the tabs layout switches its
 * label wrapping at `fontScale > 1.8`), so the title, the description and the
 * action all grow past their `fontScale === 1` values.
 *
 * The copy also re-wraps as it grows. A text box keeps its width while every
 * glyph widens with the scale, so a block that takes `n` lines at
 * `fontScale === 1` takes about `n * fontScale` lines later, and its height
 * grows with the square of the scale rather than the scale alone. Counting the
 * lines fixed (`descriptionLines` twice, the title never) under-estimated the
 * state by a whole text line at scale 2; a clear region between that estimate
 * and the real height then resolved `full` and left the hint and the Clear
 * action behind the tab bar. `wrappedLines` rounds the scaled line count up, so
 * the estimate stays above the rendered height and errs toward the compact
 * form (the icon is decorative; the copy and the action are not).
 *
 * The tab bar is a hard overlay, so a clear region shorter than this cannot
 * show the hint and the action above it: the state must render compact (device
 * capture `agents-search-empty`, revision f2181ae79, where the hint and the
 * Clear search action sat behind the bar).
 *
 * `titleLines` and `descriptionLines` are the line counts at `fontScale === 1`.
 * The title fits one line; the live description
 * (`agents.sessionList.noSessionsYetDescription`) is longer than one line at
 * phone width, so it defaults to two. `secondaryAction` reserves a second action
 * row: the no-match state when a search and a filter are both active wraps one
 * clear control per cause onto a second row of its `flex-row flex-wrap gap-2`
 * action row.
 */
export function getEmptyStateFullHeight({
  fontScale = 1,
  titleLines = 1,
  descriptionLines = 2,
  secondaryAction = false,
}: {
  fontScale?: number;
  titleLines?: number;
  descriptionLines?: number;
  secondaryAction?: boolean;
} = {}): number {
  // The box keeps its width while the glyphs scale, so the line count scales
  // with the font scale; round up to stay above the rendered height.
  const wrappedLines = (lines: number) => Math.ceil(lines * fontScale);
  const title = TEXT_LARGE_LINE_HEIGHT_DP * wrappedLines(titleLines) * fontScale;
  const description = TEXT_SMALL_LINE_HEIGHT_DP * wrappedLines(descriptionLines) * fontScale;
  // `Button`'s `text-sm` label scales; its `min-h-[48px]` floor is the shared
  // state-action target and its compact `py-1.5` padding does not scale with
  // the label.
  const action = Math.max(
    STATE_ACTION_TARGET_DP,
    TEXT_SMALL_LINE_HEIGHT_DP * fontScale + STATE_ACTION_VERTICAL_PADDING_DP
  );
  // The wrapped secondary action's row gap is a fixed rem value; each action in
  // the row is the same compact `sm` button as the primary, so its box keeps
  // the state-action target floor and gains the same `py-1.5` padding once a
  // scaled label grows past it.
  const secondary = secondaryAction
    ? EMPTY_STATE_SECONDARY_ACTION_GAP_DP +
      Math.max(
        STATE_ACTION_TARGET_DP,
        TEXT_SMALL_LINE_HEIGHT_DP * fontScale + STATE_ACTION_VERTICAL_PADDING_DP
      )
    : 0;
  return Math.round(
    EMPTY_STATE_ICON_BUBBLE_DP +
      EMPTY_STATE_STACK_GAP_DP +
      title +
      EMPTY_STATE_COPY_GAP_DP +
      description +
      EMPTY_STATE_ACTION_SLOT_GAP_DP +
      action +
      secondary
  );
}

/**
 * Choose the empty state's presentation for the room the body actually keeps.
 *
 * `bottomInset` is the inset the state's `StateSurface` resolves: the tab bar
 * alone while the FAB is hidden, and the bar plus the FAB band while it shows.
 * It is not a hard-coded bar height: the screen's own `StateSurfaceInsets`
 * raises the inherited reservation with it, and the tabs layout reserves the
 * bar alone (its 16dp scroll-content gap is content-only, so the centered
 * states are not shrunk by it). Measuring the decision against the bar alone
 * while the surface still resolved `tabBarHeight + 16` was 16dp optimistic, and
 * left the compact state running under the bar at the capture's geometry
 * (device capture `agents-search-empty`, revision f2181ae79).
 *
 * `reservedHeight` is the line `CenteredState` renders above the children and
 * subtracts from the band it publishes (`centered-state.tsx`): under reduced
 * motion `RefreshProgress` reserves its `h-9` box whether or not a pull is in
 * flight, so a decision that ignores it is about 31.5dp optimistic and can keep
 * the full form in a band that cannot hold it.
 *
 * The unmeasured first frame (`available === null`) stays full, exactly the
 * geometry before the body was measured, and the height the full state needs is
 * measured at the current `fontScale` (see `getEmptyStateFullHeight`).
 */
export function getEmptyStatePresentation({
  available,
  bottomInset,
  reservedHeight = 0,
  fontScale = 1,
  titleLines = 1,
  descriptionLines = 2,
  secondaryAction = false,
}: {
  available: number | null;
  bottomInset: number;
  reservedHeight?: number;
  fontScale?: number;
  titleLines?: number;
  descriptionLines?: number;
  secondaryAction?: boolean;
}): 'compact' | 'full' {
  return available !== null &&
    available - bottomInset - reservedHeight <
      getEmptyStateFullHeight({ fontScale, titleLines, descriptionLines, secondaryAction })
    ? 'compact'
    : 'full';
}
