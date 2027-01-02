import { I18nManager, Platform } from 'react-native';

// The one place the mobile tap-target geometry lives. Components import these
// numbers and classes instead of re-spelling them, so the audit floor, the
// design target and the box that carries them stay in step.

/**
 * The smallest box a control-size audit accepts on a control's own
 * accessibility node. The audit reads that node's view rect, so `hitSlop` does
 * not lift a smaller box above this floor (`DESIGN.md` touch-target rule).
 */
export const MIN_TAP_TARGET_DP = 28;

/**
 * The touch target `DESIGN.md:364` requires on touch surfaces, even when the
 * visual control is compact.
 */
export const TOUCH_TARGET_DP = 44;

/**
 * What a `min-h-[28px]` box lays out at on Android: density 2.625 draws whole
 * physical pixels, so the 28dp floor rounds down to 27.8dp.
 * {@link LINE_ACTION_HIT_SLOP} already carries 9dp a side for this reason —
 * 27.8 + 2 * 9 = 45.8dp holds, while 8dp a side lands at 43.8dp. Every reach
 * assertion measures from this value rather than from {@link MIN_TAP_TARGET_DP},
 * because the declared 28dp is what makes 8dp look sufficient.
 */
export const FLOOR_BOX_MEASURED_DP = 27.8;

/**
 * The floor a control renders on its own node at {@link TOUCH_TARGET_DP}.
 * Explicit px, because NativeWind's rem is 14pt here — no scale step lands on
 * 44pt (`min-h-12` measures 42).
 */
export const TOUCH_TARGET_CLASS = 'min-h-[44px]';

/**
 * Android's minimum touch-target size (`<Button>` 48dp rule, the size the
 * control-size audit reports from the node's own view rect). `hitSlop` widens
 * the touch region but not the rect, so an icon-only control meets this only
 * with a real 48dp box.
 */
export const ICON_TARGET_DP = 48;

/**
 * The box an interactive icon-only control renders: its own node carries the
 * whole {@link ICON_TARGET_DP} target. Explicit px, because NativeWind's rem
 * is 14pt here — `h-11` measures 38.5pt on device, under Android's 48dp
 * minimum. Icon glyphs inside stay at their designed size; the box only
 * centres them on the larger target.
 */
export const ICON_TARGET_BOX_CLASS = 'h-[48px] w-[48px] items-center justify-center';

/**
 * The width half of {@link ICON_TARGET_BOX_CLASS}, for a row that reserves the
 * control's own width beside its text without taking the box's height. A 48dp
 * band inside such a row would be that row's tallest item and push its content
 * apart, so the row keeps an empty cell of exactly this width instead.
 */
export const ICON_TARGET_WIDTH_CLASS = 'w-[48px]';

/**
 * The minimum an action's own node renders inside a state surface — an empty
 * or error state's way out. Android's `<Button>` rule is 48dp, and a
 * control-size audit reads the pressed node's view rect, so the shared
 * `Button` default frame (`min-h-[44px]`) lands 4dp under it; `hitSlop` widens
 * the touch region without moving that rect. 48 clears iOS's 44pt on the same
 * node, so one class serves both platforms and no `Platform` branch is needed.
 * Explicit px, because NativeWind's rem is 14pt here.
 */
export const STATE_ACTION_TARGET_DP = 48;

/** The floor every state surface's action renders, as {@link STATE_ACTION_TARGET_DP}. */
export const STATE_ACTION_CLASS = 'min-h-[48px]';

/**
 * The vertical padding a state action's compact `sm` Button frame adds above
 * and below its label (`py-1.5`, 5.25dp a side at NativeWind's 14pt rem,
 * 10.5dp total). `COMPACT_BUTTON_FRAME_CLASS` owns the class; the empty-state
 * layout estimator reads this dp value so a scaled label's action height
 * follows the rendered frame.
 */
export const STATE_ACTION_VERTICAL_PADDING_DP = 10.5;

/**
 * The frame an interactive row or segment renders on its own pressable node —
 * a selection row, a menu row, a disclosure row, a picker row. A row sized by
 * its content reports that content's height, and `hitSlop` widens the touch
 * region without moving the rect a control-size audit reads, so the floor has
 * to be the row's class. The same floor clears Android's button minimum and the
 * design target on iOS, so one class serves both platforms and no `Platform`
 * branch is needed. Explicit px, because NativeWind's rem shrinks the
 * `min-h-11` scale step below both.
 */
export const ROW_TARGET_CLASS = 'min-h-[48px]';

/**
 * The frame a tab entry renders on its own pressable node. A tab sized by its
 * label is only as wide as the word: the Agents/To-dos switch measured 25pt in
 * RTL and 40pt in English, under the design target on the horizontal axis even
 * though the row floor held the vertical one. The floor is applied on both
 * axes, so a short label in any locale still offers a 48pt target.
 */
export const TAB_TARGET_CLASS = 'min-h-[48px] min-w-[48px]';

/**
 * The frame a stacked form gives its pickers — Account, Run on, Repository and
 * the branch row under them. One field shape for the whole column, so a form
 * never shows two trigger heights side by side.
 *
 * It carries no vertical padding of its own on purpose: a floor placed on the
 * frame is measured against its border box, so a state whose content is
 * already {@link ROW_TARGET_CLASS} tall renders one border taller than a state
 * whose content is a line of text, and the column moves as that state arrives.
 * The body inside it owns the height instead (see
 * {@link FIELD_TRIGGER_BODY_CLASS}).
 */
export const FIELD_TRIGGER_FRAME_CLASS =
  'flex-row items-center rounded-lg border border-border bg-secondary px-3';

/**
 * The content box inside {@link FIELD_TRIGGER_FRAME_CLASS}. Every trigger and
 * every state of one renders in this box, so all of them measure
 * `48 dp + the frame's two borders` (50 dp) — above `DESIGN.md:364`'s 44pt
 * floor, and the height the controls beside them take rather than their own:
 * a 48 dp action on the same row stretches to this frame's outer edges, so the
 * two boxes line up instead of one sitting a border inside the other. A value
 * line, a skeleton, a note or a 48 dp action all fit inside it without growing
 * the frame.
 */
export const FIELD_TRIGGER_BODY_CLASS = 'min-h-[48px] flex-1 flex-row items-center gap-2';

/**
 * The frame a screen header's titled control renders on its own pressable
 * node — the pressable title and a header title composed of its own content.
 * A title sized by its text reports that line's height (`text-lg` is 24.8dp),
 * and `hitSlop` widens the touch region without moving the rect a control-size
 * audit reads, so the floor has to be the control's own class. 48 keeps the
 * measured box on Android's button minimum and clears iOS's 44pt on the same
 * node; the header row is already this tall, so the header height does not
 * change.
 */
export const HEADER_TITLE_TARGET_CLASS = 'min-h-[48px]';

