'use client';

import { useState, useEffect } from 'react';
import { useTRPC } from '@/lib/trpc/utils';
import { isSalesDemoOrganizationSettings } from '@/lib/organizations/sales-demo-sort';
import { useQuery } from '@tanstack/react-query';
import { OrganizationInfoCard } from './OrganizationInfoCard';
import { OrganizationAdminMembers } from './OrganizationMembersCard';
import { OrganizationDataCollectionCard } from './OrganizationDataCollectionCard';
import { SeatUsageCard } from './SeatUsageCard';
import { KiloPassUsageCard } from './KiloPassUsageCard';
import { SSOSignupCard } from './SSOSignupCard';
import { LockableContainer } from './LockableContainer';
import {
  OrganizationAdminContextProvider,
  useEffectiveOrganizationRole,
} from './OrganizationContextWrapper';
import { OrganizationPageHeader } from './OrganizationPageHeader';
import { OrganizationWelcomeHeader } from './OrganizationWelcomeHeader';
import { NewOrganizationWelcomeHeader } from './NewOrganizationWelcomeHeader';
import { OrganizationTopupSuccessHeader } from './OrganizationTopupSuccessHeader';
import {
  canManageOrganization,
  canManageOrganizationBilling,
} from '@kilocode/app-shared/organizations';
import type {
  OrganizationRole,
  OrganizationPlan,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import { useOrganizationWithMembers } from '@/app/api/organizations/hooks';
import { OrganizationProvidersAndModelsConfigurationCard } from '@/components/organizations/OrganizationProvidersAndModelsConfigurationCard';
import { OrganizationBrowserControlCard } from '@/components/organizations/OrganizationBrowserControlCard';
import { OrganizationLocalSessionSyncCard } from '@/components/organizations/OrganizationLocalSessionSyncCard';
import { OrganizationChildOrganizationsCard } from '@/components/organizations/OrganizationChildOrganizationsCard';
import { OrganizationEmailPreferencesCard } from '@/components/organizations/OrganizationEmailPreferencesCard';
import { OrgActiveKiloclawsCard } from '@/components/organizations/OrgActiveKiloclawsCard';
import { OrganizationGuardrailsCard } from '@/components/organizations/guardrails/OrganizationGuardrailsCard';
import { SupportCard } from '@/components/support/SupportCard';

const DISMISSED_BANNERS_KEY = 'org-welcome-banner-dismissed';

// Helper functions for managing localStorage
const getDismissedOrganizations = (): string[] => {
  try {
    const stored = localStorage.getItem(DISMISSED_BANNERS_KEY);
    return stored ? (JSON.parse(stored) as string[]) : [];
  } catch {
    return [];
  }
};

const addDismissedOrganization = (organizationId: string): void => {
  try {
    const dismissed = getDismissedOrganizations();
    if (!dismissed.includes(organizationId)) {
      dismissed.push(organizationId);
      localStorage.setItem(DISMISSED_BANNERS_KEY, JSON.stringify(dismissed));
    }
  } catch {
    // Silently fail if localStorage is not available
  }
};

type Props = {
  organizationId: string;
  role: OrganizationRole;
  topupAmount: number;
  isGuardrailsEnabled: boolean;
  showLocalSessionSync: boolean;
  plan?: OrganizationPlan;
  parentOrganizationId?: string | null;
};

export function OrganizationDashboard({
  organizationId,
  role,
  topupAmount,
  isGuardrailsEnabled,
  showLocalSessionSync,
  plan,
  parentOrganizationId,
}: Props) {
  const [showWelcomeMessage, setShowWelcomeMessage] = useState(false);
  const [showNewOrgWelcome, setShowNewOrgWelcome] = useState(false);
  const [showTopupSuccess, setShowTopupSuccess] = useState(topupAmount !== 0);
  const { data: organizationData } = useOrganizationWithMembers(organizationId);
  const { userRole: currentRole } = useEffectiveOrganizationRole(role);

  const effectivePlan = organizationData?.plan ?? plan;
  const effectiveParentOrganizationId =
    organizationData !== undefined ? organizationData.parent_organization_id : parentOrganizationId;

  const trpc = useTRPC();
  // Server billing procedures require a real billing-role membership, so
  // these panels stay role-gated even for Kilo staff with a member row.
  const canBilling = canManageOrganizationBilling(currentRole);
  const { data: activeKiloclaws, isError: activeKiloclawsError } = useQuery({
    ...trpc.organizations.kiloclaw.listActiveInstances.queryOptions({ organizationId }),
    enabled: canBilling,
  });

  const hasActiveKiloclaws = activeKiloclaws?.some(i => !i.isSuspended) ?? false;

  // Check localStorage on component mount to determine if welcome banners should be shown
  useEffect(() => {
    const dismissedOrgs = getDismissedOrganizations();
    const shouldShowBanner = !dismissedOrgs.includes(organizationId);
    if (!organizationData) {
      return;
    }

    // Sales-demo orgs skip the welcome banner chrome entirely.
    if (isSalesDemoOrganizationSettings(organizationData.settings)) {
      return;
    }

    if (shouldShowBanner) {
      if (currentRole === 'owner') {
        const orgCreationDate = new Date(organizationData.created_at).getTime();
        // if org was created more than 6 hours ago do not show the new org welcome
        const sixHoursAgo = Date.now() - 6 * 60 * 60 * 1000;
        if (orgCreationDate < sixHoursAgo) {
          return;
        }
        setShowNewOrgWelcome(true);
      } else {
        setShowWelcomeMessage(true);
      }
    }
  }, [organizationId, currentRole, organizationData]);

  const handleDismissWelcome = () => {
    addDismissedOrganization(organizationId);
    setShowWelcomeMessage(false);
  };

  const handleDismissNewOrgWelcome = () => {
    addDismissedOrganization(organizationId);
    setShowNewOrgWelcome(false);
  };

  return (
    <OrganizationAdminContextProvider role={role}>
      <div className="flex w-full flex-col gap-y-6">
        <OrganizationPageHeader
          organizationId={organizationId}
          title="Organization Details"
          showBackButton={false}
        />
        {showTopupSuccess && organizationData && (
          <OrganizationTopupSuccessHeader
            organizationName={organizationData.name}
            organizationId={organizationId}
            amountUsd={topupAmount.toString()}
            onDismiss={() => setShowTopupSuccess(false)}
          />
        )}
        {showWelcomeMessage && organizationData && (
          <OrganizationWelcomeHeader
            organizationName={organizationData.name}
            onDismiss={handleDismissWelcome}
          />
        )}
        {showNewOrgWelcome && organizationData && (
          <NewOrganizationWelcomeHeader
            organizationId={organizationId}
            organizationName={organizationData.name}
            plan={organizationData.plan}
            onDismiss={handleDismissNewOrgWelcome}
          />
        )}
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-3">
          <div className="space-y-8 lg:col-span-1">
            <LockableContainer>
              <OrganizationInfoCard organizationId={organizationId} />
            </LockableContainer>
            {canBilling && effectiveParentOrganizationId === null && (
              <OrganizationChildOrganizationsCard organizationId={organizationId} />
            )}
            {effectivePlan !== undefined && (
              <>
                {effectivePlan === 'teams' ? (
                  <LockableContainer>
                    <OrganizationDataCollectionCard organizationId={organizationId} />
                  </LockableContainer>
                ) : (
                  <OrganizationProvidersAndModelsConfigurationCard
                    organizationId={organizationId}
                    readonly={!canManageOrganization(currentRole)}
                  />
                )}
              </>
            )}
            {isGuardrailsEnabled && canManageOrganization(currentRole) && (
              <OrganizationGuardrailsCard organizationId={organizationId} />
            )}
            {organizationData && (
              <OrganizationBrowserControlCard
                organizationId={organizationId}
                readonly={!canManageOrganization(currentRole)}
              />
            )}
            {organizationData && showLocalSessionSync && (
              <LockableContainer>
                <OrganizationLocalSessionSyncCard
                  organizationId={organizationId}
                  localSessionSync={organizationData.settings.localSessionSync}
                  readonly={!canManageOrganization(currentRole)}
                />
              </LockableContainer>
            )}
          </div>
          <div className="space-y-8 lg:col-span-2">
            <LockableContainer>
              <OrganizationAdminMembers organizationId={organizationId} />
            </LockableContainer>
            <SeatUsageCard organizationId={organizationId} />
            {canBilling && effectiveParentOrganizationId === null && (
              <KiloPassUsageCard organizationId={organizationId} />
            )}
            {canBilling && (activeKiloclawsError || hasActiveKiloclaws) && (
              <OrgActiveKiloclawsCard organizationId={organizationId} />
            )}
            {organizationData?.plan === 'enterprise' && (
              <LockableContainer>
                <SSOSignupCard organization={organizationData} role={currentRole} />
              </LockableContainer>
            )}
            {canManageOrganization(currentRole) && (
              <OrganizationEmailPreferencesCard organizationId={organizationId} />
            )}
            <SupportCard forOrganization />
          </div>
        </div>
      </div>
    </OrganizationAdminContextProvider>
  );
}
