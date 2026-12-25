'use client';

import React, { useEffect, type ReactNode } from 'react';
import Link from 'next/link';
import { CalendarDays, Gift, History, Info, Sparkles } from 'lucide-react';
import { usePostHog } from 'posthog-js/react';
import type { inferRouterOutputs } from '@trpc/server';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  KILO_PASS_TIER_CONFIG,
  type KiloPassTier,
  isKiloPassSubscriptionEndedStatus,
} from '@kilocode/app-shared/commerce';
import {
  ImpactReferralBeneficiaryRole,
  ImpactReferralRewardStatus,
} from '@kilocode/db/schema-types';
import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';
import type { RootRouter } from '@/routers/root-router';
import { formatIsoDateString_UsaDateOnlyFormat } from '@/lib/utils';

const SHARE_WIDGET_ANCHOR_ID = 'kilo-pass-referral-share';

type KiloPassReferralRewardSummaryOutput =
  inferRouterOutputs<RootRouter>['kiloPass']['getReferralRewardSummary'];

export type KiloPassReferralSubscriptionContext =
  KiloPassReferralRewardSummaryOutput['subscriptionContext'];

export type KiloPassReferralRewardStatus = ImpactReferralRewardStatus;

export type KiloPassReferralRewardSummary = Omit<
  KiloPassReferralRewardSummaryOutput,
  'subscriptionContext'
>;

type KiloPassReferralPageContentProps = {
  summary: KiloPassReferralRewardSummary | null;
  subscriptionContext?: KiloPassReferralSubscriptionContext;
  isSubscriptionContextLoading?: boolean;
  isLoading?: boolean;
  errorMessage?: string | null;
  children?: ReactNode;
};

type StatusPresentation = {
  label: string;
  className: string;
};

type EligibilityPresentation = {
  title: string;
  description: string | null;
  details: string | null;
  action: {
    href: string;
    label: string;
  } | null;
};

const usdFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function formatUsd(amount: number): string {
  return usdFormatter.format(amount);
}

function formatTier(tier: string | null): string {
  if (tier && Object.hasOwn(KILO_PASS_TIER_CONFIG, tier)) {
    return `$${KILO_PASS_TIER_CONFIG[tier as KiloPassTier].monthlyPriceUsd} monthly tier`;
  }
  return 'monthly tier';
}

function roleLabel(role: ImpactReferralBeneficiaryRole): string {
  switch (role) {
    case ImpactReferralBeneficiaryRole.Referrer:
      return 'Referral you shared';
    case ImpactReferralBeneficiaryRole.Referee:
      return 'Referral you used';
    default: {
      const exhaustive: never = role;
      return exhaustive;
    }
  }
}

