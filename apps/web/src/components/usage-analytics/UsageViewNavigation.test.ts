import { describe, expect, test } from '@jest/globals';

import { resolveUsageView, usageViewTabs } from './UsageViewNavigation';

const values = (overrides: Partial<Parameters<typeof usageViewTabs>[0]>) =>
  usageViewTabs({
    hasEnterpriseUsageViews: false,
    isSalesDemo: false,
    canManageSpendAlerts: true,
    ...overrides,
  }).map(tab => tab.value);

describe('usageViewTabs', () => {
  test.each([true, false])(
    'restricts support to detailed usage even for a deep link (enterprise: %s)',
    hasEnterpriseUsageViews => {
      const tabs = usageViewTabs({
        hasEnterpriseUsageViews,
        isSupport: true,
        isSalesDemo: false,
        canManageSpendAlerts: true,
      });
      const detail = hasEnterpriseUsageViews ? 'ai-usage' : 'overview';
      expect(tabs.map(tab => tab.value)).toEqual([detail]);
      expect(resolveUsageView('spend-alerts', tabs)).toBe(detail);
      expect(resolveUsageView('compute', tabs)).toBe(detail);
    }
  );

  test('gives auto model, compute charges, and spend alerts their own tabs', () => {
    expect(values({})).toEqual(['overview', 'auto-model', 'compute', 'spend-alerts']);
    expect(values({ hasEnterpriseUsageViews: true })).toEqual([
      'overview',
      'feature-adoption',
      'ai-usage',
      'auto-model',
      'compute',
      'spend-alerts',
    ]);
  });

  test('offers spend alerts only to callers who can manage them', () => {
    expect(values({ canManageSpendAlerts: false })).toEqual(['overview', 'auto-model', 'compute']);
  });

  test('trims compute charges and the enterprise reports from the sales demo', () => {
    expect(values({ hasEnterpriseUsageViews: true, isSalesDemo: true })).toEqual([
      'ai-usage',
      'spend-alerts',
    ]);
  });
});

describe('resolveUsageView', () => {
  test('keeps a view that has a tab', () => {
    const tabs = usageViewTabs({
      hasEnterpriseUsageViews: false,
      isSalesDemo: false,
      canManageSpendAlerts: true,
    });
    expect(resolveUsageView('compute', tabs)).toBe('compute');
    expect(resolveUsageView('spend-alerts', tabs)).toBe('spend-alerts');
  });

  test('falls back to the first tab for views the caller has no tab for', () => {
    const tabs = usageViewTabs({
      hasEnterpriseUsageViews: false,
      isSalesDemo: false,
      canManageSpendAlerts: false,
    });
    expect(resolveUsageView('ai-usage', tabs)).toBe('overview');
    expect(resolveUsageView('feature-adoption', tabs)).toBe('overview');
    expect(resolveUsageView('spend-alerts', tabs)).toBe('overview');
  });
});
