/**
 * The layout contract's shared classes (`apps/mobile/AGENTS.md`, "Layout
 * contract"). Every screen, header, sheet, list row, section header and empty
 * state sits at the same page gutter, and a scrolling body keeps one section
 * gap and one top pad, so a screen cannot drift from the others.
 *
 * The strings stay literal: NativeWind compiles the classes it finds at build
 * time, so an interpolated or composed value would not exist on device.
 */

/** The one horizontal page inset: 14pt. */
export const SCREEN_GUTTER_CLASS = 'px-4';

/**
 * The same 14pt inset as a number, for the one place that has to know a
 * body's width before its container has laid out: `px-4` at the app's 14pt
 * rem. A block that picks a layout from its own measured width reads this
 * for its first frame instead of guessing.
 */
export const SCREEN_GUTTER_DP = 14;

/**
 * The contract's 21pt break between the blocks of one screen body. A body whose
 * content is a single wrapper puts this on the wrapper: the body class spaces
 * its own children, and the wrapper is the only one there.
 */
export const SCREEN_SECTION_GAP_CLASS = 'gap-6';

/** A scrolling screen body: 21pt between sections, 14pt gutter, 10.5pt top pad. */
export const SCREEN_BODY_CLASS = 'gap-6 px-4 pt-3';

/**
 * The top offset a nested section keeps inside a tighter group: the contract's
 * 21pt section gap (`SCREEN_SECTION_GAP_CLASS`) less the 7pt the group's
 * `gap-2` already lands above the child. Measured on the new-session form, the
 * branch block then starts 21.4pt under the repository field, the same break
 * the Run on and Repository sections keep.
 */
export const NESTED_SECTION_GAP_CLASS = 'mt-4';

/**
 * The separation a compact `top` state keeps from the control above it in a
 * list: the search field's own `my-3` lands its 10.5pt under the field, and this
 * constant lands the second 10.5pt, so the pair is the contract's 21pt section
 * gap (`SCREEN_SECTION_GAP_CLASS`) instead of the 10.5pt a state with no spacing
 * of its own leaves. A state that has a section header below it adds its own
 * bottom gap on top of this one: the model picker spells that form out as
 * `"mt-3 mb-6"` because its file already spends the whole 300 code lines the
 * lint config admits. A state that is the last thing in its scroller adds
 * nothing, because the scroller already pads the end.
 */
export const CONTROL_TO_STATE_GAP_CLASS = 'mt-3';

/**
 * Bottom-tab label typography: the one class string `TabBarLabel` renders and
 * `tab-bar-layout` measures against. NativeWind's rem is 14pt, so
 * `leading-[1rem]` is the 14dp line box the layout estimator reserves per line.
 */
export const TAB_LABEL_TYPOGRAPHY_CLASS =
  'font-mono-medium text-[11px] leading-[1rem] uppercase tracking-[0.2px]';

/** Font size in dp of `TAB_LABEL_TYPOGRAPHY_CLASS` (`text-[11px]`). */
export const TAB_LABEL_FONT_SIZE_DP = 11;

/** Line box in dp of `TAB_LABEL_TYPOGRAPHY_CLASS` (`leading-[1rem]` at 14pt rem). */
export const TAB_LABEL_LINE_HEIGHT_DP = 14;

/** Tracking in px of `TAB_LABEL_TYPOGRAPHY_CLASS` (`tracking-[0.2px]`). */
export const TAB_LABEL_LETTER_SPACING_PX = 0.2;

/**
 * The `Text` large variant (`EmptyState`'s title): `text-lg` at the app's
 * 14pt rem, whose 1.75rem line box is 24.5dp.
 */
export const TEXT_LARGE_TYPOGRAPHY_CLASS = 'text-lg font-semibold';
export const TEXT_LARGE_LINE_HEIGHT_DP = 24.5;

/**
 * The `Text` muted variant (`EmptyState`'s description): `text-sm` at the
 * app's 14pt rem, whose 1.25rem line box is 17.5dp. `Button`'s compact label
 * also renders `text-sm`, so the action's scaled label shares this line box.
 */
export const TEXT_MUTED_TYPOGRAPHY_CLASS = 'text-muted-foreground text-sm';
export const TEXT_SMALL_LINE_HEIGHT_DP = 17.5;

/**
 * The `EmptyState` stack's geometry: the card-style icon bubble, the full and
 * compact stack gaps, the copy gap between title and description, the action
 * slot's top gap (`pt-3`), and the gap between wrapped actions in an action row.
 * Components render these class strings and the layout estimator measures the
 * same dp values, so a class change cannot leave the estimate behind.
 */
export const EMPTY_STATE_ICON_BUBBLE_CLASS =
  'h-14 w-14 rounded-full border border-border bg-card dark:bg-secondary-fill';
export const EMPTY_STATE_ICON_BUBBLE_DP = 49;
export const EMPTY_STATE_STACK_GAP_CLASS = 'gap-4';
export const EMPTY_STATE_STACK_GAP_DP = 14;
export const EMPTY_STATE_COMPACT_STACK_GAP_CLASS = 'gap-2';
export const EMPTY_STATE_COPY_GAP_CLASS = 'gap-1';
export const EMPTY_STATE_COPY_GAP_DP = 3.5;
export const EMPTY_STATE_ACTION_SLOT_GAP_CLASS = 'pt-3';
export const EMPTY_STATE_ACTION_SLOT_GAP_DP = 10.5;
export const EMPTY_STATE_SECONDARY_ACTION_GAP_CLASS = 'gap-2';
export const EMPTY_STATE_SECONDARY_ACTION_GAP_DP = 7;
