'use client';

import Link from 'next/link';
import { ArrowUpRight } from 'lucide-react';
import { IntegrationsHub } from '@/components/integrations/IntegrationsHub';
import { SetPageTitle } from '@/components/SetPageTitle';
import { PageContainer } from '@/components/layouts/PageContainer';

export function IntegrationsPageClient() {
  return (
    <PageContainer>
      <SetPageTitle title="Integrations" />
      <header className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="type-title text-foreground">Integrations</h1>
          <p className="type-body text-muted-foreground">
            Connect your development tools and workflows with Kilo Code
          </p>
        </div>
        <Link
          href="/cloud/triggers"
          className="type-body text-link hover:text-link-hover focus-visible:ring-ring/50 inline-flex min-h-11 shrink-0 items-center gap-1.5 self-start rounded-md underline underline-offset-4 focus-visible:ring-[3px] focus-visible:outline-none sm:min-h-0"
        >
          Webhooks / Triggers
          <ArrowUpRight className="size-4" aria-hidden="true" />
        </Link>
      </header>
      <IntegrationsHub />
    </PageContainer>
  );
}
