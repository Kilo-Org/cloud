/**
 * Geometry of the bottom chrome the Agents live list must clear: the tab bar
 * (a hard overlay) and the FAB band (a soft 56dp corner overlay).
 *
 * The live list's own row pitch is the skeleton's `h-[76px]` inside a `py-1.5`
 * row (`session-list-screen.tsx`), i.e. 88dp; the real row (72dp measured)
 * fits inside it. In a short window (the 420dp-tall Android landscape window)
 * the full `tabBarHeight + FAB_SIZE + FAB_MARGIN` reserve left the list frame
 * ~59dp while one row is ~72dp, so the first card's branch line was cut at the
 * list's lower edge (device capture `agents-landscape-night`, revision
 * f2181ae79).
 */
export const SESSION_ROW_PITCH = 88;

/**
 * The Agents live list's bottom overlay bands.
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
 * Split the bottom reserve between the list's frame and its content.
 *
 * - The tab bar is a hard clearance and is never yielded: the frame keeps at
 *   least `tabBarHeight`.
 * - The FAB band is soft (the button is a 56dp corner overlay) and is yielded
 *   only as far as one row pitch requires, so at least `minViewport` stays
 *   readable above the band.
 * - The yielded part goes on the list's *content* (`content`), so the last row
 *   can still be scrolled clear of the button. It must never go on the frame:
 *   a frame padding is not scrollable on iOS, so it would clip the last rows
 *   under the bar (see the comment at `use-agents-list-chrome.ts`'s
 *   `listInsets`).
 *
 * `available === null` is the first, unmeasured frame: the whole reserve rides
 * on the frame, exactly the geometry before the body was measured.
 */
export function getAgentsListBottomInset({
  available,
  tabBarHeight,
  fabBand,
  minViewport = SESSION_ROW_PITCH,
}: {
  available: number | null;
  tabBarHeight: number;
  fabBand: number;
  minViewport?: number;
}) {
  if (available === null) {
    return { frame: tabBarHeight + fabBand, content: 0 };
  }
  const frame = Math.min(tabBarHeight + fabBand, Math.max(tabBarHeight, available - minViewport));
  return { frame, content: tabBarHeight + fabBand - frame };
}

/**
 * The full empty-state stack's fixed chrome and its `fontScale === 1` text
 * metrics: the icon bubble, a block gap, a `text-lg` title line, the
 * title-to-description gap, a `text-sm` description line per wrapped line, a
 * block gap, and the action's `min-h-[48px]` plus the button's `py-2`.
 *
 * Every rem-based value is 14dp, not 16dp: NativeWind v5 fixes 1rem at 14pt
 * (`button.tsx`). So `h-14` (3.5rem) is 49, `gap-4` (1rem) 14, the `text-lg`
 * line-height (1.75rem) 24.5, `gap-1`
 * (0.25rem) 3.5, the `text-sm` line-height (1.25rem) 17.5 and `py-2` (0.5rem
 * per side) 14. The `48` is the shared state-action floor
 * (`STATE_ACTION_TARGET_DP` in `a11y/tap-target.ts`, a px literal that does not
 * scale with rem); it is spelled here rather than imported so this module stays
 * free of the `react-native` import that module carries.
 */
const EMPTY_STATE_BUBBLE_HEIGHT = 49;
const EMPTY_STATE_BLOCK_GAP = 14;
const EMPTY_STATE_TITLE_LINE_HEIGHT = 24.5;
const EMPTY_STATE_DESCRIPTION_GAP = 3.5;
const EMPTY_STATE_DESCRIPTION_LINE_HEIGHT = 17.5;
const EMPTY_STATE_ACTION_MIN_HEIGHT = 48;
const EMPTY_STATE_ACTION_PADDING = 14;
// The live empty state stacks a second action (its history link) under the
// primary button: a `gap-3` block gap (0.75rem, 10.5dp, fixed) plus the link's
// own box. That box carries the platform touch target (44pt on iOS, 48dp on
// Android) as a px literal, so it does not scale with rem, while a label
// scaled by Dynamic Type still grows past it, exactly as the primary action's
// does. The estimate takes the larger of the two floors, the Android one, so it
// stays above the rendered height on either platform and errs toward the
// compact form.
const EMPTY_STATE_SECONDARY_ACTION_GAP = 10.5;
const EMPTY_STATE_SECONDARY_ACTION_TARGET = 48;
const EMPTY_STATE_SECONDARY_ACTION_LINE_HEIGHT = 17.5;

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
 * row: the live empty state's stacked history link, and the no-match state when a
 * search and a filter are both active and it renders one clear control per cause.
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
  const title = EMPTY_STATE_TITLE_LINE_HEIGHT * wrappedLines(titleLines) * fontScale;
  const description =
    EMPTY_STATE_DESCRIPTION_LINE_HEIGHT * wrappedLines(descriptionLines) * fontScale;
  // `Button`'s `text-sm` label scales; its `min-h-[48px]` floor is the shared
  // state-action target and `py-2` does not scale with the label.
  const action = Math.max(
    EMPTY_STATE_ACTION_MIN_HEIGHT,
    EMPTY_STATE_DESCRIPTION_LINE_HEIGHT * fontScale + EMPTY_STATE_ACTION_PADDING
  );
  // The stacked secondary action's gap is a fixed rem value; its own box does
  // not scale, so it stays at the platform target until a scaled label grows
  // past it.
  const secondary = secondaryAction
    ? EMPTY_STATE_SECONDARY_ACTION_GAP +
      Math.max(
        EMPTY_STATE_SECONDARY_ACTION_TARGET,
        EMPTY_STATE_SECONDARY_ACTION_LINE_HEIGHT * fontScale
      )
    : 0;
  return Math.round(
    EMPTY_STATE_BUBBLE_HEIGHT +
      EMPTY_STATE_BLOCK_GAP +
      title +
      EMPTY_STATE_DESCRIPTION_GAP +
      description +
      EMPTY_STATE_BLOCK_GAP +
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
