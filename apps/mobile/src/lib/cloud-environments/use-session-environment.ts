import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';

import { type NewSessionRepository } from '@/components/agents/new-session-repository-state';
import {
  chosenEnvironmentId,
  environmentChoiceKey,
  type EnvironmentSelection,
  type EnvironmentSummaryRow,
  selectedEnvironment,
  selectEnvironment,
  toEnvironmentRepositoryInput,
} from '@/lib/cloud-environments/environment-selection';
import {
  type EnvironmentBuildStatusRow,
  isBuildActive,
} from '@/lib/cloud-environments/environment-build-copy';
import { ENVIRONMENT_BUILD_STATUS_BATCH_MAX } from '@kilocode/cloud-agent-sdk/environment-build-status';
import {
  forgetEnvironmentChoice,
  usePersistedEnvironmentChoice,
} from '@/lib/hooks/environment-choice';
import { useTRPC } from '@/lib/trpc';

/** Never fetched: the list query is disabled until the repository resolves. */
const NO_REPOSITORY = { platform: 'github', fullName: '' } as const;

/** While a build runs, its stage changes without a person asking. */
const BUILD_POLL_MS = 3_000;

type KnownBuildStatus = {
  status: EnvironmentBuildStatusRow;
  updatedAt: number;
};

function chunkEnvironmentIds(environmentIds: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < environmentIds.length; index += ENVIRONMENT_BUILD_STATUS_BATCH_MAX) {
    chunks.push(environmentIds.slice(index, index + ENVIRONMENT_BUILD_STATUS_BATCH_MAX));
  }
  return chunks;
}

/** Everything the new-session form reads about the repository's environments. */
export type SessionEnvironment = {
  /** Every environment that contains the repository; undefined while unknown. */
  matches: EnvironmentSummaryRow[] | undefined;
  /** The list failed to load; a retry re-reads it. */
  isError: boolean;
  retryEnvironmentList: () => void;
  selection: EnvironmentSelection;
  /** The environment the session uses: null when none, undefined while unknown. */
  environment: EnvironmentSummaryRow | null | undefined;
  buildStatusFor: (environmentId: string) => EnvironmentBuildStatusRow | undefined;
  /** This environment's build status read failed; its views show that, not a load. */
  buildStatusFailedFor: (environmentId: string) => boolean;
  /** Re-reads every match's build status. */
  retryBuildStatus: () => void;
  chooseEnvironment: (environmentId: string) => void;
};

/**
 * The cloud environment of a new session in the selected repository: the
 * environments that contain it, the remembered pick among several, and each
 * one's snapshot build.
 *
 * The choice is remembered per repository and scope, the way the web's
 * `useSessionEnvironment` remembers it, so returning to a repository restores
 * the environment picked for it.
 */
export function useSessionEnvironment({
  organizationId,
  repository,
}: {
  organizationId: string | undefined;
  repository: NewSessionRepository | null;
}): SessionEnvironment {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const wire = toEnvironmentRepositoryInput(repository);
  const choiceKey = repository === null ? null : environmentChoiceKey(organizationId, repository);
  const scope = organizationId ? { organizationId } : {};
  const list = useQuery(
    trpc.cloudEnvironments.list.queryOptions(
      { repository: wire ?? NO_REPOSITORY, ...scope },
      { enabled: wire !== null }
    )
  );
  const { stored, saveEnvironmentChoice } = usePersistedEnvironmentChoice();
  // A pick the person just made, before (or instead of) the write that records
  // it: the stored map only moves when its write lands, and a failed write drops
  // the pending value, which would leave the picker on "choose" and Start
  // disabled with no way out. The web keeps the same pick in React state and
  // treats storage as best effort.
  const [madeChoice, setMadeChoice] = useState<{ key: string; environmentId: string } | null>(null);
  const chosenId = chosenEnvironmentId(madeChoice, stored, choiceKey);
  const matches = list.data;
  // A stored pick whose environment no longer contains this repository can
  // never be used again, and the map keeps one entry per repository, so drop it
  // rather than carry a dead key for the life of the install. The list is only
  // read once it has answered: an environment that is unlisted mid-load is not
  // evidence it is gone.
  const storedId = choiceKey === null ? undefined : stored[choiceKey];
  const storedChoiceGone =
    matches !== undefined &&
    storedId !== undefined &&
    !matches.some(environment => environment.id === storedId);
  useEffect(() => {
    if (storedChoiceGone && choiceKey !== null) {
      forgetEnvironmentChoice(choiceKey);
    }
  }, [choiceKey, storedChoiceGone]);
  const selection: EnvironmentSelection =
    wire === null ? { status: 'idle' } : selectEnvironment(matches, chosenId, list.isLoading);

  const environmentIds = useMemo(
    () => (matches ?? []).map(environment => environment.id),
    [matches]
  );
  const environmentChunks = useMemo(() => chunkEnvironmentIds(environmentIds), [environmentIds]);
  const repositoryScope = wire === null ? '' : JSON.stringify(wire);
  const retentionScope = `${organizationId ?? ''}|${repositoryScope}`;
  const retentionKey = (environmentId: string) => `${retentionScope}|${environmentId}`;
  const lastKnownStatusesRef = useRef(new Map<string, KnownBuildStatus>());
  const knownStatuses = lastKnownStatusesRef.current;

  // One snapshot read per bounded batch of matches. Only environments whose latest
  // status has an active build are polled afterwards, in bounded batches of
  // their own, so idle environments are never re-read and a failing poll cannot
  // mark them failed.
  const snapshotQueries = useQueries({
    queries: environmentChunks.map(environmentIdsChunk =>
      trpc.cloudEnvironments.buildStatuses.queryOptions(
        { environmentIds: environmentIdsChunk, ...scope },
        {
          enabled: environmentIdsChunk.length > 0,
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
          enabled: environmentIdsChunk.length > 0,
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

  return {
    matches,
    isError: list.isError,
    retryEnvironmentList: () => {
      void list.refetch();
    },
    selection,
    environment: selectedEnvironment(selection),
    buildStatusFor: (environmentId: string) => byId.get(environmentId),
    buildStatusFailedFor: (environmentId: string) => failed.has(environmentId),
    retryBuildStatus: () => {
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
    },
    chooseEnvironment: (environmentId: string) => {
      if (choiceKey === null) {
        return;
      }
      setMadeChoice({ key: choiceKey, environmentId });
      saveEnvironmentChoice(choiceKey, environmentId);
    },
  };
}
