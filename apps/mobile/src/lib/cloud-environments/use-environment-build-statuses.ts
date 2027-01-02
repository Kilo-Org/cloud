import { useEffect, useMemo, useRef } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';

import {
  type EnvironmentBuildStatusRow,
  isBuildActive,
} from '@/lib/cloud-environments/environment-build-copy';
import { useTRPC } from '@/lib/trpc';

/** While a build runs, its stage changes without a person asking. */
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

type BuildStatusRetryMode = 'all-current-chunks' | 'failed-chunks';

export function useEnvironmentBuildStatuses({
  environmentIds,
  scope,
  retentionScope,
  enabled = true,
  snapshotStaleTime,
  retryMode,
}: {
  environmentIds: readonly string[];
  scope: { organizationId?: string };
  retentionScope: string;
  enabled?: boolean;
  snapshotStaleTime?: number;
  retryMode: BuildStatusRetryMode;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const environmentChunks = useMemo(() => chunkEnvironmentIds(environmentIds), [environmentIds]);
  const retentionKey = (environmentId: string) => `${retentionScope}|${environmentId}`;
  const lastKnownStatusesRef = useRef(new Map<string, KnownBuildStatus>());
  const knownStatuses = lastKnownStatusesRef.current;

  // One snapshot read per up-to-100 environments. Only environments whose
  // latest status has an active build are polled afterwards, in bounded chunks
  // of their own, so idle environments are never re-read and a failing poll
  // cannot mark them failed.
  const snapshotQueries = useQueries({
    queries: environmentChunks.map(environmentIdsChunk =>
      trpc.cloudEnvironments.buildStatuses.queryOptions(
        { environmentIds: environmentIdsChunk, ...scope },
        {
          enabled: enabled && environmentIdsChunk.length > 0,
          ...(snapshotStaleTime === undefined ? {} : { staleTime: snapshotStaleTime }),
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

  const byId = new Map<string, EnvironmentBuildStatusRow>();
  for (const [environmentId, latest] of latestStatuses) {
    byId.set(environmentId, latest.status);
  }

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

  const retryBuildStatus = () => {
    if (retryMode === 'all-current-chunks') {
      const refetched = new Set<string>();
      for (const environmentIdsChunk of [...environmentChunks, ...activeChunks]) {
        const serialized = JSON.stringify(environmentIdsChunk);
        if (environmentIdsChunk.length > 0 && !refetched.has(serialized)) {
          refetched.add(serialized);
          void queryClient.refetchQueries({
            queryKey: trpc.cloudEnvironments.buildStatuses.queryKey({
              environmentIds: environmentIdsChunk,
              ...scope,
            }),
            exact: true,
            type: 'active',
          });
        }
      }
      return;
    }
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
  };

  return {
    buildStatusFor: (environmentId: string) => byId.get(environmentId),
    buildStatusFailedFor: (environmentId: string) => failed.has(environmentId),
    retryBuildStatus,
  };
}
