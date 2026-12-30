'use client';

import { Suspense, useState, useEffect } from 'react';
import { useTRPC } from '@/lib/trpc/utils';
import { isSalesDemoOrganizationSettings } from '@/lib/organizations/sales-demo-sort';
import { useQuery } from '@tanstack/react-query';
import { OrganizationInfoCard } from './OrganizationInfoCard';
import { OrganizationAdminMembers } from './OrganizationMembersCard';
import { OrganizationDataCollectionCard } from './OrganizationDataCollectionCard';
import { SeatUsageCard } from './SeatUsageCard';
import { KiloPassUsageCard } from './KiloPassUsageCard';
import { DeferredSSOSignupCard, SSOSignupCard, type InitialSsoConfig } from './SSOSignupCard';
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
import { OrganizationChildOrganizationsCardView } from '@/components/organizations/OrganizationChildOrganizationsCard';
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
  topupTransactionId?: string;
  isGuardrailsEnabled: boolean;
  showLocalSessionSync: boolean;
  plan?: OrganizationPlan;
  parentOrganizationId?: string | null;
  ssoConfigPromise?: Promise<InitialSsoConfig | undefined>;
};

export function OrganizationDashboard({
  organizationId,
  role,
  topupAmount,
  topupTransactionId,
  isGuardrailsEnabled,
  showLocalSessionSync,
  plan,
  parentOrganizationId,
  ssoConfigPromise,
}: Props) {
  const [welcomeDismissals, setWelcomeDismissals] = useState<{
    organizationId: string;
    dismissedOrganizationIds: string[];
  } | null>(null);
  const [dismissedTopup, setDismissedTopup] = useState<{
    organizationId: string;
    topupKey: string;
  } | null>(null);
  const { data: organizationData, isError: isOrganizationError } =
    useOrganizationWithMembers(organizationId);
  const roleSource = organizationData?.callerRole ?? role;
  const { userRole: currentRole } = useEffectiveOrganizationRole(roleSource);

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

  // Load persisted welcome-header dismissals after mount so the client markup matches SSR.
  useEffect(() => {
    setWelcomeDismissals({
      organizationId,
      dismissedOrganizationIds: getDismissedOrganizations(),
    });
  }, [organizationId]);

  const hasLoadedWelcomeDismissals =
    welcomeDismissals !== null && welcomeDismissals.organizationId === organizationId;
  const isWelcomeDismissed =
    hasLoadedWelcomeDismissals &&
    welcomeDismissals !== null &&
    welcomeDismissals.dismissedOrganizationIds.includes(organizationId);
  const canShowWelcome =
    Boolean(organizationData) && hasLoadedWelcomeDismissals && !isWelcomeDismissed;

  let showWelcomeMessage = false;
  let showNewOrgWelcome = false;
  if (canShowWelcome && organizationData) {
    // Sales-demo orgs skip the welcome banner chrome entirely.
    if (!isSalesDemoOrganizationSettings(organizationData.settings)) {
      if (currentRole === 'owner') {
        const orgCreationDate = new Date(organizationData.created_at).getTime();
        // if org was created more than 6 hours ago do not show the new org welcome
        const sixHoursAgo = Date.now() - 6 * 60 * 60 * 1000;
        showNewOrgWelcome = !(orgCreationDate < sixHoursAgo);
      } else {
        showWelcomeMessage = true;
      }
    }
  }

  const topupKey = topupTransactionId ?? (topupAmount !== 0 ? String(topupAmount) : null);
  const isTopupDismissed =
    dismissedTopup?.organizationId === organizationId && dismissedTopup.topupKey === topupKey;
  const showTopupSuccess = topupKey !== null && !isTopupDismissed;

  const handleDismissWelcome = () => {
    addDismissedOrganization(organizationId);
    setWelcomeDismissals(previous => {
      const dismissedOrganizationIds =
        previous?.organizationId === organizationId
          ? previous.dismissedOrganizationIds
          : getDismissedOrganizations();
      return {
        organizationId,
        dismissedOrganizationIds: dismissedOrganizationIds.includes(organizationId)
          ? dismissedOrganizationIds
          : [...dismissedOrganizationIds, organizationId],
      };
    });
  };

  const handleDismissTopup = () => {
    if (topupKey === null) return;
    setDismissedTopup({ organizationId, topupKey });
  };

  return (
    <OrganizationAdminContextProvider role={roleSource}>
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
            topupTransactionId={topupTransactionId}
            onDismiss={handleDismissTopup}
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
            onDismiss={handleDismissWelcome}
          />
        )}
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-3">
          <div className="space-y-8 lg:col-span-1">
            <LockableContainer>
              <OrganizationInfoCard organizationId={organizationId} />
            </LockableContainer>
            {canBilling && effectiveParentOrganizationId === null && (
              <OrganizationChildOrganizationsCardView
                organizationId={organizationId}
                childOrganizations={organizationData?.childOrganizations ?? []}
                isLoading={organizationData === undefined && !isOrganizationError}
              />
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
                {ssoConfigPromise ? (
                  <Suspense fallback={null}>
                    <DeferredSSOSignupCard
                      organization={organizationData}
                      role={currentRole}
                      initialSsoConfigPromise={ssoConfigPromise}
                    />
                  </Suspense>
                ) : (
                  <SSOSignupCard organization={organizationData} role={currentRole} />
                )}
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
