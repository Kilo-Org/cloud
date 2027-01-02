/* eslint-disable max-lines -- Migrated getHeaderSummary cases plus new no-info pill/a11y branches. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { formatPercent } from '@/lib/format';

import { formatSessionCostBadge } from './session-list-helpers';
import { SUPPORTED_LANGUAGES } from '@/i18n/languages';
import { type SessionContextInfo } from '@/lib/session-context-info';

import {
  clearPillSlotSizersCache,
  type ContextTone,
  formatCost,
  formatExactTokens,
  formatRemainingTokens,
  getArcFraction,
  getContextSheetContent,
  getContextTone,
  getHeaderPillContent,
  getHeaderPillWidth,
  getMetricsAccessibilityLabel,
  getPillSlotSizers,
  getRemainingTokens,
  type HeaderPillContent,
  PILL_SLOT_SIZERS_CACHE_MAX_ENTRIES,
  PILL_SLOT_SIZERS_CACHE_TTL_MS,
} from './context-usage-display';

function info(partial: Partial<SessionContextInfo> = {}): SessionContextInfo {
  return {
    contextTokens: 32_418,
    providerID: 'kilo',
    modelID: 'anthropic/claude-sonnet-4',
    contextWindow: 200_000,
    percentage: 16,
    ...partial,
  };
}

function pill(args: {
  info?: SessionContextInfo;
  totalCostMicrodollars: number | null;
  hasMessages: boolean;
  loading?: boolean;
}): HeaderPillContent {
  return getHeaderPillContent({
    info: args.info,
    totalCostMicrodollars: args.totalCostMicrodollars,
    hasMessages: args.hasMessages,
    loading: args.loading,
  });
}

const trackOnly: HeaderPillContent = {
  primary: null,
  secondary: null,
  costSlot: 'unreported',
  tone: 'neutral',
  arcFraction: 0,
  interactive: false,
  usageUnavailable: true,
};

/** A transcript without usage: the same ring, no dash slot. */
const trackOnlyWhileLoading: HeaderPillContent = { ...trackOnly, usageUnavailable: false };

/** No usage reported yet: the pill paints nothing beside its ring. */
const unreported: HeaderPillContent = {
  primary: null,
  secondary: null,
  costSlot: 'unreported',
  tone: 'neutral',
  arcFraction: 0,
  interactive: false,
  usageUnavailable: true,
};

/**
 * The same pill while the session still resolves: nothing paints, and the
 * accessibility label says a cost is coming.
 */
const unreportedWhileLoading: HeaderPillContent = {
  ...unreported,
  costSlot: 'loading',
  usageUnavailable: false,
};

describe('formatExactTokens', () => {
  it('uses grouped digit formatting', () => {
    expect(formatExactTokens(0)).toBe('0');
    expect(formatExactTokens(999)).toBe('999');
    expect(formatExactTokens(32_418)).toBe('32,418');
    expect(formatExactTokens(1_234_567)).toBe('1,234,567');
  });
});

describe('formatCost', () => {
  it('preserves the existing four-decimal dollar format', () => {
    expect(formatCost(0)).toBe('\u2066$0.0000\u2069');
    expect(formatCost(0.08)).toBe('\u2066$0.0800\u2069');
    expect(formatCost(0.123_456)).toBe('\u2066$0.1235\u2069');
    expect(formatCost(1.2)).toBe('\u2066$1.2000\u2069');
  });
});

describe('getContextTone', () => {
  const cases: readonly { percentage: number | undefined; expected: ContextTone }[] = [
    { percentage: undefined, expected: 'neutral' },
    { percentage: 0, expected: 'primary' },
    { percentage: 42, expected: 'primary' },
    { percentage: 74, expected: 'primary' },
    { percentage: 75, expected: 'warning' },
    { percentage: 89, expected: 'warning' },
    { percentage: 90, expected: 'destructive' },
    { percentage: 100, expected: 'destructive' },
    { percentage: 125, expected: 'destructive' },
  ];

  for (const { percentage, expected } of cases) {
    it(`classifies ${String(percentage)}% as ${expected}`, () => {
      expect(getContextTone(percentage)).toBe(expected);
    });
  }
});

