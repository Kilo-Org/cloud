'use client';

import type { ReactNode } from 'react';
import { Check, Loader2 } from 'lucide-react';

import { KiloPassIcon } from '@/components/icons/KiloPassIcon';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KILO_PASS_TIER_CONFIG } from '@kilocode/web-shared/lib/kilo-pass/constants';
import { cn } from '@/lib/utils';

import { KiloPassTierCard } from './KiloPassTierCard';
import { getMonthlyBonusPreview } from './utils';

export function KiloPassSubscribeCard(props: {
  cadence: KiloPassCadence;
  setCadence: (cadence: KiloPassCadence) => void;
  pending: boolean;
  showFirstMonthPromo?: boolean;
  showHeader?: boolean;
  headerAction?: ReactNode;
  unframed?: boolean;
  className?: string;
  contentClassName?: string;
  recommendedTier: KiloPassTier | null;
  onSelectTier: (tier: KiloPassTier) => void;
}) {
  const {
    cadence,
    setCadence,
    pending,
    showFirstMonthPromo = false,
    showHeader = true,
    headerAction,
    unframed = false,
    className,
    contentClassName,
    recommendedTier,
    onSelectTier,
  } = props;

  const tiers = Object.keys(KILO_PASS_TIER_CONFIG) as KiloPassTier[];
  // Without usage history there is no computed recommendation; keep a single
  // primary CTA on the middle tier so the pricing hierarchy stays intact, label
  // it as the default popular choice, and reserve "Recommended" for a
  // computed recommendation.
  const hasRecommendation = recommendedTier != null;
  const primaryTier = recommendedTier ?? KiloPassTier.Tier49;
  const subscriptionStartedAtIso = new Date().toISOString();
  const { welcomeDescription } = getMonthlyBonusPreview({
    tier: KiloPassTier.Tier19,
    isFirstTimeSubscriberEver: showFirstMonthPromo,
    subscriptionStartedAtIso,
  });

  const monthlyPromoDescription =
    cadence === KiloPassCadence.Monthly && showFirstMonthPromo ? welcomeDescription : null;
  const cadenceOptions = [
    { value: KiloPassCadence.Monthly, label: 'Monthly' },
    { value: KiloPassCadence.Yearly, label: 'Yearly' },
  ] as const;

  const content = (
    <div className={cn('grid gap-5', contentClassName)}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-muted-foreground text-sm">Billing cadence</div>
        <div
          role="group"
          aria-label="Billing cadence"
          className="border-border bg-surface-inset flex w-full items-center gap-1 rounded-lg border p-1 sm:w-56"
        >
          {cadenceOptions.map(option => (
            <Button
              key={option.value}
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              aria-pressed={cadence === option.value}
              onClick={() => setCadence(option.value)}
              className={cn(
                'h-11 flex-1 rounded-md border px-3 text-xs font-semibold transition motion-reduce:transition-none sm:h-8',
                cadence === option.value
                  ? 'border-border-strong bg-surface-selected text-foreground hover:bg-surface-selected hover:text-foreground'
                  : 'text-muted-foreground hover:text-foreground border-transparent hover:bg-white/5'
              )}
            >
              {option.label}
            </Button>
          ))}
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-3 lg:gap-5">
        {tiers.map(tier => (
          <KiloPassTierCard
            key={tier}
            tier={tier}
            cadence={cadence}
            pending={pending}
            showFirstMonthPromo={showFirstMonthPromo}
            subscriptionStartedAtIso={subscriptionStartedAtIso}
            isRecommended={tier === recommendedTier}
            isPrimary={tier === primaryTier}
            badgeLabel={!hasRecommendation && tier === primaryTier ? 'Most popular' : undefined}
            onSelect={onSelectTier}
          />
        ))}
      </div>

      <div className="space-y-2 text-xs">
        <div className="text-muted-foreground flex items-start gap-2">
          <Check className="mt-0.5 size-4 flex-none text-emerald-400" />
          <span>Your payment converts 1:1 into credits that are added to your balance</span>
        </div>
        <div className="text-muted-foreground flex items-start gap-2">
          <Check className="mt-0.5 size-4 flex-none text-emerald-400" />
          <span>
            Earn free bonus credits after using your paid credits each month. Unused free bonus
            credits expire every month.
          </span>
        </div>
        {monthlyPromoDescription && (
          <div className="text-muted-foreground flex items-start gap-2">
            <Check className="mt-0.5 size-4 flex-none text-emerald-400" />
            <span>{monthlyPromoDescription}</span>
          </div>
        )}
      </div>
    </div>
  );

  if (unframed) {
    return content;
  }

  return (
    <Card className={cn('w-full overflow-hidden rounded-xl', className)}>
      {showHeader ? (
        <CardHeader>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <CardTitle className="flex items-center gap-2">
              <span className="bg-muted/40 ring-border/60 grid size-9 place-items-center rounded-lg ring-1">
                <KiloPassIcon className="size-5" />
              </span>

              <span className="leading-none">
                <span className="block text-base">Kilo Pass</span>
                <span className="text-muted-foreground block text-sm font-normal">
                  Unlock up to <span className="text-emerald-300/90">50% free credits</span>.
                  Checkout securely with Stripe.
                </span>
              </span>
            </CardTitle>

            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
              {headerAction}
              {pending ? (
                <Badge variant="secondary" className="gap-1.5">
                  <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                  Processing
                </Badge>
              ) : null}
            </div>
          </div>
        </CardHeader>
      ) : null}
      <CardContent className={cn('pt-4', !showHeader && 'p-0 pt-0')}>{content}</CardContent>
    </Card>
  );
}