/**
 * The box a profile row's identity block renders: the item's name and what
 * qualifies it, declared first in the row. It spans {@link ICON_TARGET_DP}, the
 * height of the controls beside it, so its frame is the row's leading top
 * corner rather than a shorter block the taller control boxes start above.
 * Assistive technology focuses a row from its layout, so a block that starts
 * higher is reached before those controls. Explicit px, because NativeWind's
 * rem is 14pt here.
 */
export const ROW_IDENTITY_CLASS = 'min-h-[48px] min-w-0 flex-1 justify-center';

/**
 * The frame a dense interactive row renders when it keeps the group's own
 * rhythm instead of {@link ROW_TARGET_CLASS}: `py-3` top and bottom plus the
 * row's 13px value line. Measured on the Android emulator at font scale 1, a
 * `KvRow` reads 38.9–39.6 dp tall — the rhythm every `KvRow` group already
 * uses. A list of counts reads as one column, so its rows keep that rhythm
 * rather than the taller interactive frame.
 */
export const DENSE_ROW_FRAME_DP = 39;

/** The frame a dense row renders, as {@link DENSE_ROW_FRAME_DP}. */
export const DENSE_ROW_FRAME_CLASS = 'min-h-[39px]';

/**
 * Per-side vertical `hitSlop` of a row on {@link DENSE_ROW_FRAME_DP}:
 * `39 + 3 + 3 = 45 dp`, past `DESIGN.md:364`'s 44pt design target, so even the
 * shortest measured frame (38.9 dp) reaches 44.9 dp. Stacked rows share the
 * boundary between them, so two neighbours' reaches meet instead of leaving a
 * dead strip, and neither reaches another control.
 */
export const DENSE_ROW_HIT_SLOP_DP = 3;

/** The `hitSlop` a row on {@link DENSE_ROW_FRAME_DP} renders, as {@link DENSE_ROW_HIT_SLOP_DP}. */
export const DENSE_ROW_HIT_SLOP = {
  top: DENSE_ROW_HIT_SLOP_DP,
  bottom: DENSE_ROW_HIT_SLOP_DP,
} as const;

/**
 * The box a section header's text action renders, in dp. It carries the target
 * on its own node, and its vertical margins cancel the box back down to the
 * header's one-line content band, so a header with an action is exactly as tall
 * as one without and every section keeps the same gap to the block above it.
 */
export const SECTION_ACTION_FRAME_DP = 28;

/**
 * The line a section header's eyebrow label lays out on, in dp: `Text`'s
 * `EYEBROW_LINE_HEIGHT_DP` (`components/ui/text.tsx`), which the eyebrow
 * variant applies in every script. The action cancels against this line, not
 * the glyph size, so its copy centres on the section label.
 */
export const SECTION_ACTION_LABEL_LINE_DP = 22;

/**
 * The box a section header's text action renders, as {@link SECTION_ACTION_FRAME_DP}:
 * `-my-[3px]` is `-(28 - 22) / 2`, the eyebrow's line box. The box then holds
 * no height of its own — its margin box is the label's line, centred on it, and
 * the row's own `py-2` (7pt a side) is taller than the 3pt overhang — so the
 * box neither paints nor receives a touch past the row's bounds (Android
 * delivers a touch only inside a parent view) while the label keeps its line
 * and its padding.
 */
export const SECTION_ACTION_BOX_CLASS = 'min-h-[28px] min-w-[48px] -my-[3px]';

/**
 * The box a compact action renders at the end of a caption line — the markdown
 * code fence's copy control. The line there is the `caption` variant's 14dp box
 * (`text-xs`), not the eyebrow's {@link SECTION_ACTION_LABEL_LINE_DP} line a
 * section header uses, so it cancels its own slack (`-(28 - 14) / 2`) and the
 * fence header stays one line tall instead of growing to the box. The width
 * floor and the vertical slop are the section header action's.
 */
export const CAPTION_ACTION_BOX_CLASS = 'min-h-[28px] min-w-[48px] -my-[7px]';

/**
 * Per-side vertical `hitSlop` of a {@link SECTION_ACTION_FRAME_DP} action:
 * `28 + 9 + 9 = 46 dp`, past the `DESIGN.md:364` 44 dp target. React Native does
 * not deliver a touch outside the view that holds it, so the delivered area is
 * the box the row carries (28 dp, exactly the audit floor) and the slop is the
 * declared reach the control-size audit reads.
 */
export const SECTION_ACTION_HIT_SLOP_DP = 9;

/** The `hitSlop` a section header action renders, as {@link SECTION_ACTION_HIT_SLOP_DP}. */
export const SECTION_ACTION_HIT_SLOP = {
  top: SECTION_ACTION_HIT_SLOP_DP,
  bottom: SECTION_ACTION_HIT_SLOP_DP,
} as const;

/**
 * The box every icon-only control renders. Its own node carries the target, as
 * a control-size audit measures, and 32pt clears the audit's
 * {@link MIN_TAP_TARGET_DP} floor while fitting the agents header row's
 * existing `min-h-11` (`session-list-screen.tsx:160`) so no surrounding layout
 * moves. `DESIGN.md` keeps the compact control while the touch region below
 * grows to {@link TOUCH_TARGET_DP}.
 */
export const COMPACT_CONTROL_BOX_CLASS = 'h-[32px] w-[32px] items-center justify-center';

/**
 * The pull toward the row's end edge that puts a
 * {@link COMPACT_CONTROL_BOX_CLASS} control's glyph on the row's inset: the box
 * sits 9pt inside the row's 16pt end padding, so its 16pt glyph ends 16pt from
 * the edge, where the leading icon starts. 7pt, not the scale's 8pt, which
 * would leave the glyph a point off the inset.
 */
export const COMPACT_CONTROL_ROW_END_CLASS = '-me-[7px]';

/**
 * A settings row's content band: the row's 48pt frame
 * (`ROW_FRAME_CLASS`) less its 10.5pt vertical padding a side, spelled
 * `min-h-[48px]` less `py-3` twice. A trailing control that contributes more
 * than this sets the row's height, so it must cancel down to it, and a
 * placeholder that stands in for such a control derives its own height from
 * this number.
 */
export const ROW_FRAME_CONTENT_DP = 27;

/**
 * The vertical margin a full {@link TOUCH_TARGET_DP} control cancels per side
 * when it is hosted in a {@link ROW_FRAME_CONTENT_DP}-tall row:
 * `(44 - 27) / 2 = 8.5`. A control-size audit reads the control's own node
 * rect, so `hitSlop` cannot lift a compact box and the node itself must render
 * the target; the negative margin then keeps the node from setting the row's
 * height, contributing the content band instead. The measured Android switch
 * node is 44.19dp tall, so the row lands on the same 48pt frame as the
 * `KvRow` beside it instead of the 53pt one a 32dp contribution produced. The
 * row's 10.5pt padding keeps the overhang inside the row's bounds, because
 * Android drops a touch outside a parent view.
 */
