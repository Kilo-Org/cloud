import { describe, expect, it } from 'vitest';

import {
  CODE_REVIEW_ANALYTICS_PERIOD_DAYS,
  CODE_REVIEW_ANALYTICS_PLATFORMS,
  DEFAULT_CODE_REVIEW_ANALYTICS_PERIOD_DAYS,
  isCodeReviewAnalyticsPeriodDays,
  isCodeReviewAnalyticsPlatform,
  parseCodeReviewAnalyticsPeriodDays,
} from './analytics';

describe('code review analytics domain', () => {
  it('exposes the supported period windows and default', () => {
    expect(CODE_REVIEW_ANALYTICS_PERIOD_DAYS).toEqual([7, 30, 90]);
    expect(DEFAULT_CODE_REVIEW_ANALYTICS_PERIOD_DAYS).toBe(30);
    expect(CODE_REVIEW_ANALYTICS_PERIOD_DAYS).toContain(DEFAULT_CODE_REVIEW_ANALYTICS_PERIOD_DAYS);
  });

  it('guards period windows', () => {
    for (const period of CODE_REVIEW_ANALYTICS_PERIOD_DAYS) {
      expect(isCodeReviewAnalyticsPeriodDays(period)).toBe(true);
    }
    expect(isCodeReviewAnalyticsPeriodDays(14)).toBe(false);
    expect(isCodeReviewAnalyticsPeriodDays('30')).toBe(false);
    expect(isCodeReviewAnalyticsPeriodDays(undefined)).toBe(false);
  });

  it('parses period windows from numbers and numeric strings', () => {
    expect(parseCodeReviewAnalyticsPeriodDays(7)).toBe(7);
    expect(parseCodeReviewAnalyticsPeriodDays('30')).toBe(30);
    expect(parseCodeReviewAnalyticsPeriodDays('90')).toBe(90);
    expect(parseCodeReviewAnalyticsPeriodDays('90')).toBe(CODE_REVIEW_ANALYTICS_PERIOD_DAYS[2]);
    expect(parseCodeReviewAnalyticsPeriodDays('14')).toBeUndefined();
    expect(parseCodeReviewAnalyticsPeriodDays('')).toBeUndefined();
    expect(parseCodeReviewAnalyticsPeriodDays(null)).toBeUndefined();
  });

  it('exposes and guards the supported analytics platforms', () => {
    expect(CODE_REVIEW_ANALYTICS_PLATFORMS).toEqual(['github', 'gitlab']);
    for (const platform of CODE_REVIEW_ANALYTICS_PLATFORMS) {
      expect(isCodeReviewAnalyticsPlatform(platform)).toBe(true);
    }
    expect(isCodeReviewAnalyticsPlatform('bitbucket')).toBe(false);
    expect(isCodeReviewAnalyticsPlatform('GITHUB')).toBe(false);
  });
});
