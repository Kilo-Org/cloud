import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner-native';

import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { Text } from '@/components/ui/text';
import {
  sandboxDetailText,
  sandboxStatusLabel,
  sandboxStatusSettled,
} from '@/lib/cloud-environments/sandbox-status-copy';
import { workspaceSnapshotRecoveryOffered } from '@kilocode/app-shared/cloud-agent';
import { i18n } from '@/i18n';
import { type SupportedLanguage } from '@/i18n/languages';
import { isRtlLanguage } from '@/i18n/rtl';
import { isolateLtrBidiText, isolateRtlBidiText } from '@/lib/bidi';
import { formatDate, formatPrefixedMoney, UNMEASURED_VALUE } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useComputePolicy, useComputeRates } from '@/lib/hooks/use-session-compute';
import {
  type ComputeContainerPolicy,
  type ComputeRatePresentation,
  resolveComputeRatePresentation,
  type SandboxComputeInstance,
  sandboxComputeInstance,
  type SessionComputeRate,
} from '@/lib/session-compute-total';
import { trpcClient, useTRPC } from '@/lib/trpc';
import { parseTimestamp } from '@/lib/utils';

/**
 * The worker's own status is a snapshot, and a sandbox that is running or
 * changing hands moves between states on its own. Once it settles — asleep
 * until the next message, or failed — the snapshot stops moving, so the poll
 * stops with it instead of re-reading a dead session every 15 seconds.
 */
const SANDBOX_POLL_MS = 15_000;

type SessionSandboxSectionProps = {
  /** The control-plane session id (`workspace_…`); null for a stored-only session. */
  cloudAgentSessionId: string | null;
  organizationId: string | undefined;
  /**
   * The session's start failed. Only then does the web offer to discard the
   * workspace snapshot: the failure is what makes a fresh start the way out,
   * and the discarded changes are the ones that start could not use.
   */
  startFailed: boolean;
  /** Read-only sessions cannot remove the workspace snapshot. */
  isReadOnly: boolean;
};

/**
 * A per-hour rate with a leading marker for the approximate catalogue price.
 * Only the amount is left-to-right isolated; the hour unit stays in the
 * sentence's own direction so right-to-left copy reads the price before its
 * unit. The slash is neutral between the amount and the hour unit, so a
 * left-to-right mark after it keeps it beside the amount.
 */
function formatPerHourRate(hourlyUsd: number, prefix = ''): string {
  const amount = isolateLtrBidiText(`${prefix}${formatPrefixedMoney(hourlyUsd, i18n.language)}`);
  const phrase = i18n.t('cloudAgent.compute.perHour', { rate: amount });
  const anchored = phrase.replaceAll('/', '/\u200E');
  return isRtlLanguage(i18n.language as SupportedLanguage)
    ? isolateRtlBidiText(anchored)
    : anchored;
}

function formatApproxComputeRate(hourlyUsd: number): string {
  if (hourlyUsd < 0.01) {
    return formatPerHourRate(0.01, '<');
  }
  return formatPerHourRate(hourlyUsd, '~');
}

function formatComputeRatePresentation(presentation: ComputeRatePresentation): string {
  if (presentation.kind === 'pending') {
    return UNMEASURED_VALUE;
  }
  if (presentation.kind === 'unavailable') {
    return i18n.t('credits.priceUnavailable');
  }
  if (presentation.kind === 'policy') {
    return i18n.t(presentation.labelKey);
  }
  const price = formatApproxComputeRate(presentation.hourlyUsd);
  return presentation.billingMode === 'shadow'
    ? `${i18n.t('cloudAgent.compute.upcomingComputePrice')}: ${price}`
    : price;
}

type SandboxComputeRateViewProps = Readonly<{
  instance: SandboxComputeInstance;
  policy: Partial<ComputeContainerPolicy> | undefined;
  rate: Pick<SessionComputeRate, 'available' | 'hourlyUsd'> | undefined;
}>;

/**
 * The next-start compute rate of a metered Kilo-hosted container sandbox. The
 * policy label takes precedence over the catalogue rate, an unavailable rate
 * never paints a number, and pending reads show an em dash instead of guessing.
 */
export function SandboxComputeRateView({ instance, policy, rate }: SandboxComputeRateViewProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const sizeLabel =
    instance === 'standard-3'
      ? t('cloudAgent.compute.mediumSandbox')
      : t('cloudAgent.compute.largeSandbox');
  const presentation = resolveComputeRatePresentation(policy, rate);
  const presentedRate = formatComputeRatePresentation(presentation);
  return (
    <View
      className="mt-2 gap-2 border-t-[0.5px] border-hair-soft pt-3"
      testID="session-sandbox-compute-rate"
    >
      <Text className="text-sm font-semibold text-foreground">
        {t('cloudAgent.compute.computeAtNextStart')}
      </Text>
      <View className="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <Text className="text-xs text-muted-foreground">{sizeLabel}</Text>
        {presentation.kind === 'pending' ? (
          <ActivityIndicator size={12} color={colors.mutedForeground} />
        ) : (
          <Text className="ms-auto text-right text-xs text-foreground tabular-nums">
            {presentedRate}
          </Text>
        )}
      </View>
      <Text className="text-xs text-muted-foreground">{t('cloudAgent.compute.idleTimeNote')}</Text>
    </View>
  );
}

/**
 * The sandbox block of the session sheet: which sandbox the session runs on,
 * what its state means, and — after a failed start — the same recovery the web
 * offers, a fresh start that discards the workspace snapshot.
 *
 * The status is the worker's snapshot, not a live probe, so the row names when
 * it was observed instead of implying it is current to the second.
 */
