/* eslint-disable max-lines -- one suite holds the shared tap-target geometry: the audit floor, every reach, and the wrapped-sentence rules that keep two inline links apart */
import { describe, expect, it, vi } from 'vitest';

// eslint-disable-next-line import/no-nodejs-modules -- Use the compiler's compatible CommonJS export.
import { createRequire } from 'node:module';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only parity check, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only parity check, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/postcss';
import postcss from 'postcss';
import type * as NativeCSSCompiler from 'react-native-css/compiler';

import { compiledLengthDp } from '@/test/native-dimensions';

import {
  BALANCE_RETRY_CANCEL_DP,
  BALANCE_RETRY_TARGET_CLASS,
  BALANCE_RETRY_TARGET_DP,
  CAPTION_ACTION_BOX_CLASS,
  CHIP_FRAME_DP,
  CHIP_HIT_SLOP,
  CHIP_HIT_SLOP_DP,
  COMMAND_ROW_FIELD_GAP_CLASS,
  COMPACT_BUTTON_HIT_SLOP,
  COMPACT_CONTROL_BOX_CLASS,
  COMPACT_CONTROL_HIT_SLOP_DP,
  COMPACT_H11_FRAME_DP,
  COMPACT_H11_HIT_SLOP_DP,
  compactControlTargetDp,
  COMPOSER_CONTROL_GAP_CLASS,
  COMPOSER_CONTROL_GAP_DP,
  COMPOSER_CONTROL_HIT_SLOP_DP,
  COMPOSER_VOICE_SEND_GAP_CLASS,
  composerControlClearanceDp,
  composerFacingHitSlop,
  DENSE_ROW_FRAME_DP,
  DENSE_ROW_HIT_SLOP,
  DENSE_ROW_HIT_SLOP_DP,
  FIELD_CLEAR_BOX_CLASS,
  FLOOR_BOX_MEASURED_DP,
  HEADER_TITLE_TARGET_CLASS,
  ICON_TARGET_BOX_CLASS,
  ICON_TARGET_DP,
  ICON_TARGET_WIDTH_CLASS,
  INLINE_LINK_BOX_CLASS,
  INLINE_LINK_CONNECTOR_CLASS,
  INLINE_LINK_FACING_HIT_SLOP_DP,
  INLINE_LINK_FACING_VERTICAL_HIT_SLOP_DP,
  INLINE_LINK_LINE_GAP_CLASS,
  INLINE_LINK_LINE_GAP_DP,
  INLINE_LINK_NEIGHBOUR_RESERVE_CLASS,
  INLINE_LINK_NEIGHBOUR_RESERVE_DP,
  INLINE_LINK_OUTER_HIT_SLOP_DP,
  INLINE_LINK_OUTER_VERTICAL_HIT_SLOP_DP,
  INLINE_LINK_ROW_CLASS,
  INLINE_LINK_ROW_MARGIN_DP,
  INLINE_LINK_SENTENCE_LINE_DP,
  INLINE_LINK_VERTICAL_HIT_SLOP_DP,
  inlineLinkHitSlop,
  LEGAL_LINK_BOX_CLASS,
  LEGAL_LINK_MIN_DP,
  LEGAL_LINK_ROW_CLASS,
  LINE_ACTION_BOX_CLASS,
  LINE_ACTION_HIT_SLOP,
  LINE_ACTION_OVERLAY_CLASS,
  LINE_ACTION_REACH_DP,
  MIN_TAP_TARGET_DP,
  platformTouchTargetDp,
  queuedRestoreMinHeightClass,
  ROW_TARGET_CLASS,
  SECTION_ACTION_BOX_CLASS,
  SECTION_ACTION_FRAME_DP,
  SECTION_ACTION_HIT_SLOP_DP,
  SECTION_ACTION_LABEL_LINE_DP,
  SETTINGS_HEADING_LINE_DP,
  SETTINGS_SWITCH_ROW_CLASS,
  SETTINGS_SWITCH_ROW_PULL_DP,
  STATE_ACTION_CLASS,
  STATE_ACTION_TARGET_DP,
  SWITCH_HOST_CLASS,
  tapTargetReachDp,
  textActionRowOverhangDp,
  textActionTargetClass,
  textActionTargetDp,
  TOUCH_TARGET_DP,
  TOUCH_TARGET_OVERHANG_DP,
  UNDER_COPY_ACTION_BOX_CLASS,
  UNDER_COPY_ACTION_HIT_SLOP,
} from './tap-target';

// `inlineLinkHitSlop` resolves the sentence's ends through the interface
// direction, and this project has no app build, so the native module is a
// mutable stub the mirror case flips. `textActionTargetClass` reads the
// platform at call time, so the stub carries it mutably too.
const rtl = vi.hoisted(() => ({ isRTL: false }));
const platform = vi.hoisted(() => ({ OS: 'ios' as string }));
vi.mock('react-native', () => ({ I18nManager: rtl, Platform: platform }));

const { compile } = createRequire(import.meta.url)(
  'react-native-css/compiler'
) as typeof NativeCSSCompiler;

/** The `Text` primitive's source: the eyebrow's line is declared there. */
const TEXT_SOURCE = readFileSync(
  fileURLToPath(new URL('../../components/ui/text.tsx', import.meta.url)),
  'utf8'
);

/** The value a compiled style declaration holds for one property. */
function declarationValue(declaration: unknown, property: string): unknown {
  // A static declaration compiles to a plain object; a variable one to a
  // [descriptor, property] tuple; `min-width` is static.
  if (Array.isArray(declaration)) {
    const [descriptor, name] = declaration as [unknown, string];
    return name === property ? descriptor : undefined;
  }
  return (declaration as Record<string, unknown>)[property];
}

