import { Suspense } from 'react';
import { IntegrationsPageClient } from './IntegrationsPageClient';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { PrefetchedIntegrations } from '@/components/integrations/PrefetchedIntegrations';
import { SetPageTitle } from '@/components/SetPageTitle';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';

export default async function IntegrationsPage({ params }: { params: Promise<{ id: string }> }) {
  const { auth } = await getServerComponentUserOrRedirect('/users/sign_in');

  return (
    <OrganizationByPageLayout
      params={params}
      render={({ organization }) => (
        <>
          <SetPageTitle title="Integrations" />
          <p className="text-muted-foreground">
            Connect and manage platform integrations for {organization.name}
          </p>

          <Suspense>
            <PrefetchedIntegrations organizationId={organization.id} resolvedAuth={auth}>
              <IntegrationsPageClient organizationId={organization.id} />
            </PrefetchedIntegrations>
          </Suspense>
        </>
      )}
    />
  );
}