export const TOUCH_TARGET_OVERHANG_DP = (TOUCH_TARGET_DP - ROW_FRAME_CONTENT_DP) / 2;

/**
 * The host a row gives a `Switch` when the row is not itself on
 * {@link TOUCH_TARGET_DP} — the slash command row, whose content band is its
 * text lines. The switch's node renders the target and cancels the excess with a
 * negative vertical margin, so a host that took only that layout height (the
 * row's content band) would be the parent a touch must land in, and Android
 * delivers a touch only inside the parent view: the 44dp control would receive
 * the band. The host takes the target as its own height, centring the node in
 * it, and cancels the same overhang, so the row still sees only the content band.
 */
export const SWITCH_HOST_CLASS = 'h-[44px] -my-[8.5px] shrink-0 items-center justify-center';

/**
 * The line a settings section's `Text variant="heading"` lays out on, in dp:
 * `text-base` at this app's 14dp rem, measured at 21.33dp in the design gate's
 * Android dump. A header row carrying a switch lands on a taller band, and this
 * line is the half of that band's excess the row's pull is measured from.
 */
export const SETTINGS_HEADING_LINE_DP = 21;

/**
 * The pull a settings section header takes below its title row, in dp:
 * `(28 - 21) / 2 = 3.5`, where the band is {@link MIN_TAP_TARGET_DP}. The
 * switch's box is centred in the row, so half of the band it adds over the
 * heading line sits under the title's own line; the row's bottom margin cancels
 * exactly that half, and the title-to-description gap stays the tight inner gap
 * `gap-1` (3.5dp) that the detector groups and the replaced card use. A row
 * sized by the switch instead pushed the description half a box further from
 * the title.
 */
export const SETTINGS_SWITCH_ROW_PULL_DP = (MIN_TAP_TARGET_DP - SETTINGS_HEADING_LINE_DP) / 2;

/**
 * The title row of a settings section header with a switch, as
 * {@link MIN_TAP_TARGET_DP} plus the pull below it: `min-h-[28px]` for the row's
 * own band (the control-size floor, because the row is the switch's parent and a
 * touch is delivered only inside each ancestor's bounds), `-mb-[3.5px]` for the
 * bottom margin. The row's `items-center` centres both the heading and the
 * switch in that band, so the switch's visible track (about 27dp) sits fully
 * inside the delivered area while its node keeps {@link TOUCH_TARGET_DP}. The
 * row carries no negative top margin: it starts at the header group's top, and
 * anything above it is clipped by the group.
 */
export const SETTINGS_SWITCH_ROW_CLASS = 'min-h-[28px] -mb-[3.5px]';

/**
 * The label pressable inside a `ROW_FRAME_CLASS` row cancels the frame's
 * vertical padding and pads itself back by the same amount, so its own node
 * spans the whole 48pt row while its content stays on the content band. A
 * control-size audit reads the pressable's own rect, and `hitSlop` does not
 * lift it: a 27pt pressable with slop measured below the 28pt floor. A
 * `min-h-[48px]` floor inside the padded frame instead made every preference
 * row 69pt tall beside a 48pt `KvRow`.
 */
export const ROW_FRAME_CONTENT_PRESS_CLASS = '-my-3 py-3';

/**
 * Per-side `hitSlop` for {@link COMPACT_CONTROL_BOX_CLASS}, so the touch region
 * is 32 + 16 = 48pt. 48, not 44: Android lays a target out in whole physical
 * pixels, and a 44dp box at density 420 measured 43.81dp in the run behind
 * closed PR 6378, so the control-size audit's reach carries past
 * `DESIGN.md:364`'s 44pt rather than landing on it.
 */
export const COMPACT_CONTROL_HIT_SLOP_DP = 8;

/**
 * The `hitSlop` a {@link COMPACT_CONTROL_BOX_CLASS} control renders, as
 * {@link COMPACT_CONTROL_HIT_SLOP_DP}. A control that takes its box as a
 * `style` object takes the slop as this object.
 */
export const COMPACT_CONTROL_HIT_SLOP = {
  top: COMPACT_CONTROL_HIT_SLOP_DP,
  bottom: COMPACT_CONTROL_HIT_SLOP_DP,
  left: COMPACT_CONTROL_HIT_SLOP_DP,
  right: COMPACT_CONTROL_HIT_SLOP_DP,
} as const;

/**
 * The box an in-field clear control renders at the end of a search field.
 *
 * The control sits inside the field's content box next to its `TextInput`, so
 * this box carries the target on its own node rather than through `hitSlop`:
 * `hitSlop` grows the touch region but not the frame a control-size audit
 * reads, and a reach toward the input would take taps the field itself should
 * get. The box is {@link ICON_TARGET_DP}, not the 44pt design target, because
 * Android lays a control out in whole physical pixels and a 44pt box measures
 * under the target there; this is the reason {@link COMPACT_CONTROL_HIT_SLOP_DP}
 * reaches past 44pt instead of onto it.
 *
 * A box taller than the shared single-line `Input`'s `min-h-[44px]` would grow
 * the field, so it cancels the difference in layout: `-my-[7px]` is 7pt a side
 * at NativeWind's 14pt rem, so the box contributes 48 - 14 = 34pt to the row's
 * cross size — under the input's floor, which therefore keeps setting the
 * field's height. The margin does not move the border box: the row centres that
 * box against the input's 44pt content area, so it overhangs the content area
 * by `(48 - 44) / 2 = 2pt` each side and still paints and hit-tests its whole
 * height inside the field's 7pt `py-2` padding, with 5pt to spare before the
 * field's own edge. The same shape as `LINE_ACTION_BOX_CLASS` on a line of copy.
 */
export const FIELD_CLEAR_BOX_CLASS = 'h-[48px] w-[48px] -my-[7px] items-center justify-center';

/**
 * Per-side `hitSlop` of the shared `Button`'s compact size (`sm`), whose
 * `min-h-[36px]` frame stays the visual height. 5, not 4: a 36dp frame at
 * density 420 renders 35.81dp, and 4 per side then lands on 43.81dp — under
 * `DESIGN.md:364`'s 44pt, not on it. 36 + 5 + 5 = 46pt keeps a margin on both
 * axes without the extra band two buttons on a `gap-2` row would each claim at
 * 6 per side.
 */
export const COMPACT_BUTTON_HIT_SLOP = { top: 5, bottom: 5, left: 5, right: 5 } as const;

/**
 * The frame the shared `Button` renders at its compact size (`sm`). The size is
 * a minimum, not a fixed height, so a label scaled by large Dynamic Type grows
 * the button instead of clipping it; the frame plus
 * {@link COMPACT_BUTTON_HIT_SLOP} reaches the design target.
 */
