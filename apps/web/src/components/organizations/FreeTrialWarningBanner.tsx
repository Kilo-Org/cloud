'use client';

import { usePathname } from 'next/navigation';
import { Button } from '@/components/Button';
import type { ButtonVariant } from '@/components/Button';
import { AlertCircle, AlertTriangle, Clock } from 'lucide-react';
import type { OrganizationTrialDisplayStatus } from '@kilocode/web-shared/lib/organizations/trial-utils';
import type { OrganizationPlan } from '@kilocode/web-shared/lib/organizations/organization-types';
import { capitalize, cn } from '@/lib/utils';

type FreeTrialWarningBannerProps = {
  plan: OrganizationPlan;
  trialStatus: OrganizationTrialDisplayStatus;
  trialEndsAt: string;
  daysRemaining: number;
  onUpgradeClick?: () => void;
  contactBilling: string;
};

function getStylesForState(state: OrganizationTrialDisplayStatus, planName: string) {
  switch (state) {
    case 'trial_active':
      return {
        icon: 'text-blue-400',
        title: `Free Kilo ${planName} Trial Active`,
      };
    case 'trial_ending_soon':
      return {
        icon: 'text-orange-400',
        title: `Free Kilo ${planName} Trial Ending Soon`,
      };
    case 'trial_ending_very_soon':
      return {
        icon: 'text-red-400',
        title: `Free Kilo ${planName} Trial Ending Very Soon`,
      };
    case 'trial_expires_today':
      return {
        icon: 'text-red-400',
        title: `Free Kilo ${planName} Trial Ends Today`,
      };
    case 'trial_expired_soft':
    case 'trial_expired_hard':
      return {
        icon: 'text-red-400',
        title: `Free Kilo ${planName} Trial Has Ended`,
      };
    case 'subscribed':
      return {
        icon: 'text-gray-400',
        title: 'Trial Status',
      };
  }
}

function getIconForState(state: OrganizationTrialDisplayStatus, className?: string) {
  const Icon =
    state === 'trial_active' ? Clock : state === 'trial_ending_soon' ? AlertCircle : AlertTriangle;
  return <Icon className={className} />;
}

function getButtonVariantForState(state: OrganizationTrialDisplayStatus): ButtonVariant {
  switch (state) {
    case 'trial_active':
      return 'primary';
    case 'trial_ending_soon':
      return 'warning';
    case 'trial_ending_very_soon':
    case 'trial_expires_today':
    case 'trial_expired_soft':
    case 'trial_expired_hard':
      return 'danger';
    case 'subscribed':
      return 'primary';
  }
}

function getTrialMessage(daysRemaining: number, trialEndsAt: string): string {
  if (daysRemaining === 0) return 'Your trial ends today.';

  if (daysRemaining < 0) {
    const daysAgo = Math.abs(daysRemaining);
    const daysText = daysAgo === 1 ? 'day' : 'days';
    return `Your trial ended ${daysAgo} ${daysText} ago.`;
  }

  // Fixed UTC so server-rendered and hydrated markup always agree.
  const expiryDate = new Date(trialEndsAt).toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return `Your trial expires on ${expiryDate}.`;
}

export function FreeTrialWarningBanner({
  plan,
  trialStatus,
  trialEndsAt,
  daysRemaining,
  onUpgradeClick,
  contactBilling,
}: FreeTrialWarningBannerProps) {
  const styles = getStylesForState(trialStatus, capitalize(plan));
  const buttonVariant = getButtonVariantForState(trialStatus);
  const message = getTrialMessage(daysRemaining, trialEndsAt);
  const pathname = usePathname();
  const shouldShowUpgradeButton = onUpgradeClick && !pathname.endsWith('/subscriptions');

  return (
    <div className="w-full border-b border-border bg-surface-raised">
      <div className="mx-auto flex w-full max-w-[1140px] flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:gap-4 md:px-6">
        <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center sm:gap-4">
          {/* Icon */}
          <div className={cn('mt-0.5 flex shrink-0 items-center sm:mt-0', styles.icon)}>
            {getIconForState(trialStatus, 'h-6 w-6')}
          </div>

          {/* Content */}
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
              <span className="font-semibold text-foreground">{styles.title}</span>
              {daysRemaining > 0 && (
                <span className="flex items-center gap-1 whitespace-nowrap text-muted-foreground tabular-nums">
                  <span aria-hidden="true">•</span>
                  <span>
                    {daysRemaining} {daysRemaining === 1 ? 'day' : 'days'} left
                  </span>
                </span>
              )}
            </div>
            <p className="text-sm text-muted-foreground">
              {message} {!onUpgradeClick && contactBilling}
            </p>
          </div>
        </div>

        {/* Upgrade button for owners */}
        {shouldShowUpgradeButton && (
          <Button
            onClick={onUpgradeClick}
            variant={buttonVariant}
            className="min-h-11 w-full shrink-0 sm:w-auto"
          >
            Checkout Now
          </Button>
        )}
      </div>
    </div>
  );
}