/** The dp one utility class resolves to, through the app's own pipeline. */
async function compiledDp(className: string, property: string): Promise<number> {
  const { css } = await postcss([tailwindcss()]).process(
    `@reference "../../global.css"; .target { @apply ${className}; }`,
    { from: import.meta.filename }
  );
  const rules = compile(css, { inlineVariables: false }).stylesheet().s;
  const declarations =
    rules?.find(([name]) => name === 'target')?.[1].flatMap(rule => rule.d ?? []) ?? [];
  for (const declaration of declarations) {
    const value = declarationValue(declaration, property);
    if (typeof value === 'number') {
      return value;
    }
  }
  throw new Error(`no compiled ${property} in "${className}"`);
}

describe('shared tap-target geometry', () => {
  it('renders the compact control box from whole pixels that clear the audit floor', async () => {
    // The box is measured through the app's own pipeline, so a utility the
    // compiler fails to extract is caught, and the floor is the exported
    // constant rather than a second copy of the class's text.
    const height = await compiledDp(COMPACT_CONTROL_BOX_CLASS, 'height');
    const width = await compiledDp(COMPACT_CONTROL_BOX_CLASS, 'width');
    // Whole pixels: the box lays out on the target's own edges, and a
    // fractional utility is the retune this name rules out.
    expect(Number.isInteger(height)).toBe(true);
    expect(Number.isInteger(width)).toBe(true);
    expect(height).toBeGreaterThanOrEqual(MIN_TAP_TARGET_DP);
    expect(width).toBeGreaterThanOrEqual(MIN_TAP_TARGET_DP);
    // Centring has no dp value to compile, so it stays a class check.
    expect(COMPACT_CONTROL_BOX_CLASS).toContain('items-center');
  });

  it('renders the field clear target on its own node instead of a slop into the field', async () => {
    expect(await compiledDp(FIELD_CLEAR_BOX_CLASS, 'height')).toBe(ICON_TARGET_DP);
    expect(await compiledDp(FIELD_CLEAR_BOX_CLASS, 'width')).toBe(ICON_TARGET_DP);
    expect(FIELD_CLEAR_BOX_CLASS).toContain('items-center');
    expect(FIELD_CLEAR_BOX_CLASS).toContain('justify-center');
    // The box is taller than the shared input's 44pt floor, so it cancels the
    // difference in layout with the field's own `py-2` (7pt a side at the app's
    // 14pt rem) and the field keeps its height while the box still paints and
    // hit-tests its whole height inside the field's frame.
    const cancel = await compiledDp(FIELD_CLEAR_BOX_CLASS, 'marginBlock');
    expect(cancel).toBe(-7);
    expect(ICON_TARGET_DP + 2 * cancel).toBeLessThan(TOUCH_TARGET_DP);
    // One size pair only. A second `h-*`/`w-*` token would set the same
    // property and leave the real size to the order Tailwind emits its rules
    // in, so the control's size would no longer be this box.
    expect(FIELD_CLEAR_BOX_CLASS.match(/(?:^|\s)h-/g)).toHaveLength(1);
    expect(FIELD_CLEAR_BOX_CLASS.match(/(?:^|\s)w-/g)).toHaveLength(1);
  });

  it('renders the icon target box at Android 48dp minimum from whole pixels', async () => {
    const height = await compiledDp(ICON_TARGET_BOX_CLASS, 'height');
    const width = await compiledDp(ICON_TARGET_BOX_CLASS, 'width');
    expect(Number.isInteger(height)).toBe(true);
    expect(Number.isInteger(width)).toBe(true);
    expect(height).toBeGreaterThanOrEqual(ICON_TARGET_DP);
    expect(width).toBeGreaterThanOrEqual(ICON_TARGET_DP);
    expect(ICON_TARGET_BOX_CLASS).toContain('items-center');
    expect(ICON_TARGET_BOX_CLASS).toContain('justify-center');
  });

  it('keeps the reserved-width class in step with the icon target box', async () => {
    // The regression this guards: a title row reserved the dismiss control's
    // width with a literal `w-14` (49pt), which cleared the 48dp box only by
    // accident and drifted from it as soon as the box changed. The width class
    // is the box's own width, so a row that reserves it can never under-run
    // the control.
    expect(ICON_TARGET_WIDTH_CLASS).toBe(`w-[${ICON_TARGET_DP}px]`);
    expect(ICON_TARGET_BOX_CLASS).toContain(ICON_TARGET_WIDTH_CLASS);
    expect(await compiledDp(ICON_TARGET_WIDTH_CLASS, 'width')).toBe(ICON_TARGET_DP);
  });

  it('renders a text-only action frame at the platform minimum on both axes', async () => {
    platform.OS = 'ios';
    const ios = textActionTargetClass();
    expect(ios).toContain('min-h-[44px]');
    expect(await compiledDp(ios, 'minHeight')).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
    expect(await compiledDp(ios, 'minWidth')).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);

    platform.OS = 'android';
    const android = textActionTargetClass();
    expect(android).toContain('min-h-[48px]');
    expect(await compiledDp(android, 'minHeight')).toBeGreaterThanOrEqual(ICON_TARGET_DP);
    expect(await compiledDp(android, 'minWidth')).toBeGreaterThanOrEqual(ICON_TARGET_DP);

    platform.OS = 'ios';
  });

  it('cancels a row text action down to the row content band on both platforms', () => {
    const band = TOUCH_TARGET_DP - 2 * TOUCH_TARGET_OVERHANG_DP;

    platform.OS = 'ios';
    expect(textActionTargetDp()).toBe(TOUCH_TARGET_DP);
    expect(textActionRowOverhangDp()).toBe(TOUCH_TARGET_OVERHANG_DP);
    expect(textActionTargetDp() - 2 * textActionRowOverhangDp()).toBe(band);

    platform.OS = 'android';
    expect(textActionTargetDp()).toBe(ICON_TARGET_DP);
    // Android's target is the taller pair, so its cancel is deeper: exactly the
    // row's own `py-3` (10.5dp at the app's 14pt rem), which leaves the node
    // inside the row's bounds — the platform delivers a touch only inside a
    // parent view — while the row still sees the same 27dp band.
    expect(textActionRowOverhangDp()).toBe(10.5);
    expect(textActionTargetDp() - 2 * textActionRowOverhangDp()).toBe(band);

    platform.OS = 'ios';
  });

  it('cancels the action box slack under the copy it sits below', async () => {
    const height = await compiledDp(UNDER_COPY_ACTION_BOX_CLASS, 'minHeight');
    expect(height).toBe(32);
    expect(height).toBeGreaterThanOrEqual(MIN_TAP_TARGET_DP);
    // A short label in another language keeps the audit floor on both axes.
    expect(await compiledDp(UNDER_COPY_ACTION_BOX_CLASS, 'minWidth')).toBe(48);
    const margin = await compiledDp(UNDER_COPY_ACTION_BOX_CLASS, 'marginBlock');
    expect(margin).toBe(-7);
    // What is left is the label line itself, so the box adds no room of its own
    // above the copy or below the label.
    expect(Math.abs(height - 2 * Math.abs(margin) - INLINE_LINK_SENTENCE_LINE_DP)).toBeLessThan(1);
    // The slop carries the reach the shortened box gives up on its own node.
    expect(tapTargetReachDp(height - 0.2, UNDER_COPY_ACTION_HIT_SLOP.top)).toBeGreaterThanOrEqual(
      TOUCH_TARGET_DP
    );
    expect(UNDER_COPY_ACTION_HIT_SLOP.top).toBe(UNDER_COPY_ACTION_HIT_SLOP.bottom);
  });

  it('renders a state surface action on the Android 48dp minimum', async () => {
    expect(STATE_ACTION_TARGET_DP).toBe(48);
    expect(STATE_ACTION_TARGET_DP).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
    expect(STATE_ACTION_CLASS).toContain('min-h-[48px]');
    // The compiled value is what the layout uses, through the app's pipeline.
    expect(await compiledDp(STATE_ACTION_CLASS, 'minHeight')).toBe(STATE_ACTION_TARGET_DP);
  });

  it('renders an interactive row frame tall enough for both platforms', async () => {
    const height = await compiledDp(ROW_TARGET_CLASS, 'minHeight');
    expect(height).toBe(ICON_TARGET_DP);
    expect(height).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
  });

  it('holds a switch in a host as tall as the control and keeps the row band', async () => {
    // The regression this guards: the slash command row gave its switch a
    // zero-padding wrapper, so the wrapper laid out to the switch's cancelled
    // height (27dp) and that wrapper was the parent a touch had to land in.
    // Android delivers a touch only inside the parent view, and the audit reads
    // the control's own node, so the control's 44dp target was cut to 27dp.
    const height = await compiledDp(SWITCH_HOST_CLASS, 'height');
    const margin = await compiledDp(SWITCH_HOST_CLASS, 'marginBlock');
    expect(height).toBe(TOUCH_TARGET_DP);
    expect(height).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
    // The host cancels the same overhang as the switch, so the row still sees
    // the content band instead of the box.
    expect(height + 2 * margin).toBe(TOUCH_TARGET_DP - 2 * TOUCH_TARGET_OVERHANG_DP);
    expect(margin).toBe(-TOUCH_TARGET_OVERHANG_DP);
    // A single child sits on the host's centre line, so the node fills the box.
    expect(SWITCH_HOST_CLASS).toContain('justify-center');
    expect(SWITCH_HOST_CLASS).toContain('items-center');
  });

  it('keeps a settings header switch row on the control-size floor', async () => {
    // The regression this guards, in both directions: a header row sized by the
    // switch pushed the description half a box further from the title than a
    // section without a switch, and a row shrunk to the heading line clipped the
    // switch's own box — the row is the switch's parent, and a touch is
    // delivered only inside each ancestor's bounds.
    const height = await compiledDp(SETTINGS_SWITCH_ROW_CLASS, 'minHeight');
    const marginBottom = await compiledDp(SETTINGS_SWITCH_ROW_CLASS, 'marginBottom');
    expect(height).toBe(MIN_TAP_TARGET_DP);
    expect(marginBottom).toBe(-3.5);
    expect(marginBottom).toBe(-SETTINGS_SWITCH_ROW_PULL_DP);
    expect(SETTINGS_SWITCH_ROW_PULL_DP).toBe((MIN_TAP_TARGET_DP - SETTINGS_HEADING_LINE_DP) / 2);
    // The pull is the row's only vertical margin, and it is below the row: a
    // negative top margin would start the row above the header group's top,
    // where the group clips it. A class with no top margin compiles to no
    // declaration, which React Native lays out as 0.
    const marginTop = await compiledDp(SETTINGS_SWITCH_ROW_CLASS, 'marginTop').catch(() => 0);
    expect(marginTop).toBe(0);
    expect(
      SETTINGS_SWITCH_ROW_CLASS.split(/\s+/).filter(token => /^-?m(?:[btxyse])?-/.test(token))
    ).toEqual(['-mb-[3.5px]']);
    // The band plus the pull is the heading line plus twice the half line the
    // switch's centred box adds, so the row's band is the whole difference.
    expect(SETTINGS_HEADING_LINE_DP + 2 * SETTINGS_SWITCH_ROW_PULL_DP).toBe(MIN_TAP_TARGET_DP);
  });

  it('renders a screen header title control on its own 48dp node', async () => {
    // The regression this guards: a header title composed of its own content
    // (the chat title's rename pressable) reported its text line's 24.8dp as
    // its own rect, and `hitSlop` never lifts the rect a control-size audit
    // reads. The header row is already 48dp tall, so the frame grows only the
    // control's own node.
    const height = await compiledDp(HEADER_TITLE_TARGET_CLASS, 'minHeight');
    expect(height).toBe(ICON_TARGET_DP);
    expect(height).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
  });

  it('reaches the design touch target with the compact box plus its slop', async () => {
    // The policy the two exports encode: the audit floor sits below the design
    // target, and the box plus its per-side slop carries the reach to it.
    expect(MIN_TAP_TARGET_DP).toBeLessThan(TOUCH_TARGET_DP);
    expect(tapTargetReachDp(32, 8)).toBe(48);
    // The compiled height is what the layout uses, so the reach is measured
    // from the class rather than from a second copy of its height.
    const height = await compiledDp(COMPACT_CONTROL_BOX_CLASS, 'height');
    expect(tapTargetReachDp(height, COMPACT_CONTROL_HIT_SLOP_DP)).toBeGreaterThanOrEqual(
      TOUCH_TARGET_DP
    );
  });

  it('carries the compact button frame past the design target with its slop', () => {
    expect(COMPACT_BUTTON_HIT_SLOP.top).toBe(5);
    expect(COMPACT_BUTTON_HIT_SLOP.top).toBe(COMPACT_BUTTON_HIT_SLOP.bottom);
    expect(COMPACT_BUTTON_HIT_SLOP.left).toBe(COMPACT_BUTTON_HIT_SLOP.top);
    expect(COMPACT_BUTTON_HIT_SLOP.right).toBe(COMPACT_BUTTON_HIT_SLOP.top);
    const measuredFrameDp = 35.81;
    expect(
      measuredFrameDp + COMPACT_BUTTON_HIT_SLOP.top + COMPACT_BUTTON_HIT_SLOP.bottom
    ).toBeGreaterThan(TOUCH_TARGET_DP);
    expect(
      measuredFrameDp + COMPACT_BUTTON_HIT_SLOP.left + COMPACT_BUTTON_HIT_SLOP.right
    ).toBeGreaterThan(TOUCH_TARGET_DP);
  });

  it('keeps the measured h-11 frame at or above the audit floor and reaches the design target', () => {
    // The regression this guards: a control sized to its glyph (or to a
    // rem-scaled `h-7`, which measures 24.5dp) is reported as too small to tap.
    expect(COMPACT_H11_FRAME_DP).toBeGreaterThanOrEqual(MIN_TAP_TARGET_DP);
    expect(COMPACT_H11_HIT_SLOP_DP).toBeGreaterThan(0);
    expect(compactControlTargetDp()).toBe(
      tapTargetReachDp(COMPACT_H11_FRAME_DP, COMPACT_H11_HIT_SLOP_DP)
    );
    expect(compactControlTargetDp()).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
  });

  it('carries a dense row from its own rhythm to the design target with its slop', () => {
    // The regression this guards: a count row that keeps the group's `py-3`
    // rhythm measures under 40 dp on its own rect, under the design target, so
    // the slop is what has to reach 44 dp.
    expect(DENSE_ROW_FRAME_DP).toBeGreaterThanOrEqual(MIN_TAP_TARGET_DP);
    expect(DENSE_ROW_FRAME_DP).toBeLessThan(TOUCH_TARGET_DP);
    expect(DENSE_ROW_HIT_SLOP).toEqual({
      top: DENSE_ROW_HIT_SLOP_DP,
      bottom: DENSE_ROW_HIT_SLOP_DP,
    });
    expect(tapTargetReachDp(DENSE_ROW_FRAME_DP, DENSE_ROW_HIT_SLOP_DP)).toBeGreaterThanOrEqual(
      TOUCH_TARGET_DP
    );
  });

  it('carries a composer chip from its compact frame past the design target', () => {
    // The regression this guards: the chips' `px-3 py-1.5` line measures 27.81pt
    // on Android, under the design target, so the vertical slop is what has to
    // lift the touch region clear of 44pt — 8pt per side lands on 43.81pt.
    expect(CHIP_FRAME_DP).toBeLessThan(TOUCH_TARGET_DP);
    expect(CHIP_HIT_SLOP).toEqual({ top: CHIP_HIT_SLOP_DP, bottom: CHIP_HIT_SLOP_DP });
    // Past the half point the control-size audit allows for pixel rounding, so
    // the reach still clears the target when Android truncates each fractional
    // inset to a whole pixel.
    expect(tapTargetReachDp(CHIP_FRAME_DP, CHIP_HIT_SLOP_DP)).toBeGreaterThanOrEqual(
      TOUCH_TARGET_DP + 0.5
    );
    // Vertical only: the chip is wider than the target on its own, and a
    // horizontal reach would land on the chip beside it and the paste button.
    expect(CHIP_HIT_SLOP).not.toHaveProperty('left');
    expect(CHIP_HIT_SLOP).not.toHaveProperty('right');
  });

  it('carries an inline link from the audit floor to the design target with its slop', () => {
    expect(INLINE_LINK_BOX_CLASS).toContain('min-h-[28px]');
    expect(INLINE_LINK_BOX_CLASS).toContain('min-w-[28px]');
    // The declared reach from the 28dp floor is symmetric past the target:
    // 28 + 2 * 9 = 46.
    expect(tapTargetReachDp(MIN_TAP_TARGET_DP, INLINE_LINK_VERTICAL_HIT_SLOP_DP)).toBeGreaterThan(
      TOUCH_TARGET_DP
    );
    // The regression this guards, measured the way `LINE_ACTION_HIT_SLOP`'s
    // test measures it: a `min-h-[28px]` box lays out at
    // FLOOR_BOX_MEASURED_DP. 27.8 + 2 * 9 = 45.8dp holds, while 8dp a side
    // landed at 43.8dp.
    expect(FLOOR_BOX_MEASURED_DP).toBe(27.8);
    expect(
      tapTargetReachDp(FLOOR_BOX_MEASURED_DP, INLINE_LINK_VERTICAL_HIT_SLOP_DP)
    ).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
    expect(tapTargetReachDp(FLOOR_BOX_MEASURED_DP, 8)).toBeLessThan(TOUCH_TARGET_DP);
    // A link with an inline neighbour splits the same vertical reach by side:
    // the facing side gives up its half, the far side carries all of it, and the
    // two still sum to the symmetric reach (0 + 18 = 2 * 9).
    expect(INLINE_LINK_FACING_VERTICAL_HIT_SLOP_DP + INLINE_LINK_OUTER_VERTICAL_HIT_SLOP_DP).toBe(
      2 * INLINE_LINK_VERTICAL_HIT_SLOP_DP
    );
    // The far side alone has to clear the target from the measured box: 27.8 +
    // 18 = 45.8dp holds, while the 16dp it replaced landed at 43.8dp. The
    // declared 28 + 18 = 46dp clears it too, but the measurement is the one
    // that has to.
    expect(FLOOR_BOX_MEASURED_DP + INLINE_LINK_OUTER_VERTICAL_HIT_SLOP_DP).toBeGreaterThanOrEqual(
      TOUCH_TARGET_DP
    );
    expect(FLOOR_BOX_MEASURED_DP + 16).toBeLessThan(TOUCH_TARGET_DP);
    expect(MIN_TAP_TARGET_DP + INLINE_LINK_OUTER_VERTICAL_HIT_SLOP_DP).toBeGreaterThan(
      TOUCH_TARGET_DP
    );
    // The horizontal reach is asymmetric (4dp toward the neighbour, 12dp away),
    // so it is box + facing + outer rather than tapTargetReachDp's 2 * slop.
    expect(MIN_TAP_TARGET_DP + INLINE_LINK_FACING_HIT_SLOP_DP + INLINE_LINK_OUTER_HIT_SLOP_DP).toBe(
      TOUCH_TARGET_DP
    );
  });

  it('keeps two wrapped link boxes and their touch regions apart', async () => {
    // The regression this guards: the legal sentence wraps, its two link boxes
    // land on adjacent lines, and each box's rect overflows its own flex line by
    // (28 - line) / 2 on each side. With a 7dp gap the two rects still met by
    // 3.5dp, and a tap in that strip opened the later link instead of the one
    // under the finger.
    const overflowDp = (MIN_TAP_TARGET_DP - INLINE_LINK_SENTENCE_LINE_DP) / 2;
    expect(INLINE_LINK_SENTENCE_LINE_DP).toBe(17.5);
    expect(overflowDp).toBe(5.25);
    // The rects: the gap has to exceed both overflows together.
    expect(INLINE_LINK_LINE_GAP_DP).toBeGreaterThan(2 * overflowDp);
    // The touch regions: a facing slop sits on top of each of those overflows,
    // and the two still stop short of each other inside the same gap.
    expect(INLINE_LINK_FACING_VERTICAL_HIT_SLOP_DP).toBe(0);
    const facingReachDp = overflowDp + INLINE_LINK_FACING_VERTICAL_HIT_SLOP_DP;
    expect(2 * facingReachDp).toBeLessThan(INLINE_LINK_LINE_GAP_DP);
    expect(INLINE_LINK_LINE_GAP_CLASS).toBe(`gap-y-[${INLINE_LINK_LINE_GAP_DP}px]`);
    expect(INLINE_LINK_ROW_CLASS).toContain(INLINE_LINK_LINE_GAP_CLASS);
    // The far reach is what the row's own margin has to hold clear of the
    // neighbouring buttons (the screen's 10.5dp gutter plus that margin), so the
    // two move together rather than on their own.
    expect(overflowDp + INLINE_LINK_OUTER_VERTICAL_HIT_SLOP_DP).toBeLessThanOrEqual(
      10.5 + INLINE_LINK_ROW_MARGIN_DP
    );
    expect(INLINE_LINK_ROW_CLASS).toContain(`my-[${INLINE_LINK_ROW_MARGIN_DP}px]`);
    // The compiled row gap is what the layout applies, not the constant.
    expect(await compiledDp(INLINE_LINK_ROW_CLASS, 'rowGap')).toBe(INLINE_LINK_LINE_GAP_DP);
  });

  it('keeps a neighbouring control out of the consent sentence downward band', async () => {
    // The consent review card's sentence is the last thing in the footer's
    // `gap-3` block, so the only thing under it is the action button. The box
    // overflows its own line by (28 - 17.5) / 2 = 5.25dp below, so the button's
    // top edge sat 10.5 - 5.25 = 5.25dp under the box (measured 5.7dp), and a
    // control owns every pixel from its top edge up: the link's downward slop
    // never reached the button. The compiled margin is what the layout applies;
    // a scale step compiles to `calc(var(--spacing) * 1.5)`, which the static
    // reader above cannot follow, so the shared dp resolver reads it.
    expect(await compiledLengthDp(INLINE_LINK_NEIGHBOUR_RESERVE_CLASS, 'marginBottom')).toBe(
      INLINE_LINK_NEIGHBOUR_RESERVE_DP
    );
  });

  it('delivers the whole downward inline-link band under the consent sentence', () => {
    // The consent review card again: the footer's gutter to the action button is
    // `gap-3` (10.5dp), the row's box overflows its line by half the 28 - 17.5
    // difference, and the reserve sits below that. What is left under the box is
    // the space the downward slop has to fit inside, because the button claims
    // everything from its own top edge up.
    const footerGutterDp = 10.5;
    const boxBottomGapDp =
      footerGutterDp -
      (MIN_TAP_TARGET_DP - INLINE_LINK_SENTENCE_LINE_DP) / 2 +
      INLINE_LINK_NEIGHBOUR_RESERVE_DP;
    expect(boxBottomGapDp).toBeGreaterThanOrEqual(INLINE_LINK_VERTICAL_HIT_SLOP_DP);
    // And the band the link then delivers on its measured Android box clears
    // `DESIGN.md:364`'s target: 27.8 + 9 + 9 = 45.8dp. The 3.5dp reserve the
    // scale step below is not enough: 3.5dp under the measured 5.7dp gap leaves
    // 0.19px once Android rounds 9dp to 24px.
    expect(FLOOR_BOX_MEASURED_DP + 2 * INLINE_LINK_VERTICAL_HIT_SLOP_DP).toBeGreaterThanOrEqual(
      TOUCH_TARGET_DP
    );
    expect(footerGutterDp - 5.7 + 3.5).toBeLessThan(INLINE_LINK_VERTICAL_HIT_SLOP_DP);
  });

  it('reserves both facing inline-link reaches on the connector between the links', async () => {
    expect(INLINE_LINK_CONNECTOR_CLASS).toContain('min-w-[10px]');
    // Two inline links separated only by the connector: each reaches
    // INLINE_LINK_FACING_HIT_SLOP_DP toward the other, so a connector narrower
    // than their sum lets the two touch regions meet and the later link claims
    // a tap meant for the first. The compiled width is what the layout uses.
    expect(await compiledDp(INLINE_LINK_CONNECTOR_CLASS, 'minWidth')).toBeGreaterThanOrEqual(
      2 * INLINE_LINK_FACING_HIT_SLOP_DP
    );
  });

  it('resolves each link end to the side that faces the connector', () => {
    const vertical = INLINE_LINK_VERTICAL_HIT_SLOP_DP;
    const facing = INLINE_LINK_FACING_HIT_SLOP_DP;
    const outer = INLINE_LINK_OUTER_HIT_SLOP_DP;
    const facingVertical = INLINE_LINK_FACING_VERTICAL_HIT_SLOP_DP;
    const outerVertical = INLINE_LINK_OUTER_VERTICAL_HIT_SLOP_DP;

    // The vertical split follows the sentence's own order in both directions:
    // wrapped lines stack downward, so the start link's neighbour is on the same
    // line or the next one and only the end link can sit below the start one.
    expect(facingVertical + outerVertical).toBe(2 * vertical);

    // LTR: the link at the sentence's start sits on the left and faces right.
    rtl.isRTL = false;
    expect(inlineLinkHitSlop('start')).toEqual({
      top: outerVertical,
      bottom: facingVertical,
      left: outer,
      right: facing,
    });
    expect(inlineLinkHitSlop('end')).toEqual({
      top: facingVertical,
      bottom: outerVertical,
      left: facing,
      right: outer,
    });

    // RTL: the flex-row mirrors, so the start link sits on the right and faces
    // left; the two ends swap their physical sides. The vertical sides do not
    // move, because a wrapped line always sits below the one before it.
    rtl.isRTL = true;
    expect(inlineLinkHitSlop('start')).toEqual({
      top: outerVertical,
      bottom: facingVertical,
      left: facing,
      right: outer,
    });
    expect(inlineLinkHitSlop('end')).toEqual({
      top: facingVertical,
      bottom: outerVertical,
      left: outer,
      right: facing,
    });

    rtl.isRTL = false;
  });
});

