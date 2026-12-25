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
import {
  forgetEnvironmentChoice,
  usePersistedEnvironmentChoice,
} from '@/lib/hooks/environment-choice';
import { useTRPC } from '@/lib/trpc';

/** Never fetched: the list query is disabled until the repository resolves. */
const NO_REPOSITORY = { platform: 'github', fullName: '' } as const;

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
  const lastKnownStatusesRef = useRef(new Map<string, KnownBuildStatus>());
  const knownStatuses = lastKnownStatusesRef.current;

  // One batched read per up-to-100 matches. Active builds are polled separately
  // below, so a missing or inaccessible entry never re-reads the whole chunk.
  const snapshotQueries = useQueries({
    queries: environmentChunks.map(environmentIdsChunk =>
      trpc.cloudEnvironments.buildStatuses.queryOptions(
        { environmentIds: environmentIdsChunk, ...scope },
        {
          enabled: environmentIdsChunk.length > 0,
          staleTime: 0,
        }
      )
    ),
  });

  const byId = new Map<string, EnvironmentBuildStatusRow>();
  const failed = new Set<string>();
  const latestStatuses = new Map<string, KnownBuildStatus>();
  for (const [chunkIndex, chunk] of environmentChunks.entries()) {
    const query = snapshotQueries[chunkIndex];
    const statuses = query?.data?.statuses;
    const batchFailed = query?.isError === true;
    const updatedAt = query?.dataUpdatedAt ?? 0;
    for (const environmentId of chunk) {
      const previous = knownStatuses.get(environmentId);
      const entry = statuses?.[environmentId];
      if (batchFailed || (entry !== undefined && !entry.ok)) {
        failed.add(environmentId);
        if (previous !== undefined) {
          latestStatuses.set(environmentId, previous);
        }
      } else if (entry === undefined) {
        if (previous !== undefined) {
          latestStatuses.set(environmentId, previous);
        }
      } else {
        const snapshot = { status: entry.status, updatedAt };
        latestStatuses.set(
          environmentId,
          previous !== undefined && previous.updatedAt > snapshot.updatedAt ? previous : snapshot
        );
      }
    }
  }

  // Only environments with an active build pay a poll: one per-environment read
  // per running build instead of re-reading every matching environment.
  const pollIds = environmentIds.filter(environmentId => {
    const latest = latestStatuses.get(environmentId);
    return latest !== undefined && isBuildActive(latest.status.activeBuild);
  });
  const pollQueries = useQueries({
    queries: pollIds.map(environmentId =>
      trpc.cloudEnvironments.buildStatus.queryOptions(
        { environmentId, ...scope },
        {
          staleTime: 0,
          refetchInterval: query => {
            const status = query.state.data;
            if (status === undefined) {
              return BUILD_POLL_MS;
            }
            return isBuildActive(status.activeBuild) ? BUILD_POLL_MS : false;
          },
        }
      )
    ),
  });

  // Overlay the per-environment polls during derivation, preferring whichever
  // read is newer so a stale cached poll cannot replace a fresh active snapshot
  // and a completed poll does not mutate (or clear the error of) the chunk cache.
  for (const [index, environmentId] of pollIds.entries()) {
    const query = pollQueries[index];
    const status = query?.data;
    if (status !== undefined) {
      const polled = { status, updatedAt: query?.dataUpdatedAt ?? 0 };
      const latest = latestStatuses.get(environmentId);
      if (latest === undefined || polled.updatedAt >= latest.updatedAt) {
        latestStatuses.set(environmentId, polled);
      }
    }
  }

  for (const [environmentId, latest] of latestStatuses) {
    byId.set(environmentId, latest.status);
  }

  useEffect(() => {
    const currentIds = new Set(environmentIds);
    for (const environmentId of knownStatuses.keys()) {
      if (!currentIds.has(environmentId)) {
        knownStatuses.delete(environmentId);
      }
    }
    for (const [environmentId, latest] of latestStatuses) {
      const previous = knownStatuses.get(environmentId);
      if (previous === undefined || latest.updatedAt >= previous.updatedAt) {
        knownStatuses.set(environmentId, latest);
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
      void queryClient.refetchQueries({
        queryKey: trpc.cloudEnvironments.buildStatuses.queryKey(),
      });
      void queryClient.refetchQueries({
        queryKey: trpc.cloudEnvironments.buildStatus.queryKey(),
      });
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
