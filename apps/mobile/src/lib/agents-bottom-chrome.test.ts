import { describe, expect, it, vi } from 'vitest';

import { compiledLengthDp } from '@/test/native-dimensions';
import {
  getAgentsBottomBands,
  getEmptyStateFullHeight,
  getEmptyStatePresentation,
} from '@/lib/agents-bottom-chrome';
import {
  EMPTY_STATE_ACTION_SLOT_GAP_CLASS,
  EMPTY_STATE_ACTION_SLOT_GAP_DP,
  EMPTY_STATE_COPY_GAP_CLASS,
  EMPTY_STATE_COPY_GAP_DP,
  EMPTY_STATE_ICON_BUBBLE_CLASS,
  EMPTY_STATE_ICON_BUBBLE_DP,
  EMPTY_STATE_SECONDARY_ACTION_GAP_CLASS,
  EMPTY_STATE_SECONDARY_ACTION_GAP_DP,
  EMPTY_STATE_STACK_GAP_CLASS,
  EMPTY_STATE_STACK_GAP_DP,
  TEXT_LARGE_LINE_HEIGHT_DP,
  TEXT_LARGE_TYPOGRAPHY_CLASS,
  TEXT_MUTED_TYPOGRAPHY_CLASS,
  TEXT_SMALL_LINE_HEIGHT_DP,
} from '@/lib/layout';

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
}));

// The 420dp-tall Android landscape window: the chrome above the body ends at
// ~240dp, so the body keeps ~180dp and the full tab bar (81dp) + FAB band
// (72dp) reserve would leave ~27dp of list.
const SHORT_AVAILABLE = 180;
const TAB_BAR = 81;
const FAB_BAND = 72;
const FULL_BAND = TAB_BAR + FAB_BAND;
// The gap a scrolled-content surface reserves below the bar. The tabs layout
// keeps it content-only, but a surface that did reserve it must be measured
// against that larger inset (see `getEmptyStatePresentation`).
const TAB_GAP = 16;

describe('getAgentsBottomBands', () => {
  const FAB_SIZE = 56;
  const FAB_MARGIN = 16;

  it('reserves the tab bar plus the FAB band while the keyboard is down and the FAB shows', () => {
    expect(
      getAgentsBottomBands({
        tabBarHeight: TAB_BAR,
        showFab: true,
        fabSize: FAB_SIZE,
        fabMargin: FAB_MARGIN,
      })
    ).toEqual({
      fabBand: FAB_BAND,
      centeredBottomInset: FULL_BAND,
      surfaceBand: TAB_BAR,
      listBand: FULL_BAND,
      rowsFrameBand: FULL_BAND,
      keyboardUp: false,
    });
  });

  it('reserves only the tab bar when the FAB is hidden', () => {
    expect(
      getAgentsBottomBands({
        tabBarHeight: TAB_BAR,
        showFab: false,
        fabSize: FAB_SIZE,
        fabMargin: FAB_MARGIN,
      })
    ).toEqual({
      fabBand: 0,
      centeredBottomInset: TAB_BAR,
      surfaceBand: TAB_BAR,
      listBand: TAB_BAR,
      rowsFrameBand: TAB_BAR,
      keyboardUp: false,
    });
  });

  it('keeps the rows frame remainder above the IME so a short IME never leaves rows behind the FAB', () => {
    expect(
      getAgentsBottomBands({
        tabBarHeight: TAB_BAR,
        showFab: true,
        fabSize: FAB_SIZE,
        fabMargin: FAB_MARGIN,
        keyboardPad: 100,
      })
    ).toEqual({
      fabBand: FAB_BAND,
      centeredBottomInset: FULL_BAND,
      surfaceBand: 100,
      listBand: FULL_BAND,
      rowsFrameBand: FULL_BAND - 100,
      keyboardUp: true,
    });
  });

  it('yields the whole frame remainder once the IME covers the total band', () => {
    expect(
      getAgentsBottomBands({
        tabBarHeight: TAB_BAR,
        showFab: true,
        fabSize: FAB_SIZE,
        fabMargin: FAB_MARGIN,
        keyboardPad: 200,
      })
    ).toEqual({
      fabBand: FAB_BAND,
      centeredBottomInset: FULL_BAND,
      surfaceBand: 200,
      listBand: 200,
      rowsFrameBand: 0,
      keyboardUp: true,
    });
  });

  it('subtracts only the clamped pad the body actually gave up in a short window', () => {
    const bands = getAgentsBottomBands({
      tabBarHeight: TAB_BAR,
      showFab: true,
      fabSize: FAB_SIZE,
      fabMargin: FAB_MARGIN,
      keyboardPad: 40,
    });
    expect(bands.rowsFrameBand).toBe(FULL_BAND - 40);
    expect(bands.keyboardUp).toBe(true);
  });

  it('treats a zero pad as keyboard down and a positive pad as keyboard up', () => {
    const base = {
      tabBarHeight: TAB_BAR,
      showFab: false,
      fabSize: FAB_SIZE,
      fabMargin: FAB_MARGIN,
    };
    expect(getAgentsBottomBands({ ...base, keyboardPad: 0 }).keyboardUp).toBe(false);
    expect(getAgentsBottomBands({ ...base }).keyboardUp).toBe(false);
    expect(getAgentsBottomBands({ ...base, keyboardPad: 1 }).keyboardUp).toBe(true);
  });
});

