'use client';

import Link from 'next/link';
import { IntegrationsHub } from '@/components/integrations/IntegrationsHub';
import { SetPageTitle } from '@/components/SetPageTitle';
import { PageContainer } from '@/components/layouts/PageContainer';

export function IntegrationsPageClient() {
  return (
    <PageContainer>
      <SetPageTitle title="Integrations" />
      <header className="flex flex-col gap-2">
        <h1 className="type-title text-foreground">Integrations</h1>
        <p className="type-body text-muted-foreground max-w-prose">
          Connect your development tools and workflows with Kilo Code. For event-driven automations,
          use{' '}
          <Link
            href="/cloud/triggers"
            className="text-link hover:text-link-hover focus-visible:ring-ring relative rounded-sm underline underline-offset-4 outline-none before:absolute before:-inset-x-1 before:-inset-y-2 before:content-[''] focus-visible:ring-2 pointer-coarse:before:-inset-y-3.5 motion-safe:transition-colors motion-safe:duration-150"
          >
            Webhooks / Triggers
          </Link>
          .
        </p>
      </header>
      <IntegrationsHub />
    </PageContainer>
  );
}
