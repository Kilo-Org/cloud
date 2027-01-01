'use client';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import Link from 'next/link';
import { Users } from 'lucide-react';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import { ErrorCard } from '../ErrorCard';
import { LoadingCard } from '../LoadingCard';
import {
  useIsKiloAdmin,
  useUserOrganizationRole,
} from '@/components/organizations/OrganizationContext';
import { Button } from '@/components/ui/button';
import { SeatsUsageProgress } from './SeatsUsageProgress';
import {
  useOrganizationSeatUsage,
  useOrganizationTrial,
  useOrganizationWithMembers,
} from '@/app/api/organizations/hooks';
import { isSalesDemoOrganizationSettings } from '@/lib/organizations/sales-demo-sort';

type Props = {
  organizationId: string;
};

export function SeatUsageCard({ organizationId }: Props) {
  const currentUserRole = useUserOrganizationRole();
  const isKiloAdmin = useIsKiloAdmin();

  const {
    data: org,
    isLoading: orgLoading,
    error: orgError,
    refetch: orgRefetch,
  } = useOrganizationWithMembers(organizationId);
  const visibleOrg =
    !orgLoading &&
    !orgError &&
    org != null &&
    !org.settings.suppress_trial_messaging &&
    !isSalesDemoOrganizationSettings(org.settings)
      ? org
      : null;
  const {
    data: trial,
    isLoading: trialLoading,
    isError: trialIsError,
    error: trialError,
    refetch: trialRefetch,
  } = useOrganizationTrial(organizationId, { enabled: visibleOrg !== null });
  const status = trialIsError ? 'error' : trialLoading ? 'loading' : (trial?.status ?? 'loading');
  const canLoadSeatUsage =
    visibleOrg !== null && (visibleOrg.require_seats || status === 'subscribed');
  const {
    data: seatUsage,
    isLoading,
    error,
    refetch,
  } = useOrganizationSeatUsage(organizationId, {
    enabled: canLoadSeatUsage,
  });
  const retry = () => {
    void refetch();
    void orgRefetch();
    void trialRefetch();
  };

  // Old form showed a Seat Usage loading card before settings were known. This
  // also removes that placeholder for ordinary orgs while the org query is in
  // flight.
  if (orgLoading) {
    return null;
  }

  // Surface an org-query failure before bailing on a null org.
  if (orgError) {
    return (
      <ErrorCard
        title="Seat Usage"
        description="Error loading seat usage information"
        error={orgError}
        onRetry={retry}
      />
    );
  }

  if (!org) {
    return null;
  }

  // Once the org is loaded, hide Seat Usage for demo orgs and
  // suppressed-trial orgs before any Seat Usage loading or error UI.
  if (org.settings.suppress_trial_messaging || isSalesDemoOrganizationSettings(org.settings)) {
    return null;
  }

  if ((canLoadSeatUsage && error) || trialIsError || trialError) {
    return (
      <ErrorCard
        title="Seat Usage"
        description="Error loading seat usage information"
        error={error ?? trialError ?? new Error('Error loading trial status')}
        onRetry={retry}
      />
    );
  }

  if ((canLoadSeatUsage && isLoading) || status === 'loading') {
    return (
      <LoadingCard
        title="Seat Usage"
        description="Loading seat usage information..."
        rowCount={1}
      />
    );
  }

  if (!seatUsage) {
    return null;
  }

  const { usedSeats, totalSeats } = seatUsage;
  const isTrial = status !== 'subscribed';

  // Show seat usage card for subscribed orgs or orgs with require_seats
  if (status !== 'subscribed' && !org.require_seats) {
    return null;
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4" />
            <CardTitle>Seat Usage</CardTitle>
          </div>
          {canManageOrganizationBilling(currentUserRole) && !isKiloAdmin && (
            <Button asChild variant="outline" size="sm">
              <Link href={`/organizations/${organizationId}/subscriptions/seats`}>
                Manage Subscription
              </Link>
            </Button>
          )}
        </div>
        <CardDescription className="text-xs">
          {isTrial
            ? `You've used ${usedSeats} seat${usedSeats !== 1 ? 's' : ''} during your trial`
            : `${usedSeats} of ${totalSeats} seats used`}
        </CardDescription>
      </CardHeader>
      <CardContent className="pt-0">
        <SeatsUsageProgress
          usedSeats={usedSeats}
          totalSeats={totalSeats}
          showTitle={false}
          isTrial={isTrial}
        />
      </CardContent>
    </Card>
  );
}