describe('getArcFraction', () => {
  it('maps known percentages and leaves unknown capacity undefined', () => {
    expect(getArcFraction(0)).toBe(0);
    expect(getArcFraction(50)).toBe(0.5);
    expect(getArcFraction(100)).toBe(1);
    expect(getArcFraction(125)).toBe(1);
    expect(getArcFraction(undefined)).toBeUndefined();
  });
});

describe('getRemainingTokens', () => {
  it('reports remaining, zero-at-overflow, and undefined when capacity unknown', () => {
    expect(getRemainingTokens(info({ contextTokens: 32_418, contextWindow: 200_000 }))).toBe(
      167_582
    );
    expect(getRemainingTokens(info({ contextTokens: 200_000, contextWindow: 200_000 }))).toBe(0);
    expect(getRemainingTokens(info({ contextTokens: 250_000, contextWindow: 200_000 }))).toBe(0);
    expect(
      getRemainingTokens(info({ contextWindow: undefined, percentage: undefined }))
    ).toBeUndefined();
  });
});

describe('formatRemainingTokens', () => {
  it('uses exact grouped formatting', () => {
    expect(formatRemainingTokens(0)).toBe('0');
    expect(formatRemainingTokens(167_582)).toBe('167,582');
  });
});

describe('getHeaderPillContent', () => {
  it('paints no reading before a transcript exists', () => {
    expect(pill({ totalCostMicrodollars: 80_000, hasMessages: false })).toEqual(unreported);
    expect(pill({ totalCostMicrodollars: 0, hasMessages: false })).toEqual(unreported);
    expect(pill({ totalCostMicrodollars: null, hasMessages: false })).toEqual(unreported);
  });

  it('holds a loading bar in the cost slot while the session resolves', () => {
    expect(pill({ totalCostMicrodollars: 80_000, hasMessages: false, loading: true })).toEqual(
      unreportedWhileLoading
    );
    expect(pill({ totalCostMicrodollars: null, hasMessages: false, loading: true })).toEqual(
      unreportedWhileLoading
    );
  });

  it('shows percentage as primary and cost as secondary when capacity is known', () => {
    const result = pill({
      info: info({ percentage: 42 }),
      totalCostMicrodollars: 80_000,
      hasMessages: true,
    });
    expect(result).toMatchObject({
      secondary: '\u2066$0.08\u2069',
      costSlot: 'label',
      tone: 'primary',
      arcFraction: 0.42,
      interactive: true,
      usageUnavailable: false,
    });
  });

  it('omits secondary cost when cost is zero or null', () => {
    const base = {
      secondary: null,
      costSlot: 'unreported',
      tone: 'primary' as const,
      arcFraction: 0.1,
      interactive: true,
      usageUnavailable: false,
    };
    expect(
      pill({ info: info({ percentage: 10 }), totalCostMicrodollars: 0, hasMessages: true })
    ).toMatchObject(base);
    expect(
      pill({ info: info({ percentage: 10 }), totalCostMicrodollars: null, hasMessages: true })
    ).toMatchObject(base);
  });

  it('uses warning tone at 75-89% with cost', () => {
    const result = pill({
      info: info({ percentage: 80 }),
      totalCostMicrodollars: 500_000,
      hasMessages: true,
    });
    expect(result.tone).toBe('warning');
    expect(result.secondary).toBe('\u2066$0.50\u2069');
    expect(result.arcFraction).toBe(0.8);
    expect(result.interactive).toBe(true);
  });

  it('keeps overflow percentage visible with destructive tone and full arc', () => {
    const result = pill({
      info: info({ contextTokens: 250_000, contextWindow: 200_000, percentage: 125 }),
      totalCostMicrodollars: 1_000_000,
      hasMessages: true,
    });
    expect(result.tone).toBe('destructive');
    expect(result.arcFraction).toBe(1);
    expect(result.interactive).toBe(true);
  });

  it('paints no percentage when capacity is unknown, so nothing reads as a minus', () => {
    const result = pill({
      info: info({ contextWindow: undefined, percentage: undefined, contextTokens: 32_418 }),
      totalCostMicrodollars: 120_000,
      hasMessages: true,
    });
    expect(result).toMatchObject({
      primary: null,
      secondary: '\u2066$0.12\u2069',
      costSlot: 'label',
      tone: 'neutral',
      arcFraction: undefined,
      interactive: true,
      usageUnavailable: false,
    });
  });

  it('omits secondary cost when capacity is unknown and cost is zero', () => {
    expect(
      pill({
        info: info({ contextWindow: undefined, percentage: undefined, contextTokens: 32_418 }),
        totalCostMicrodollars: 0,
        hasMessages: true,
      })
    ).toMatchObject({
      primary: null,
      secondary: null,
      costSlot: 'unreported',
      tone: 'neutral',
      arcFraction: undefined,
      interactive: true,
      usageUnavailable: false,
    });
  });

  it('shows cost only, not interactive, arc 0 when transcript exists without context', () => {
    expect(pill({ totalCostMicrodollars: 80_000, hasMessages: true })).toEqual({
      primary: null,
      secondary: '\u2066$0.08\u2069',
      costSlot: 'label',
      tone: 'neutral',
      arcFraction: 0,
      interactive: false,
      usageUnavailable: true,
    });
  });

  it('keeps the plain ring when a transcript exists without cost', () => {
    expect(pill({ totalCostMicrodollars: null, hasMessages: true })).toEqual(trackOnly);
    expect(pill({ totalCostMicrodollars: 0, hasMessages: true })).toEqual(trackOnly);
    expect(pill({ totalCostMicrodollars: null, hasMessages: true, loading: true })).toEqual(
      trackOnlyWhileLoading
    );
  });

  it('never surfaces a bare cost before a transcript exists', () => {
    expect(pill({ totalCostMicrodollars: 700, hasMessages: false })).toEqual(unreported);
  });
});

