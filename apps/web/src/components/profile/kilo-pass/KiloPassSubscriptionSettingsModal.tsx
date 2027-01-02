'use client';

import { Settings } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { getMonthlyPriceUsd } from '@kilocode/web-shared/lib/kilo-pass/bonus';
import { formatIsoDateString_UsaDateOnlyFormat } from '@/lib/utils';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';

import { getKiloPassTierDisplayName } from '@kilocode/app-shared/commerce';
import {
  formatKiloPassCadenceLabel,
  formatKiloPassPrice,
} from '@/components/subscriptions/helpers';
import { getKiloPassPlanChangeBlockedReason } from '@/lib/kilo-pass/plan-change-eligibility';
import { invalidateKiloPassSubscriptionCache } from './kiloPassSubscriptionCache';
import { useKiloPassSubscriptionInfo } from './useKiloPassSubscriptionInfo';
import { useKiloPassChurnkeyCancelFlow } from './useKiloPassChurnkeyCancelFlow';
import {
  UpdateFooter,
  UpdatePanel,
} from '@/components/profile/kilo-pass/KiloPassSubscriptionSettingsUpdatePanel';
import { MainPanel } from '@/components/profile/kilo-pass/KiloPassSubscriptionSettingsMainPanel';

type SettingsModalProps = {
  isOpen: boolean;
  onClose: () => void;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
};

