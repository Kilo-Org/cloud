import { Suspense } from 'react';
import type { Metadata } from 'next';
import { PrefetchedIntegrations } from '@/components/integrations/PrefetchedIntegrations';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { IntegrationsPageClient } from './IntegrationsPageClient';

export const metadata: Metadata = {
  title: 'Integrations | Kilo Code',
};

export default async function UserIntegrationsPage() {
  const { auth } = await getServerComponentUserOrRedirect('/users/sign_in');
  return (
    <Suspense>
      <PrefetchedIntegrations resolvedAuth={auth}>
        <IntegrationsPageClient />
      </PrefetchedIntegrations>
    </Suspense>
  );
}
