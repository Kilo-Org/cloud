import { describe, expect, it } from 'vitest';
import {
  isUtsHomeWidgetRefreshLimited,
  UTS_HOME_WIDGET_REPLACEMENT_MARGIN_MS,
} from './home-widget';

describe('home-widget replacement margin', () => {
  it('shares a seven-day replacement margin', () => {
    expect(UTS_HOME_WIDGET_REPLACEMENT_MARGIN_MS).toBe(7 * 86_400_000);
  });

  it.each([
    ['strictly inside the margin', UTS_HOME_WIDGET_REPLACEMENT_MARGIN_MS - 1, true],
    ['at the margin boundary', UTS_HOME_WIDGET_REPLACEMENT_MARGIN_MS, false],
    ['outside the margin', UTS_HOME_WIDGET_REPLACEMENT_MARGIN_MS + 1, false],
    ['already expired', -1, true],
  ])('marks a refresh expiry %s as limited=%s', (_label, remainingMs, expected) => {
    const now = 1_700_000_000_000;
    expect(isUtsHomeWidgetRefreshLimited(now + remainingMs, now)).toBe(expected);
  });

  it.each([
    ['a NaN refresh expiry', Number.NaN, 1_700_000_000_000],
    ['a NaN clock', 1_700_000_000_000, Number.NaN],
    ['an infinite refresh expiry', Number.POSITIVE_INFINITY, 1_700_000_000_000],
    ['a negative infinite refresh expiry', Number.NEGATIVE_INFINITY, 1_700_000_000_000],
    ['an infinite clock', 1_700_000_000_000, Number.POSITIVE_INFINITY],
  ])('treats %s as replacement-limited', (_label, refreshExpiresAt, now) => {
    expect(isUtsHomeWidgetRefreshLimited(refreshExpiresAt, now)).toBe(true);
  });
});