describe('section header action geometry', () => {
  it('cancels the action box against the eyebrow line it sits on', async () => {
    // The regression this guards: the cancel was calibrated to a 12dp glyph
    // line while the eyebrow lays its label out on `EYEBROW_LINE_HEIGHT_DP`
    // (22dp). The action then sat 5dp low and its box reached past the row's
    // padding. The box's margin box is the label's line, so it centres on it.
    const frame = await compiledDp(SECTION_ACTION_BOX_CLASS, 'minHeight');
    expect(frame).toBe(SECTION_ACTION_FRAME_DP);
    expect(frame).toBeGreaterThanOrEqual(MIN_TAP_TARGET_DP);
    const margin = await compiledDp(SECTION_ACTION_BOX_CLASS, 'marginBlock');
    expect(margin).toBe(-(SECTION_ACTION_FRAME_DP - SECTION_ACTION_LABEL_LINE_DP) / 2);
    expect(frame + 2 * margin).toBe(SECTION_ACTION_LABEL_LINE_DP);
    // The overhang a side stays inside the header row's `py-2` (7pt a side at
    // the app's 14pt rem), so the box never paints or receives a touch past the
    // row. Android delivers a touch only inside a parent view, so the row is
    // the whole delivered area of this control.
    expect(Math.abs(margin)).toBeLessThan(7);
    expect(tapTargetReachDp(frame, SECTION_ACTION_HIT_SLOP_DP)).toBeGreaterThanOrEqual(
      TOUCH_TARGET_DP
    );
  });

  it('keeps its line in step with the eyebrow variant', () => {
    // The line is the eyebrow's, not the glyph's: a second, drifting copy in
    // this module would move the action the moment `Text` retunes the variant.
    expect(TEXT_SOURCE).toContain(
      `export const EYEBROW_LINE_HEIGHT_DP = ${SECTION_ACTION_LABEL_LINE_DP};`
    );
  });

  it('cancels a caption-line action to that line, not the eyebrow line', async () => {
    // The code fence's copy control sits beside a `caption` label, whose line
    // is 14dp at `text-xs`. Cancelling the eyebrow line instead would add the
    // difference to the fence header, growing a row to a control's box.
    const frame = await compiledDp(CAPTION_ACTION_BOX_CLASS, 'minHeight');
    const margin = await compiledDp(CAPTION_ACTION_BOX_CLASS, 'marginBlock');
    expect(frame).toBe(SECTION_ACTION_FRAME_DP);
    expect(margin).toBe(-7);
    expect(frame + 2 * margin).toBe(14);
    expect(frame + 2 * margin).toBeLessThan(SECTION_ACTION_LABEL_LINE_DP);
    expect(await compiledDp(CAPTION_ACTION_BOX_CLASS, 'minWidth')).toBeGreaterThanOrEqual(
      TOUCH_TARGET_DP
    );
  });
});