describe('getPillSlotSizers', () => {
  // The slots are laid out at the widest reading they can paint, so a reading
  // that arrives fills its slot instead of resizing the pill beside the title.
  it('sizes both slots from the widest reading each one paints', () => {
    const sizers = getPillSlotSizers();
    // The percentage keeps at most one decimal, so a fractional reading is a
    // glyph wider than the whole window. The slot holds whichever is longer.
    const fractional = formatPercent(99.9, i18n.language);
    const whole = formatPercent(100, i18n.language);
    expect(sizers.percentage).toBe(fractional.length >= whole.length ? fractional : whole);
    // The cost sizer holds both badge shapes: the four-decimal one below half a
    // cent is the wider of the two, so it is the reserve.
    expect(sizers.cost).toBe(formatSessionCostBadge(4_999));
  });

  // The percentage slot holds every reading the pill paints, in both shapes the
  // formatter produces: a fractional reading and a whole window.
  it('holds a painted percentage in both of its shapes', () => {
    const { percentage } = getPillSlotSizers();
    for (const painted of [0, 0.4, 5, 16.7, 42, 88.8, 99.9, 100].map(value =>
      formatPercent(value, i18n.language)
    )) {
      expect(painted.length).toBeLessThanOrEqual(percentage.length);
    }
    // A fractional reading is longer than the whole-window one it shares the
    // slot with, so the reserve cannot be the whole window alone.
    expect(formatPercent(16.7, i18n.language).length).toBeGreaterThan(
      formatPercent(100, i18n.language).length
    );
  });

  // A badge the pill actually paints fits the width its slot reserved, in both
  // of the shapes the formatter produces: four decimals below half a cent and
  // two at or above it.
  it('holds a painted badge in both of its shapes', () => {
    const { cost } = getPillSlotSizers();
    for (const painted of [
      formatSessionCostBadge(500),
      formatSessionCostBadge(20_000),
      formatSessionCostBadge(150_000),
      formatSessionCostBadge(980_000),
      // The widest two-decimal badge without a grouping separator. The first
      // grouped total is a glyph wider than the reserve and truncates inside
      // its single line, the bound the sizer's own comment states.
      formatSessionCostBadge(999_990_000),
    ]) {
      expect(painted).not.toBeNull();
      expect((painted ?? '').length).toBeLessThanOrEqual(cost.length);
    }
  });

  it('never returns an empty sizer', () => {
    const sizers = getPillSlotSizers();
    expect(sizers.percentage.length).toBeGreaterThan(0);
    expect(sizers.cost.length).toBeGreaterThan(0);
  });
});

