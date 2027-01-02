'use client';

import { Calendar, ExternalLink, Info, Settings } from 'lucide-react';
import { useRef, useState } from 'react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { SubscriptionStatusBadge } from '@/components/subscriptions/SubscriptionStatusBadge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { KiloPassIcon } from '@/components/icons/KiloPassIcon';
import { formatIsoDateString_UsaDateOnlyFormat } from '@/lib/utils';
import Link from 'next/link';
import { dayjs } from '@kilocode/web-shared/lib/kilo-pass/dayjs';

import { KiloPassReferralButton } from '@/components/referrals/KiloPassReferralButton';

import { KiloPassSubscriptionSettingsModal } from './KiloPassSubscriptionSettingsModal';
import type { KiloPassSubscription } from './kiloPassSubscription';
import {
  KiloPassSubscriptionInfoProvider,
  useKiloPassSubscriptionInfo,
} from './useKiloPassSubscriptionInfo';
import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { getKiloPassTierDisplayName } from '@kilocode/app-shared/commerce';
import { formatKiloPassCadenceLabel } from '@/components/subscriptions/helpers';
import { computeNextBillingDateRowDateLabel } from './KiloPassActiveSubscriptionCard.logic';
import {
  KiloPassBonusClarification,
  KiloPassRenewInfoRows,
  KiloPassUsageProgress,
} from './KiloPassUsageSummary';
import { getKiloPassProviderManagementModel } from './kiloPassManagementAction';

export function KiloPassActiveSubscriptionCard(props: { subscription: KiloPassSubscription }) {
  return (
    <KiloPassSubscriptionInfoProvider subscription={props.subscription}>
      <Card className="border-border/60 w-full overflow-hidden rounded-xl shadow-sm">
        <CardHeader>
          <HeaderRow />
        </CardHeader>

        <CardContent className="grid gap-3 pt-4">
          <Alerts />
          <UsageProgressOrBonusUnlocked />
          <RenewInfoRow />
          <NextBillingDateRow />
          <BottomClarification />
          <Link
            href="/credits"
            className="text-muted-foreground text-xs underline underline-offset-4"
          >
            View credit balances and expiration dates
          </Link>
        </CardContent>
      </Card>
    </KiloPassSubscriptionInfoProvider>
  );
}

function RenewInfoRow() {
  const { subscription, view } = useKiloPassSubscriptionInfo();

  return (
    <KiloPassRenewInfoRows
      subscription={subscription}
      isPendingCancellation={Boolean(view.pendingCancellation)}
      variant="inline"
    />
  );
}

function HeaderRow() {
  const { subscription, view } = useKiloPassSubscriptionInfo();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const headerRef = useRef<HTMLDivElement>(null);
  const providerManagement = getKiloPassProviderManagementModel(subscription.paymentProvider);

  return (
    <div
      ref={headerRef}
      tabIndex={-1}
      className="flex items-start justify-between gap-3 outline-none"
    >
      <CardTitle className="flex items-center gap-2">
        <span className="grid h-9 w-9 place-items-center rounded-lg bg-linear-to-br from-amber-500/30 to-amber-300/10 ring-1 ring-amber-400/25">
          <KiloPassIcon className="h-5 w-5 text-amber-300" />
        </span>
        <span className="leading-none">
          <span className="flex flex-wrap items-center gap-2">
            <span className="block text-base">Kilo Pass</span>
            <SubscriptionStatusBadge status={view.status.kind} />
          </span>
          <span className="text-muted-foreground block text-sm font-normal">
            {view.header.tierLabel} • {view.header.cadenceLabel}
          </span>
        </span>
      </CardTitle>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <KiloPassReferralButton source="kilo_pass_active_subscription_card" />
        {providerManagement.externalManagementAction ? (
          <Button asChild variant="outline" size="icon" className="h-9 w-9">
            <a
              href={providerManagement.externalManagementAction.url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={providerManagement.externalManagementAction.label}
            >
              <ExternalLink className="h-4 w-4" />
            </a>
          </Button>
        ) : providerManagement.canUseWebControls ? (
          <Button
            variant="outline"
            size="icon"
            className="h-9 w-9"
            aria-label="Manage Kilo Pass subscription"
            onClick={() => setSettingsOpen(true)}
          >
            <Settings className="h-4 w-4" />
          </Button>
        ) : providerManagement.providerManagedCopy ? (
          <span className="text-muted-foreground hidden text-xs sm:inline">
            {providerManagement.providerManagedCopy}
          </span>
        ) : null}
      </div>

      {providerManagement.canUseWebControls ? (
        <KiloPassSubscriptionSettingsModal
          isOpen={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          fallbackFocusRef={headerRef}
        />
      ) : null}
    </div>
  );
}

function Alerts() {
  const { view } = useKiloPassSubscriptionInfo();
  if (view.alerts.length === 0) return null;

  return (
    <>
      {view.alerts.map(alert => (
        <Alert key={alert.kind} variant={alert.variant}>
          <Info />
          <AlertTitle>{alert.title}</AlertTitle>
          <AlertDescription>
            <p>{alert.description}</p>
          </AlertDescription>
        </Alert>
      ))}
    </>
  );
}

function UsageProgressOrBonusUnlocked() {
  const { subscription } = useKiloPassSubscriptionInfo();

  return <KiloPassUsageProgress subscription={subscription} />;
}

function NextBillingDateRow() {
  const { subscription, view } = useKiloPassSubscriptionInfo();
  const scheduledChange = subscription.scheduledChange;
  const nextBillingDateLabel = view.dates.nextBillingDateLabel;

  if (subscription.cadence !== KiloPassCadence.Yearly || !nextBillingDateLabel) return null;
  if (view.pendingCancellation || subscription.status === 'paused') return null;

  const changeTierLabel = scheduledChange?.toTier
    ? getKiloPassTierDisplayName(scheduledChange.toTier)
    : null;
  const changeCadenceLabel = scheduledChange?.toCadence
    ? formatKiloPassCadenceLabel(scheduledChange.toCadence)
    : null;
  const changeSuffix =
    scheduledChange && !view.pendingCancellation && changeTierLabel && changeCadenceLabel
      ? `(change to ${changeTierLabel} ${changeCadenceLabel})`
      : null;

  const dateLabelIso = computeNextBillingDateRowDateLabel({
    subscriptionCadence: subscription.cadence,
    isPendingCancellation: Boolean(view.pendingCancellation),
    nextBillingDateLabel,
    subscriptionTier: subscription.tier,
    scheduledChange,
  });
  const dateLabel =
    dateLabelIso && dayjs(dateLabelIso).utc().isValid()
      ? formatIsoDateString_UsaDateOnlyFormat(dateLabelIso)
      : nextBillingDateLabel;

  return (
    <div className="bg-muted/20 border-border/60 flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm">
      <div className="flex items-center gap-2">
        <Calendar className="h-4 w-4 text-white/40" />
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-muted-foreground">Next billing date {changeSuffix}</span>
        </div>
      </div>
      <span className="text-muted-foreground">{dateLabel}</span>
    </div>
  );
}

function BottomClarification() {
  const { subscription, view } = useKiloPassSubscriptionInfo();

  return <KiloPassBonusClarification subscription={subscription} isEnded={view.status.isEnded} />;
}