export const COMPACT_BUTTON_FRAME_CLASS = 'min-h-[36px] rounded-md px-3 py-1.5';

/**
 * The frame a compact `h-11` control renders, in pt. NativeWind's rem is 14pt
 * here, so `h-11` (2.75rem) measures 38.5pt on device: above the
 * {@link MIN_TAP_TARGET_DP} floor a control-size audit accepts, and
 * {@link COMPACT_H11_HIT_SLOP_DP} per side carries it to
 * {@link TOUCH_TARGET_DP}. This is the second compact geometry beside
 * {@link COMPACT_CONTROL_BOX_CLASS}: an `h-11` frame is set by its
 * surroundings' layout (`discussion-thread.tsx`, `comment-row.tsx`), not by the
 * icon-button box that 32pt defines. The frames stay literal class strings in
 * the components (NativeWind reads them at build time); these numbers keep the
 * arithmetic and its checks in one place. `comment-trailing-controls.ts` holds
 * the one control whose neighbour bounds its tap area.
 */
export const COMPACT_H11_FRAME_DP = 38.5;

/**
 * Per-side `hitSlop` that lifts {@link COMPACT_H11_FRAME_DP} to
 * `DESIGN.md:364`'s 44pt minimum: 38.5 + 3 + 3 = 44.5pt.
 */
export const COMPACT_H11_HIT_SLOP_DP = 3;

/** Width and height of an `h-11` compact control's tap area, in pt. */
export function compactControlTargetDp(): number {
  return tapTargetReachDp(COMPACT_H11_FRAME_DP, COMPACT_H11_HIT_SLOP_DP);
}

/**
 * The frame the composer's model and mode chips render at `px-3 py-1.5` with
 * `text-sm`, in pt: NativeWind's rem is 14pt here, so the 17.5pt line box plus
 * 2 × 5.25pt of padding. Android lays the row out in whole physical pixels, so
 * that measures 27.81pt there against 28.3pt on iOS; the shorter measurement is
 * the one the arithmetic has to clear.
 */
export const CHIP_FRAME_DP = 27.81;

/**
 * Per-side vertical `hitSlop` of a {@link CHIP_FRAME_DP} chip:
 * `27.81 + 8.75 + 8.75 = 45.31pt` (iOS: 28.3 + 17.5 = 45.8pt), which clears
 * `DESIGN.md:364`'s 44pt target even when Android truncates each fractional
 * inset — 8.75pt is 22.97px at 2.625px/dp, so 22px per side leaves 44.57pt.
 * 8.75, not the 8 per side that lands on 43.81pt here, or 8.25 that leaves
 * 0.31pt of margin — inside the half point the control-size audit itself allows
 * for pixel rounding. 8.75 is also the composer toolbar row's `py-2.5`, so the
 * reach fills that row's height exactly instead of extending beyond it.
 * Vertical only: the chip's own padding and chevron already make it wider than
 * {@link TOUCH_TARGET_DP}, and a horizontal reach would run into the mode chip
 * beside it in `chat-toolbar.tsx` and into the paste button's own slop.
 */
export const CHIP_HIT_SLOP_DP = 8.75;

/** The `hitSlop` a {@link CHIP_FRAME_DP} chip renders, as {@link CHIP_HIT_SLOP_DP}. */
export const CHIP_HIT_SLOP = {
  top: CHIP_HIT_SLOP_DP,
  bottom: CHIP_HIT_SLOP_DP,
} as const;

/**
 * Per-side vertical `hitSlop` of a transcript part row (`FixedPartRow`): its
 * `py-2` frame around one `text-sm` line measures 31.6 dp on Android, and
 * `31.6 + 7 + 7 = 45.6 dp` clears `DESIGN.md:364`'s 44pt target without making
 * every tool row in a transcript taller. Vertical only: the row already spans
 * the bubble's width.
 */
export const PART_ROW_HIT_SLOP = { top: 7, bottom: 7 } as const;

/**
 * The box the credits screen's failed-balance retry renders, in dp. The box is
 * the touch target on its own node, as `DESIGN.md:364` measures: 46dp is past
 * the 44pt floor even after Android truncates the fractional layout to whole
 * pixels (46dp is 120.75px at 2.625px/dp, so 120px still measures 45.7dp), the
 * same reach the command card's controls carry ({@link LINE_ACTION_REACH_DP}).
 *
 * A 28dp frame plus a uniform slop does not hold here, which is why this
 * control breaks from the slop shapes above. The amount slot's 28dp box
 * measures about 28.2dp on this device, and the retry's bottom side faces the
 * caption slot, the card's later sibling: touch dispatch hands a point inside
 * a sibling's box to that sibling, so the slot took back the bottom side past
 * the 3.5dp gap under the amount (delivered: the full 8dp above, about 3dp
 * below — under `DESIGN.md`'s 44pt). The caption slot paints text only, so it
 * is touch-transparent and the box's own bottom edge reaches the target.
 */
export const BALANCE_RETRY_TARGET_DP = 46;

/**
 * The negative vertical margin the retry's box carries, per side: the box
 * overflows its own flex line without adding height to the amount slot, so
 * `46 - 2 * 9 = 28dp` stays in flow and the credits card keeps one height in
 * every state of the balance read, with the copy below it never moving. A
 * literal class string, because NativeWind only compiles the classes it finds
 * in source.
 */
export const BALANCE_RETRY_CANCEL_DP = 9;
export const BALANCE_RETRY_TARGET_CLASS = 'min-h-[46px] -my-[9px]';

/**
 * The box a text-only action renders so its own node carries the platform's
 * minimum touch target: `DESIGN.md:364`'s 44pt on iOS and
 * {@link ICON_TARGET_DP}'s 48dp on Android. The agents history link is one such
 * action: its label is a single eyebrow line, so without a box of its own the
 * node's rect is that line (measured 14.7pt on device) and a control-size audit
 * reads exactly that rect — `hitSlop` widens the touch region, not the rect.
 *
 * Both axes are minimums because a caller drops its hit slop: a short label
 * (`common.done` in Arabic or Japanese, `chat.messageActions.edit`) is only a
 * couple of glyphs wide, so a height floor alone would leave the rect under
 * {@link MIN_TAP_TARGET_DP} horizontally. The label centres in the wider box
 * (`items-center justify-center`), the same form as the voice-test field's
 * compact text control, so a long label is untouched.
 *
 * Explicit px, because NativeWind's rem is 14pt here: `min-h-11` renders
 * 38.5pt, under both minimums. They are minimums, not fixed sizes, so a label
 * scaled by large Dynamic Type still grows the frame. Read at render time
 * rather than captured in a module constant, so it follows the platform (the
 * trap `attachment-preview-strip.tsx` documents); the utilities stay spelled
 * out because NativeWind extracts them from the source text.
 */