describe('getPillSlotSizers cache', () => {
  afterEach(() => {
    clearPillSlotSizersCache();
    vi.restoreAllMocks();
  });

  it('reuses the cached pair on hit without redundant Intl formatting', () => {
    clearPillSlotSizersCache();
    const formatToParts = vi.spyOn(Intl.NumberFormat.prototype, 'formatToParts');
    const format = vi.spyOn(
      Intl.NumberFormat.prototype as unknown as { readonly format: unknown },
      'format',
      'get'
    );
    const first = getPillSlotSizers('en');
    const partsAfterFirst = formatToParts.mock.calls.length;
    const formatAfterFirst = format.mock.calls.length;
    expect(partsAfterFirst).toBeGreaterThan(0);
    expect(formatAfterFirst).toBeGreaterThan(0);

    const second = getPillSlotSizers('en');
    expect(second).toBe(first);
    expect(second).toEqual(first);
    expect(formatToParts.mock.calls.length).toBe(partsAfterFirst);
    expect(format.mock.calls.length).toBe(formatAfterFirst);
  });

  it('expires entries after the TTL and rejects a backwards clock', () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    clearPillSlotSizersCache();

    const first = getPillSlotSizers('en');
    now += PILL_SLOT_SIZERS_CACHE_TTL_MS - 1;
    expect(getPillSlotSizers('en')).toBe(first);

    now += 1;
    const expired = getPillSlotSizers('en');
    expect(expired).not.toBe(first);
    expect(expired).toEqual(first);

    now -= 10;
    const backwards = getPillSlotSizers('en');
    expect(backwards).not.toBe(expired);
    expect(backwards).toEqual(expired);
    clock.mockRestore();
  });

  it('recomputes after explicit cache invalidation', () => {
    clearPillSlotSizersCache();
    const first = getPillSlotSizers('en');
    clearPillSlotSizersCache();
    const second = getPillSlotSizers('en');
    expect(second).not.toBe(first);
    expect(second).toEqual(first);
  });

  it('evicts the least recently used locale at the cache bound', () => {
    clearPillSlotSizersCache();
    const locales = SUPPORTED_LANGUAGES.slice(0, PILL_SLOT_SIZERS_CACHE_MAX_ENTRIES + 1);
    expect(locales).toHaveLength(PILL_SLOT_SIZERS_CACHE_MAX_ENTRIES + 1);
    const initial = locales
      .slice(0, PILL_SLOT_SIZERS_CACHE_MAX_ENTRIES)
      .map(locale => getPillSlotSizers(locale));

    expect(getPillSlotSizers(locales[0] ?? 'en')).toBe(initial[0]);
    getPillSlotSizers(locales[PILL_SLOT_SIZERS_CACHE_MAX_ENTRIES] ?? 'en');

    expect(getPillSlotSizers(locales[0] ?? 'en')).toBe(initial[0]);
    expect(getPillSlotSizers(locales[1] ?? 'en')).not.toBe(initial[1]);
  });
});

describe('getHeaderPillWidth', () => {
  // A header reserves this width beside the title, so the reserve has to be the
  // width the pill paints: the rows grow with the font scale, the chrome does not.
  it('grows by its text alone as the font scale rises', () => {
    const atOne = getHeaderPillWidth(1);
    const atTwo = getHeaderPillWidth(2);
    expect(atTwo).toBeGreaterThan(atOne);
    expect(atTwo).toBeLessThan(atOne * 2);
  });

  // Read off the pill's classes: the 42dp square ring button, its two border dp
  // and the 8.75 leading padding hold 52.75 dp, and the reserved value row adds
  // 72.5 at scale 1.
  it('reserves the pill its chrome and its readings', () => {
    expect(getHeaderPillWidth(1)).toBe(125.25);
    expect(getHeaderPillWidth(2)).toBe(197.75);
  });

  it('reads a missing or unusable scale as the default', () => {
    expect(getHeaderPillWidth(Number.NaN)).toBe(getHeaderPillWidth(1));
    expect(getHeaderPillWidth(0)).toBe(getHeaderPillWidth(1));
  });
});

