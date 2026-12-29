import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearCodeReviewerAnalyticsFilters,
  type CodeReviewerAnalyticsPeriod,
  type CodeReviewerAnalyticsPlatform,
  type CodeReviewerAnalyticsSelection,
  getCodeReviewerAnalyticsSelection,
  setCodeReviewerAnalyticsPeriod,
  setCodeReviewerAnalyticsPlatform,
  setCodeReviewerAnalyticsRepository,
  subscribeCodeReviewerAnalyticsFilters,
} from './use-code-reviewer-analytics-filters';

// The store is module-level and shared by every test in this file, so each case
// uses its own organization id and the clear below starts the next one clean.
afterEach(() => {
  clearCodeReviewerAnalyticsFilters();
});

describe('code reviewer analytics filters', () => {
  it('defaults an organization with no entry to GitHub over 30 days', () => {
    const selection = getCodeReviewerAnalyticsSelection('org-analytics-default');

    expect(selection).toEqual({ platform: 'github', period: 30, repository: undefined });
    expect(getCodeReviewerAnalyticsSelection('org-analytics-default')).toBe(selection);
  });

  it('reads back a chosen period and platform, each keeping the other', () => {
    const scope = 'org-analytics-set';
    const period: CodeReviewerAnalyticsPeriod = 90;
    const platform: CodeReviewerAnalyticsPlatform = 'gitlab';

    setCodeReviewerAnalyticsPeriod(scope, period);
    expect(getCodeReviewerAnalyticsSelection(scope)).toEqual({
      platform: 'github',
      period: 90,
      repository: undefined,
    });

    setCodeReviewerAnalyticsPlatform(scope, platform);
    const selection: CodeReviewerAnalyticsSelection = getCodeReviewerAnalyticsSelection(scope);
    expect(selection).toEqual({ platform: 'gitlab', period: 90, repository: undefined });
  });

  it('keeps the selected repository across period changes and clears it on platform changes', () => {
    const scope = 'org-analytics-repository';

    setCodeReviewerAnalyticsPlatform(scope, 'gitlab');
    setCodeReviewerAnalyticsRepository(scope, 'acme/web');
    expect(getCodeReviewerAnalyticsSelection(scope)).toEqual({
      platform: 'gitlab',
      period: 30,
      repository: 'acme/web',
    });

    setCodeReviewerAnalyticsPeriod(scope, 90);
    expect(getCodeReviewerAnalyticsSelection(scope)).toEqual({
      platform: 'gitlab',
      period: 90,
      repository: 'acme/web',
    });

    setCodeReviewerAnalyticsPlatform(scope, 'github');
    expect(getCodeReviewerAnalyticsSelection(scope)).toEqual({
      platform: 'github',
      period: 90,
      repository: undefined,
    });
  });

  it('clears the repository back to all repositories without changing platform or period', () => {
    const scope = 'org-analytics-clear-repository';
    setCodeReviewerAnalyticsPeriod(scope, 7);
    setCodeReviewerAnalyticsRepository(scope, 'acme/api');

    setCodeReviewerAnalyticsRepository(scope, undefined);

    expect(getCodeReviewerAnalyticsSelection(scope)).toEqual({
      platform: 'github',
      period: 7,
      repository: undefined,
    });
  });

  it('keeps two organizations on their own selection', () => {
    setCodeReviewerAnalyticsPeriod('org-analytics-first', 7);
    setCodeReviewerAnalyticsPlatform('org-analytics-second', 'gitlab');

    expect(getCodeReviewerAnalyticsSelection('org-analytics-first')).toEqual({
      platform: 'github',
      period: 7,
      repository: undefined,
    });
    expect(getCodeReviewerAnalyticsSelection('org-analytics-second')).toEqual({
      platform: 'gitlab',
      period: 30,
      repository: undefined,
    });
  });

  it('does not notify a subscriber for a set of the current value', () => {
    const scope = 'org-analytics-noop';
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribeCodeReviewerAnalyticsFilters(scope, listener);

    // Both defaults are re-set: the selection does not change, so a mounted
    // screen behind this scope must not re-render.
    setCodeReviewerAnalyticsPlatform(scope, 'github');
    setCodeReviewerAnalyticsPeriod(scope, 30);
    setCodeReviewerAnalyticsRepository(scope, undefined);
    expect(listener).not.toHaveBeenCalled();

    setCodeReviewerAnalyticsPeriod(scope, 7);
    expect(listener).toHaveBeenCalledTimes(1);

    setCodeReviewerAnalyticsRepository(scope, 'acme/web');
    expect(listener).toHaveBeenCalledTimes(2);

    setCodeReviewerAnalyticsRepository(scope, 'acme/web');
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it('does not notify a subscription that was removed', () => {
    const scope = 'org-analytics-unsubscribed';
    const listener = vi.fn<() => void>();

    subscribeCodeReviewerAnalyticsFilters(scope, listener)();
    setCodeReviewerAnalyticsPeriod(scope, 90);

    expect(listener).not.toHaveBeenCalled();
  });

  it('returns every organization to the default and notifies the mounted one', () => {
    const mounted = 'org-analytics-clear-mounted';
    const other = 'org-analytics-clear-other';
    setCodeReviewerAnalyticsPlatform(mounted, 'gitlab');
    setCodeReviewerAnalyticsRepository(mounted, 'acme/web');
    setCodeReviewerAnalyticsPeriod(other, 7);
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribeCodeReviewerAnalyticsFilters(mounted, listener);

    clearCodeReviewerAnalyticsFilters();

    expect(getCodeReviewerAnalyticsSelection(mounted)).toEqual({
      platform: 'github',
      period: 30,
      repository: undefined,
    });
    expect(getCodeReviewerAnalyticsSelection(other)).toEqual({
      platform: 'github',
      period: 30,
      repository: undefined,
    });
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it('keeps a later selection after the clear', () => {
    const scope = 'org-analytics-after-clear';
    setCodeReviewerAnalyticsPlatform(scope, 'gitlab');

    clearCodeReviewerAnalyticsFilters();
    setCodeReviewerAnalyticsPeriod(scope, 90);

    expect(getCodeReviewerAnalyticsSelection(scope)).toEqual({
      platform: 'github',
      period: 90,
      repository: undefined,
    });
  });
});
