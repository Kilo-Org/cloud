'use client';

import { Calendar } from 'lucide-react';

import { formatDollars, formatIsoDateString_UsaDateOnlyFormat, cn } from '@/lib/utils';

import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';
import type { KiloPassSubscription } from './kiloPassSubscription';
import {
  computeCurrentPeriodBonusModel,
  computeRenewInfoRowModel,
  computeUsageProgressModel,
} from './KiloPassActiveSubscriptionCard.logic';

type UsageProgressSubscription = Pick<
  KiloPassSubscription,
  | 'currentPeriodBaseCreditsUsd'
  | 'currentPeriodUsageUsd'
  | 'currentPeriodBonus'
  | 'isBonusUnlocked'
  | 'isBonusAvailableToUnlock'
>;

export function KiloPassUsageProgress({
  subscription,
}: {
  subscription: UsageProgressSubscription;
}) {
  const baseUsd = subscription.currentPeriodBaseCreditsUsd;
  const usageUsd = subscription.currentPeriodUsageUsd;
  // Bonus for the *current* period: the actual granted amount once issued (a
  // referral bonus replaces the normal bonus), the projection while available.
  const bonus = computeCurrentPeriodBonusModel(subscription.currentPeriodBonus);
  if (!bonus) return null;

  const model = computeUsageProgressModel({
    baseUsd,
    usageUsd,
    bonusUsd: bonus.amountUsd,
    isBonusUnlocked: subscription.isBonusUnlocked,
    isBonusAvailableToUnlock: subscription.isBonusAvailableToUnlock,
  });
  if (!model) return null;

  return (
    <div className="bg-muted/20 border-border/60 grid gap-3 rounded-lg border p-3">
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="text-muted-foreground">This month&apos;s usage</span>
        <span className={cn('font-mono font-semibold', model.statusClass)}>
          {formatDollars(model.nonNegativeUsageUsd)} / {formatDollars(model.totalAvailableUsd)}
        </span>
      </div>

      <div className="space-y-2">
        <div className="bg-muted/50 relative h-3 overflow-visible rounded-full">
          <div
            className="absolute inset-y-0 left-0 opacity-40"
            style={{
              width: `${model.pctOfBaseInTotal}%`,
              background: 'rgba(245,158,11,0.20)',
            }}
          />
          <div
            className="absolute inset-y-0 opacity-40"
            style={{
              left: `${model.pctOfBaseInTotal}%`,
              width: `${100 - model.pctOfBaseInTotal}%`,
              background: 'rgba(16,185,129,0.20)',
            }}
          />

          <div
            className="absolute inset-y-0 left-0 rounded-l-full bg-linear-to-r from-amber-500 to-amber-300 transition-[width]"
            style={{ width: `${model.paidFillPct}%` }}
          />

          <div
            className="absolute inset-y-0 rounded-r-full bg-linear-to-r from-emerald-500 to-emerald-300 transition-[width]"
            style={{ left: `${model.pctOfBaseInTotal}%`, width: `${model.bonusFillPct}%` }}
          />

          <div
            className="absolute top-full mt-0.5 h-1.5 w-0.5 rounded bg-white/40"
            style={{ left: `calc(${model.pctOfBaseInTotal}% - 1px)` }}
          />
        </div>

        <div className="relative h-4">
          <span
            className="absolute -translate-x-1/2 font-mono text-xs font-semibold text-amber-300"
            style={{ left: `${model.pctOfBaseInTotal}%` }}
          >
            {formatDollars(model.baseUsd)}
          </span>
          <span className="absolute right-0 font-mono text-xs font-semibold text-emerald-300">
            {formatDollars(model.bonusUsd)}
          </span>
        </div>

        <div className="text-muted-foreground flex items-center justify-between text-xs">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-sm bg-amber-400/80" />
            Paid
          </div>
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-sm bg-emerald-400/80" />
            {bonus.label}
          </div>
        </div>
      </div>
    </div>
  );
}

function DateRow({ label, dateLabel }: { label: string; dateLabel: string }) {
  return (
    <div className="bg-muted/20 border-border/60 flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm">
      <div className="flex items-start gap-2">
        <Calendar className="mt-0.5 h-4 w-4 text-white/40" />
        <div className="text-muted-foreground">{label}</div>
      </div>
      <span className="text-muted-foreground">{dateLabel}</span>
    </div>
  );
}

