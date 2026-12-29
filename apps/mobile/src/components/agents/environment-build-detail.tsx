/* eslint-disable max-lines -- the connected build sheet owns its log queries beside the fixture-rendered detail view so both read one status shape. */
import { useState } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { parseTimestamp } from '@kilocode/app-shared/utils';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { randomUUID } from 'expo-crypto';
import { toast } from 'sonner-native';
import { z } from 'zod';

import { SheetHeader } from '@/components/sheet-header';
import { Text } from '@/components/ui/text';
import { createBuildRequestIds } from '@/lib/cloud-environments/build-request-id';
import {
  buildBackoffWarning,
  buildComputePriceNote,
  buildFailureText,
  buildSetupBudgetWarning,
  buildSummaryLabel,
  environmentBuildAction,
  type EnvironmentBuildAction,
  type EnvironmentBuildStatusRow,
  publishedSnapshotSources,
} from '@/lib/cloud-environments/environment-build-copy';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';
import { formatDate, formatDurationIncludingZero } from '@/lib/format';
import { useComputeRates } from '@/lib/hooks/use-session-compute';
import { useTRPC } from '@/lib/trpc';

import {
  BuildControl,
  BuildLogSection,
  BuildStatusPending,
} from './environment-build-detail-parts';

const BUILD_POLL_MS = 3_000;

const batchStatusInputSchema = z.object({
  environmentIds: z.array(z.string()),
  organizationId: z.string().optional(),
});

type BatchStatusInput = z.infer<typeof batchStatusInputSchema>;

const batchStatusWrappedInputSchema = z.object({ input: batchStatusInputSchema });

/** The input of a `cloudEnvironments.buildStatuses` query key, whatever shape the key takes. */
function batchInputFromQueryKey(queryKey: readonly unknown[]): BatchStatusInput | null {
  for (const part of queryKey) {
    const direct = batchStatusInputSchema.safeParse(part);
    if (direct.success) {
      return direct.data;
    }
    const wrapped = batchStatusWrappedInputSchema.safeParse(part);
    if (wrapped.success) {
      return wrapped.data.input;
    }
  }
  return null;
}

/** A server rejection names itself; an empty one falls back to the action's copy. */
function failureToast(message: string, fallback: string): string {
  return message.length > 0 ? message : fallback;
}

type BuildLogState = {
  open: boolean;
  onToggle: () => void;
  lines: readonly { seq: number; text: string }[];
  truncated: boolean;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
};

type EnvironmentBuildDetailViewProps = {
  status: EnvironmentBuildStatusRow | undefined;
  buildStatusFailed: boolean;
  action: EnvironmentBuildAction;
  isSubmitting: boolean;
  activeLogs: BuildLogState | null;
  publishedLogs: BuildLogState | null;
  priceNote: string | null;
  onRetryBuildStatus: () => void;
  onBuild: () => void;
  onCancel: (buildId: string) => void;
};

/**
 * The build details body: what the build is doing, how it ended, the published
 * snapshot metadata and warnings, its logs, the Kilo-hosted price note, and the
 * one control the web offers. The fixture renders this view with fixed state.
 */
