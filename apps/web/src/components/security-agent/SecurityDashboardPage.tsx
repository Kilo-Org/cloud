'use client';

import { redirect } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { useSecurityAgentSetupState } from './SecurityAgentContext';
import { SecurityDashboard } from './SecurityDashboard';

export function SecurityDashboardPage() {
  const { configPath, isLoadingDashboardEntry, shouldRedirectDashboardToConfig } =
    useSecurityAgentSetupState();

  if (shouldRedirectDashboardToConfig) {
    redirect(configPath);
  }

  if (isLoadingDashboardEntry) {
    return (
      <div className="text-muted-foreground flex items-center justify-center gap-2 py-16 text-sm">
        <Loader2 className="size-6 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        Loading Security Agent...
      </div>
    );
  }

  return <SecurityDashboard />;
}
