'use client';

import type { ReactNode } from 'react';
import type { UsageView } from './types';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { UsageViewTab } from './usage-view';

export { resolveUsageView, usageViewTabs, type UsageViewTab } from './usage-view';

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
