/* eslint-disable max-lines -- The build detail container and its pure view share one contract and its copy. */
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
  buildFailureText,
  buildSummaryLabel,
  environmentBuildAction,
  type EnvironmentBuildStatusRow,
} from '@/lib/cloud-environments/environment-build-copy';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';
import { formatDate } from '@/lib/format';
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

type EnvironmentBuildDetailProps = {
  environment: Pick<EnvironmentSummaryRow, 'id' | 'name'>;
  status: EnvironmentBuildStatusRow | undefined;
  buildStatusFailed: boolean;
  organizationId: string | undefined;
  onRetryBuildStatus: () => void;
  onBack?: () => void;
  /**
   * Closes the sheet without changing the pick: reading a build's log is not
   * choosing it, so only a press on the list row commits the environment.
   */
  onClose: () => void;
  /** Optional context sentence shown above the build state. */
  description?: string;
  /** A caller that hosts the build detail under its own sheet header passes false. */
  showHeader?: boolean;
};

type EnvironmentBuildDetailViewProps = {
  environment: Pick<EnvironmentSummaryRow, 'id' | 'name'>;
  status: EnvironmentBuildStatusRow | undefined;
  buildStatusFailed: boolean;
  onRetryBuildStatus: () => void;
  onBack?: () => void;
  onClose: () => void;
  description?: string;
  showHeader?: boolean;
  canManage: boolean;
  isSubmitting: boolean;
  logsOpen: boolean;
  onToggleLogs: () => void;
  logsLines: readonly { seq: number; text: string }[];
  logsTruncated: boolean;
  logsLoading: boolean;
  logsError: boolean;
  onRetryLogs: () => void;
  onBuild: () => void;
  onCancel: (buildId: string) => void;
};

/**
 * The pure presentation of one environment's snapshot build: its status, copy,
 * log, and control. It reads nothing from the backend so the development
 * fixture and the live detail render the exact same layout.
 */
export function EnvironmentBuildDetailView({
  environment,
  status,
  buildStatusFailed,
  description,
  showHeader,
  canManage,
  isSubmitting,
  logsOpen,
  onToggleLogs,
  logsLines,
  logsTruncated,
  logsLoading,
  logsError,
  onRetryLogs,
  onBack,
  onClose,
  onRetryBuildStatus,
  onBuild,
  onCancel,
}: Readonly<EnvironmentBuildDetailViewProps>) {
  const { t, i18n } = useTranslation();
  const action = environmentBuildAction(status, { canManage }, t);
  // The sentence explains a failure, so it appears only where a build ended in
  // one: a canceled build reads "Cancelled" and is not a failure, which is the
  // same place the web shows it.
  const endedBuild = status?.activeBuild === null ? status.latestBuild : null;
  const failure =
    endedBuild !== null && (endedBuild.state === 'failed' || endedBuild.state === 'obsolete')
      ? buildFailureText(endedBuild.failureReason, t)
      : null;
  const buildId = status?.activeBuild?.buildId ?? status?.latestBuild?.buildId ?? null;

  return (
    <>
      {/* Same surface rule as the list view this replaces: no status-bar
          clearance on a content-sized sheet, and the sheet's card surface
          behind the header so header and body read as one. */}
      {showHeader === false ? null : (
        <SheetHeader
          title={environment.name}
          onCancel={onBack}
          cancelLabel={t('common.back')}
          variant={onBack === undefined ? 'close' : 'default'}
          onDone={onClose}
          doneDisabled={isSubmitting}
          topInset="never"
          underHandle
          surfaceClassName="bg-card"
        />
      )}
      <View className="gap-3 px-4 pb-4 pt-2">
        {description === undefined ? null : (
          <Text className="text-sm text-muted-foreground">{description}</Text>
        )}
        {status === undefined ? (
          <BuildStatusPending failed={buildStatusFailed} onRetry={onRetryBuildStatus} />
        ) : (
          <>
            <Text className="text-sm font-medium text-foreground">
              {buildSummaryLabel(status, t)}
            </Text>
            {failure === null ? null : <Text className="text-sm text-destructive">{failure}</Text>}
            {status.published === null ? null : (
              <Text className="text-sm text-muted-foreground">
                {t('agentChat.environment.snapshotCaptured', {
                  when: formatDate(parseTimestamp(status.published.capturedAt), i18n.language, {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  }),
                })}
              </Text>
            )}
            {canManage && buildId !== null ? (
              <BuildLogSection
                open={logsOpen}
                onToggle={onToggleLogs}
                lines={logsLines}
                truncated={logsTruncated}
                isLoading={logsLoading}
                isError={logsError}
                onRetry={onRetryLogs}
              />
            ) : null}
            <BuildControl
              action={action}
              isSubmitting={isSubmitting}
              onBuild={onBuild}
              onCancel={onCancel}
            />
          </>
        )}
      </View>
    </>
  );
}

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
  description,
  showHeader = true,
}: Readonly<EnvironmentBuildDetailProps>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const scope = organizationId ? { organizationId } : {};
  const [logsOpen, setLogsOpen] = useState(false);
  // The attempt's request id survives a lost answer, so a retried Build cannot
  // start a second build (see `createBuildRequestIds`).
  const [requestIds] = useState(() => createBuildRequestIds(randomUUID));
  const canManageQuery = useQuery(trpc.cloudAgentSettings.canManage.queryOptions(scope));
  const canManage = canManageQuery.data?.canManage ?? false;
  const buildId = status?.activeBuild?.buildId ?? status?.latestBuild?.buildId ?? null;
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
  const isSubmitting = requestBuild.isPending || cancelBuild.isPending;

  return (
    <EnvironmentBuildDetailView
      environment={environment}
      status={status}
      buildStatusFailed={buildStatusFailed}
      description={description}
      showHeader={showHeader}
      canManage={canManage}
      isSubmitting={isSubmitting}
      logsOpen={logsOpen}
      onToggleLogs={() => {
        setLogsOpen(current => !current);
      }}
      logsLines={logsQuery.data?.lines ?? []}
      logsTruncated={logsQuery.data?.truncated === true}
      logsLoading={logsQuery.isLoading}
      logsError={logsQuery.isError}
      onRetryLogs={() => {
        void logsQuery.refetch();
      }}
      onBack={onBack}
      onClose={onClose}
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
  );
}