describe('standalone legal link geometry', () => {
  it('renders the 48dp box from whole dp', async () => {
    // The regression this guards: the store legal links rendered as bare
    // `text-xs` Text nodes, so their whole target was the 14dp line.
    expect(LEGAL_LINK_MIN_DP).toBe(48);
    expect(await compiledDp(LEGAL_LINK_BOX_CLASS, 'minHeight')).toBe(LEGAL_LINK_MIN_DP);
    expect(await compiledDp(LEGAL_LINK_BOX_CLASS, 'minWidth')).toBe(LEGAL_LINK_MIN_DP);
    expect(LEGAL_LINK_BOX_CLASS).toContain(`min-h-[${LEGAL_LINK_MIN_DP}px]`);
    expect(LEGAL_LINK_BOX_CLASS).toContain(`min-w-[${LEGAL_LINK_MIN_DP}px]`);
  });

  it('keeps the two store boxes apart when the row wraps', () => {
    // Each store link keeps its full 48dp height in the flow, so a wrapped row
    // stacks two 48dp lines: the boxes sit a gutter apart and cannot overlap.
    // Cancelling the height on the box instead would leave each box reaching
    // 17dp into the line below, where a tap between the lines would open the
    // wrong document.
    expect(LEGAL_LINK_BOX_CLASS).not.toContain('-my-');
    // Horizontally the two boxes sit side by side with no sideways slop, so the
    // row's `gap-x-4` is the whole separation (14dp at the app's 14pt rem).
    expect(LEGAL_LINK_ROW_CLASS).toContain('gap-x-4');
    expect(LEGAL_LINK_ROW_CLASS).toContain('flex-wrap');
  });
});

