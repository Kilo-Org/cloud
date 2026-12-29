'use client';

import { useState, useMemo } from 'react';
import { usePathname } from 'next/navigation';
import { useOrganizationTrial } from '@/app/api/organizations/hooks';
import { FreeTrialWarningDialog } from './FreeTrialWarningDialog';
import { FreeTrialWarningBanner } from './FreeTrialWarningBanner';
import { UpgradeTrialDialog } from './UpgradeTrialDialog';
import { isStatusReadOnly } from '@kilocode/web-shared/lib/organizations/trial-utils';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import { OrganizationUpgradeProvider } from '@/contexts/OrganizationUpgradeContext';
import { LockableContainerProvider } from '@/contexts/LockableContainerContext';
import { useEffectiveOrganizationRole } from './OrganizationContextWrapper';
import { useOrganizationTrialStatusHydrated } from './organization-trial-status-hydration';
import { PageContainer } from '@/components/layouts/PageContainer';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';

function isOrganizationPaymentDetailsPath(
  pathname: string | null | undefined,
  organizationId: string
) {
  if (!pathname) return false;

  const segments = pathname.split('/').filter(Boolean);
  if (segments.length !== 3) return false;

  const [rootSegment, organizationSegment, pageSegment] = segments;
  if (rootSegment !== 'organizations' || pageSegment !== 'payment-details') return false;

  let decodedOrganizationSegment = organizationSegment;
  try {
    decodedOrganizationSegment = decodeURIComponent(organizationSegment);
  } catch {
    // Keep the raw segment when it is not valid percent-encoding.
  }

  return decodedOrganizationSegment.toLowerCase() === organizationId.toLowerCase();
}

type OrganizationTrialWrapperProps = {
  organizationId: string;
  organizationName: string;
  role: OrganizationRole;
  children: React.ReactNode;
  /** When true, render children directly without the PageContainer max-width wrapper. */
  fullBleed?: boolean;
};

export function OrganizationTrialWrapper({
  organizationId,
  organizationName,
  role,
  children,
  fullBleed = false,
}: OrganizationTrialWrapperProps) {
  const [softLockDismissed, setSoftLockDismissed] = useState(false);
  const [showUpgradeDialog, setShowUpgradeDialog] = useState(false);

  const pathname = usePathname();
  const trialStatusHydrated = useOrganizationTrialStatusHydrated();
  const { data: trial, isError } = useOrganizationTrial(organizationId, {
    enabled: trialStatusHydrated,
  });
  const { userRole: currentRole } = useEffectiveOrganizationRole(role);

  const trialStatus = isError ? undefined : trial?.status;
  const isLocked = trialStatus !== undefined && isStatusReadOnly(trialStatus);
  const canManageBilling = canManageOrganizationBilling(currentRole);
  const checkoutOrganization = !isError && canManageBilling ? trial?.checkoutOrganization : null;
  const allowReadOnlyInvoiceAccess =
    trialStatus === 'trial_expired_hard' &&
    canManageBilling &&
    isOrganizationPaymentDetailsPath(pathname, organizationId);
  const invoicesHref =
    trialStatus === 'trial_expired_hard' && canManageBilling
      ? `/organizations/${organizationId}/payment-details`
      : undefined;
  const contactBilling = trial?.isParentManaged
    ? "Contact your parent organization's billing owner to subscribe."
    : "Contact your organization's billing owner to subscribe.";

  // Provide upgrade dialog trigger to all child components via context
  const contextValue = useMemo(
    () => ({
      openUpgradeDialog: () => setShowUpgradeDialog(true),
    }),
    []
  );

  return (
    <OrganizationUpgradeProvider value={contextValue}>
      <LockableContainerProvider
        value={{
          isLocked,
          tooltipWhenLocked: 'Upgrade to Use',
        }}
      >
        {/* Trial Lock Dialog - shows on top of everything when in lock state */}
        {isLocked && trial && !softLockDismissed && !allowReadOnlyInvoiceAccess && (
          <FreeTrialWarningDialog
            trialStatus={trialStatus}
            daysExpired={Math.abs(trial.daysRemaining)}
            organization={{ name: organizationName }}
            onClose={
              trialStatus === 'trial_expired_soft' ? () => setSoftLockDismissed(true) : undefined
            }
            onUpgradeClick={checkoutOrganization ? contextValue.openUpgradeDialog : undefined}
            contactBilling={contactBilling}
            invoicesHref={invoicesHref}
          />
        )}

        {/* Upgrade Dialog - separate from lock dialog */}
        {showUpgradeDialog && checkoutOrganization && (
          <UpgradeTrialDialog
            open={showUpgradeDialog}
            onOpenChange={setShowUpgradeDialog}
            organizationId={checkoutOrganization.id}
            organizationName={checkoutOrganization.name}
            currentPlan={checkoutOrganization.plan}
          />
        )}

        <div className="w-full">
          {trialStatus && trialStatus !== 'subscribed' && trial && (
            <FreeTrialWarningBanner
              plan={trial.plan}
              trialStatus={trialStatus}
              trialEndsAt={trial.trialEndsAt}
              daysRemaining={trial.daysRemaining}
              onUpgradeClick={checkoutOrganization ? contextValue.openUpgradeDialog : undefined}
              contactBilling={contactBilling}
            />
          )}

          {fullBleed ? children : <PageContainer>{children}</PageContainer>}
        </div>
      </LockableContainerProvider>
    </OrganizationUpgradeProvider>
  );
}
