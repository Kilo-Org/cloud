'use client';

import {
  SSOSignupCard,
  type SSOSignupOrganization,
} from '@/components/organizations/SSOSignupCard';
import {
  OrganizationDataCollectionCard,
  type DataCollection,
} from '@/components/organizations/OrganizationDataCollectionCard';
import { OrganizationContextProvider } from '@/components/organizations/OrganizationContext';
import type {
  OrganizationRole,
  OrganizationSsoConfigView,
} from '@kilocode/web-shared/lib/organizations/organization-types';

type SsoCardProps = {
  organization: SSOSignupOrganization;
  role: OrganizationRole;
  initialSsoConfig?: OrganizationSsoConfigView | false;
};

type DataCollectionCardProps = {
  organizationId: string;
  role: OrganizationRole;
  initialDataCollection?: DataCollection;
  initialReadOnly?: boolean;
};

export function AppShellSsoCard({ organization, role, initialSsoConfig }: SsoCardProps) {
  return (
    <OrganizationContextProvider value={{ userRole: role, isKiloAdmin: false }}>
      <SSOSignupCard
        organization={organization}
        role={role}
        shell
        initialSsoConfig={initialSsoConfig}
      />
    </OrganizationContextProvider>
  );
}

export function AppShellDataCollectionCard({
  organizationId,
  role,
  initialDataCollection,
  initialReadOnly,
}: DataCollectionCardProps) {
  return (
    <OrganizationContextProvider value={{ userRole: role, isKiloAdmin: false }}>
      <OrganizationDataCollectionCard
        organizationId={organizationId}
        initialDataCollection={initialDataCollection}
        initialReadOnly={initialReadOnly}
      />
    </OrganizationContextProvider>
  );
}