export function textActionTargetClass(): string {
  return Platform.OS === 'android' ? 'min-h-[48px] min-w-[48px]' : 'min-h-[44px] min-w-[44px]';
}

/** The platform's minimum touch target, in dp, read at call time: 48dp on Android, 44pt on iOS. */
export function platformTargetDp(): number {
  return Platform.OS === 'android' ? ICON_TARGET_DP : TOUCH_TARGET_DP;
}

/** The compact platform target height class, read at call time: `min-h-12` on Android, `min-h-11` on iOS. */
export function compactPlatformTargetClass(): string {
  return Platform.OS === 'android' ? 'min-h-12' : 'min-h-11';
}

/** The target {@link textActionTargetClass} renders, in dp, on the live platform. */
export function textActionTargetDp(): number {
  return platformTargetDp();
}

/**
 * The vertical margin a row's text action cancels per side, so the row lays out
 * on its content band instead of on the platform's target — the switch's own
 * cancellation ({@link TOUCH_TARGET_OVERHANG_DP}), taken at the action's
 * target.
 *
 * This is the text-action variant's geometry only — the Integrations hub's
 * Connect cell. It keeps {@link textActionTargetClass}'s box on its own node,
 * because a control-size audit reads that node's rect, and cancels the box's
 * overhang with `textActionBoxStyle` in `row-trailing.tsx`. Without the margin
 * the node contributes its whole target to the frame: a row with a text action
 * laid out at 65pt on iOS and 69dp on Android beside a two-line row's 57.75pt,
 * so a group grew when one of its rows carried the action (2026-11-18 gate).
 * Cancelling to {@link ROW_FRAME_CONTENT_DP} leaves the node inside the row's
 * own `py-3` padding, which keeps every touch on it inside the row's bounds —
 * Android delivers a touch only inside a parent view.
 *
 * A plain compact button, such as the hub's outline cells, takes neither: it
 * carries no target box of its own, so it reaches the target through the shared
 * `Button`'s `sm` {@link COMPACT_BUTTON_HIT_SLOP} and needs no overhang cancel,
 * because its 36pt frame already lays out inside the row's `py-3`.
 */
export function textActionRowOverhangDp(): number {
  return (textActionTargetDp() - ROW_FRAME_CONTENT_DP) / 2;
}

/**
 * The host a stacked row wraps a target-sized trailing control in, so the
 * control's own box is reachable through its ancestor.
 *
 * A stacked row puts the leading cell and the trailing cell on a line of their
 * own, above the text column, and that line lays its children out on the row's
 * {@link ROW_FRAME_CONTENT_DP} band. Two cells arrive at the target by
 * different means. A text action (the hub's Connect cell) carries
 * {@link textActionTargetClass}'s box on its own node and cancels
 * {@link textActionRowOverhangDp} per side, which is right for a flat row: the
 * box overhangs the frame's own `py-3` padding, inside the row's bounds. A plain
 * compact button (the hub's outline cells) carries no target box of its own: it
 * relies on the shared `Button`'s `sm` {@link COMPACT_BUTTON_HIT_SLOP}, and its
 * 36pt frame sits inside the row's `py-3` without any cancel. Stacked, either
 * cell's touches are delivered through the wrapper this class names, not
 * through the row, and Android delivers a touch only inside every ancestor
 * view: a 27pt wrapper held the delivered area at 27pt — under both the action's
 * target box and the compact button's slop-widened frame — while a control-size
 * audit still read the cell's own rect.
 *
 * The host is that ancestor, so it takes the platform target as its own layout
 * height and does not cancel the cell's overhang: the delivered area is the
 * host's layout box, and cancelling the overhang would shrink it back to the
 * 27pt band and reintroduce the clipping. The stacked line therefore grows to
 * the target — in the stacked presentation only — while the flat frame keeps the
 * row's own band, where the action's box overhangs the row's padding and the
 * compact button's slop already reaches outside its frame.
 * `justify-center` keeps the cell on the host's centre. The value is
 * {@link textActionTargetDp} spelled as classes, because NativeWind reads
 * literals at build time.
 */
export function rowTargetHostClass(): string {
  return Platform.OS === 'android' ? 'min-h-[48px] justify-center' : 'min-h-[44px] justify-center';
}

/**
 * The box an action renders when it sits on its own row under a line of copy —
 * the billing step under a notice tile's message — with the per-side vertical
 * margin that cancels what the box holds above and below its own `text-sm` line.
 *
 * The box centres one label line, so on its own it holds the same slack above
 * and below that line. Under copy, that slack lands inside the surface's
 * padding below the label, so a tile with equal `py` reads with a wider gap
 * under its action than above its message. The margin cancels the slack in
 * layout, so the visible row is the label line and the surface pads the same on
 * both edges. The box stays above the control-size audit's
 * {@link MIN_TAP_TARGET_DP} floor and no part of it reaches the copy above,
 * which is what keeps the tile's own overlap and inset readings inside their
 * tolerances; a taller box would have to overlap the message.
 * `LINE_ACTION_BOX_CLASS` does the same cancellation for an action that ends a
 * line rather than following one.
 */
export const UNDER_COPY_ACTION_BOX_CLASS = 'min-h-[32px] min-w-[48px] -my-[7px]';

/** The `hitSlop` {@link UNDER_COPY_ACTION_BOX_CLASS} renders, reaching past 44dp each way. */
export const UNDER_COPY_ACTION_HIT_SLOP = { top: 9, bottom: 9, left: 5, right: 5 } as const;

/**
 * The box an inline text link renders. The sign-in legal links sit inside a
 * sentence, so their box is the control-size audit's {@link MIN_TAP_TARGET_DP}
 * floor and the slop carries the reach; a larger box would reflow the prose
 * that should keep `DESIGN.md`'s compact control look.
 *
 * The `-my-[7px]` is the layout-neutral form. It cancels the box's 28dp floor
 * down to a 14dp outer, so the box can never lift the sentence row to its own
 * height and centre the glyphs in a taller line; the node's own rect stays at
 * the audit floor while the row keeps one text line and one baseline. The
 * sentence itself is `text-sm` ({@link INLINE_LINK_SENTENCE_LINE_DP} 17.5dp), so
 * the text line is taller than the box's outer and sets the row height, exactly
 * as it did while the copy was `text-xs`.
 *
 * The box therefore overflows its own flex line by
 * `(28 - {@link INLINE_LINK_SENTENCE_LINE_DP}) / 2` on each side, and a row that
 * wraps needs {@link INLINE_LINK_LINE_GAP_CLASS} between its lines: wrapped
 * lines have no gutter of their own, so without it the box on a line reaches
 * into the prose of the line above it, and two link boxes on adjacent lines
 * overlap each other by `2 * 5.25dp` less the gap.
 */
export const INLINE_LINK_BOX_CLASS =
  'min-h-[28px] min-w-[28px] -my-[7px] items-center justify-center';