describe('getContextSheetContent', () => {
  it('does not invent usage before the first completed model step', () => {
    expect(getContextSheetContent(undefined, null)).toMatchObject({
      usedTokens: null,
      windowTokens: null,
      capacityKnown: false,
      percentage: null,
      remainingTokens: null,
      cost: null,
      tone: 'neutral',
    });
  });

  it('describes exact usage and remaining when capacity is known', () => {
    const content = getContextSheetContent(
      info({ contextTokens: 84_000, contextWindow: 200_000, percentage: 42 }),
      80_000
    );
    expect(content.usedTokens).toBe('84,000');
    expect(content.windowTokens).toBe('200,000');
    expect(content.capacityKnown).toBe(true);
    expect(content.percentage).toBe('42%');
    expect(content.remainingTokens).toBe('116,000');
    expect(content.remainingPercentage).toBe('58%');
    expect(content.cost).toBe('\u2066$0.08\u2069');
    expect(content.tone).toBe('primary');
  });

  it('preserves overflow percentage and zero remaining', () => {
    const content = getContextSheetContent(
      info({ contextTokens: 250_000, contextWindow: 200_000, percentage: 125 }),
      0
    );
    expect(content.percentage).toBe('125%');
    expect(content.remainingTokens).toBe('0');
    expect(content.remainingPercentage).toBe('0%');
    expect(content.cost).toBeNull();
    expect(content.tone).toBe('destructive');
  });

  it('reports unavailable window copy when capacity is unknown', () => {
    const content = getContextSheetContent(
      info({ contextWindow: undefined, percentage: undefined, contextTokens: 32_418 }),
      0
    );
    expect(content.usedTokens).toBe('32,418');
    expect(content.windowTokens).toBeNull();
    expect(content.windowUnavailable).toBe(true);
    expect(content.percentage).toBeNull();
    expect(content.remainingTokens).toBeNull();
    expect(content.cost).toBeNull();
    expect(content.windowUnavailableLabel).toBe('Context-window size unavailable');
    expect(content.tone).toBe('neutral');
  });

  it('returns null cost when total cost is zero', () => {
    expect(getContextSheetContent(info({ percentage: 20 }), 0).cost).toBeNull();
  });
});