export function SessionSandboxSection({
  cloudAgentSessionId,
  organizationId,
  startFailed,
  isReadOnly,
}: Readonly<SessionSandboxSectionProps>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirmDialog();
  const sessionId = cloudAgentSessionId ?? '';
  const statusQuery = useQuery(
    organizationId
      ? trpc.organizations.cloudAgentNext.getSandboxStatus.queryOptions(
          { cloudAgentSessionId: sessionId, organizationId },
          {
            enabled: cloudAgentSessionId !== null,
            refetchInterval: query =>
              sandboxStatusSettled(query.state.data?.status) ? false : SANDBOX_POLL_MS,
            retry: false,
          }
        )
      : trpc.cloudAgentNext.getSandboxStatus.queryOptions(
          { cloudAgentSessionId: sessionId },
          {
            enabled: cloudAgentSessionId !== null,
            refetchInterval: query =>
              sandboxStatusSettled(query.state.data?.status) ? false : SANDBOX_POLL_MS,
            retry: false,
          }
        )
  );
  const recoveryQuery = useQuery(
    organizationId
      ? trpc.organizations.cloudAgentNext.getWorkspaceSnapshotRecovery.queryOptions(
          { sessionId, organizationId },
          { enabled: cloudAgentSessionId !== null && startFailed, retry: false, staleTime: 0 }
        )
      : trpc.cloudAgentNext.getWorkspaceSnapshotRecovery.queryOptions(
          { sessionId },
          { enabled: cloudAgentSessionId !== null && startFailed, retry: false, staleTime: 0 }
        )
  );
  const computeInstance = sandboxComputeInstance(statusQuery.data);
  const computeRates = useComputeRates({ enabled: computeInstance !== null });
  const computePolicy = useComputePolicy(computeInstance, organizationId);
  const removeSnapshot = useMutation({
    mutationFn: () => {
      if (organizationId) {
        return trpcClient.organizations.cloudAgentNext.removeWorkspaceSnapshot.mutate({
          sessionId,
          organizationId,
        });
      }
      return trpcClient.cloudAgentNext.removeWorkspaceSnapshot.mutate({ sessionId });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries(
        organizationId
          ? { queryKey: trpc.organizations.cloudAgentNext.getWorkspaceSnapshotRecovery.queryKey() }
          : { queryKey: trpc.cloudAgentNext.getWorkspaceSnapshotRecovery.queryKey() }
      );
      toast.success(t('agentChat.environment.startFreshDone'));
    },
    onError: error => {
      toast.error(
        error.message.length > 0 ? error.message : t('agentChat.environment.couldNotRemoveSnapshot')
      );
    },
  });

  if (cloudAgentSessionId === null) {
    return null;
  }
  const data = statusQuery.data;
  const detail = data === undefined ? null : sandboxDetailText(data.detailCode, t);
  // The snapshot this failure would discard, from an answer about this failure.
  const recovery = workspaceSnapshotRecoveryOffered({
    startFailed,
    recovery: recoveryQuery.data,
    recoveryIsFresh: recoveryQuery.isSuccess && !recoveryQuery.isFetching,
    isReadOnly,
  });
  const capturedAt = recovery?.capturedAt ?? null;
  const capturedLabel =
    capturedAt === null
      ? null
      : formatDate(parseTimestamp(capturedAt), i18n.language, {
          dateStyle: 'medium',
          timeStyle: 'short',
        });
  const discard = () => {
    if (recovery === null) {
      return;
    }
    confirm({
      title: t('agentChat.environment.startFreshTitle'),
      message:
        capturedLabel === null
          ? t('agentChat.environment.startFreshMessageUnknown')
          : t('agentChat.environment.startFreshMessage', { when: capturedLabel }),
      confirmLabel: t('agentChat.environment.startFresh'),
      cancelLabel: t('common.cancel'),
      onConfirm: () => {
        removeSnapshot.mutate();
      },
    });
  };

  return (
    <View className="gap-2">
      <Text className="text-sm font-semibold text-foreground">
        {t('agentChat.environment.sandbox')}
      </Text>
      {data === undefined ? (
        <Text className="text-base font-medium text-foreground">
          {statusQuery.isError
            ? t('agentChat.environment.sandboxDetailUnavailable')
            : t('common.loading')}
        </Text>
      ) : (
        <>
          <Text className="text-base font-medium text-foreground">
            {sandboxStatusLabel(data.status, t)}
          </Text>
          {detail === null ? null : <Text className="text-sm text-muted-foreground">{detail}</Text>}
          <Text className="text-xs text-muted-foreground">
            {t('agentChat.environment.sandboxChecked', {
              when: formatDate(parseTimestamp(data.observedAt), i18n.language, {
                dateStyle: 'medium',
                timeStyle: 'short',
              }),
            })}
          </Text>
        </>
      )}
      {computeInstance === null ? null : (
        <SandboxComputeRateView
          instance={computeInstance}
          policy={computePolicy}
          rate={computeRates.data?.find(rate => rate.instance === computeInstance)}
        />
      )}
      {recovery === null ? null : (
        <View className="gap-2">
          {capturedLabel === null ? null : (
            <Text className="text-sm text-muted-foreground">
              {t('agentChat.environment.snapshotCaptured', { when: capturedLabel })}
            </Text>
          )}
          <Button variant="outline" size="sm" loading={removeSnapshot.isPending} onPress={discard}>
            <Text>{t('agentChat.environment.startFresh')}</Text>
          </Button>
        </View>
      )}
      {dialog}
    </View>
  );
}