/**
 * The line a sentence carrying {@link INLINE_LINK_BOX_CLASS} lays out on, in dp:
 * `text-sm` at NativeWind's 14dp rem, whose `1.25rem` line-height is 1.4× the
 * 12.25dp type (`DESIGN.md`'s label step). Everything below measures the box's
 * overflow against this line rather than assuming the old `text-xs` one.
 */
export const INLINE_LINK_SENTENCE_LINE_DP = 17.5;

/**
 * Per-side horizontal `hitSlop` of an inline link pointing at its neighbour.
 * The two legal links are separated only by the sentence's connector, and the
 * connector's own floor ({@link INLINE_LINK_CONNECTOR_CLASS}) is the only thing
 * keeping the two facing reaches apart, so this side is deliberately short: the
 * link still reaches `DESIGN.md:364`'s 44pt from its {@link MIN_TAP_TARGET_DP}
 * floor as `28 + facing + outer`, while only `facing` of that reach points at
 * the neighbour, so the visible gap between the words stays the sentence's own
 * spacing instead of the reserved box's.
 */
export const INLINE_LINK_FACING_HIT_SLOP_DP = 4;

/**
 * Per-side horizontal `hitSlop` of an inline link pointing away from its
 * neighbour, over plain prose with no other control to reach:
 * `28 + 4 + 12 = 44pt`.
 */
export const INLINE_LINK_OUTER_HIT_SLOP_DP = 12;

/**
 * Per-side vertical `hitSlop` for a {@link INLINE_LINK_BOX_CLASS} whose sentence
 * carries no second link to reach across: the consent sentence's policy link is
 * the only control in its row. `DESIGN.md:364` asks for the touch region in both
 * axes, and the box only carries past that target once it is measured: a
 * `min-h-[28px]` box lays out at 27.8dp on Android, where the floor at density
 * 2.625 rounds to whole physical pixels, so 8dp a side lands at 43.8dp. The slop
 * is therefore 9dp, the rule {@link LINE_ACTION_HIT_SLOP} already uses:
 * 27.8 + 2 * 9 = 45.8dp measured, 28 + 2 * 9 = 46dp as declared. Each side
 * reaches `(28 - 17.5) / 2 + 9 = 14.25dp` past the sentence's text line — inside
 * the free space {@link INLINE_LINK_ROW_CLASS} reserves for it.
 *
 * A sentence with two links uses {@link inlineLinkHitSlop} instead: those two
 * boxes can land on adjacent wrapped lines, where a reach toward the neighbour
 * would put both touch regions over one point.
 */
export const INLINE_LINK_VERTICAL_HIT_SLOP_DP = 9;

/**
 * The vertical `hitSlop` of an inline link pointing at its neighbour link in the
 * same sentence, per side. A wrapped legal sentence stacks the two link boxes on
 * adjacent lines, and each box's rect already overflows its `text-sm` line by
 * `(28 - 17.5) / 2 = 5.25dp` on each side, so the pair spends 10.5dp of the
 * wrapped-line gap ({@link INLINE_LINK_LINE_GAP_CLASS}) before any slop. Any
 * facing slop on top of that would put the two regions over one point, and the
 * later link claims a tap meant for the earlier one, so the facing side is 0.
 */
export const INLINE_LINK_FACING_VERTICAL_HIT_SLOP_DP = 0;

/**
 * The vertical `hitSlop` on the side away from the neighbour. The facing side
 * gives up its half of the reach, so the far side carries all of it:
 * 28 + 18 = 46dp, and the two vertical sides of a link still sum to
 * `2 * {@link INLINE_LINK_VERTICAL_HIT_SLOP_DP}`. Measured on Android the box is
 * 27.8dp, so the far side alone reaches 27.8 + 18 = 45.8dp and still clears
 * {@link TOUCH_TARGET_DP}. That reach leaves the row's free space, which is why
 * {@link INLINE_LINK_ROW_CLASS} carries the margin its neighbours need.
 */
export const INLINE_LINK_OUTER_VERTICAL_HIT_SLOP_DP = 18;

/**
 * The `hitSlop` of the legal link that sits at the given end of the sentence.
 * `hitSlop` is physical while the sentence's ends are logical, so the
 * start/end resolve through the interface direction: a flex-row mirrors in RTL,
 * so the link at the sentence's start faces the connector on its other physical
 * side. Vertically every side resolves the same way in both directions, because
 * wrapped lines always stack downward and the flex row keeps the sentence's
 * order: the start link's neighbour is on the same line or the next one, never
 * above it, so its reach goes up and the end link's goes down.
 *
 * Facing = {@link INLINE_LINK_FACING_HIT_SLOP_DP} (
 * {@link INLINE_LINK_FACING_VERTICAL_HIT_SLOP_DP} vertically) and outer =
 * {@link INLINE_LINK_OUTER_HIT_SLOP_DP}
 * ({@link INLINE_LINK_OUTER_VERTICAL_HIT_SLOP_DP}).
 */
export function inlineLinkHitSlop(edge: 'start' | 'end') {
  const facesRight = edge === 'start' ? !I18nManager.isRTL : I18nManager.isRTL;
  const facing = INLINE_LINK_FACING_VERTICAL_HIT_SLOP_DP;
  const outer = INLINE_LINK_OUTER_VERTICAL_HIT_SLOP_DP;
  const neighbourBelow = edge === 'start';
  return {
    top: neighbourBelow ? outer : facing,
    bottom: neighbourBelow ? facing : outer,
    left: facesRight ? INLINE_LINK_OUTER_HIT_SLOP_DP : INLINE_LINK_FACING_HIT_SLOP_DP,
    right: facesRight ? INLINE_LINK_FACING_HIT_SLOP_DP : INLINE_LINK_OUTER_HIT_SLOP_DP,
  };
}

/**
 * The vertical gap a wrapping sentence row keeps between its lines, and its
 * class.
 *
 * A sentence with two inline links wraps in long locales, and a wrapped line can
 * stack the two link boxes on adjacent lines. Each box's layout-neutral form
 * makes its rect overflow its own flex line by
 * `(28 - {@link INLINE_LINK_SENTENCE_LINE_DP}) / 2 = 5.25dp` on each side, so the
 * pair needs `2 * 5.25 = 10.5dp` between the lines before the two rects, and with
 * them the two touch regions, stop sharing a point: a tap in the strip where
 * they crossed opened the later link, and the later link takes a tap aimed at
 * the earlier one. The gap is the next whole dp above that pair, 11dp, so the
 * boxes stay 0.5dp apart and the two wrapped lines still read as one sentence. A
 * sentence that fits one line never sees it, because a flex row's `gap-y` only
 * separates wrapped lines.
 */
export const INLINE_LINK_LINE_GAP_DP = 11;
export const INLINE_LINK_LINE_GAP_CLASS = 'gap-y-[11px]';