describe('getMetricsAccessibilityLabel', () => {
  it('includes usage, percentage, humanized cost, and tap intent when interactive', () => {
    const label = getMetricsAccessibilityLabel({
      info: info({ contextTokens: 84_000, contextWindow: 200_000, percentage: 42 }),
      totalCostMicrodollars: 80_000,
      interactive: true,
    });
    expect(label).toContain('84,000');
    expect(label).toContain('200,000');
    expect(label).toContain('42%');
    expect(label).not.toContain('%%');
    expect(label).toContain('8 cents');
    expect(label).not.toContain('$');
    expect(label.toLowerCase()).toContain('context details');
  });

  it('omits cost when none is available', () => {
    const label = getMetricsAccessibilityLabel({
      info: info({ contextTokens: 84_000, contextWindow: 200_000, percentage: 42 }),
      totalCostMicrodollars: 0,
      interactive: true,
    });
    expect(label).not.toContain('$');
    expect(label).not.toContain('cost');
  });

  it('uses unavailable-capacity copy without percentage when window unknown', () => {
    const label = getMetricsAccessibilityLabel({
      info: info({ contextWindow: undefined, percentage: undefined, contextTokens: 32_418 }),
      totalCostMicrodollars: 0,
      interactive: true,
    });
    expect(label).toContain('32,418');
    expect(label.toLowerCase()).toContain('unavailable');
    expect(label).not.toContain('%');
    expect(label).not.toContain('$');
  });

  it('includes humanized cost in the unknown-capacity case', () => {
    const label = getMetricsAccessibilityLabel({
      info: info({ contextWindow: undefined, percentage: undefined, contextTokens: 32_418 }),
      totalCostMicrodollars: 120_000,
      interactive: true,
    });
    expect(label).toContain('12 cents');
    expect(label).not.toContain('$');
  });

  it('preserves overflow percentage (125%)', () => {
    const label = getMetricsAccessibilityLabel({
      info: info({ contextTokens: 250_000, contextWindow: 200_000, percentage: 125 }),
      totalCostMicrodollars: 0,
      interactive: true,
    });
    expect(label).toContain('125%');
    expect(label).not.toContain('100%');
  });

  it('names usage unavailable with the spoken cost once loading has stopped', () => {
    expect(
      getMetricsAccessibilityLabel({
        info: undefined,
        totalCostMicrodollars: 80_000,
        interactive: false,
        usageUnavailable: true,
      })
    ).toBe('Context usage unavailable, cost 8 cents.');
    expect(
      getMetricsAccessibilityLabel({
        info: undefined,
        totalCostMicrodollars: 120_000,
        interactive: false,
        usageUnavailable: true,
      })
    ).toBe('Context usage unavailable, cost 12 cents.');
  });

  it('keeps the bare spoken cost while the session is still loading', () => {
    expect(
      getMetricsAccessibilityLabel({
        info: undefined,
        totalCostMicrodollars: 80_000,
        interactive: false,
        usageUnavailable: false,
      })
    ).toBe('Cost so far 8 cents.');
  });

  it('names usage unavailable when there is no info or cost', () => {
    expect(
      getMetricsAccessibilityLabel({
        info: undefined,
        totalCostMicrodollars: null,
        interactive: false,
        usageUnavailable: true,
      })
    ).toBe('Context usage unavailable.');
    expect(
      getMetricsAccessibilityLabel({
        info: undefined,
        totalCostMicrodollars: null,
        interactive: false,
        usageUnavailable: false,
      })
    ).toBe('');
  });

  it('pairs the unavailable copy with the tap intent on a live pill', () => {
    expect(
      getMetricsAccessibilityLabel({
        info: undefined,
        totalCostMicrodollars: null,
        interactive: true,
        usageUnavailable: true,
      })
    ).toBe('Context usage unavailable. Tap to view context details.');
    expect(
      getMetricsAccessibilityLabel({
        info: undefined,
        totalCostMicrodollars: null,
        interactive: true,
        usageUnavailable: false,
      })
    ).toBe('Tap to view context details.');
  });

  it('does not speak a platform when info and cost are present', () => {
    const label = getMetricsAccessibilityLabel({
      info: info({ contextTokens: 84_000, contextWindow: 200_000, percentage: 42 }),
      totalCostMicrodollars: 80_000,
      interactive: true,
    });
    expect(label).not.toContain('CLI');
    expect(label.toLowerCase()).toContain('context details');
  });
});