describe('code-reviewer line-action geometry', () => {
  it('renders the audit floor box and carries it to the design touch target', async () => {
    // The regression this guards: the action rendered at `sm`'s 36dp frame,
    // which overflowed the text line it ends by 11dp and collided with the
    // copy above it. The class compiler only sees the literal, so the literal
    // is held to the audit floor beside it.
    expect(LINE_ACTION_BOX_CLASS).toContain(`min-h-[${MIN_TAP_TARGET_DP}px]`);
    expect(await compiledDp(LINE_ACTION_BOX_CLASS, 'minHeight')).toBe(MIN_TAP_TARGET_DP);
    // The box floats over the line it ends: its vertical margin cancels the
    // half that overflows the `text-xs` line, so it neither grows the row nor
    // reaches into the copy above it. Losing the margin leaves the 28dp
    // height intact and still collides.
    const textLineDp = 14;
    expect(await compiledDp(LINE_ACTION_BOX_CLASS, 'marginBlock')).toBe(
      -(MIN_TAP_TARGET_DP - textLineDp) / 2
    );
    // A `min-h-[28px]` box measures 27.8dp on Android: 27.8 + 2 * 9 = 45.8dp
    // holds, while 8dp a side would land at 43.8dp.
    expect(
      tapTargetReachDp(FLOOR_BOX_MEASURED_DP, LINE_ACTION_HIT_SLOP.top)
    ).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
    // A short label's 36dp width floor at the call site measures 35.81dp on
    // Android, so the horizontal reach is checked at that width too:
    // 35.81 + 5 + 5 = 45.81dp holds, while 4dp a side would land at 43.81dp.
    expect(tapTargetReachDp(35.81, LINE_ACTION_HIT_SLOP.left)).toBeGreaterThanOrEqual(
      TOUCH_TARGET_DP
    );
    // The box floats over one line, so neither axis has a shorter side.
    expect(LINE_ACTION_HIT_SLOP.top).toBe(LINE_ACTION_HIT_SLOP.bottom);
    expect(LINE_ACTION_HIT_SLOP.left).toBe(LINE_ACTION_HIT_SLOP.right);
  });

  it('lays the command-card band out at the full slop reach', async () => {
    // The band is the controls' parent, and each control's box is the whole
    // touch target on its own node: `h-[46px]` past the 44pt target, with no
    // `hitSlop` whose outer side a row's end cannot dispatch (measured: the
    // vertical slop band reorders, a tap past the outer edge does nothing).
    expect(LINE_ACTION_OVERLAY_CLASS).toContain(`h-[${LINE_ACTION_REACH_DP}px]`);
    expect(await compiledDp(LINE_ACTION_OVERLAY_CLASS, 'height')).toBe(LINE_ACTION_REACH_DP);
    // The band pins the boxes' outer edge to the card's content edge
    // (`p-4` = 14dp), so the delete control's whole 46dp width is tappable.
    expect(LINE_ACTION_OVERLAY_CLASS).toContain('end-[14px]');
    // The field gap clears the band's bottom edge: 14dp card padding + 17.5dp
    // label line + 16dp gap = 47.5dp, more than a dp below the band's 46dp.
    expect(COMMAND_ROW_FIELD_GAP_CLASS).toBe('gap-y-[16px]');
    expect(await compiledDp(COMMAND_ROW_FIELD_GAP_CLASS, 'rowGap')).toBe(16);
    expect(14 + 17.5 + 16 - LINE_ACTION_REACH_DP).toBeGreaterThanOrEqual(1);
    // The band covers the label's tail, so it is touch-transparent itself:
    // only the control boxes take taps.
    expect(LINE_ACTION_OVERLAY_CLASS).toContain('absolute');
    expect(LINE_ACTION_OVERLAY_CLASS).toContain('flex-row');
    expect(LINE_ACTION_OVERLAY_CLASS).toContain('gap-3');
    // The box's own compiled width and height carry the reach past 44dp.
    expect(await compiledDp('w-[46px]', 'width')).toBe(LINE_ACTION_REACH_DP);
    expect(await compiledDp('h-[46px]', 'height')).toBe(LINE_ACTION_REACH_DP);
  });
});