/**
 * The extra vertical margin the legal sentence row carries, and its class.
 *
 * With the whole vertical reach on the far side of each link
 * ({@link INLINE_LINK_OUTER_VERTICAL_HIT_SLOP_DP}), a link's region reaches
 * `(28 - {@link INLINE_LINK_SENTENCE_LINE_DP}) / 2 + 18 = 23.25dp` past the text
 * line it sits on. The screen's `gap-3` gutter to the Continue button above the
 * row (and to the ghost button below it) is 10.5dp — 12.75dp short — so without
 * the row's own margin the region would cover most of the Continue button's
 * bottom strip and a tap there would open Terms instead of sending the code (an
 * earlier revision capped the region to avoid exactly that and lost the target).
 * The row therefore adds 13dp: 10.5 + 13 = 23.5dp of free space each side, which
 * holds the whole region clear of both neighbours. The row itself still lays out
 * on one text line; the margin is the extra gutter the target needs, and it is
 * part of the row's box, not its height. The wrapped-line gap
 * ({@link INLINE_LINK_LINE_GAP_CLASS}) is separate from it: this margin is
 * outside the row, that gap is between the row's own lines.
 */
export const INLINE_LINK_ROW_MARGIN_DP = 13;
export const INLINE_LINK_ROW_CLASS = 'my-[13px] gap-y-[11px]';

/**
 * The space a sentence row carrying a {@link INLINE_LINK_BOX_CLASS} reserves
 * below itself before a neighbouring control, and its class.
 *
 * {@link INLINE_LINK_ROW_CLASS} covers a sentence whose neighbours are the
 * screen's own gutter away. The consent review card's sentence sits in the
 * pinned footer's `<View className="gap-3">` block, so its only neighbour below
 * is the action button, one 10.5dp `gap-3` away. The row's rect overflows its
 * `text-sm` line by `(28 - {@link INLINE_LINK_SENTENCE_LINE_DP}) / 2 = 5.25dp`
 * below, so the button's top edge lands 10.5 - 5.25 = 5.25dp under the box —
 * measured 5.7dp on an Android device. A control owns every pixel from its top
 * edge up, so a raw tap 5.7dp under the link box opened the button's confirm
 * sheet instead of the link: the downward
 * {@link INLINE_LINK_VERTICAL_HIT_SLOP_DP} band never reached the button, and
 * the link's 44dp target was cut to 27.8 + 5.7 = 33.5dp on that side.
 *
 * The reserve is 5.25dp — `mb-1.5`, 0.375rem at NativeWind's 14dp rem — so the
 * free space under the box becomes 10.5dp. That delivers the whole 9dp downward
 * slop, and with it the 27.8 + 9 + 9 = 45.8dp measured band `DESIGN.md:364`
 * asks for. It is not the smaller 3.5dp: Android rounds 9dp to 24 physical
 * pixels at density 2.625, and 3.5dp under the 5.7dp measured gap left only
 * 0.19px of clearance, so the button could still take the band's last row.
 */
export const INLINE_LINK_NEIGHBOUR_RESERVE_DP = 5.25;
export const INLINE_LINK_NEIGHBOUR_RESERVE_CLASS = 'mb-1.5';

/**
 * The box a text action renders at the end of a line of copy — the code
 * reviewer's sync line is its snapshot's age with Refresh at the line's end.
 *
 * `sm` draws a 36dp frame, and the line it shares with the copy is one text
 * line tall (14dp at `text-xs`). A frame that cancels its own layout height and
 * floats over the line reaches `(36 - 14) / 2 = 11dp` past it, which is more
 * than the 7dp gap the line keeps above it: the frame then covers the last
 * 1.9dp of the copy above, and a box collides with a line it does not own. The
 * 28dp box is the audit floor ({@link MIN_TAP_TARGET_DP}) and reaches
 * `(28 - 14) / 2 = 7dp` past the line, which that gap absorbs. The vertical
 * slop carries the rest of the 44pt target, as {@link INLINE_LINK_BOX_CLASS}
 * does for prose; it is 9dp because a `min-h-[28px]` box measures 27.8dp on
 * Android, and 8dp a side would then land a fifth of a dp short of 44 — the same
 * measurement that sets {@link INLINE_LINK_VERTICAL_HIT_SLOP_DP}. The
 * horizontal side is 5dp for the same reason: a call site keeps a 36dp minimum
 * width for a short label in another locale, and that floor can lay out at
 * about 35.81dp, so 4dp a side reached 43.81dp. 36 + 5 + 5 = 46dp holds the
 * reach past 44 whatever the pixel rounding does.
 */
export const LINE_ACTION_BOX_CLASS = 'min-h-[28px] -my-[7px]';

/** The `hitSlop` {@link LINE_ACTION_BOX_CLASS} renders, reaching past 44dp each way. */
export const LINE_ACTION_HIT_SLOP = { top: 9, bottom: 9, left: 5, right: 5 } as const;

/**
 * The full vertical reach of a {@link LINE_ACTION_BOX_CLASS} control: the
 * `h-[46px]` box the command card's controls render as, past the 44pt
 * target. The reach is the box itself, not `box + hitSlop`: the box is the
 * target on its own node, and React Native's parent-bounds rule makes any
 * slop past a control's frame unreliable at a row's outer side (measured:
 * the vertical slop band reorders, a tap past the outer edge does nothing).
 */
export const LINE_ACTION_REACH_DP = 46;

/**
 * The overlay a command card renders its reorder and delete controls in, as
 * the absolutely positioned row the card itself parents. Each control's box
 * is the whole touch target ({@link LINE_ACTION_REACH_DP} tall and wide on
 * its own node), so the parent-bounds rule cannot clip either axis and no
 * `hitSlop` is involved; the band is the boxes' parent and exactly their
 * height.
 *
 * `top-0` pins the band to the card's top edge, so the boxes reach into the
 * card's top padding: the glyph centres at the band's 23dp midpoint, a
 * quarter dp from the one-text-line label row's centre (22.75dp). The band's
 * bottom edge (46dp from the card's top) stops above the field, whose gap
 * from the label row the card widens with {@link COMMAND_ROW_FIELD_GAP_CLASS}
 * (field top 47.5dp), so a tap aimed at the field's top strip lands on the
 * field. `end-[14px]` puts the boxes' outer edge on the card's content edge
 * (`p-4` = 14dp), so the delete control's whole 46dp width is tappable where
 * the old slop past its box was dead. `gap-3` keeps a 10.5dp band between
 * neighbouring boxes that the boxes do not cover, so a tap beside one control
 * cannot reach the next. The row covers the label's tail horizontally, so
 * `box-none` keeps the band itself touch-transparent and the label under it
 * stays pressable.
 */