describe('getEmptyStateFullHeight', () => {
  it('builds the state from the app’s 14pt rem, not a 16pt one', () => {
    // bubble h-14 (49) + gap-4 (14) + text-lg line (24.5) + gap-1 (3.5) + a
    // text-sm description line (17.5) + the pt-3 action slot (10.5) + the
    // 48px action floor.
    expect(getEmptyStateFullHeight({ descriptionLines: 1 })).toBe(167);
  });

  it('reserves the two-line description the live empty state actually renders', () => {
    // `agents.sessionList.noSessionsYetDescription` is longer than one phone
    // line, so the state on screen is one text line taller.
    expect(getEmptyStateFullHeight()).toBe(185);
    expect(getEmptyStateFullHeight({ descriptionLines: 2 })).toBeGreaterThan(
      getEmptyStateFullHeight({ descriptionLines: 1 })
    );
  });

  it('counts a title line as well as the description lines', () => {
    expect(getEmptyStateFullHeight({ titleLines: 2 })).toBe(209);
    expect(getEmptyStateFullHeight({ titleLines: 2 })).toBeGreaterThan(
      getEmptyStateFullHeight({ titleLines: 1 })
    );
  });

  it('grows the state with Dynamic Type, counting the copy re-wrapping', () => {
    // The title wraps to two lines and the two-line description to four at
    // scale 2, so the text blocks grow with the square of the scale. A
    // scale-only estimate that held the line counts fixed was 249dp here and
    // under-estimated the rendered state by a whole text line.
    expect(getEmptyStateFullHeight({ fontScale: 2 })).toBe(363);
    expect(getEmptyStateFullHeight({ fontScale: 2 })).toBeGreaterThan(
      getEmptyStateFullHeight({ fontScale: 1 })
    );
  });

  it('counts a wrapped secondary action row under the primary action', () => {
    // The no-match state with both a search and a filter active wraps two
    // `StateAction`s in a `flex-row flex-wrap ... gap-2` row: a 7dp row gap
    // plus a second compact `sm` button whose box carries the state-action
    // target floor and its `py-1.5` padding (10.5dp) once a scaled label grows
    // past it. Modelling the second action as one 17.5 line under-counted the
    // rendered control by 30dp and could keep the full form in a band that
    // cannot hold it, leaving the wrapped control under the tab bar.
    expect(getEmptyStateFullHeight({ secondaryAction: true })).toBe(240);
    // The gap plus the action's own frame, not one text line: the estimate has
    // to carry the control's own box.
    expect(getEmptyStateFullHeight({ secondaryAction: true }) - getEmptyStateFullHeight()).toBe(55);
    // At accessibility text sizes the wrapped action's box grows past the 48dp
    // floor with the same label padding as the primary action.
    expect(
      getEmptyStateFullHeight({ fontScale: 3, secondaryAction: true }) -
        getEmptyStateFullHeight({ fontScale: 3 })
    ).toBe(Math.round(7 + 17.5 * 3 + 10.5));
    expect(getEmptyStateFullHeight({ secondaryAction: true })).toBeGreaterThan(
      getEmptyStateFullHeight()
    );
    expect(
      getEmptyStatePresentation({
        available: getEmptyStateFullHeight() + TAB_BAR,
        bottomInset: TAB_BAR,
        secondaryAction: true,
      })
    ).toBe('compact');
  });
});

describe('empty-state geometry parity with primitives', () => {
  async function compiledPropertyDp(className: string, properties: string[]): Promise<number> {
    const results = await Promise.allSettled(
      properties.map(property => compiledLengthDp(className, property))
    );
    const found = results.find(
      (result): result is PromiseFulfilledResult<number> => result.status === 'fulfilled'
    );
    if (!found) {
      throw new Error(`no compiled ${properties.join('/')} in "${className}"`);
    }
    return found.value;
  }

  function compiledGapDp(className: string): Promise<number> {
    return compiledPropertyDp(className, ['rowGap', 'gap', 'columnGap']);
  }

  async function compiledLineHeightDp(className: string): Promise<number> {
    // NativeWind compiles `lineHeight` as a unitless multiple of the font size.
    const [lineHeight, fontSize] = await Promise.all([
      compiledLengthDp(className, 'lineHeight'),
      compiledLengthDp(className, 'fontSize'),
    ]);
    return lineHeight * fontSize;
  }

  it('matches the icon bubble and block, copy, and action gaps to their utilities', async () => {
    expect(await compiledLengthDp(EMPTY_STATE_ICON_BUBBLE_CLASS, 'height')).toBe(
      EMPTY_STATE_ICON_BUBBLE_DP
    );
    expect(await compiledGapDp(EMPTY_STATE_STACK_GAP_CLASS)).toBe(EMPTY_STATE_STACK_GAP_DP);
    expect(await compiledGapDp(EMPTY_STATE_COPY_GAP_CLASS)).toBe(EMPTY_STATE_COPY_GAP_DP);
    expect(
      await compiledPropertyDp(EMPTY_STATE_ACTION_SLOT_GAP_CLASS, [
        'paddingTop',
        'paddingBlockStart',
      ])
    ).toBe(EMPTY_STATE_ACTION_SLOT_GAP_DP);
    expect(await compiledGapDp(EMPTY_STATE_SECONDARY_ACTION_GAP_CLASS)).toBe(
      EMPTY_STATE_SECONDARY_ACTION_GAP_DP
    );
  });

  it('matches the title and description line heights to the Text variants', async () => {
    expect(await compiledLineHeightDp(TEXT_LARGE_TYPOGRAPHY_CLASS)).toBeCloseTo(
      TEXT_LARGE_LINE_HEIGHT_DP
    );
    expect(await compiledLineHeightDp(TEXT_MUTED_TYPOGRAPHY_CLASS)).toBeCloseTo(
      TEXT_SMALL_LINE_HEIGHT_DP
    );
  });
});