describe('credits balance retry geometry', () => {
  it('carries the whole touch target on the retry box and keeps the amount line in flow', async () => {
    // The regression this guards: the retry rendered a 28dp frame and leaned on
    // a vertical `hitSlop` for the rest of its target, so the slop — not the
    // control's own node — carried the floor. The box now carries the target
    // itself, and its negative margin is the half a 28dp line box overflows,
    // not a slop value.
    expect(BALANCE_RETRY_TARGET_DP).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
    expect(BALANCE_RETRY_TARGET_CLASS).toContain('min-h-[46px]');
    expect(BALANCE_RETRY_TARGET_CLASS).toContain('-my-[9px]');
    // The class compiler only sees the literal, so the compiled box is held to
    // the constant beside it.
    expect(await compiledDp(BALANCE_RETRY_TARGET_CLASS, 'minHeight')).toBe(BALANCE_RETRY_TARGET_DP);
    expect(await compiledDp(BALANCE_RETRY_TARGET_CLASS, 'marginBlock')).toBe(
      -BALANCE_RETRY_CANCEL_DP
    );
    // The margin cancels the overflow on both sides, so the box keeps the
    // amount's own 28dp line box in flow and the card paints one height.
    expect(BALANCE_RETRY_TARGET_DP - 2 * BALANCE_RETRY_CANCEL_DP).toBe(MIN_TAP_TARGET_DP);
  });
});

