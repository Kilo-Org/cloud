import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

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
import { type EnvironmentBuildStatusRow } from '@/lib/cloud-environments/environment-build-copy';
import { useEnvironmentBuildStatuses } from '@/lib/cloud-environments/use-environment-build-statuses';
import {
  forgetEnvironmentChoice,
  usePersistedEnvironmentChoice,
} from '@/lib/hooks/environment-choice';
import { useTRPC } from '@/lib/trpc';

/** Never fetched: the list query is disabled until the repository resolves. */
const NO_REPOSITORY = { platform: 'github', fullName: '' } as const;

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
  const repositoryScope = wire === null ? '' : JSON.stringify(wire);
  const retentionScope = `${organizationId ?? ''}|${repositoryScope}`;
  const { environmentChunks, activeChunks, buildStatusFor, buildStatusFailedFor } =
    useEnvironmentBuildStatuses({
      environmentIds,
      scope,
      retentionScope,
      enabled: true,
    });

  return {
    matches,
    isError: list.isError,
    retryEnvironmentList: () => {
      void list.refetch();
    },
    selection,
    environment: selectedEnvironment(selection),
    buildStatusFor,
    buildStatusFailedFor,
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
