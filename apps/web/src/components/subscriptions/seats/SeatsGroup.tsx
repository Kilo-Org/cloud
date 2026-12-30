'use client';

import { useQuery } from '@tanstack/react-query';
import { Users } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTRPC } from '@/lib/trpc/utils';
import { useOrganizationTrial } from '@/app/api/organizations/hooks';
import { SubscriptionCard } from '@/components/subscriptions/SubscriptionCard';
import { SubscriptionGroup } from '@/components/subscriptions/SubscriptionGroup';
import {
  formatDateLabel,
  isSeatsTerminal,
  isWarningStatus,
} from '@/components/subscriptions/helpers';
import type { OrganizationPlan } from '@kilocode/web-shared/lib/organizations/organization-types';
import { capitalize } from '@/lib/utils';
import { formatSeatPrice } from './seat-price';
import { SeatsSubscribeCard } from './SeatsSubscribeCard';

export function SeatsGroup({
  organizationId,
  organizationPlan,
  showTerminal,
  addOn,
}: {
  organizationId: string;
  organizationPlan: OrganizationPlan;
  showTerminal: boolean;
  addOn: ReactNode;
}) {
  const trpc = useTRPC();
  const trialQuery = useOrganizationTrial(organizationId);
  const trial = trialQuery.data;
  const query = useQuery(
    trpc.organizations.subscription.get.queryOptions(
      { organizationId },
      { enabled: !!organizationId && trial?.isParentManaged !== true }
    )
  );

  const subscription = trial?.isParentManaged ? null : (query.data?.subscription ?? null);
  const status = subscription?.status ?? 'ended';
  const isVisible = subscription && (!isSeatsTerminal(status) || showTerminal);
  const paidSeatItemId = query.data?.paidSeatItemId ?? null;
  const paidSeatItem = subscription?.items.data.find(item => item.id === paidSeatItemId) ?? null;
  const planName = `${capitalize(trial?.plan ?? organizationPlan)} Seats`;
  const statusQuery = trialQuery.isSuccess && !trialQuery.data.isParentManaged ? query : trialQuery;
  const checkoutOrganization = trial?.checkoutOrganization;
  const initialUsedSeats =
    !trial?.isParentManaged && checkoutOrganization?.id === organizationId
      ? query.data?.seatsUsed
      : undefined;

  return (
    <SubscriptionGroup
      title={planName}
      description="Manage seats, renewal details, and add-ons for this organization."
      headerIcon={<Users className="h-5 w-5" />}
    >
      <div className="space-y-6">
        <SubscriptionGroup
          title={planName}
          unframed
          isLoading={statusQuery.isLoading}
          isError={statusQuery.isError}
          error={statusQuery.error}
          onRetry={() => void statusQuery.refetch()}
        >
          {isVisible && subscription ? (
            <SubscriptionCard
              icon={<Users className="h-5 w-5" />}
              title={planName}
              subtitle={`${query.data?.seatsUsed ?? 0} of ${query.data?.totalSeats ?? 0} seats in use`}
              status={subscription.status}
              price={formatSeatPrice(subscription.items.data, paidSeatItemId)}
              billingDate={formatDateLabel(
                paidSeatItem?.current_period_end
                  ? new Date(paidSeatItem.current_period_end * 1000).toISOString()
                  : null,
                '—'
              )}
              paymentMethod="Stripe"
              href={`/organizations/${organizationId}/subscriptions/seats`}
              isTerminal={isSeatsTerminal(subscription.status)}
              warningTone={
                isWarningStatus(subscription.status) || subscription.cancel_at_period_end
                  ? 'warning'
                  : undefined
              }
            />
          ) : checkoutOrganization ? (
            <>
              {trial?.isParentManaged && (
                <p className="text-muted-foreground text-sm">
                  Seat billing is managed by {checkoutOrganization.name}, your parent organization.
                </p>
              )}
              <SeatsSubscribeCard
                key={checkoutOrganization.id}
                organizationId={checkoutOrganization.id}
                currentPlan={checkoutOrganization.plan}
                initialUsedSeats={initialUsedSeats}
              />
            </>
          ) : trial?.isParentManaged ? (
            <p className="text-muted-foreground text-sm">
              {trial.status === 'subscribed'
                ? 'Your parent organization manages the subscription.'
                : "Contact your parent organization's billing owner to subscribe."}
            </p>
          ) : null}
        </SubscriptionGroup>
        {addOn}
      </div>
    </SubscriptionGroup>
  );
}