describe('getMetricsAccessibilityLabel locale terminators', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  /**
   * The catalog carries the sentence terminator, so a locale that ends a
   * sentence with its own mark announces that mark and never a stray ASCII
   * period. The body may end a sentence and the tap intent may add another;
   * two terminators in a row is the defect this guards against.
   */
  const ADJACENT_TERMINATORS = /[\p{Sentence_Terminal}\u2026]{2}/u;

  /** The finding's Japanese announcement shape, terminator included. */
  const JA_LABEL =
    'コンテキストは100トークン使用、ウィンドウのサイズは不明、コスト 40 セント。' +
    'タップするとコンテキストの詳細を表示します。';

  it('ends each Japanese sentence with the Japanese full stop', async () => {
    await i18n.changeLanguage('ja');
    expect(
      getMetricsAccessibilityLabel({
        info: info({ contextTokens: 100, contextWindow: undefined, percentage: undefined }),
        totalCostMicrodollars: 400_000,
        interactive: true,
      })
    ).toBe(JA_LABEL);
  });

  it('keeps the Japanese terminator when the window is known or usage is unavailable', async () => {
    await i18n.changeLanguage('ja');
    expect(
      getMetricsAccessibilityLabel({
        info: info({ contextTokens: 64_000, contextWindow: 200_000, percentage: 32 }),
        totalCostMicrodollars: 0,
        interactive: false,
      })
    ).toBe('コンテキスト 200,000トークン中64,000トークン、32%使用。');
    expect(
      getMetricsAccessibilityLabel({
        info: undefined,
        totalCostMicrodollars: 80_000,
        interactive: false,
        usageUnavailable: true,
      })
    ).toBe('コンテキスト使用状況を利用できません、コスト 8 セント。');
  });

  it('ends the loading cost sentence with the Japanese full stop before the hint', async () => {
    await i18n.changeLanguage('ja');
    expect(
      getMetricsAccessibilityLabel({
        info: undefined,
        totalCostMicrodollars: 80_000,
        interactive: true,
        usageUnavailable: false,
      })
    ).toBe('これまでのコスト 8 セント。タップするとコンテキストの詳細を表示します。');
  });

  it('keeps the tap hint a separate sentence where no body mark closes the sentence', async () => {
    // "th" ends no sentence with a terminator, so the hint's own leading space
    // is the only thing that keeps the two sentences apart.
    await i18n.changeLanguage('th');
    const args = {
      info: info({ contextTokens: 100, contextWindow: undefined, percentage: undefined }),
      totalCostMicrodollars: null,
    } as const;
    const body = getMetricsAccessibilityLabel({ ...args, interactive: false });
    const hint = i18n.t('agentChat.contextUsage.tapToViewDetails');
    expect(body.at(-1)).not.toMatch(/[\p{Sentence_Terminal}\u2026]/u);
    expect(hint.startsWith(' ')).toBe(true);
    expect(getMetricsAccessibilityLabel({ ...args, interactive: true })).toBe(`${body}${hint}`);
  });

  it('speaks the Telugu loading cost as accumulated so far', async () => {
    // The English entry qualifies the figure as partial ("Cost so far"). The
    // loading placeholder is the only place this entry is spoken, so the
    // Telugu reading has to carry the same qualifier before the cost.
    await i18n.changeLanguage('te');
    expect(
      getMetricsAccessibilityLabel({
        info: undefined,
        totalCostMicrodollars: 80_000,
        interactive: false,
        usageUnavailable: false,
      })
    ).toMatch(/^ఇంతవరకు ఖర్చు .+\.$/);
  });

  it('never puts two sentence terminators side by side in any supported locale', async () => {
    expect(SUPPORTED_LANGUAGES.length).toBeGreaterThan(50);
    const usages = [
      {
        tag: 'full',
        info: info({ contextTokens: 64_000, contextWindow: 200_000, percentage: 32 }),
      },
      {
        tag: 'unknown-window',
        info: info({ contextTokens: 100, contextWindow: undefined, percentage: undefined }),
      },
      { tag: 'none', info: undefined },
      { tag: 'loading', info: undefined, usageUnavailable: false },
    ];
    for (const language of SUPPORTED_LANGUAGES) {
      await i18n.changeLanguage(language); // eslint-disable-line no-await-in-loop -- one catalog at a time mirrors the runtime switch
      for (const interactive of [true, false]) {
        for (const cost of [80_000, null]) {
          for (const usage of usages) {
            const where = `${language} info=${usage.tag} cost=${String(cost)}`;
            const label = getMetricsAccessibilityLabel({
              info: usage.info,
              totalCostMicrodollars: cost,
              interactive,
              usageUnavailable: usage.usageUnavailable ?? true,
            });
            expect(label, where).not.toMatch(ADJACENT_TERMINATORS);
          }
        }
      }
    }
  });
});

describe('pure integration fallback', () => {
  it('keeps a fixed non-interactive pill when context usage is unresolved', () => {
    const result = pill({ totalCostMicrodollars: 80_000, hasMessages: true });
    expect(result.interactive).toBe(false);
    expect(result.arcFraction).toBe(0);
    // The cost takes the cost slot, which holds the widest badge; the
    // percentage slot stays reserved and empty.
    expect(result.primary).toBeNull();
    expect(result.secondary).toBe('\u2066$0.08\u2069');
    expect(result.costSlot).toBe('label');
  });
});