describe('getEmptyStatePresentation', () => {
  it('keeps the full presentation on the first, unmeasured frame', () => {
    expect(getEmptyStatePresentation({ available: null, bottomInset: TAB_BAR })).toBe('full');
  });

  it('keeps the full presentation when the clear region holds the whole state', () => {
    expect(
      getEmptyStatePresentation({
        available: getEmptyStateFullHeight() + TAB_BAR,
        bottomInset: TAB_BAR,
      })
    ).toBe('full');
  });

  it('switches to the compact presentation when the clear region cannot hold the state', () => {
    // The 420dp-tall landscape capture: the body keeps ~180dp; the 81dp bar
    // and the 72dp FAB band leave ~27dp, far short of the full state.
    expect(
      getEmptyStatePresentation({ available: SHORT_AVAILABLE, bottomInset: TAB_BAR + FAB_BAND })
    ).toBe('compact');
    expect(SHORT_AVAILABLE - TAB_BAR).toBeLessThan(getEmptyStateFullHeight());
  });

  it('decides against the inset the surface resolves, not a hard-coded bar', () => {
    // A surface that still inherits the tabs layout's bar + 16dp content gap
    // must pass that larger inset: a body that clears the bar alone is then
    // compact, where the same body clearing the bar's surface is full.
    const clearsBarOnly = getEmptyStateFullHeight() + TAB_BAR;
    expect(getEmptyStatePresentation({ available: clearsBarOnly, bottomInset: TAB_BAR })).toBe(
      'full'
    );
    expect(
      getEmptyStatePresentation({ available: clearsBarOnly, bottomInset: TAB_BAR + TAB_GAP })
    ).toBe('compact');
  });

  it('counts the FAB band while the FAB shows, so a centered action cannot sit under it', () => {
    // The same body that holds the whole state above the bar alone must go
    // compact once its surface also reserves the FAB band: the state's
    // full-width action would otherwise reach into the band the corner button
    // overlays (the load-failure Retry, the boundary's back-to-profile).
    const holdsBarState = getEmptyStateFullHeight() + TAB_BAR;
    expect(getEmptyStatePresentation({ available: holdsBarState, bottomInset: TAB_BAR })).toBe(
      'full'
    );
    expect(
      getEmptyStatePresentation({ available: holdsBarState, bottomInset: TAB_BAR + FAB_BAND })
    ).toBe('compact');
  });

  it('compacts a clear region that holds the state at the base scale once the text grows', () => {
    const atScale1 = getEmptyStateFullHeight({ fontScale: 1 });
    const atScale2 = getEmptyStateFullHeight({ fontScale: 2 });
    const clearsScale1 = atScale1 + TAB_BAR;
    expect(
      getEmptyStatePresentation({ available: clearsScale1, bottomInset: TAB_BAR, fontScale: 1 })
    ).toBe('full');
    expect(
      getEmptyStatePresentation({ available: clearsScale1, bottomInset: TAB_BAR, fontScale: 2 })
    ).toBe('compact');
    expect(
      getEmptyStatePresentation({
        available: atScale2 + TAB_BAR,
        bottomInset: TAB_BAR,
        fontScale: 2,
      })
    ).toBe('full');
  });

  it('subtracts the reserved refresh line the band publishes', () => {
    // Reduced motion reserves `RefreshProgress`'s h-9 box (31.5dp) above the
    // children, so a body that holds the full state with no reserve no longer
    // holds it: ignoring the reserve kept the full form in a band that could
    // not fit it (reduced-motion users only).
    const holdsFullState = getEmptyStateFullHeight() + TAB_BAR;
    expect(getEmptyStatePresentation({ available: holdsFullState, bottomInset: TAB_BAR })).toBe(
      'full'
    );
    expect(
      getEmptyStatePresentation({
        available: holdsFullState + 31.5 - 1,
        bottomInset: TAB_BAR,
        reservedHeight: 31.5,
      })
    ).toBe('compact');
    expect(
      getEmptyStatePresentation({
        available: holdsFullState + 31.5,
        bottomInset: TAB_BAR,
        reservedHeight: 31.5,
      })
    ).toBe('full');
  });
});
