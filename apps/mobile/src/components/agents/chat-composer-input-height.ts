/**
 * Shared "scrollable at max height" threshold for the agents chat composer.
 * Mirror-Text (`useTextHeight`) owns growth measurement; this module keeps the
 * gate used by the row's `scrollEnabled` and the composer's swipe-down pan.
 */

/** Mirrors the input row's own geometry: `paddingHorizontal` on the TextInput. */
export const COMPOSER_INPUT_PADDING_HORIZONTAL = 16;
/** … and the 1px `border` on the wrapper View that `onLayout` measures. */
const COMPOSER_INPUT_BORDER_WIDTH = 1;

/**
 * Screen chrome above the composer that the remaining-space cap must not eat:
 * the `ScreenHeader` (back-button row ~44 + padding ~20) plus a deliberately
 * conservative allowance shared with the new-session prompt. The allowance is
 * generous on purpose: scrolling the input earlier can never push the composer
 * off screen, so the shared value is kept at 92 and the top inset is subtracted
 * separately by the cap.
 */
export const SESSION_HEADER_HEIGHT = 92;

/**
 * Legacy reserve retained from the removed empty-session starter chips: two
 * rows at ~48 min height plus the 8px gap and 8px bottom padding (112). The
 * mobile UI no longer renders starter chips, but the chat composer budget still
 * folds this value into `COMPOSER_CHROME_HEIGHT`.
 */
const STARTER_ROW_HEIGHT = 112;

/**
 * Composer chrome other than the input itself, kept out of the input's
 * remaining-space budget: the control-row padding (20), the toolbar (48), the
 * counter (16), the retained legacy `STARTER_ROW_HEIGHT` reserve (112), and a
 * reserve for the attachment strip (40). The legacy reserve stays folded in so
 * the existing chat composer cap remains 236 even though no starter row renders.
 * The toolbar allowance is the row's tallest control: the voice toggle
 * renders the shared 48dp target box on either platform, so the row reaches
 * 48dp even where the send control keeps its 44pt frame. Conservative so the
 * input stays clear of the keyboard at every Dynamic Type scale.
 */
export const COMPOSER_CHROME_HEIGHT = 124 + STARTER_ROW_HEIGHT;

/**
 * Width of the real text area inside the composer input row.
 *
 * `onLayout` reports the wrapper's border box, so both the wrapper border and
 * the TextInput's horizontal padding come off. Measuring even 1px wider makes
 * the mirror Text fit a word the real input wraps, which renders the input one
 * line short with `scrollEnabled` still false — the clipped word is then
 * unreachable.
 */
export function resolveComposerTextContentWidth(wrapperWidth: number): number {
  return wrapperWidth - (COMPOSER_INPUT_PADDING_HORIZONTAL + COMPOSER_INPUT_BORDER_WIDTH) * 2;
}

export function shouldEnableComposerInputScroll(height: number, maxHeight: number): boolean {
  return height >= maxHeight;
}

/**
 * Hard cap for the agent chat composer input, in unscaled points.
 *
 * The remaining-space cap alone lets the input fill a tall window (and the
 * whole space above the keyboard on a tablet), which pushes the transcript off
 * screen. The input scrolls past this height instead of growing further.
 */
export const COMPOSER_INPUT_MAX_HEIGHT = 124;

/**
 * New-session prompt TextInput geometry, mirroring the input's own classes:
 * `leading-[1.5rem]` lines, `py-2` vertical padding, and the three-line floor an empty
 * prompt starts at. Exported so the clipped-last-line regression test measures
 * the frame the prompt actually renders instead of re-declaring the numbers.
 */
export const NEW_SESSION_PROMPT_LINE_HEIGHT = 24;
/**
 * The input's `py-2` in dp per side: NativeWind's native rem is 14, so the
 * utility is 7, which the design-gate dump reports as `paddingBlock: 7`.
 * Shared with the prompt's clip-edge math so the rendered padding and the
 * height model cannot drift apart.
 */
export const NEW_SESSION_PROMPT_VERTICAL_INSET = 7;
export const NEW_SESSION_PROMPT_DEFAULT_LINES = 3;

/**
 * Rendered height of `lineCount` prompt lines: the (font-scaled) line box plus
 * the input's vertical padding (one inset per side). The new-session prompt's
 * minimum height uses this with `NEW_SESSION_PROMPT_DEFAULT_LINES`.
 */
export function resolveNewSessionPromptHeight(lineHeight: number, lineCount: number): number {
  return lineHeight * lineCount + NEW_SESSION_PROMPT_VERTICAL_INSET * 2;
}

/**
 * Remaining-space cap for the composer input, bounded by an absolute cap. The
 * input may grow only into the space left after the keyboard, the safe areas,
 * the session header, and every other piece of composer chrome (attachment
 * strip, send/stop, mic, newline control, counter) are subtracted
 * from the window height, and never past `absoluteMaxHeight`. The result is
 * floored at `minHeight` so a single-line input is always readable, and a
 * degenerate window (keyboard + chrome exceeding the window) can never return
 * a negative height.
 */
export function resolveComposerMaxHeight({
  windowHeight,
  safeAreaInsetTop,
  safeAreaInsetBottom,
  keyboardHeight,
  sessionHeaderHeight,
  composerChromeHeight,
  minHeight,
  absoluteMaxHeight,
}: {
  windowHeight: number;
  safeAreaInsetTop: number;
  safeAreaInsetBottom: number;
  keyboardHeight: number;
  sessionHeaderHeight: number;
  composerChromeHeight: number;
  minHeight: number;
  absoluteMaxHeight: number;
}): number {
  const remaining =
    windowHeight -
    safeAreaInsetTop -
    safeAreaInsetBottom -
    keyboardHeight -
    sessionHeaderHeight -
    composerChromeHeight;
  return Math.max(minHeight, Math.min(Math.floor(remaining), absoluteMaxHeight));
}

/**
 * Snap a capped composer input height down to a whole number of text lines.
 *
 * A capped multiline input must be `n * lineHeight + verticalPadding`: when the
 * cap is not line-aligned, Android's `TextInput` scrolls to keep the caret (at
 * the end of the draft) visible by a partial line, so the first visible line is
 * painted cut by the input's top edge. Flooring the cap to a whole number of
 * lines makes the scrolled content land on a line boundary instead.
 *
 * The result never falls below `minHeight`, and a degenerate geometry
 * (non-positive line height or vertical padding) returns the height unchanged
 * rather than dividing by zero. The caller passes the measured line pitch and
 * the input's own unscaled vertical padding.
 */
export function alignComposerInputHeightToLines({
  height,
  lineHeight,
  verticalPadding,
  minHeight,
}: {
  height: number;
  lineHeight: number;
  verticalPadding: number;
  minHeight: number;
}): number {
  if (lineHeight <= 0 || verticalPadding <= 0) {
    return height;
  }
  const lines = Math.floor((height - verticalPadding) / lineHeight);
  return Math.max(minHeight, lines * lineHeight + verticalPadding);
}