describe('composer input row control separation', () => {
  it('spells the row gap as the rem width of the class the row applies', () => {
    // `ms-3` is 0.75rem, and NativeWind's rem measures 14pt on device, so the
    // constant and the class have to move together.
    expect(COMPOSER_CONTROL_GAP_DP).toBe(0.75 * 14);
    expect(COMPOSER_CONTROL_GAP_CLASS).toBe('ms-3');
  });

  it('resolves the platform target and Restore height class at call time', () => {
    try {
      platform.OS = 'ios';
      expect(platformTouchTargetDp()).toBe(TOUCH_TARGET_DP);
      expect(queuedRestoreMinHeightClass()).toBe('min-h-11');
      platform.OS = 'android';
      expect(platformTouchTargetDp()).toBe(ICON_TARGET_DP);
      expect(queuedRestoreMinHeightClass()).toBe('min-h-12');
    } finally {
      platform.OS = 'ios';
    }
  });

  it('leaves positive clearance between two adjacent controls tap areas', () => {
    // The regression this guards: the send/stop control carried no gap, so it
    // rendered flush against the microphone and the two tap areas overlapped.
    // The voice toggle renders its whole target as its own box, so the row's
    // slop is the only one the gap has to carry.
    expect(composerControlClearanceDp()).toBeGreaterThan(0);
    expect(COMPOSER_CONTROL_GAP_DP).toBeGreaterThan(COMPOSER_CONTROL_HIT_SLOP_DP);
  });

  it('zeroes the slop on the side the nearer control sits on', () => {
    const slop = COMPOSER_CONTROL_HIT_SLOP_DP;
    const facing = (left: number, right: number) => ({ top: slop, bottom: slop, left, right });
    try {
      // LTR: `start` is the left edge, so the control whose neighbour lies
      // toward the row's start zeroes its left side. A swapped branch would
      // let the two tap areas meet across the gap, and a tap at the
      // microphone's edge would send the message instead.
      rtl.isRTL = false;
      expect(composerFacingHitSlop(slop, 'start')).toEqual(facing(0, slop));
      expect(composerFacingHitSlop(slop, 'end')).toEqual(facing(slop, 0));
      // RTL: the row mirrors, and the two logical sides swap edges with it.
      rtl.isRTL = true;
      expect(composerFacingHitSlop(slop, 'start')).toEqual(facing(slop, 0));
      expect(composerFacingHitSlop(slop, 'end')).toEqual(facing(0, slop));
    } finally {
      rtl.isRTL = false;
    }
  });

  it('gaps the voice toggle from the send control below the send control slop', () => {
    // `ms-1` is 0.25rem at NativeWind's 14pt rem: 3.5dp, narrower than the
    // send control's slop, which is why it zeroes the side that faces the
    // toggle.
    expect(COMPOSER_VOICE_SEND_GAP_CLASS).toBe('ms-1');
    const voiceSendGapDp = Number(COMPOSER_VOICE_SEND_GAP_CLASS.slice('ms-'.length)) * 0.25 * 14;
    expect(voiceSendGapDp).toBe(3.5);
    expect(voiceSendGapDp).toBeLessThan(COMPOSER_CONTROL_HIT_SLOP_DP);
  });
});
