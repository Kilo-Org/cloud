import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import { toast } from 'sonner-native';

import {
  type EnvironmentBuildStatusRow,
  isBuildActive,
} from '@/lib/cloud-environments/environment-build-copy';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';
import { organizationErrorMessage } from '@/lib/server-error-copy';
import { useTRPC } from '@/lib/trpc';

const BUILD_POLL_MS = 3_000;

/** Matches the server's `buildStatuses` input bound. */
const BUILD_STATUS_BATCH_MAX = 100;

type KnownBuildStatus = {
  status: EnvironmentBuildStatusRow;
  updatedAt: number;
};

function chunkEnvironmentIds(environmentIds: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < environmentIds.length; index += BUILD_STATUS_BATCH_MAX) {
    chunks.push(environmentIds.slice(index, index + BUILD_STATUS_BATCH_MAX));
  }
  return chunks;
}

function environmentScope(organizationId: string | undefined): { organizationId?: string } {
  return organizationId === undefined ? {} : { organizationId };
}

/**
 * The environments list and its build statuses for one personal or
 * organization scope. Statuses are read in batches of up to 100, and a batch
 * keeps polling only while one of its environments has an active build.
 */
export function useEnvironmentsList(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const scope = environmentScope(organizationId);
  const list = useQuery(trpc.cloudEnvironments.listAll.queryOptions(scope, { enabled }));
  const canManageQuery = useQuery(
    trpc.cloudAgentSettings.canManage.queryOptions(scope, { enabled })
  );
  const environments = useMemo<readonly EnvironmentSummaryRow[]>(
    () => list.data ?? [],
    [list.data]
  );
  const environmentIds = useMemo(
    () => environments.map(environment => environment.id),
    [environments]
  );
  const environmentChunks = useMemo(() => chunkEnvironmentIds(environmentIds), [environmentIds]);
  const retentionScope = organizationId ?? '';
  const retentionKey = (environmentId: string) => `${retentionScope}|${environmentId}`;
  const lastKnownStatusesRef = useRef(new Map<string, KnownBuildStatus>());
  const knownStatuses = lastKnownStatusesRef.current;

  // One snapshot read per up-to-100 environments. Only environments whose
  // latest status has an active build are polled afterwards, in bounded chunks
  // of their own, so idle environments are never re-read.
  const snapshotQueries = useQueries({
    queries: environmentChunks.map(environmentIdsChunk =>
      trpc.cloudEnvironments.buildStatuses.queryOptions(
        { environmentIds: environmentIdsChunk, ...scope },
        {
          enabled: enabled && environmentIdsChunk.length > 0,
          staleTime: 0,
          // A cached failure is fresh by time but still has no usable poll
          // state; refetch on mount so remounting recovers without a manual retry.
          refetchOnMount: query => (query.state.status === 'error' ? 'always' : true),
        }
      )
    ),
  });

  // Failures carry the time they were learned so a newer successful poll can
  // clear a stale snapshot failure, even after that environment stops polling.
  const failed = new Map<string, number>();
  const snapshotLatest = new Map<string, KnownBuildStatus>();
  for (const [chunkIndex, chunk] of environmentChunks.entries()) {
    const query = snapshotQueries[chunkIndex];
    const statuses = query?.data?.statuses;
    const batchFailed = query?.isError === true;
    const updatedAt = query?.dataUpdatedAt ?? 0;
    const failureAt = Math.max(updatedAt, query?.errorUpdatedAt ?? 0);
    for (const environmentId of chunk) {
      const previous = knownStatuses.get(retentionKey(environmentId));
      const entry =
        statuses !== undefined && Object.hasOwn(statuses, environmentId)
          ? statuses[environmentId]
          : undefined;
      if (batchFailed || entry?.ok === false) {
        if (previous === undefined || failureAt > previous.updatedAt) {
          failed.set(environmentId, failureAt);
        }
        if (previous !== undefined) {
          snapshotLatest.set(environmentId, previous);
        }
      } else if (entry === undefined) {
        if (previous !== undefined) {
          snapshotLatest.set(environmentId, previous);
        }
      } else {
        const snapshot = { status: entry.status, updatedAt };
        snapshotLatest.set(
          environmentId,
          previous !== undefined && previous.updatedAt > snapshot.updatedAt ? previous : snapshot
        );
      }
    }
  }

  const activeIds = environmentIds.filter(environmentId => {
    const latest = snapshotLatest.get(environmentId);
    return latest !== undefined && isBuildActive(latest.status.activeBuild);
  });
  const activeChunks = chunkEnvironmentIds(activeIds);
  const snapshotChunkKeys = new Set(
    environmentChunks.map(environmentIdsChunk => JSON.stringify(environmentIdsChunk))
  );
  const pollQueries = useQueries({
    queries: activeChunks.map(environmentIdsChunk =>
      trpc.cloudEnvironments.buildStatuses.queryOptions(
        { environmentIds: environmentIdsChunk, ...scope },
        {
          enabled: enabled && environmentIdsChunk.length > 0,
          staleTime: 0,
          // A poll chunk identical to a snapshot chunk shares its query key, and
          // the snapshot read already covers the mount. An active-only chunk must
          // still fetch on mount so a cached completed status cannot hide a newly
          // active build from the poll interval.
          refetchOnMount: !snapshotChunkKeys.has(JSON.stringify(environmentIdsChunk)),
          refetchInterval: query => {
            const statuses = query.state.data?.statuses;
            if (statuses === undefined) {
              return BUILD_POLL_MS;
            }
            const updatedAt = query.state.dataUpdatedAt;
            for (const environmentId of environmentIdsChunk) {
              const entry = Object.hasOwn(statuses, environmentId)
                ? statuses[environmentId]
                : undefined;
              // The snapshot read has the newest status before the post-render
              // effect updates the retained map; interval evaluation must see it
              // so a newly active build schedules a poll timer on the same render.
              let baseline = knownStatuses.get(retentionKey(environmentId));
              const snapshot = snapshotLatest.get(environmentId);
              if (
                snapshot !== undefined &&
                (baseline === undefined || snapshot.updatedAt >= baseline.updatedAt)
              ) {
                baseline = snapshot;
              }
              let latest = baseline;
              if (
                entry?.ok === true &&
                (baseline === undefined || updatedAt >= baseline.updatedAt)
              ) {
                latest = { status: entry.status, updatedAt };
              }
              if (latest !== undefined && isBuildActive(latest.status.activeBuild)) {
                return BUILD_POLL_MS;
              }
            }
            return false;
          },
        }
      )
    ),
  });

  const latestStatuses = new Map(snapshotLatest);
  for (const [chunkIndex, chunk] of activeChunks.entries()) {
    const query = pollQueries[chunkIndex];
    const statuses = query?.data?.statuses;
    const batchFailed = query?.isError === true;
    const updatedAt = query?.dataUpdatedAt ?? 0;
    const failureAt = Math.max(updatedAt, query?.errorUpdatedAt ?? 0);
    for (const environmentId of chunk) {
      const previous = latestStatuses.get(environmentId);
      const entry =
        statuses !== undefined && Object.hasOwn(statuses, environmentId)
          ? statuses[environmentId]
          : undefined;
      if (batchFailed || entry?.ok === false) {
        if (previous === undefined || failureAt >= previous.updatedAt) {
          failed.set(environmentId, failureAt);
        }
        if (previous !== undefined) {
          latestStatuses.set(environmentId, previous);
        }
      } else if (entry === undefined) {
        if (previous !== undefined) {
          latestStatuses.set(environmentId, previous);
        }
      } else {
        const polled = { status: entry.status, updatedAt };
        const newest = previous === undefined || polled.updatedAt >= previous.updatedAt;
        if (newest) {
          latestStatuses.set(environmentId, polled);
        }
        const failedAt = failed.get(environmentId);
        if (newest && (failedAt === undefined || polled.updatedAt >= failedAt)) {
          failed.delete(environmentId);
        }
      }
    }
  }

  const statuses = new Map<string, EnvironmentBuildStatusRow>();
  for (const [environmentId, latest] of latestStatuses) {
    statuses.set(environmentId, latest.status);
  }

  // Keep the newest status per environment across renders so a snapshot read
  // that predates a completed poll cannot make a finished build look active
  // again when the poll query is removed.
  useEffect(() => {
    const currentKeys = new Set(environmentIds.map(environmentId => retentionKey(environmentId)));
    for (const key of knownStatuses.keys()) {
      if (!currentKeys.has(key)) {
        knownStatuses.delete(key);
      }
    }
    for (const [environmentId, latest] of latestStatuses) {
      const key = retentionKey(environmentId);
      const previous = knownStatuses.get(key);
      if (previous === undefined || latest.updatedAt >= previous.updatedAt) {
        knownStatuses.set(key, latest);
      }
    }
  });

  const remove = useMutation(
    trpc.cloudEnvironments.delete.mutationOptions({
      onSuccess: (_result, variables) => {
        const mutationScope = environmentScope(variables.organizationId);
        queryClient.removeQueries({
          queryKey: trpc.cloudEnvironments.buildStatus.queryKey({
            environmentId: variables.environmentId,
            ...mutationScope,
          }),
        });
        queryClient.removeQueries({
          queryKey: trpc.cloudEnvironments.buildStatuses.queryKey({
            environmentIds: [variables.environmentId],
            ...mutationScope,
          }),
        });
        void queryClient.invalidateQueries(trpc.cloudEnvironments.listAll.pathFilter());
        void queryClient.invalidateQueries(trpc.cloudEnvironments.list.pathFilter());
        void queryClient.invalidateQueries(trpc.cloudEnvironments.buildStatuses.pathFilter());
      },
      onError: error => {
        toast.error(organizationErrorMessage(error));
      },
    })
  );

  return {
    list,
    canManage: canManageQuery.data?.canManage ?? false,
    buildStatusFor: (environmentId: string): EnvironmentBuildStatusRow | undefined =>
      statuses.get(environmentId),
    buildStatusFailedFor: (environmentId: string): boolean => failed.has(environmentId),
    retryBuildStatus: () => {
      const snapshotChunksToRetry = new Set<number>();
      for (const [chunkIndex, query] of snapshotQueries.entries()) {
        if (query.isError) {
          snapshotChunksToRetry.add(chunkIndex);
        }
      }
      for (const [chunkIndex, chunk] of environmentChunks.entries()) {
        if (chunk.some(environmentId => failed.has(environmentId))) {
          snapshotChunksToRetry.add(chunkIndex);
        }
      }
      for (const chunkIndex of snapshotChunksToRetry) {
        void snapshotQueries[chunkIndex]?.refetch();
      }
      for (const query of pollQueries) {
        if (query.isError) {
          void query.refetch();
        }
      }
    },
    deleteEnvironment: remove,
  };
}