function rewardStatusPresentation(status: KiloPassReferralRewardStatus): StatusPresentation {
  switch (status) {
    case ImpactReferralRewardStatus.Applied:
      return {
        label: 'Applied',
        className: 'bg-emerald-500/20 text-emerald-400 ring-emerald-500/20',
      };
    case ImpactReferralRewardStatus.Earned:
    case ImpactReferralRewardStatus.Pending:
      return {
        label: 'Pending, applies automatically at future eligible monthly issuance',
        className: 'bg-yellow-500/20 text-yellow-400 ring-yellow-500/20',
      };
    case ImpactReferralRewardStatus.Expired:
      return {
        label: 'Expired',
        className: 'bg-zinc-500/20 text-zinc-400 ring-zinc-500/20',
      };
    case ImpactReferralRewardStatus.Canceled:
      return {
        label: 'Canceled',
        className: 'bg-zinc-500/20 text-zinc-400 ring-zinc-500/20',
      };
    case ImpactReferralRewardStatus.Reversed:
      return {
        label: 'Reversed',
        className: 'bg-red-500/20 text-red-400 ring-red-500/20',
      };
    case ImpactReferralRewardStatus.ReviewRequired:
      return {
        label: 'Needs review',
        className: 'bg-orange-500/20 text-orange-400 ring-orange-500/20',
      };
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

export function getKiloPassReferralEligibilityPresentation(
  subscriptionContext: KiloPassReferralSubscriptionContext
): EligibilityPresentation {
  if (!subscriptionContext || isKiloPassSubscriptionEndedStatus(subscriptionContext.status)) {
    return {
      title: 'Any Kilo user can refer! Redeem your reward with an active Kilo Pass.',
      description: null,
      details:
        'Each reward applies automatically to your next eligible monthly credit bonus when you have an active monthly Kilo Pass.',
      action: {
        href: '/subscriptions#kilo-pass',
        label: 'Choose monthly Kilo Pass',
      },
    };
  }

  if (subscriptionContext.cadence === KiloPassCadence.Yearly) {
    return {
      title: 'Annual subscription cannot consume reward',
      description:
        'You can keep sharing and earning. Pending rewards apply automatically only to a future eligible personal monthly Kilo Pass base issuance.',
      details: null,
      action: {
        href: '/subscriptions/kilo-pass',
        label: 'Manage subscription',
      },
    };
  }

  if (subscriptionContext.cancelAtPeriodEnd || subscriptionContext.status === 'paused') {
    return {
      title: 'Canceling or paused subscription needs future eligible issuance',
      description:
        'You can keep sharing. Earned rewards stay pending until your monthly Kilo Pass resumes or renews with an eligible base issuance, then the oldest pending reward applies automatically.',
      details: null,
      action: {
        href: '/subscriptions/kilo-pass',
        label: 'Manage subscription',
      },
    };
  }

  if (subscriptionContext.status !== 'active') {
    return {
      title: 'Pending until monthly subscription resumes or activates',
      description:
        'You can keep sharing. Earned rewards stay pending until an eligible personal monthly Kilo Pass base issuance is created, then the oldest pending reward applies automatically.',
      details: null,
      action: {
        href: '/subscriptions/kilo-pass',
        label: 'Manage subscription',
      },
    };
  }

  return {
    title: 'Ready for future eligible monthly issuance',
    description:
      'You can share now. Earned rewards stay pending until the next eligible personal monthly Kilo Pass base issuance, then the oldest pending reward applies automatically.',
    details: null,
    action: null,
  };
}

export function KiloPassReferralPageContent({
  summary,
  subscriptionContext = null,
  isSubscriptionContextLoading = false,
  isLoading = false,
  errorMessage,
  children,
}: KiloPassReferralPageContentProps) {
  const posthog = usePostHog();

  useEffect(() => {
    posthog?.capture('kilo_pass_referral_page_viewed');
  }, [posthog]);

  return (
    <div className="container m-auto flex w-full max-w-[1140px] flex-col gap-6 p-4 md:p-6">
      <div className="space-y-2">
        <div className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
          <Gift className="size-4" aria-hidden="true" />
          Kilo Pass referrals
        </div>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="space-y-2">
            <h1 className="text-3xl font-bold tracking-tight">Earn Kilo Pass referral bonuses</h1>
            <p className="max-w-3xl text-sm leading-6 text-muted-foreground">
              Share Kilo Pass with someone else. When a brand-new Kilo user completes their first
              eligible paid personal monthly Kilo Pass purchase, you both earn a 50% monthly Kilo
              Pass bonus. Earned rewards stay pending and apply automatically to future eligible
              monthly base issuances.
            </p>
          </div>
          <Button asChild variant="outline">
            <Link href="/subscriptions#kilo-pass">Back to Kilo Pass</Link>
          </Button>
        </div>
      </div>

      <Card>
        <CardContent className="space-y-6 p-6">
          <section
            id={SHARE_WIDGET_ANCHOR_ID}
            aria-label="Kilo Pass referral sharing"
            className="rounded-lg border border-border bg-input/30 p-4"
          >
            {children ?? (
              <output className="block text-sm text-muted-foreground">
                Loading Kilo Pass referral sharing…
              </output>
            )}
          </section>

          <KiloPassReferralEligibility
            subscriptionContext={subscriptionContext}
            isLoading={isSubscriptionContextLoading}
          />

          {isLoading ? (
            <output className="block border-t border-border pt-6 text-sm text-muted-foreground">
              Loading Kilo Pass referral rewards…
            </output>
          ) : errorMessage ? (
            <div className="border-t border-border pt-6">
              <Alert variant="destructive" role="alert">
                <AlertTitle>Kilo Pass referral rewards are unavailable</AlertTitle>
                <AlertDescription>{errorMessage || 'Try again in a minute.'}</AlertDescription>
              </Alert>
            </div>
          ) : summary ? (
            <KiloPassReferralSummary summary={summary} />
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

function KiloPassReferralEligibility({
  subscriptionContext,
  isLoading,
}: {
  subscriptionContext: KiloPassReferralSubscriptionContext;
  isLoading: boolean;
}) {
  if (isLoading) {
    return (
      <section
        aria-labelledby="kilo-pass-referral-eligibility-heading"
        className="rounded-lg border border-border bg-input/20 p-4"
      >
        <h2 id="kilo-pass-referral-eligibility-heading" className="text-sm font-semibold">
          Checking Kilo Pass status
        </h2>
        <output className="mt-1.5 block text-sm text-muted-foreground">
          Loading referral reward eligibility…
        </output>
      </section>
    );
  }

  const presentation = getKiloPassReferralEligibilityPresentation(subscriptionContext);

  return (
    <section
      aria-labelledby="kilo-pass-referral-eligibility-heading"
      className="flex flex-col gap-3 rounded-lg border border-border bg-input/20 p-4 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="space-y-1.5">
        <div className="flex max-w-3xl items-start gap-1.5">
          <h2 id="kilo-pass-referral-eligibility-heading" className="min-w-0 text-sm font-semibold">
            {presentation.title}
          </h2>
          {presentation.details ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="More info: Kilo Pass referral reward mechanics"
                  className="mt-0.5 rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Info className="size-3.5" aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent className="max-w-80 text-left text-balance">
                {presentation.details}
              </TooltipContent>
            </Tooltip>
          ) : null}
        </div>
        {presentation.description ? (
          <p className="max-w-3xl text-sm leading-6 text-muted-foreground">
            {presentation.description}
          </p>
        ) : null}
      </div>
      {presentation.action ? (
        <Button asChild variant="outline" className="shrink-0 sm:self-center">
          <Link href={presentation.action.href}>{presentation.action.label}</Link>
        </Button>
      ) : null}
    </section>
  );
}

function KiloPassReferralSummary({ summary }: { summary: KiloPassReferralRewardSummary }) {
  return (
    <section
      aria-labelledby="kilo-pass-referral-summary-heading"
      className="space-y-6 border-t border-border pt-6"
    >
      <div className="space-y-1.5">
        <h2 id="kilo-pass-referral-summary-heading" className="font-semibold tracking-tight">
          Reward summary
        </h2>
        <p className="text-sm text-muted-foreground">
          Track pending referral bonuses and applied Kilo Pass referral reward history.
        </p>
      </div>

      {summary.referrerCap.reached ? (
        <div className="flex flex-col gap-2 rounded-lg border border-yellow-500/20 bg-yellow-500/10 p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="font-medium text-yellow-400">Cap reached</div>
            <div className="text-muted-foreground">
              {summary.referrerCap.grantedRewards} of {summary.referrerCap.limit} referrer rewards
              granted. You can keep sharing; eligible referees can still earn their reward, but you
              will not earn another referrer reward.
            </div>
          </div>
        </div>
      ) : null}

      <div className="grid gap-3 md:grid-cols-3">
        <SummaryTile label="Total rewards" value={String(summary.totals.totalRewards)} />
        <SummaryTile
          label="Pending rewards"
          value={String(summary.totals.pendingRewards)}
          info="Pending rewards apply automatically to future eligible monthly Kilo Pass base issuances."
          indicator={summary.totals.pendingRewards > 0 ? 'warning' : undefined}
        />
        <SummaryTile label="Applied rewards" value={String(summary.totals.appliedRewards)} />
        <SummaryTile
          label="Total bonus value"
          value={formatUsd(summary.totals.totalRewardAmountUsd)}
        />
        <SummaryTile
          label="Pending bonus value"
          value={formatUsd(summary.totals.pendingRewardAmountUsd)}
        />
        <SummaryTile
          label="Applied bonus value"
          value={formatUsd(summary.totals.appliedRewardAmountUsd)}
        />
      </div>

      <section aria-labelledby="kilo-pass-rewards-heading" className="space-y-3">
        <h3 id="kilo-pass-rewards-heading" className="text-sm font-semibold text-foreground">
          Reward history
        </h3>
        {summary.rewards.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
            No Kilo Pass referral rewards yet.{' '}
            <a
              href={`#${SHARE_WIDGET_ANCHOR_ID}`}
              className="rounded-sm text-foreground underline decoration-foreground/35 underline-offset-2 hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Share your referral link
            </a>{' '}
            to earn a future monthly bonus that stays pending until it applies automatically.
          </div>
        ) : (
          <div className="divide-y divide-border rounded-lg border border-border">
            {summary.rewards.map(reward => (
              <RewardRow key={reward.id} reward={reward} />
            ))}
          </div>
        )}
      </section>
    </section>
  );
}

type IndicatorTone = 'warning';

function SummaryTile({
  label,
  value,
  info,
  indicator,
}: {
  label: string;
  value: string;
  info?: string;
  indicator?: IndicatorTone;
}) {
  return (
    <div className="rounded-lg border border-border bg-input/30 px-3 py-2.5">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {indicator === 'warning' ? (
          <span
            className="size-1.5 rounded-full bg-yellow-500"
            aria-hidden="true"
            data-testid="summary-indicator-warning"
          />
        ) : null}
        <span>{label}</span>
        {info ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={`More info: ${label}`}
                className="rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Info className="size-3" aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent>{info}</TooltipContent>
          </Tooltip>
        ) : null}
      </div>
      <div className="mt-1 font-mono text-2xl font-semibold leading-none tabular-nums text-foreground">
        {value}
      </div>
    </div>
  );
}

function RewardRow({ reward }: { reward: KiloPassReferralRewardSummary['rewards'][number] }) {
  const status = rewardStatusPresentation(reward.status);
  return (
    <div className="grid gap-3 p-3 text-sm lg:grid-cols-[1.1fr_1.2fr_1.4fr] lg:items-start">
      <div className="space-y-1">
        <div className="font-medium text-foreground">{roleLabel(reward.role)}</div>
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Sparkles className="size-3" aria-hidden="true" />
          <span>{formatTier(reward.sourceTier)}</span>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span
          className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ${status.className}`}
        >
          {status.label}
        </span>
        <span className="text-xs text-muted-foreground" aria-hidden="true">
          ·
        </span>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {formatUsd(reward.rewardAmountUsd)}
        </span>
      </div>
      <div className="space-y-1 text-xs text-muted-foreground">
        <div className="flex items-center gap-1.5">
          <History className="size-3" aria-hidden="true" />
          <span>
            Earned{' '}
            <span className="font-mono tabular-nums">
              {formatIsoDateString_UsaDateOnlyFormat(reward.earnedAt)}
            </span>
          </span>
        </div>
        {reward.appliedAt ? (
          <div className="flex items-center gap-1.5">
            <CalendarDays className="size-3" aria-hidden="true" />
            <span>
              Applied{' '}
              <span className="font-mono tabular-nums">
                {formatIsoDateString_UsaDateOnlyFormat(reward.appliedAt)}
              </span>
            </span>
          </div>
        ) : reward.expiresAt ? (
          <div>
            Expires{' '}
            <span className="font-mono tabular-nums">
              {formatIsoDateString_UsaDateOnlyFormat(reward.expiresAt)}
            </span>
          </div>
        ) : reward.status === ImpactReferralRewardStatus.ReviewRequired ? (
          <div>Support review required before this reward changes.</div>
        ) : (
          <div>
            Oldest pending reward applies automatically when an eligible issuance is created.
          </div>
        )}
      </div>
    </div>
  );
}
