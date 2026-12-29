import { Suspense } from 'react';
import type { Metadata } from 'next';
import { PageContainer } from '@/components/layouts/PageContainer';
import { Skeleton } from '@/components/ui/skeleton';
import { PrefetchedIntegrations } from '@/components/integrations/PrefetchedIntegrations';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { getPlatformDefinitionCountForOwner } from '@/lib/integrations/platform-definitions';
import { IntegrationsPageClient } from './IntegrationsPageClient';

export const metadata: Metadata = {
  title: 'Integrations | Kilo Code',
};

const SKELETON_CARD_COUNT = getPlatformDefinitionCountForOwner();

function IntegrationsPageLoading() {
  return (
    <PageContainer>
      <header className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="type-title text-foreground">Integrations</h1>
          <p className="type-body text-muted-foreground">
            Connect your development tools and workflows with Kilo Code
          </p>
        </div>
      </header>
      <div
        className="grid gap-6 md:grid-cols-2 lg:grid-cols-3"
        role="status"
        aria-busy="true"
        aria-live="polite"
      >
        <span className="sr-only">Loading integrations…</span>
        {Array.from({ length: SKELETON_CARD_COUNT }, (_, index) => (
          <div
            key={index}
            className="bg-card border-border flex flex-col justify-between rounded-xl border p-6"
            aria-hidden="true"
          >
            <div className="flex items-start gap-3">
              <Skeleton className="size-10 shrink-0 rounded-lg" />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Skeleton className="h-5 w-24" />
                  <Skeleton className="h-5 w-20 rounded-full" />
                </div>
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-4/5" />
              </div>
            </div>
            <Skeleton className="mt-6 h-control-default w-full rounded-md" />
          </div>
        ))}
      </div>
    </PageContainer>
  );
}

export default async function UserIntegrationsPage() {
  const { auth } = await getServerComponentUserOrRedirect('/users/sign_in');
  return (
    <Suspense fallback={<IntegrationsPageLoading />}>
      <PrefetchedIntegrations resolvedAuth={auth}>
        <IntegrationsPageClient />
      </PrefetchedIntegrations>
    </Suspense>
  );
}
