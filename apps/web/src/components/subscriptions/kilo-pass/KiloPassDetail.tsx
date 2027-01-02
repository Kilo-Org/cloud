'use client';

import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, Coins, ExternalLink, Loader2 } from 'lucide-react';
import { KiloPassIcon } from '@/components/icons/KiloPassIcon';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';
import { formatIsoDateString_UsaDateOnlyFormat } from '@/lib/utils';
import { DetailPageHeader } from '@/components/subscriptions/DetailPageHeader';
import { KiloPassReferralButton } from '@/components/referrals/KiloPassReferralButton';
import { BillingHistoryTable } from '@/components/subscriptions/BillingHistoryTable';
import { CreditHistory } from './CreditHistory';
import {
  KiloPassSubscriptionInfoProvider,
  useKiloPassSubscriptionInfo,
} from '@/components/profile/kilo-pass/useKiloPassSubscriptionInfo';
import { useKiloPassChurnkeyCancelFlow } from '@/components/profile/kilo-pass/useKiloPassChurnkeyCancelFlow';
import type { KiloPassSubscription } from '@/components/profile/kilo-pass/kiloPassSubscription';
import { invalidateKiloPassSubscriptionCache } from '@/components/profile/kilo-pass/kiloPassSubscriptionCache';
import { KiloPassSubscriptionSettingsModal } from '@/components/profile/kilo-pass/KiloPassSubscriptionSettingsModal';
import { KiloPassBonusRampDialog } from '@/components/profile/kilo-pass/KiloPassBonusRampDialog';
import type { KiloPassPaymentProvider } from '@kilocode/web-shared/lib/kilo-pass/enums';
import type { KiloPassScheduledChange } from '@/components/profile/kilo-pass/KiloPassActiveSubscriptionCard.logic';
import {
  KiloPassBonusClarification,
  KiloPassRenewInfoRows,
  KiloPassUsageProgress,
} from '@/components/profile/kilo-pass/KiloPassUsageSummary';
import {
  formatKiloPassCadenceLabel,
  formatKiloPassPrice,
  formatKiloPassTierLabel,
  formatMonthCountLabel,
  isKiloPassTerminal,
} from '@/components/subscriptions/helpers';
import { useCursorPagination } from '@/components/subscriptions/useCursorPagination';
import { useUtsBrowserStatus } from '@/components/auth/uts-browser-status-context';
import {
  getKiloPassSubscriptionDisplayModel,
  getKiloPassInlineActionModel,
  getKiloPassInlineConfirmationDetails,
  getKiloPassProviderManagementModel,
} from './KiloPassDetail.logic';
import type {
  KiloPassInlineConfirmationAction,
  KiloPassInlinePrimaryAction,
  KiloPassProviderManagementModel,
} from './KiloPassDetail.logic';

