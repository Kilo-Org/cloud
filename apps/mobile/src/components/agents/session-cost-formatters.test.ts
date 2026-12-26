import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import { formatNumber } from '@/lib/format';

import { classifySessionCostShape } from './session-cost-shape';
import { formatSpokenCost } from './session-row-accessibility-label';
import {
  composeStoredSessionSpokenMeta,
  composeStoredSessionVisibleMeta,
  formatSessionCostBadge,
  formatSessionTotalCost,
  selectSessionCostInputs,
} from './session-list-helpers';

/**
 * Canonical session cost formatters (visible + spoken + selector).
 *
 * Microdollars is the count of $0.000001 units (USD × 1,000,000). Visible and
 * spoken agree on the omit band; the selector takes max(persisted, live).
 */
describe('formatSessionTotalCost (visible)', () => {
  it('returns null for null', () => {
    expect(formatSessionTotalCost(null)).toBeNull();
  });

  it('returns null for undefined', () => {
    expect(formatSessionTotalCost(undefined)).toBeNull();
  });

  it('returns null for zero, negative, and non-finite', () => {
    expect(formatSessionTotalCost(0)).toBeNull();
    expect(formatSessionTotalCost(-1)).toBeNull();
    expect(formatSessionTotalCost(Number.NaN)).toBeNull();
    expect(formatSessionTotalCost(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('omits 1..49 µ$ (would render a false $0.0000)', () => {
    expect(formatSessionTotalCost(1)).toBeNull();
    expect(formatSessionTotalCost(25)).toBeNull();
    expect(formatSessionTotalCost(49)).toBeNull();
  });

  it('formats sub-half-cent values to four decimals', () => {
    expect(formatSessionTotalCost(50)).toBe('\u2066$0.0001\u2069');
    expect(formatSessionTotalCost(3081)).toBe('\u2066$0.0031\u2069');
    expect(formatSessionTotalCost(4999)).toBe('\u2066$0.0050\u2069');
  });

  it('switches to two decimals at the half-cent threshold (inclusive)', () => {
    expect(formatSessionTotalCost(5000)).toBe('\u2066$0.01\u2069');
    expect(formatSessionTotalCost(9999)).toBe('\u2066$0.01\u2069');
    expect(formatSessionTotalCost(10_000)).toBe('\u2066$0.01\u2069');
    expect(formatSessionTotalCost(13_113)).toBe('\u2066$0.01\u2069');
  });

  it('formats multi-dollar values to two decimals', () => {
    expect(formatSessionTotalCost(1_234_567)).toBe('\u2066$1.23\u2069');
  });

  // `ar` formats USD as a suffix with a no-break space (`0.15 $`), which an RTL
  // paragraph reads as a sign detached from its amount. The canonical string
  // leads with the sign, has no separator before the first digit, and pins the
  // whole run left-to-right so the neutral `$` cannot be reordered behind it.
  it('leads with the sign and no separator in a right-to-left language', async () => {
    await i18n.changeLanguage('ar');
    try {
      const rendered = formatSessionTotalCost(150_000);
      expect(rendered).not.toBeNull();
      expect(rendered?.startsWith('\u2066$')).toBe(true);
      expect(rendered).not.toContain('\u00A0');
      expect(rendered).not.toContain(' ');
      expect(rendered?.endsWith('\u2069')).toBe(true);
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

describe('formatSessionCostBadge (header pill)', () => {
  it('keeps the sign in front of the amount in every language', async () => {
    // Several locales format USD as a suffix with a separator (`0.0005 $`),
    // which the pill's dense slot cannot show beside the percentage; the sign
    // leads the number so the run reads as the one value it is, pinned
    // left-to-right so an RTL paragraph cannot move the neutral `$` behind the
    // digits. The digits stay the locale's own: a locale that resolves to a
    // non-Latin numbering system still gets its own numerals after the sign, so
    // the assertion derives them from the formatter instead of assuming one.
    await i18n.changeLanguage('ar');
    try {
      const micro = formatNumber(0.0005, 'ar', {
        minimumFractionDigits: 4,
        maximumFractionDigits: 4,
      });
      const cents = formatNumber(0.01, 'ar', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      expect(formatSessionCostBadge(500)).toBe(`\u2066$${micro}\u2069`);
      expect(formatSessionCostBadge(13_113)).toBe(`\u2066$${cents}\u2069`);
      // No separator between the sign and the first digit.
      expect(formatSessionCostBadge(500)).toMatch(/^\u2066\$\S/u);
    } finally {
      await i18n.changeLanguage('en');
    }
    expect(formatSessionCostBadge(500)).toBe('\u2066$0.0005\u2069');
  });

  it('keeps the canonical omit band and decimal thresholds', () => {
    expect(formatSessionCostBadge(null)).toBeNull();
    expect(formatSessionCostBadge(0)).toBeNull();
    expect(formatSessionCostBadge(49)).toBeNull();
    expect(formatSessionCostBadge(50)).toBe('\u2066$0.0001\u2069');
    expect(formatSessionCostBadge(5000)).toBe('\u2066$0.01\u2069');
  });
});

describe('formatSpokenCost (a11y)', () => {
  it('returns null for null', () => {
    expect(formatSpokenCost(null)).toBeNull();
  });

  it('returns null for undefined', () => {
    expect(formatSpokenCost(undefined)).toBeNull();
  });

  it('returns null for zero', () => {
    expect(formatSpokenCost(0)).toBeNull();
  });

  it('returns null for negative values', () => {
    expect(formatSpokenCost(-1)).toBeNull();
  });

  it('returns null for non-finite numbers', () => {
    expect(formatSpokenCost(Number.NaN)).toBeNull();
    expect(formatSpokenCost(Number.POSITIVE_INFINITY)).toBeNull();
    expect(formatSpokenCost(Number.NEGATIVE_INFINITY)).toBeNull();
  });

  it('returns null in the visible omit band (1..49 µ$)', () => {
    expect(formatSpokenCost(1)).toBeNull();
    expect(formatSpokenCost(25)).toBeNull();
    expect(formatSpokenCost(49)).toBeNull();
  });

  it('speaks sub-half-cent values as fractional cents', () => {
    expect(formatSpokenCost(50)).toBe('0.01 cents');
    expect(formatSpokenCost(3081)).toBe('0.31 cents');
    expect(formatSpokenCost(4000)).toBe('0.4 cents');
    expect(formatSpokenCost(4999)).toBe('0.5 cents');
  });

  it('rounds at the half-cent boundary (5000 micro → "1 cent")', () => {
    expect(formatSpokenCost(5000)).toBe('1 cent');
    expect(formatSpokenCost(13_113)).toBe('1 cent');
  });

  it('speaks a single sub-dollar cent in singular form', () => {
    expect(formatSpokenCost(10_000)).toBe('1 cent');
  });

  it('speaks sub-dollar values in plural form', () => {
    expect(formatSpokenCost(100_000)).toBe('10 cents');
    expect(formatSpokenCost(500_000)).toBe('50 cents');
    expect(formatSpokenCost(990_000)).toBe('99 cents');
  });

  it('speaks a whole-dollar amount in singular form with no cents phrase', () => {
    expect(formatSpokenCost(1_000_000)).toBe('1 dollar');
  });

  it('speaks a whole-dollar amount in plural form with no cents phrase', () => {
    expect(formatSpokenCost(5_000_000)).toBe('5 dollars');
  });

  it('speaks a dollar-and-cents amount with both phrases', () => {
    expect(formatSpokenCost(3_420_000)).toBe('3 dollars 42 cents');
  });

  it('speaks a singular-dollar + plural-cents amount', () => {
    expect(formatSpokenCost(1_100_000)).toBe('1 dollar 10 cents');
  });

  it('speaks a plural-dollar + singular-cent amount', () => {
    expect(formatSpokenCost(2_010_000)).toBe('2 dollars 1 cent');
  });

  // Estonian names the unit differently at one and at two or more, so the
  // spoken phrase has to follow the same category boundary as the visible one.
  it('speaks the Estonian dollar in the singular at one', async () => {
    await i18n.changeLanguage('et');
    try {
      expect(formatSpokenCost(1_000_000)).toBe('1 dollar');
      expect(formatSpokenCost(5_000_000)).toBe('5 dollarit');
      expect(formatSpokenCost(1_100_000)).toBe('1 dollar 10 senti');
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

describe('classifySessionCostShape (shared visible/spoken boundary)', () => {
  it('omits null, undefined, non-positive, non-finite, and the 1..49 µ$ band', () => {
    for (const value of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1, 49]) {
      expect(classifySessionCostShape(value)).toEqual({ kind: 'omit' });
    }
  });

  it('classifies fractional cents from 50 to 4999 µ$ and whole cents from 5000 µ$', () => {
    expect(classifySessionCostShape(50)).toEqual({
      kind: 'fractional-cents',
      usd: 0.00005,
      microdollars: 50,
    });
    expect(classifySessionCostShape(4999)).toEqual({
      kind: 'fractional-cents',
      usd: 0.004999,
      microdollars: 4999,
    });
    expect(classifySessionCostShape(5000)).toEqual({
      kind: 'whole-cents',
      usd: 0.005,
      microdollars: 5000,
    });
  });

  it('keeps visible and spoken formatters on the same side of each boundary', () => {
    for (const microdollars of [0, 49, 50, 4000, 4999, 5000, 10_000]) {
      const shape = classifySessionCostShape(microdollars);
      expect(formatSessionTotalCost(microdollars) === null).toBe(shape.kind === 'omit');
      expect(formatSpokenCost(microdollars) === null).toBe(shape.kind === 'omit');
    }
  });
});

describe('selectSessionCostInputs', () => {
  it('returns null total when both inputs are absent', () => {
    expect(selectSessionCostInputs(null, 0)).toEqual({
      totalMicrodollars: null,
      breakdownCostUsd: 0,
    });
    expect(selectSessionCostInputs(undefined, 0)).toEqual({
      totalMicrodollars: null,
      breakdownCostUsd: 0,
    });
  });

  it('uses persisted when live is zero', () => {
    expect(selectSessionCostInputs(120_000, 0)).toEqual({
      totalMicrodollars: 120_000,
      breakdownCostUsd: 0,
    });
  });

  it('uses live µ$ when persisted is null', () => {
    expect(selectSessionCostInputs(null, 0.12)).toEqual({
      totalMicrodollars: 120_000,
      breakdownCostUsd: 0.12,
    });
  });

  it('picks the larger of persisted and live', () => {
    expect(selectSessionCostInputs(500_000, 0.1)).toEqual({
      totalMicrodollars: 500_000,
      breakdownCostUsd: 0.1,
    });
    expect(selectSessionCostInputs(100_000, 0.5)).toEqual({
      totalMicrodollars: 500_000,
      breakdownCostUsd: 0.5,
    });
  });

  it('returns the shared value when equal', () => {
    expect(selectSessionCostInputs(120_000, 0.12)).toEqual({
      totalMicrodollars: 120_000,
      breakdownCostUsd: 0.12,
    });
  });

  it('treats non-finite and negative inputs as zero', () => {
    expect(selectSessionCostInputs(Number.NaN, Number.NaN)).toEqual({
      totalMicrodollars: null,
      breakdownCostUsd: 0,
    });
    expect(selectSessionCostInputs(-100, -0.5)).toEqual({
      totalMicrodollars: null,
      breakdownCostUsd: 0,
    });
    expect(selectSessionCostInputs(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toEqual({
      totalMicrodollars: null,
      breakdownCostUsd: 0,
    });
  });

  it('never leaks the combined total into breakdownCostUsd (composition gate)', () => {
    // persisted $0.50 wins over live $0.001, but breakdown stays the live sum
    const result = selectSessionCostInputs(500_000, 0.001);
    expect(result.totalMicrodollars).toBe(500_000);
    expect(result.breakdownCostUsd).toBe(0.001);
  });
});

/**
 * End-to-end spoken meta composition — the exact wiring the row uses.
 * These tests would fail if the row composed spoken meta with the visible
 * formatter (`formatSessionTotalCost` → "$0.12") instead of the humanized
 * spoken formatter (`formatSpokenCost` → "12 cents").
 */
describe('composeStoredSessionSpokenMeta (spoken wiring)', () => {
  it('keeps cost-only metadata free of dangling timestamp separators', () => {
    expect(composeStoredSessionVisibleMeta('$0.12', '')).toBe('$0.12');
    expect(composeStoredSessionSpokenMeta('12 cents', '')).toBe('cost 12 cents');
    expect(composeStoredSessionVisibleMeta(null, '')).toBe('');
    expect(composeStoredSessionSpokenMeta(null, '')).toBe('');
  });

  it('localizes stored session cost metadata in Hindi', async () => {
    const previousLanguage = i18n.language;
    try {
      await i18n.changeLanguage('hi');
      expect(composeStoredSessionSpokenMeta(formatSpokenCost(10_000), '2 घंटे पहले')).toBe(
        'लागत 1 सेंट, 2 घंटे पहले'
      );
      expect(composeStoredSessionSpokenMeta(null, '2 घंटे पहले')).toBe('2 घंटे पहले');
    } finally {
      await i18n.changeLanguage(previousLanguage);
    }
  });

  it('composes a humanized cost phrase with the spoken time', () => {
    const result = composeStoredSessionSpokenMeta(formatSpokenCost(120_000), '5 minutes ago');
    expect(result).toBe('cost 12 cents, 5 minutes ago');
  });

  it('composes a fractional-cent cost with the spoken time', () => {
    const result = composeStoredSessionSpokenMeta(formatSpokenCost(4000), '2 hours ago');
    expect(result).toBe('cost 0.4 cents, 2 hours ago');
  });

  it('omits the cost phrase when cost is null (time-only)', () => {
    const result = composeStoredSessionSpokenMeta(formatSpokenCost(null), '3 days ago');
    expect(result).toBe('3 days ago');
  });

  it('produces a humanized form with no "$" character', () => {
    const result = composeStoredSessionSpokenMeta(formatSpokenCost(3_420_000), '1 hour ago');
    expect(result).toBe('cost 3 dollars 42 cents, 1 hour ago');
    expect(result).not.toContain('$');
  });
});