export function KiloPassSubscriptionSettingsModal(props: SettingsModalProps) {
  const { isOpen, onClose } = props;
  const { subscription, view, actions } = useKiloPassSubscriptionInfo();
  const openerRef = useRef<HTMLElement | null>(null);
  const skipFocusRestoreRef = useRef(false);
  const redirectToFallbackRef = useRef(false);
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { openCancelFlow, isOpeningCancelFlow } = useKiloPassChurnkeyCancelFlow({
    stripeSubscriptionId: subscription.stripeSubscriptionId,
    fallbackCancelSubscription: actions.cancelSubscription,
    onBeforeOpen: () => {
      // The Churnkey flow (or its fallback confirm dialog) takes over focus.
      skipFocusRestoreRef.current = true;
      onClose();
    },
  });

  const scheduleChange = useMutation(trpc.kiloPass.scheduleChange.mutationOptions());
  const cancelScheduledChange = useMutation(trpc.kiloPass.cancelScheduledChange.mutationOptions());

  const [isCancelingPendingChangeUntilRefetch, setIsCancelingPendingChangeUntilRefetch] =
    useState(false);

  const scheduledChange = subscription.scheduledChange;

  const closeModal = () => {
    onClose();
  };

  const defaultTargetTier = scheduledChange?.toTier ?? subscription.tier;
  const defaultTargetCadence = scheduledChange?.toCadence ?? subscription.cadence;

  const [targetTier, setTargetTier] = useState<KiloPassTier>(defaultTargetTier);
  const [targetCadence, setTargetCadence] = useState<KiloPassCadence>(defaultTargetCadence);

  useEffect(() => {
    if (isOpen) {
      setTargetTier(defaultTargetTier);
      setTargetCadence(defaultTargetCadence);
    }
  }, [isOpen, defaultTargetTier, defaultTargetCadence]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    skipFocusRestoreRef.current = false;
    redirectToFallbackRef.current = false;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
    ) {
      openerRef.current = active;
    }
  }, [isOpen]);

  const isCancelingPendingChange =
    cancelScheduledChange.isPending || isCancelingPendingChangeUntilRefetch;

  const isMutating =
    scheduleChange.isPending ||
    isCancelingPendingChange ||
    actions.isCancelingSubscription ||
    isOpeningCancelFlow;

  const isSameSelection =
    targetTier === subscription.tier && targetCadence === subscription.cadence;

  const planChangeBlockedReason = getKiloPassPlanChangeBlockedReason(subscription);

  const computedEffectiveAt = useMemo(() => {
    const isCadenceChange = targetCadence !== subscription.cadence;
    if (isCadenceChange) {
      return subscription.nextBillingAt ?? null;
    }

    const currentMonthly = getMonthlyPriceUsd(subscription.tier);
    const nextMonthly = getMonthlyPriceUsd(targetTier);
    const isUptier = nextMonthly > currentMonthly;

    if (isUptier && subscription.cadence === KiloPassCadence.Yearly) {
      return subscription.nextYearlyIssueAt ?? null;
    }

    return subscription.nextBillingAt ?? null;
  }, [
    subscription.cadence,
    subscription.nextBillingAt,
    subscription.nextYearlyIssueAt,
    subscription.tier,
    targetCadence,
    targetTier,
  ]);

  const effectiveAtLabel = computedEffectiveAt
    ? formatIsoDateString_UsaDateOnlyFormat(computedEffectiveAt)
    : null;

  const updateSummary = useMemo(() => {
    const toTierLabel = getKiloPassTierDisplayName(targetTier);
    const toCadenceLabel = formatKiloPassCadenceLabel(targetCadence);

    const isTierChange = targetTier !== subscription.tier;
    const isCadenceChange = targetCadence !== subscription.cadence;
    const currentMonthly = getMonthlyPriceUsd(subscription.tier);
    const nextMonthly = getMonthlyPriceUsd(targetTier);
    const isUptier = nextMonthly > currentMonthly;
    const isDowntier = nextMonthly < currentMonthly;

    if (!effectiveAtLabel) {
      return isTierChange || isCadenceChange
        ? {
            title: `Switch to ${toTierLabel} · ${toCadenceLabel}`,
            body: 'Changes take effect on your next billing boundary.',
          }
        : {
            title: `Switch to ${toTierLabel} · ${toCadenceLabel}`,
            body: 'This is your current plan.',
          };
    }

    let message: string;

    if (isCadenceChange) {
      message = `Cadence changes take effect on ${effectiveAtLabel}.`;
    } else if (isDowntier) {
      message = `Downgrades take effect on ${effectiveAtLabel}.`;
    } else if (isUptier) {
      if (subscription.cadence === KiloPassCadence.Yearly) {
        message = `Upgrades take effect on ${effectiveAtLabel}, which is also when unused base credits will be issued.`;
      } else {
        message = `Upgrades take effect on ${effectiveAtLabel}.`;
      }
    } else if (isTierChange) {
      message = `Changes take effect on ${effectiveAtLabel}.`;
    } else {
      message = 'This is your current plan.';
    }

    const body =
      message === 'This is your current plan.'
        ? message
        : `${message} We’ll keep your current plan until then.`;

    return {
      title: `Switch to ${toTierLabel} · ${toCadenceLabel}`,
      body,
    };
  }, [subscription.cadence, subscription.tier, effectiveAtLabel, targetTier, targetCadence]);

  const currentPriceLabel = formatKiloPassPrice(subscription.tier, subscription.cadence);
  const newPriceLabel = formatKiloPassPrice(targetTier, targetCadence);

  const handleScheduleChange = async () => {
    if (isSameSelection || planChangeBlockedReason) return;

    try {
      const result = await scheduleChange.mutateAsync({
        targetTier,
        targetCadence,
      });
      toast(`Change scheduled for ${formatIsoDateString_UsaDateOnlyFormat(result.effectiveAt)}`);
      // The invoking button can become disabled or unmounted when the scheduled change loads,
      // so restore focus to a stable fallback instead of the opener.
      redirectToFallbackRef.current = true;
      closeModal();
      await invalidateKiloPassSubscriptionCache({ queryClient, trpc, history: 'billing' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to schedule change';
      toast.error(message);
    }
  };

  const handleCancelScheduledChange = async () => {
    if (isCancelingPendingChange) return;
    setIsCancelingPendingChangeUntilRefetch(true);

    try {
      await cancelScheduledChange.mutateAsync();
      toast('Scheduled change canceled');
      await invalidateKiloPassSubscriptionCache({ queryClient, trpc, history: 'billing' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to cancel scheduled change';
      toast.error(message);
    } finally {
      setIsCancelingPendingChangeUntilRefetch(false);
    }
  };

  const cancelAction = view.actions.cancel;
  const resumeAction = view.actions.resume;
  const resumePausedAction = view.actions.resumePaused;

  const pendingChange = Boolean(scheduledChange);
  const showUpdatePanel = !pendingChange;

  return (
    <Dialog
      open={isOpen}
      onOpenChange={open => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogContent
        className="sm:max-w-lg"
        onCloseAutoFocus={event => {
          event.preventDefault();
          const opener = openerRef.current;
          const skip = skipFocusRestoreRef.current;
          const redirect = redirectToFallbackRef.current;
          openerRef.current = null;
          skipFocusRestoreRef.current = false;
          redirectToFallbackRef.current = false;
          if (skip) return;
          const openerFocusable = opener?.isConnected && !(opener as HTMLButtonElement).disabled;
          if (!redirect && openerFocusable) {
            opener?.focus();
            return;
          }
          const fallback = props.fallbackFocusRef?.current;
          if (fallback?.isConnected) {
            fallback.focus();
            return;
          }
          if (openerFocusable) opener.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Settings className="h-5 w-5 text-blue-400" />
            {showUpdatePanel ? 'Update Kilo Pass' : 'Manage Kilo Pass'}
          </DialogTitle>
          {showUpdatePanel ? (
            <DialogDescription className="sr-only">
              Choose a new tier or billing cadence for your Kilo Pass.
            </DialogDescription>
          ) : (
            <DialogDescription className="text-muted-foreground">
              Update your subscription, payment method, or cancellation status.
            </DialogDescription>
          )}
        </DialogHeader>

        {showUpdatePanel ? (
          <UpdatePanel
            currentTierLabel={view.header.tierLabel}
            currentCadenceLabel={view.header.cadenceLabel}
            currentPriceLabel={currentPriceLabel}
            newPriceLabel={newPriceLabel}
            targetTier={targetTier}
            targetCadence={targetCadence}
            isMutating={isMutating}
            updateSummary={updateSummary}
            planChangeBlockedReason={planChangeBlockedReason}
            onOpenSubscriptionDetails={closeModal}
            onSelectTier={setTargetTier}
            onSelectCadence={setTargetCadence}
          />
        ) : (
          <MainPanel
            onCancelPendingChange={handleCancelScheduledChange}
            isCancelingPendingChange={isCancelingPendingChange}
            onManagePaymentMethod={actions.openCustomerPortal}
            isOpeningCustomerPortal={actions.isOpeningCustomerPortal}
            resumeAction={resumeAction}
            resumePausedAction={resumePausedAction}
            cancelAction={cancelAction}
            onResumeSubscription={actions.resumeCancelledSubscription}
            onResumePausedSubscription={actions.resumePausedSubscription}
            onOpenCancelSubscription={openCancelFlow}
            isResumingSubscription={actions.isResumingSubscription}
            isCancelingSubscription={actions.isCancelingSubscription}
            isOpeningCancelFlow={isOpeningCancelFlow}
          />
        )}

        <DialogFooter className="flex flex-col gap-2 sm:flex-row sm:justify-between">
          {showUpdatePanel ? (
            <UpdateFooter
              onBack={() => closeModal()}
              onScheduleChange={handleScheduleChange}
              isMutating={isMutating}
              isSchedulingChange={scheduleChange.isPending}
              isSameSelection={isSameSelection}
              isPlanChangeBlocked={planChangeBlockedReason !== null}
            />
          ) : (
            <Button variant="outline" onClick={closeModal} disabled={isMutating}>
              Close
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