export function KiloPassDetail({
  initialPaymentProvider,
}: {
  initialPaymentProvider?: KiloPassPaymentProvider;
} = {}) {
  const trpc = useTRPC();
  const trpcClient = useRawTRPCClient();
  const queryClient = useQueryClient();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const focusFallbackRef = useRef<HTMLDivElement>(null);

  const utsStatus = useUtsBrowserStatus();
  const unauthenticated = utsStatus?.status === 'unauthenticated';
  const stateQuery = useQuery({
    ...trpc.kiloPass.getState.queryOptions(),
    enabled: !unauthenticated,
  });
  const subscription = stateQuery.data?.subscription ?? null;
  const effectivePaymentProvider = subscription?.paymentProvider ?? initialPaymentProvider ?? null;
  const providerManagement = effectivePaymentProvider
    ? getKiloPassProviderManagementModel(effectivePaymentProvider)
    : null;
  const billingQuery = useQuery({
    ...trpc.kiloPass.getBillingHistory.queryOptions({}),
    enabled: !unauthenticated && (providerManagement?.canViewBillingHistory ?? false),
  });
  const creditHistoryQuery = useQuery({
    ...trpc.kiloPass.getCreditHistory.queryOptions({}),
    enabled: !unauthenticated,
  });

  const paginationResetKey = JSON.stringify([
    utsStatus?.viewerUser?.id ?? null,
    utsStatus?.viewerSession ?? null,
    utsStatus?.identityReset ?? 0,
    subscription?.subscriptionId ?? null,
  ]);

  const fetchMoreBilling = (cursor: string) =>
    trpcClient.kiloPass.getBillingHistory.query({ cursor });
  const billing = useCursorPagination({
    initialData: billingQuery.data,
    fetchMore: fetchMoreBilling,
    resetKey: paginationResetKey,
  });

  const fetchMoreCredits = (cursor: string) =>
    trpcClient.kiloPass.getCreditHistory.query({ cursor });
  const credits = useCursorPagination({
    initialData: creditHistoryQuery.data,
    fetchMore: fetchMoreCredits,
    resetKey: paginationResetKey,
  });

  const scheduledChange = subscription?.scheduledChange ?? null;

  async function handleCancelScheduledChange() {
    await trpcClient.kiloPass.cancelScheduledChange.mutate();
    toast.success('Scheduled change canceled');
    await invalidateKiloPassSubscriptionCache({ queryClient, trpc, history: 'billing' });
  }

  if (stateQuery.isLoading) {
    return (
      <Card>
        <CardContent className="p-6">Loading subscription...</CardContent>
      </Card>
    );
  }

  if (!subscription) {
    return (
      <Card>
        <CardContent className="p-6">Kilo Pass subscription not found.</CardContent>
      </Card>
    );
  }

  const nextBillingDateLabel = formatIsoDateString_UsaDateOnlyFormat(subscription.nextBillingAt);
  const resumesAtLabel = formatIsoDateString_UsaDateOnlyFormat(subscription.resumesAt);
  const subscriptionDisplay = getKiloPassSubscriptionDisplayModel({
    status: subscription.status,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
    nextBillingLabel: nextBillingDateLabel,
    resumesAtLabel,
  });
  const providerManagementModel =
    providerManagement ?? getKiloPassProviderManagementModel(subscription.paymentProvider);

  return (
    <KiloPassSubscriptionInfoProvider subscription={subscription}>
      <div ref={focusFallbackRef} tabIndex={-1} className="space-y-6 outline-none">
        <DetailPageHeader
          backHref="/subscriptions#kilo-pass"
          backLabel="Back to subscriptions"
          title="Kilo Pass"
          status={subscriptionDisplay.status}
          actions={<KiloPassReferralButton source="kilo_pass_detail" />}
        />

        {subscriptionDisplay.detailAlert ? (
          <Alert variant="warning">
            <AlertTriangle />
            <AlertTitle>{subscriptionDisplay.detailAlert.title}</AlertTitle>
            <AlertDescription>
              <p>{subscriptionDisplay.detailAlert.description}</p>
            </AlertDescription>
          </Alert>
        ) : null}

        <div className="grid items-stretch gap-6 xl:grid-cols-2">
          <Card>
            <CardHeader className="pb-4">
              <CardTitle className="flex items-center gap-2">
                <Coins className="h-5 w-5" />
                Subscription details
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="grid gap-4 sm:grid-cols-2">
                <DetailRow label="Tier" value={formatKiloPassTierLabel(subscription.tier)} />
                <DetailRow
                  label="Cadence"
                  value={formatKiloPassCadenceLabel(subscription.cadence)}
                />
                <DetailRow
                  label="Price"
                  value={formatKiloPassPrice(subscription.tier, subscription.cadence)}
                />
                <DetailRow
                  label={subscriptionDisplay.detailDateLabel}
                  value={subscriptionDisplay.detailDateValue}
                />
                <DetailRow
                  label="Started"
                  value={formatIsoDateString_UsaDateOnlyFormat(subscription.startedAt)}
                />
                <DetailRow
                  label="Current streak"
                  value={formatMonthCountLabel(subscription.currentStreakMonths)}
                />
              </div>

              {scheduledChange ? (
                <Card className="border-blue-500/30 bg-blue-500/5">
                  <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <p className="font-medium">Scheduled change</p>
                      <p className="text-muted-foreground text-sm">
                        {formatKiloPassTierLabel(scheduledChange.toTier)}{' '}
                        {formatKiloPassCadenceLabel(scheduledChange.toCadence)} on{' '}
                        {formatIsoDateString_UsaDateOnlyFormat(scheduledChange.effectiveAt)}
                      </p>
                    </div>
                    <Button variant="outline" onClick={() => void handleCancelScheduledChange()}>
                      Cancel Scheduled Change
                    </Button>
                  </CardContent>
                </Card>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-4">
              <CardTitle className="flex items-center gap-2">
                <KiloPassIcon className="h-5 w-5" />
                Bonus streak
                <KiloPassBonusRampDialog
                  tier={subscription.tier}
                  showFirstMonthPromo={
                    subscription.cadence === 'monthly' && subscription.isFirstTimeSubscriberEver
                  }
                  streakMonths={subscription.currentStreakMonths}
                  subscriptionStartedAtIso={subscription.startedAt}
                />
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <BonusStreakContent subscription={subscription} scheduledChange={scheduledChange} />
            </CardContent>
          </Card>
        </div>

        {isKiloPassTerminal(subscription.status) ? null : (
          <KiloPassInlineActions
            onOpenSettings={() => setSettingsOpen(true)}
            hasScheduledChange={Boolean(scheduledChange)}
            providerManagement={providerManagementModel}
          />
        )}

        <Card>
          <CardHeader className="pb-4">
            <CardTitle>Credit history</CardTitle>
          </CardHeader>
          <CardContent className="pt-1">
            <CreditHistory
              entries={credits.entries}
              hasMore={credits.hasMore}
              onLoadMore={() => void credits.loadMore()}
              isLoading={credits.isLoadingMore}
            />
          </CardContent>
        </Card>

        {providerManagementModel.canViewBillingHistory ? (
          <Card>
            <CardHeader className="pb-4">
              <CardTitle>Billing history</CardTitle>
            </CardHeader>
            <CardContent className="pt-1">
              <BillingHistoryTable
                variant="stripe"
                entries={billing.entries}
                hasMore={billing.hasMore}
                onLoadMore={() => void billing.loadMore()}
                isLoading={billing.isLoadingMore}
              />
            </CardContent>
          </Card>
        ) : null}

        {providerManagementModel.canUseWebControls ? (
          <KiloPassSubscriptionSettingsModal
            isOpen={settingsOpen}
            onClose={() => setSettingsOpen(false)}
            fallbackFocusRef={focusFallbackRef}
          />
        ) : null}
      </div>
    </KiloPassSubscriptionInfoProvider>
  );
}

function KiloPassInlineActions({
  onOpenSettings,
  hasScheduledChange,
  providerManagement,
}: {
  onOpenSettings: () => void;
  hasScheduledChange: boolean;
  providerManagement: KiloPassProviderManagementModel;
}) {
  const { subscription, view, actions } = useKiloPassSubscriptionInfo();
  const { openCancelFlow, isOpeningCancelFlow } = useKiloPassChurnkeyCancelFlow({
    stripeSubscriptionId: subscription.stripeSubscriptionId,
    fallbackCancelSubscription: actions.cancelSubscription,
  });
  const [confirmationAction, setConfirmationAction] =
    useState<KiloPassInlineConfirmationAction | null>(null);

  const primaryAction: KiloPassInlinePrimaryAction = view.actions.resumePaused
    ? 'resumePaused'
    : view.actions.resume
      ? 'resume'
      : view.actions.cancel
        ? 'cancel'
        : 'none';

  const inlineActionModel = getKiloPassInlineActionModel({
    hasScheduledChange,
    primaryAction,
    isResumingSubscription: actions.isResumingSubscription,
    isOpeningCancelFlow,
    isCancelingSubscription: actions.isCancelingSubscription,
  });

  const confirmationDetails = getKiloPassInlineConfirmationDetails({
    confirmationAction,
    onResume: actions.resumeCancelledSubscription,
    onResumePaused: actions.resumePausedSubscription,
  });

  function confirmAction() {
    if (!confirmationAction || !confirmationDetails) return;
    void confirmationDetails
      .action()
      .then(success => {
        if (success !== false) setConfirmationAction(null);
      })
      .catch(() => {});
  }

  return (
    <>
      <div className="flex flex-wrap gap-2">
        {providerManagement.externalManagementAction ? (
          <Button asChild variant="outline">
            <a
              href={providerManagement.externalManagementAction.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLink className="h-4 w-4" />
              {providerManagement.externalManagementAction.label}
            </a>
          </Button>
        ) : providerManagement.canUseWebControls ? (
          <>
            <Button
              variant="outline"
              onClick={onOpenSettings}
              disabled={!providerManagement.canChangePlan || inlineActionModel.changePlanDisabled}
            >
              Change Plan
            </Button>
            {providerManagement.canResumeInWeb && inlineActionModel.resumePaused ? (
              <Button
                variant="outline"
                onClick={() => setConfirmationAction('resumePaused')}
                disabled={inlineActionModel.resumePaused.disabled}
              >
                Resume Subscription
              </Button>
            ) : providerManagement.canResumeInWeb && inlineActionModel.resume ? (
              <Button
                variant="outline"
                onClick={() => setConfirmationAction('resume')}
                disabled={inlineActionModel.resume.disabled}
              >
                Resume Subscription
              </Button>
            ) : providerManagement.canUseChurnkeyCancel && inlineActionModel.cancel ? (
              <Button
                variant="outline"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive gap-2"
                onClick={() => void openCancelFlow()}
                disabled={inlineActionModel.cancel.disabled}
              >
                {inlineActionModel.cancel.isLoading ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : null}
                {inlineActionModel.cancel.label}
              </Button>
            ) : null}
            <Button
              variant="outline"
              onClick={actions.openCustomerPortal}
              disabled={!providerManagement.canUseStripePortal || actions.isOpeningCustomerPortal}
            >
              <ExternalLink className="h-4 w-4" />
              {actions.isOpeningCustomerPortal ? 'Opening...' : 'Manage Payment Method'}
            </Button>
          </>
        ) : (
          <p className="text-muted-foreground text-sm">{providerManagement.providerManagedCopy}</p>
        )}
      </div>

      <AlertDialog
        open={confirmationAction !== null}
        onOpenChange={open => {
          if (!open && !actions.isResumingSubscription) {
            setConfirmationAction(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmationDetails?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirmationDetails?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={actions.isResumingSubscription}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant={confirmationDetails?.confirmVariant ?? 'default'}
              onClick={confirmAction}
              disabled={actions.isResumingSubscription}
            >
              {actions.isResumingSubscription
                ? confirmationDetails?.pendingLabel
                : confirmationDetails?.confirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function BonusStreakContent({
  subscription,
  scheduledChange,
}: {
  subscription: KiloPassSubscription;
  scheduledChange: KiloPassScheduledChange;
}) {
  const { view } = useKiloPassSubscriptionInfo();

  return (
    <div className="space-y-4">
      <KiloPassUsageProgress subscription={subscription} />
      <KiloPassRenewInfoRows
        subscription={{ ...subscription, scheduledChange }}
        isPendingCancellation={Boolean(view.pendingCancellation)}
        variant="stacked"
      />
      <KiloPassBonusClarification
        subscription={subscription}
        includeWillExpireWithoutDate={false}
      />
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="space-y-1">
      <div className="text-muted-foreground text-sm">{label}</div>
      <div className="font-medium">{value}</div>
    </div>
  );
}
