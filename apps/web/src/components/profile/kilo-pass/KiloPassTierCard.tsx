'use client';

import { ArrowRight, Check } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { KILO_PASS_TIER_CONFIG } from '@kilocode/web-shared/lib/kilo-pass/constants';
import { cn } from '@/lib/utils';

import { KiloPassBonusRampDialog } from './KiloPassBonusRampDialog';
import {
  formatPercent,
  getBaseCreditsLabel,
  getMonthlyBonusPreview,
  getYearlyMonthlyBonusLabel,
} from './utils';
import type { KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { getKiloPassTierDisplayName } from '@kilocode/app-shared/commerce';
import { formatKiloPassCadenceLabel } from '@/components/subscriptions/helpers';
import { CreditExpiryNotice } from '@/components/payment/CreditExpiryNotice';

export function KiloPassTierCard(props: {
  tier: KiloPassTier;
  cadence: KiloPassCadence;
  pending: boolean;
  showFirstMonthPromo?: boolean;
  subscriptionStartedAtIso: string;
  isRecommended: boolean;
  isPrimary?: boolean;
  badgeLabel?: string;
  onSelect: (tier: KiloPassTier) => void;
}) {
  const {
    tier,
    cadence,
    pending,
    showFirstMonthPromo = false,
    subscriptionStartedAtIso,
    isRecommended,
    isPrimary = isRecommended,
    badgeLabel,
    onSelect,
  } = props;
  const resolvedBadgeLabel = isRecommended ? 'Recommended' : badgeLabel;
  const config = KILO_PASS_TIER_CONFIG[tier];
  const { firstMonthPercent, secondMonthPercent } = getMonthlyBonusPreview({
    tier,
    isFirstTimeSubscriberEver: showFirstMonthPromo,
    subscriptionStartedAtIso,
  });
  const handleSelect = () => {
    if (pending) return;
    onSelect(tier);
  };
  const priceLabel =
    cadence === KiloPassCadence.Monthly
      ? `$${config.monthlyPriceUsd}`
      : `$${config.monthlyPriceUsd * 12}`;
  const cadenceLabel = cadence === KiloPassCadence.Monthly ? '/month' : '/year';

  return (
    <div
      className={cn(
        'bg-surface-inset relative flex h-full flex-col rounded-xl p-4 text-left',
        isPrimary && 'ring-border-strong ring-1',
        pending ? 'cursor-not-allowed opacity-70' : 'cursor-default'
      )}
    >
      {resolvedBadgeLabel && (
        <Badge
          variant="secondary"
          className="absolute -top-2 left-1/2 -translate-x-1/2 rounded-full px-3"
        >
          {resolvedBadgeLabel}
        </Badge>
      )}

      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-sm font-semibold">{getKiloPassTierDisplayName(tier)}</div>
        </div>
        <div className="text-muted-foreground mt-0.5 text-xs">
          {formatKiloPassCadenceLabel(cadence)}
        </div>
      </div>

      <div className="mt-3 flex items-baseline gap-1">
        <div className="text-foreground text-2xl font-semibold tabular-nums">{priceLabel}</div>
        <div className="text-muted-foreground text-xs">{cadenceLabel}</div>
      </div>

      <div className="mt-4 flex-1 space-y-2">
        {cadence === KiloPassCadence.Monthly ? (
          <>
            <div className="text-muted-foreground flex items-start gap-2 text-xs leading-5">
              <Check className="mt-0.5 size-3.5 flex-none text-emerald-400" />
              <span>
                Includes <span className="text-amber-300">{getBaseCreditsLabel({ tier })}</span>{' '}
                paid credits
              </span>
            </div>

            <div className="text-muted-foreground flex items-start gap-2 text-xs leading-5">
              <Check className="mt-0.5 size-3.5 flex-none text-emerald-400" />
              <span className="flex-1">
                Up to{' '}
                <span className="text-emerald-300">
                  {formatPercent(config.monthlyCapBonusPercent)}
                </span>{' '}
                free bonus credits
              </span>
              <KiloPassBonusRampDialog
                tier={tier}
                showFirstMonthPromo={showFirstMonthPromo}
                subscriptionStartedAtIso={subscriptionStartedAtIso}
              />
            </div>

            {showFirstMonthPromo && (
              <div className="text-xs leading-5 text-emerald-300">
                Month 1: +{formatPercent(firstMonthPercent)}; month 2: +
                {formatPercent(secondMonthPercent)} free bonus credits
              </div>
            )}
          </>
        ) : (
          <>
            <div className="text-muted-foreground flex items-start gap-2 text-xs leading-5">
              <Check className="mt-0.5 size-3.5 flex-none text-emerald-400" />
              <span>
                Includes <span className="text-amber-300">{getBaseCreditsLabel({ tier })}</span>{' '}
                pass credits
              </span>
            </div>
            <div className="text-muted-foreground flex items-start gap-2 text-xs leading-5">
              <Check className="mt-0.5 size-3.5 flex-none text-emerald-400" />
              <span>
                Includes{' '}
                <span className="text-emerald-300">{getYearlyMonthlyBonusLabel(tier)}</span> bonus
                credits
              </span>
            </div>
          </>
        )}
      </div>

      <div className="mt-4">
        <div className="mb-3">
          <CreditExpiryNotice purchase="pass" />
        </div>
        <Button
          type="button"
          variant={isPrimary ? 'default' : 'secondary'}
          onClick={handleSelect}
          disabled={pending}
          className="h-11 w-full sm:h-9"
        >
          Buy now
          <ArrowRight />
        </Button>
      </div>
    </div>
  );
}