export function EnvironmentBuildDetailView({
  status,
  buildStatusFailed,
  action,
  isSubmitting,
  activeLogs,
  publishedLogs,
  priceNote,
  onRetryBuildStatus,
  onBuild,
  onCancel,
}: Readonly<EnvironmentBuildDetailViewProps>) {
  const { t, i18n } = useTranslation();
  // The sentence explains a failure, so it appears only where a build ended in
  // one: a canceled build reads "Cancelled" and is not a failure, which is the
  // same place the web shows it.
  const endedBuild = status?.activeBuild === null ? status.latestBuild : null;
  const failure =
    endedBuild !== null && (endedBuild.state === 'failed' || endedBuild.state === 'obsolete')
      ? buildFailureText(endedBuild.failureReason, t)
      : null;
  const published = status?.published ?? null;
  const sources = published === null ? [] : publishedSnapshotSources(published);
  const budgetWarning =
    status === undefined ? null : buildSetupBudgetWarning(status, t, i18n.language);
  const backoffWarning =
    status?.automaticBackoff == null
      ? null
      : buildBackoffWarning(status.automaticBackoff, t, i18n.language);

  return (
    <View className="gap-3">
      {status === undefined ? (
        <BuildStatusPending failed={buildStatusFailed} onRetry={onRetryBuildStatus} />
      ) : (
        <>
          <Text className="text-sm font-medium text-foreground">
            {buildSummaryLabel(status, t)}
          </Text>
          {failure === null ? null : <Text className="text-sm text-destructive">{failure}</Text>}
          {published === null ? null : (
            <View className="gap-1">
              <Text className="text-sm text-muted-foreground">
                {t('agentChat.environment.snapshotCaptured', {
                  when: formatDate(parseTimestamp(published.capturedAt), i18n.language, {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  }),
                })}
              </Text>
              {sources.map(source => (
                <Text key={source} className="font-mono text-xs text-muted-foreground">
                  {source}
                </Text>
              ))}
              <Text className="text-sm text-muted-foreground">
                {t('agentChat.environment.snapshotCloneAndSetup', {
                  duration: formatDurationIncludingZero(
                    published.setupDurationMs / 1000,
                    i18n.language
                  ),
                })}
              </Text>
              <Text className="text-xs text-muted-foreground">
                {t('agentChat.environment.snapshotDurationNote')}
              </Text>
              {publishedLogs === null ? null : (
                <View className="pt-1">
                  <BuildLogSection
                    label={t('agentChat.environment.snapshotBuildLogs')}
                    {...publishedLogs}
                  />
                </View>
              )}
            </View>
          )}
          {budgetWarning === null ? null : (
            <Text className="text-sm text-warn">{budgetWarning}</Text>
          )}
          {backoffWarning === null ? null : (
            <Text className="text-sm text-muted-foreground">{backoffWarning}</Text>
          )}
          {activeLogs === null ? null : (
            <BuildLogSection label={t('agentChat.environment.buildLogs')} {...activeLogs} />
          )}
          <BuildControl
            action={action}
            isSubmitting={isSubmitting}
            onBuild={onBuild}
            onCancel={onCancel}
          />
          {priceNote === null ? null : (
            <Text className="text-xs text-muted-foreground">{priceNote}</Text>
          )}
        </>
      )}
    </View>
  );
}

type EnvironmentBuildDetailProps = {
  environment: EnvironmentSummaryRow;
  status: EnvironmentBuildStatusRow | undefined;
  buildStatusFailed: boolean;
  organizationId: string | undefined;
  onRetryBuildStatus: () => void;
  onBack: () => void;
  /**
   * Closes the sheet without changing the pick: reading a build's log is not
   * choosing it, so only a press on the list row commits the environment.
   */
  onClose: () => void;
};

/**
 * One environment's snapshot build: what it is doing, how it ended, its log, and
 * the one control the web offers. A build is manager-only, so a member of an
 * organization that cannot manage reads the state and gets the reason instead of
 * a control the server would refuse.
 */