export const LINE_ACTION_OVERLAY_CLASS =
  'absolute end-[14px] top-0 flex-row items-center gap-3 h-[46px]';

/**
 * The gap between a command card's label row and its field, as a literal
 * class. The 46dp control band ({@link LINE_ACTION_REACH_DP}) ends at 46dp
 * from the card's top; the label row ends at `p-4` + one `text-sm` line
 * (14 + 17.5 = 31.5dp), so a 16dp gap puts the field's top edge at 47.5dp —
 * 1.5dp below the band's bottom edge. The shared field's own `gap-1.5` (6dp)
 * would put the band's bottom 8dp into the field, where a tap aimed at the
 * input's top strip would reorder or delete instead.
 */
export const COMMAND_ROW_FIELD_GAP_CLASS = 'gap-y-[16px]';

/**
 * The class an inline-link connector carries so the two links' facing reaches do
 * not overlap. The connector node is the only thing between them, so its floor
 * is `2 * {@link INLINE_LINK_FACING_HIT_SLOP_DP}` = 8dp plus 2dp of headroom, so
 * the two 4dp facing reaches never meet: 10dp. The old 20dp floor was the
 * symmetric `2 * 10dp` slop, which centred a short conjunction (ru `" и "`,
 * pl `" i "`, ar `" و "`, zh `" 和 "`) in 20dp and added ~4.5dp of gap on each
 * side of the `i` on top of the sentence's own space. English `" and "` is
 * already wider, so its spacing is unchanged; `text-center` keeps the shorter
 * connectors centred on the space they reserve.
 */
export const INLINE_LINK_CONNECTOR_CLASS = 'min-w-[10px] text-center';

/**
 * The box a legal link renders — the two store links under the credit packs —
 * rather than a word inside a sentence with a neighbour
 * {@link INLINE_LINK_BOX_CLASS} has to stay clear of. A link that ends a
 * sentence uses {@link INLINE_LINK_BOX_CLASS} instead: it sits in the prose, so
 * it takes the audit floor and the slop rather than a standalone box.
 *
 * The whole target is the box, {@link ICON_TARGET_DP} 48dp tall and wide, the
 * size the control-size audit reads from a node's own rect (Android's
 * `<Button>` minimum). `hitSlop` cannot reach it: the audit measures the rect,
 * not the touch region.
 *
 * The utilities below are spelled out rather than interpolated from the dp
 * constants beside them: the class compiler reads class names out of the source
 * files, so an interpolated name can miss the generated stylesheet and silently
 * apply nothing. The tests hold the literals to the constants.
 */
export const LEGAL_LINK_MIN_DP = 48;

/**
 * The box two store legal links render in a wrapping row. Both keep their full
 * {@link LEGAL_LINK_MIN_DP} height in the flow, so the row's lines are 48dp
 * tall: when a long locale wraps the second link onto its own line the two
 * boxes sit one gutter apart and can never overlap, so a tap between the lines
 * opens the link it points at. The footer pays one 48dp line for that, which is
 * what keeps the geometry honest: a box that cancelled its own height would
 * reach 17dp into the line below. The links' copy is `text-xs`, a 14dp line.
 */
export const LEGAL_LINK_BOX_CLASS = 'min-h-[48px] min-w-[48px] items-center justify-center';

/**
 * The row the two store legal links share: side by side when they fit, one per
 * line when a long locale wraps them. `gap-x-4` separates two boxes on one line
 * (14dp, and no slop points sideways); the boxes' own height separates the
 * wrapped lines.
 */
export const LEGAL_LINK_ROW_CLASS = 'flex-row flex-wrap items-center gap-x-4';

/**
 * The reach a box plus its per-side slop offers. This is the number the tests
 * assert against {@link TOUCH_TARGET_DP} and the control-size audit floor.
 */
export function tapTargetReachDp(boxDp: number, slopDp: number): number {
  return boxDp + 2 * slopDp;
}

/**
 * Hit slop per side the agent composer's input row gives the controls it owns
 * (the newline control and the send/stop control), in dp: the value the row
 * already shipped with. Their frames are already 44pt (iOS) / 48dp (Android),
 * so the slop only has to stay inside `COMPOSER_CONTROL_GAP_DP`.
 */
export const COMPOSER_CONTROL_HIT_SLOP_DP = 6;

/**
 * Leading gap between adjacent controls in the agent composer's input row, in
 * dp: the `ms-3` class is 0.75rem at NativeWind's 14pt rem, the same width as
 * the row's own `px-3` gutter. It has to carry the row's facing hit slop, or
 * the neighbours' tap areas overlap and a tap between them cannot be told
 * apart (spot check e1 / e1-en-two-msg: with no gap at all the microphone and
 * the send/stop circles merged into one shape).
 */
export const COMPOSER_CONTROL_GAP_DP = 10.5;

/**
 * Leading gap between adjacent composer input-row controls, as a START-side
 * class: `ms-3` is `COMPOSER_CONTROL_GAP_DP` at NativeWind's 14pt rem, so it
 * stays on the facing side under RTL.
 */
export const COMPOSER_CONTROL_GAP_CLASS = 'ms-3';

/**
 * Clearance between the tap areas of two adjacent composer input-row controls,
 * in dp: the row's gap less the row's own slop. The voice toggle renders its
 * whole target as its own {@link ICON_TARGET_DP} box
 * ({@link ICON_TARGET_BOX_CLASS}), so it adds no slop of its own. A positive
 * value means the two tap areas never overlap.
 */
export function composerControlClearanceDp(): number {
  return COMPOSER_CONTROL_GAP_DP - COMPOSER_CONTROL_HIT_SLOP_DP;
}

/**
 * Leading gap of the send/stop control when the voice toggle sits before it:
 * `ms-1` is 3.5dp (0.25rem at NativeWind's 14pt rem). The gap is narrower than
 * the row's own slop, so the send control zeroes the side that faces the toggle
 * ({@link composerFacingHitSlop}); the toggle's box carries no slop at all. It
 * stays above zero because a live session fills the toggle's whole box, and a
 * filled box flush against the send control's filled circle would read as one
 * shape.
 */
export const COMPOSER_VOICE_SEND_GAP_CLASS = 'ms-1';

/**
 * Per-side `hitSlop` with the side that faces the closer neighbour set to 0, so
 * a control and its neighbour keep separate tap areas across
 * {@link COMPOSER_VOICE_SEND_GAP_CLASS}. `facing` is logical and `hitSlop` is
 * physical: the row mirrors in RTL, so the `end` side is the left edge there.
 */
export function composerFacingHitSlop(slopDp: number, facing: 'start' | 'end') {
  const facesRight = facing === 'end' ? !I18nManager.isRTL : I18nManager.isRTL;
  return {
    top: slopDp,
    bottom: slopDp,
    left: facesRight ? slopDp : 0,
    right: facesRight ? 0 : slopDp,
  };
}
