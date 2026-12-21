'use client';

import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { formatDateLabel } from '../helpers';
import { formatOrgPassMoney } from './formatters';
import { toCondition, toOrgKiloPassTerms } from './mappers';
import { OrgKiloPassGroupShell } from './OrgKiloPassGroupShell';
import { OrgKiloPassSubscriptionCard } from './OrgKiloPassSubscriptionCard';

export function OrgKiloPassGroup({
  organizationId,
  showTerminal = false,
  unframed = false,
}: {
  organizationId: string;
  showTerminal?: boolean;
  unframed?: boolean;
}) {
  const trpc = useTRPC();
  const summaryQuery = useQuery(
    trpc.organizations.kiloPass.summary.queryOptions(
      { organizationId },
      { enabled: Boolean(organizationId) }
    )
  );
  const summary = summaryQuery.data;
  const agreement = summary?.agreement;
  const terms = agreement ? toOrgKiloPassTerms(agreement) : null;
  const commercialState = summary?.commercialState ?? undefined;
  const condition = toCondition(summary?.processingCondition ?? null);
  const isEnded = commercialState === 'ended';
  const hasVisibleAgreement = Boolean(agreement && terms && (!isEnded || showTerminal));
  const seatPurchaseQuery = useQuery(
    trpc.organizations.kiloPass.eligibleSeatPurchase.queryOptions(
      { organizationId },
      { enabled: Boolean(organizationId) && summaryQuery.isSuccess && !hasVisibleAgreement }
    )
  );
  const seatPurchase = seatPurchaseQuery.isSuccess ? seatPurchaseQuery.data : undefined;

  return (
    <OrgKiloPassGroupShell
      isLoading={
        !summaryQuery.isError &&
        (summaryQuery.isPending ||
          (!hasVisibleAgreement && seatPurchaseQuery.isPending && !seatPurchaseQuery.isFetched))
      }
      isError={summaryQuery.isError}
      error={summaryQuery.error}
      unframed={unframed}
      onRetry={() => void summaryQuery.refetch()}
    >
      <OrgKiloPassSubscriptionCard
        organizationId={organizationId}
        agreement={
          hasVisibleAgreement && agreement && terms
            ? {
                status: commercialState ?? 'pending_payment',
                tierName: terms.tierName,
                paidSeatCount: agreement.paidSeatCount,
                price:
                  agreement.cadence === 'yearly'
                    ? `${formatOrgPassMoney(terms.pricePerPassUsd * agreement.paidSeatCount)}/mo equivalent · billed annually`
                    : `${formatOrgPassMoney(terms.pricePerPassUsd * agreement.paidSeatCount)}/month`,
                paidThrough: formatDateLabel(agreement.paidThrough, 'Waiting for payment'),
                billingDateLabel:
                  commercialState === 'cancel_at_period_end' ? 'Ends' : 'Covered through',
                isTerminal: isEnded,
                warningTone:
                  condition ||
                  commercialState === 'pending_payment' ||
                  commercialState === 'cancel_at_period_end'
                    ? 'warning'
                    : undefined,
                statusNote: condition?.description,
              }
            : undefined
        }
        seatPurchase={seatPurchase}
        isCheckingSeatSubscription={seatPurchaseQuery.isFetching}
        onRetrySeatSubscription={() => void seatPurchaseQuery.refetch()}
        availableActionLabel={isEnded ? 'Add Kilo Pass again' : 'Add Kilo Pass'}
        availableDetails={
          isEnded && agreement ? (
            <p className="type-label text-muted-foreground">
              Your previous Kilo Pass for Organizations ended
              {agreement.paidThrough ? ` on ${formatDateLabel(agreement.paidThrough)}` : ''}.
              {seatPurchase ? ' Monthly Credits can restart right away.' : null}
            </p>
          ) : undefined
        }
      />
    </OrgKiloPassGroupShell>
  );
}