export function EnvironmentBuildDetail({
  environment,
  status,
  buildStatusFailed,
  organizationId,
  onRetryBuildStatus,
  onBack,
  onClose,
}: Readonly<EnvironmentBuildDetailProps>) {
  const { t, i18n } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const scope = organizationId ? { organizationId } : {};
  const [logsOpen, setLogsOpen] = useState(false);
  const [publishedLogsOpen, setPublishedLogsOpen] = useState(false);
  // The attempt's request id survives a lost answer, so a retried Build cannot
  // start a second build (see `createBuildRequestIds`).
  const [requestIds] = useState(() => createBuildRequestIds(randomUUID));
  const canManageQuery = useQuery(trpc.cloudAgentSettings.canManage.queryOptions(scope));
  const canManage = canManageQuery.data?.canManage ?? false;
  const buildId = status?.activeBuild?.buildId ?? status?.latestBuild?.buildId ?? null;
  const publishedBuildId = status?.published?.buildId ?? null;
  const rates = useComputeRates({ enabled: status?.supported === true });
  const invalidateBuildStatus = (variables: { environmentId: string; organizationId?: string }) => {
    const mutationScope = variables.organizationId
      ? { organizationId: variables.organizationId }
      : {};
    void queryClient.invalidateQueries({
      queryKey: trpc.cloudEnvironments.buildStatus.queryKey({
        environmentId: variables.environmentId,
        ...mutationScope,
      }),
      exact: true,
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.cloudEnvironments.buildStatuses.queryKey(),
      predicate: query => {
        const input = batchInputFromQueryKey(query.queryKey);
        if (input === null) {
          return false;
        }
        return (
          input.organizationId === variables.organizationId &&
          input.environmentIds.includes(variables.environmentId)
        );
      },
    });
  };
  const requestBuild = useMutation(
    trpc.cloudEnvironments.build.mutationOptions({
      onSuccess: (result, variables) => {
        requestIds.answered(variables.environmentId, variables.expectedRevision);
        invalidateBuildStatus(variables);
        if (result.status === 'accepted') {
          toast.success(t('agentChat.environment.buildStarted'));
        } else {
          toast.error(t('agentChat.environment.couldNotStartBuild'));
        }
      },
      onError: error => {
        toast.error(failureToast(error.message, t('agentChat.environment.couldNotStartBuild')));
      },
    })
  );
  const cancelBuild = useMutation(
    trpc.cloudEnvironments.cancelBuild.mutationOptions({
      onSuccess: (_result, variables) => {
        const mutationScope = variables.organizationId
          ? { organizationId: variables.organizationId }
          : {};
        invalidateBuildStatus(variables);
        void queryClient.invalidateQueries({
          queryKey: trpc.cloudEnvironments.buildLogs.queryKey({
            environmentId: variables.environmentId,
            buildId: variables.buildId,
            ...mutationScope,
          }),
          exact: true,
        });
        toast.success(t('agentChat.environment.buildCanceled'));
      },
      onError: error => {
        toast.error(failureToast(error.message, t('agentChat.environment.couldNotCancelBuild')));
      },
    })
  );
  const logsQuery = useQuery(
    trpc.cloudEnvironments.buildLogs.queryOptions(
      { environmentId: environment.id, buildId: buildId ?? '', ...scope },
      {
        // A build log is manager-only on both sides: this sheet never asks for a
        // log its reader could not be shown.
        enabled: logsOpen && buildId !== null && canManage,
        // The log, not the build status, decides when to stop: a build that
        // finishes between two status polls would otherwise freeze the sheet at
        // the lines fetched before it ended, and the tail — the part that says
        // how it failed — is exactly what the person opened the log for. A
        // terminal build answers `complete` on the first read.
        refetchInterval: query => (query.state.data?.complete === true ? false : BUILD_POLL_MS),
      }
    )
  );
  const publishedLogsQuery = useQuery(
    trpc.cloudEnvironments.buildLogs.queryOptions(
      { environmentId: environment.id, buildId: publishedBuildId ?? '', ...scope },
      {
        // The published snapshot is terminal and its log is independent of the
        // active or latest build's log; it loads only while expanded.
        enabled: publishedLogsOpen && publishedBuildId !== null && canManage,
      }
    )
  );
  const isSubmitting = requestBuild.isPending || cancelBuild.isPending;
  const action = environmentBuildAction(status, { canManage }, t);
  const priceNote =
    status?.supported === true ? buildComputePriceNote(rates.data, t, i18n.language) : null;
  const activeLogs: BuildLogState | null =
    canManage && buildId !== null
      ? {
          open: logsOpen,
          onToggle: () => {
            setLogsOpen(current => !current);
          },
          lines: logsQuery.data?.lines ?? [],
          truncated: logsQuery.data?.truncated === true,
          isLoading: logsQuery.isLoading,
          isError: logsQuery.isError,
          onRetry: () => {
            void logsQuery.refetch();
          },
        }
      : null;
  const publishedLogs: BuildLogState | null =
    canManage && publishedBuildId !== null
      ? {
          open: publishedLogsOpen,
          onToggle: () => {
            setPublishedLogsOpen(current => !current);
          },
          lines: publishedLogsQuery.data?.lines ?? [],
          truncated: publishedLogsQuery.data?.truncated === true,
          isLoading: publishedLogsQuery.isLoading,
          isError: publishedLogsQuery.isError,
          onRetry: () => {
            void publishedLogsQuery.refetch();
          },
        }
      : null;

  return (
    <>
      {/* Same surface rule as the list view this replaces: no status-bar
          clearance on a content-sized sheet, and the sheet's card surface
          behind the header so header and body read as one. */}
      <SheetHeader
        title={environment.name}
        onCancel={onBack}
        cancelLabel={t('common.back')}
        onDone={onClose}
        doneDisabled={isSubmitting}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <View className="px-4 pb-4 pt-2">
        <EnvironmentBuildDetailView
          status={status}
          buildStatusFailed={buildStatusFailed}
          action={action}
          isSubmitting={isSubmitting}
          activeLogs={activeLogs}
          publishedLogs={publishedLogs}
          priceNote={priceNote}
          onRetryBuildStatus={onRetryBuildStatus}
          onBuild={() => {
            if (status === undefined) {
              return;
            }
            requestBuild.mutate({
              environmentId: environment.id,
              expectedRevision: status.configurationRevision,
              requestId: requestIds.forAttempt(environment.id, status.configurationRevision),
              ...scope,
            });
          }}
          onCancel={buildIdToCancel => {
            cancelBuild.mutate({
              environmentId: environment.id,
              buildId: buildIdToCancel,
              ...scope,
            });
          }}
        />
      </View>
    </>
  );
}
