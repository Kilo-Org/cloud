import type { UsageView } from './types';

export type UsageViewTab = { value: UsageView; label: string };

/**
 * Tabs available on the usage page. Enterprise organizations get the overview,
 * feature-adoption, and AI-usage reports; everyone else gets a single usage tab
 * (`overview`). Compute charges are trimmed from the sales demo, and spend
 * alerts are only offered to callers whose panel would render.
 */
export function usageViewTabs({
  hasEnterpriseUsageViews,
  isSalesDemo,
  canManageSpendAlerts,
  isSupport = false,
}: {
  hasEnterpriseUsageViews: boolean;
  isSalesDemo: boolean;
  canManageSpendAlerts: boolean;
  isSupport?: boolean;
}): UsageViewTab[] {
  if (isSupport) {
    return hasEnterpriseUsageViews
      ? [{ value: 'ai-usage', label: 'AI usage' }]
      : [{ value: 'overview', label: 'Usage' }];
  }
  const usageTabs: UsageViewTab[] = !hasEnterpriseUsageViews
    ? [{ value: 'overview', label: 'Usage' }]
    : isSalesDemo
      ? [{ value: 'ai-usage', label: 'AI usage' }]
      : [
          { value: 'overview', label: 'Overview' },
          { value: 'feature-adoption', label: 'Feature adoption' },
          { value: 'ai-usage', label: 'AI usage' },
        ];
  const computeTabs: UsageViewTab[] = isSalesDemo
    ? []
    : [{ value: 'compute', label: 'Compute charges' }];
  const spendAlertTabs: UsageViewTab[] = canManageSpendAlerts
    ? [{ value: 'spend-alerts', label: 'Spend alerts' }]
    : [];
  return [...usageTabs, ...computeTabs, ...spendAlertTabs];
}

/**
 * The tab to show for a requested view. Views the caller has no tab for, such
 * as `?view=ai-usage` links opened on a non-enterprise organization, fall back
 * to the first tab.
 */
export function resolveUsageView(view: UsageView, tabs: readonly UsageViewTab[]): UsageView {
  return tabs.some(tab => tab.value === view) ? view : (tabs[0]?.value ?? 'overview');
}
