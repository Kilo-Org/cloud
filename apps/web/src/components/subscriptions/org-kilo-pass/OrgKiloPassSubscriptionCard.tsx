import type { ReactNode } from 'react';
import { KILO_PASS_TIER_CONFIG } from '@kilocode/app-shared/commerce';
import { AvailableProductCard } from '@/components/subscriptions/AvailableProductCard';
import { KiloPassIcon } from '@/components/icons/KiloPassIcon';
import { SubscriptionCard } from '@/components/subscriptions/SubscriptionCard';
import { Button } from '@/components/ui/button';

const MIN_KILO_PASS_MONTHLY_PRICE_USD = Math.min(
  ...Object.values(KILO_PASS_TIER_CONFIG).map(config => config.monthlyPriceUsd)
);

export type OrgKiloPassCardAgreement = {
  status: string;
  tierName: string;
  paidSeatCount: number;
  price: string;
  paidThrough: string;
  billingDateLabel: string;
  isTerminal?: boolean;
  warningTone?: 'warning' | 'info';
  statusNote?: string | null;
};

export function OrgKiloPassSubscriptionCard({
  organizationId,
  agreement,
  availableActionLabel = 'Add Kilo Pass',
  availableDetails,
  conditionAlert,
  seatPurchase,
  isCheckingSeatSubscription = false,
  onRetrySeatSubscription,
}: {
  organizationId: string;
  agreement?: OrgKiloPassCardAgreement;
  availableActionLabel?: string;
  availableDetails?: ReactNode;
  conditionAlert?: ReactNode;
  seatPurchase: { paidSeatCount: number } | null | undefined;
  isCheckingSeatSubscription?: boolean;
  onRetrySeatSubscription?: () => void;
}) {
  if (agreement) {
    return (
      <div className="space-y-3">
        {conditionAlert}
        <SubscriptionCard
          icon={<KiloPassIcon className="size-5" />}
          title="Kilo Pass for Organizations"
          subtitle={`${agreement.tierName} add-on · ${agreement.paidSeatCount} paid seats covered`}
          status={agreement.status}
          price={agreement.price}
          billingDate={agreement.paidThrough}
          billingDateLabel={agreement.billingDateLabel}
          paymentMethod="Stripe"
          href={`/organizations/${organizationId}/subscriptions/kilo-pass`}
          isTerminal={agreement.isTerminal}
          warningTone={agreement.warningTone}
          statusNote={agreement.statusNote}
        />
      </div>
    );
  }

  return (
    <AvailableProductCard
      icon={<KiloPassIcon className="size-4" />}
      title="Kilo Pass for Organizations add-on"
      price={{
        qualifier: 'From',
        amount: `$${MIN_KILO_PASS_MONTHLY_PRICE_USD}`,
        cadenceLabel: 'per paid seat/month, billed with seats',
      }}
      status={seatPurchase === undefined ? undefined : 'Available'}
      features={[
        seatPurchase
          ? `Monthly Credits for all ${seatPurchase.paidSeatCount} paid seats`
          : 'Monthly Credits for each paid seat',
        'One Credit tier for your organization',
        'Manage all passes from one subscription',
        'Seat and Kilo Pass charges on one invoice',
      ]}
      cta={
        seatPurchase
          ? {
              label: availableActionLabel,
              href: `/organizations/${organizationId}/subscriptions/kilo-pass/setup`,
            }
          : { label: availableActionLabel, disabled: true }
      }
      details={
        !seatPurchase ? (
          <div className="space-y-2">
            {seatPurchase === undefined ? (
              <>
                <p role="status" className="type-label text-muted-foreground">
                  {isCheckingSeatSubscription
                    ? 'Checking your seat subscription…'
                    : 'Unable to verify your seat subscription. Try again before adding Kilo Pass.'}
                </p>
                {onRetrySeatSubscription ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isCheckingSeatSubscription}
                    onClick={onRetrySeatSubscription}
                  >
                    Retry seat status
                  </Button>
                ) : null}
              </>
            ) : (
              <p className="type-label text-muted-foreground">
                Kilo Pass for Organizations is added to a paid seat subscription. Subscribe to seats
                first, then add Kilo Pass.
              </p>
            )}
            {availableDetails}
          </div>
        ) : (
          availableDetails
        )
      }
    />
  );
}
