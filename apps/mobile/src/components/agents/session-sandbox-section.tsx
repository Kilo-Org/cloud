/* eslint-disable max-lines -- the sandbox view, its fixed rows, and the connected query/recovery section share one file. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner-native';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { isolateLtrBidiText } from '@/lib/bidi';
import {
  sandboxStatusPresentation,
  type SandboxStatusRow,
  sandboxStatusSettled,
} from '@/lib/cloud-environments/sandbox-status-copy';
import { workspaceSnapshotRecoveryOffered } from '@kilocode/app-shared/cloud-agent';
import { formatDate, formatNumber } from '@/lib/format';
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

type SessionSandboxSectionViewProps = Readonly<{
  data: SandboxStatusRow | undefined;
  isError: boolean;
  /** When TanStack last stored the status answer; 0 before the first answer. */
  dataUpdatedAt?: number;
  /** Current time for sleep timing; the design-gate fixture pins it. */
  now?: number;
  showRecovery: boolean;
  recoveryCapturedLabel: string | null;
  startFreshPending: boolean;
  onStartFresh: () => void;
}>;

function formatSandboxTimestamp(value: number, locale: string): string {
  return formatDate(parseTimestamp(value), locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

/**
 * The sandbox block's fixed content: lifecycle copy, the observed runtime,
 * workspace snapshot capture time, and the sleep countdown derived from the
 * worker snapshot. The connected section supplies the query and recovery
 * actions; the design-gate fixture pins the same props to fixed answers.
 */
export function SessionSandboxSectionView({
  data,
  isError,
  dataUpdatedAt,
  now,
  showRecovery,
  recoveryCapturedLabel,
  startFreshPending,
  onStartFresh,
}: SessionSandboxSectionViewProps) {
  const { t, i18n } = useTranslation();
  const presentation =
    data === undefined
      ? null
      : sandboxStatusPresentation({
          data,
          now: now ?? Date.now(),
          dataUpdatedAt: dataUpdatedAt ?? 0,
          t,
        });
  const hasRuntime =
    presentation !== null &&
    (presentation.provider !== null ||
      presentation.sandboxType !== null ||
      presentation.instanceType !== null ||
      presentation.capacity !== null);
  const hasTiming =
    presentation !== null &&
    (presentation.startedAt !== null ||
      presentation.stoppedAt !== null ||
      presentation.sleepMinutesRemaining !== null);

  return (
    <Section label={t('agentChat.environment.sandbox')}>
      {presentation === null || data === undefined ? (
        <Text className="text-base font-medium text-foreground">
          {isError ? t('agentChat.environment.sandboxDetailUnavailable') : t('common.loading')}
        </Text>
      ) : (
        <View className="gap-3">
          <View className="gap-1">
            <Text className="text-base font-medium text-foreground">{presentation.label}</Text>
            {presentation.detail === null ? null : (
              <Text variant="muted">{presentation.detail}</Text>
            )}
            <Text variant="caption">
              {t('agentChat.environment.sandboxChecked', {
                when: formatSandboxTimestamp(data.observedAt, i18n.language),
              })}
            </Text>
          </View>

          {hasRuntime ? (
            <View className="gap-1.5">
              <Text className="text-sm font-semibold text-foreground">
                {t('agentChat.environment.sandboxRuntime')}
              </Text>
              <RowGroup>
                {presentation.provider === null ? null : (
                  <KvRow
                    label={t('agentChat.contextUsage.provider')}
                    value={presentation.provider}
                    valueFace="text"
                  />
                )}
                {presentation.sandboxType === null ? null : (
                  <KvRow
                    label={t('agentChat.environment.sandboxType')}
                    value={presentation.sandboxType}
                    valueFace="text"
                  />
                )}
                {presentation.instanceType === null ? null : (
                  <KvRow
                    label={t('agentChat.environment.sandboxInstanceType')}
                    value={presentation.instanceType}
                    valueFace="mono"
                    valueDirection="ltr"
                  />
                )}
                {presentation.capacity === null ? null : (
                  <KvRow
                    label={t('agentChat.environment.sandboxCapacity')}
                    value={isolateLtrBidiText(presentation.capacity)}
                    valueFace="numeric"
                    valueDirection="ltr"
                  />
                )}
              </RowGroup>
            </View>
          ) : null}

          {presentation.snapshotCapturedAt === null ? null : (
            <View className="gap-1.5">
              <Text className="text-sm font-semibold text-foreground">
                {t('agentChat.environment.sandboxWorkspaceSnapshot')}
              </Text>
              <RowGroup>
                <KvRow
                  label={t('agentChat.environment.sandboxCaptured')}
                  value={formatSandboxTimestamp(presentation.snapshotCapturedAt, i18n.language)}
                  valueFace="numeric"
                />
              </RowGroup>
              <Text variant="caption">{t('cloudAgent.compute.sharedWorkspace')}</Text>
            </View>
          )}

          {hasTiming ? (
            <View className="gap-1.5">
              <Text className="text-sm font-semibold text-foreground">
                {t('agentChat.environment.sandboxTiming')}
              </Text>
              <RowGroup>
                {presentation.startedAt === null ? null : (
                  <KvRow
                    label={t('codeReviewer.reviewDetail.started')}
                    value={formatSandboxTimestamp(presentation.startedAt, i18n.language)}
                    valueFace="numeric"
                  />
                )}
                {presentation.stoppedAt === null ? null : (
                  <KvRow
                    label={t('glanceable.failure.other')}
                    value={formatSandboxTimestamp(presentation.stoppedAt, i18n.language)}
                    valueFace="numeric"
                  />
                )}
                {presentation.sleepMinutesRemaining === null ? null : (
                  <KvRow
                    label={t('agentChat.environment.sandboxSleepsInLabel')}
                    value={t('agentChat.environment.sandboxSleepsIn', {
                      count: presentation.sleepMinutesRemaining,
                      displayCount: formatNumber(presentation.sleepMinutesRemaining, i18n.language),
                    })}
                    valueFace="numeric"
                  />
                )}
              </RowGroup>
            </View>
          ) : null}
        </View>
      )}

      {showRecovery ? (
        <View className="gap-2">
          {recoveryCapturedLabel === null ? null : (
            <Text className="text-sm text-muted-foreground">
              {t('agentChat.environment.snapshotCaptured', {
                when: recoveryCapturedLabel,
              })}
            </Text>
          )}
          <Button variant="outline" size="sm" loading={startFreshPending} onPress={onStartFresh}>
            <Text>{t('agentChat.environment.startFresh')}</Text>
          </Button>
        </View>
      ) : null}
    </Section>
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
  const { t, i18n } = useTranslation();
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
    <>
      <SessionSandboxSectionView
        data={data}
        isError={statusQuery.isError}
        dataUpdatedAt={statusQuery.dataUpdatedAt}
        now={Date.now()}
        showRecovery={recovery !== null}
        recoveryCapturedLabel={capturedLabel}
        startFreshPending={removeSnapshot.isPending}
        onStartFresh={discard}
      />
      {dialog}
    </>
  );
}