export function KiloPassRenewInfoRows({
  subscription,
  isPendingCancellation,
  variant,
}: {
  subscription: KiloPassSubscription;
  isPendingCancellation: boolean;
  variant: 'inline' | 'stacked';
}) {
  const rows = computeRenewInfoRowModel({
    subscription,
    isPendingCancellation,
    isPaused: subscription.status === 'paused',
    resumesAtIso: subscription.resumesAt,
    scheduledChange: subscription.scheduledChange,
  });

  if (rows.length === 0) return null;

  return (
    <>
      {rows.map(row => {
        if (row.kind === 'paused_until') {
          const dateLabel = formatIsoDateString_UsaDateOnlyFormat(row.resumesAtIso);
          return (
            <DateRow
              key={`paused_until:${row.resumesAtIso}`}
              label="Paused until"
              dateLabel={dateLabel}
            />
          );
        }

        const dateLabel = formatIsoDateString_UsaDateOnlyFormat(row.refillAtIso);

        if (row.kind === 'active_until') {
          return (
            <DateRow
              key={`active_until:${row.refillAtIso}`}
              label="Active until"
              dateLabel={dateLabel}
            />
          );
        }

        if (variant === 'stacked') {
          return (
            <div
              key={`renews_and_adds_bonus:${row.refillAtIso}`}
              className="bg-muted/20 border-border/60 rounded-lg border px-3 py-2 text-sm"
            >
              <div className="flex items-start gap-2">
                <Calendar className="mt-0.5 h-4 w-4 text-white/40" />
                <div className="text-muted-foreground">
                  <div>
                    {row.labelPrefix}: <span className="text-foreground">{dateLabel}</span>
                  </div>
                  <div className="mt-1">
                    Adds{' '}
                    <span className="font-mono font-semibold text-amber-300">
                      {formatDollars(row.baseUsd)}
                    </span>{' '}
                    paid +{' '}
                    <span className="font-mono font-semibold text-emerald-300">
                      {formatDollars(row.bonusUsd)}
                    </span>{' '}
                    free bonus credits
                  </div>
                </div>
              </div>
            </div>
          );
        }

        return (
          <div
            key={`renews_and_adds_bonus:${row.refillAtIso}`}
            className="bg-muted/20 border-border/60 flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm"
          >
            <div className="flex items-start gap-2">
              <Calendar className="mt-0.5 h-4 w-4 text-white/40" />
              <div className="text-muted-foreground">
                {row.labelPrefix}:{' '}
                <span className="font-mono font-semibold text-amber-300">
                  {formatDollars(row.baseUsd)}
                </span>{' '}
                paid + up to{' '}
                <span className="font-mono font-semibold text-emerald-300">
                  {formatDollars(row.bonusUsd)}
                </span>{' '}
                bonus credits
              </div>
            </div>
            <span className="text-muted-foreground">{dateLabel}</span>
          </div>
        );
      })}
    </>
  );
}

type BonusClarificationSubscription = Pick<
  KiloPassSubscription,
  | 'cadence'
  | 'status'
  | 'isBonusUnlocked'
  | 'isBonusAvailableToUnlock'
  | 'refillAt'
  | 'nextBillingAt'
>;

export function KiloPassBonusClarification({
  subscription,
  isEnded = false,
  includeWillExpireWithoutDate = true,
}: {
  subscription: BonusClarificationSubscription;
  isEnded?: boolean;
  includeWillExpireWithoutDate?: boolean;
}) {
  if (isEnded) return null;

  const expiresAt = subscription.refillAt ?? subscription.nextBillingAt;
  const expiresAtLabel = expiresAt ? formatIsoDateString_UsaDateOnlyFormat(expiresAt) : null;

  if (subscription.cadence !== KiloPassCadence.Monthly) return null;

  if (subscription.status === 'paused') {
    return (
      <div className="text-muted-foreground text-xs">
        Free bonus credits are not renewed while your subscription is paused; monthly credits resume
        when the subscription resumes.
      </div>
    );
  }

  if (!subscription.isBonusUnlocked && !subscription.isBonusAvailableToUnlock) return null;

  return (
    <div className="text-muted-foreground text-xs">
      Free bonus credits are earned after using the month&apos;s paid credits. Unused free bonus
      credits do not roll over
      {expiresAtLabel
        ? ` and will expire on ${expiresAtLabel}.`
        : includeWillExpireWithoutDate
          ? ' and will expire.'
          : '.'}
    </div>
  );
}
