'use client';

import type { ReactNode } from 'react';
import type { UsageView } from './types';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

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
    ? [
        { value: 'overview', label: 'Usage' },
        ...(isSalesDemo ? [] : [{ value: 'auto-model' as const, label: 'Auto Model' }]),
      ]
    : isSalesDemo
      ? [{ value: 'ai-usage', label: 'AI usage' }]
      : [
          { value: 'overview', label: 'Overview' },
          { value: 'feature-adoption', label: 'Feature adoption' },
          { value: 'ai-usage', label: 'AI usage' },
          { value: 'auto-model', label: 'Auto Model' },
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

/** Tab list above the active tab's content. */
export function UsageViewNavigation({
  value,
  tabs,
  onValueChange,
  header,
  children,
}: {
  value: UsageView;
  tabs: readonly UsageViewTab[];
  onValueChange: (value: UsageView) => void;
  header?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Tabs
      value={value}
      onValueChange={next => {
        const tab = tabs.find(t => t.value === next);
        if (tab) onValueChange(tab.value);
      }}
      className="flex flex-col gap-6"
    >
      <div className="space-y-4">
        {header}
        <TabsList
          aria-label="Usage reports"
          className="h-auto w-full max-w-full justify-start overflow-x-auto sm:w-fit"
        >
          {tabs.map(tab => (
            <TabsTrigger key={tab.value} value={tab.value}>
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
      {/* One panel per tab so every trigger's `aria-controls` resolves; Radix
          only mounts the active panel's children. */}
      {tabs.map(tab => (
        <TabsContent
          key={tab.value}
          value={tab.value}
          className="mt-0 flex-col gap-6 data-[state=active]:flex"
        >
          {children}
        </TabsContent>
      ))}
    </Tabs>
  );
}
