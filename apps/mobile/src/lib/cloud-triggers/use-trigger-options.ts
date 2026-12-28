/**
 * The choices the trigger form offers: a GitHub repository, that repository's
 * cloud environments, and the agent profiles the scope owns.
 *
 * Each read is scoped the same way the form's writes are: no organization id is
 * the caller's own GitHub installation and profiles, and an organization id
 * switches all three. The reads stay idle until the caller has what the query
 * needs (a resolved scope, a chosen repository), so a form that has not chosen a
 * repository never lists every environment of the account.
 */

import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { mergeRepositoryOptions, type RepoOption } from '@/components/profiles/repo-bindings-model';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';
import { useTRPC } from '@/lib/trpc';

/** The GitHub repositories a trigger can run in, in the picker's option shape. */
export function useTriggerRepositories(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  const query = useQuery({
    ...(organizationId === undefined
      ? trpc.cloudAgentNext.listGitHubRepositories.queryOptions({ forceRefresh: false })
      : trpc.organizations.cloudAgentNext.listGitHubRepositories.queryOptions({
          organizationId,
          forceRefresh: false,
        })),
    enabled,
  });
  const repositories = useMemo<RepoOption[]>(
    () => mergeRepositoryOptions(query.data?.repositories ?? [], []),
    [query.data]
  );
  return {
    repositories,
    isLoading: enabled && query.isPending,
    // React Query keeps `isError` true when a background refetch fails over
    // cached rows; the picker must only report a failure when it has no list
    // to show, so cached choices stay selectable, especially while offline.
    isError: enabled && query.data === undefined && query.isError,
    // The active query's error, so the picker can name the cause (an access
    // denial is not a server fault) instead of reporting every failure the same
    // way.
    error: query.error,
    refetch: () => {
      void query.refetch();
    },
  };
}

/**
 * The repository's environments. The trigger stores one environment id, so the
 * list is the repository's own: an environment of another repository fails the
 * server's ownership-and-repository check.
 */
export function useTriggerEnvironments(
  organizationId: string | undefined,
  repository: string,
  enabled = true
) {
  const trpc = useTRPC();
  const queryEnabled = enabled && repository.length > 0;
  const query = useQuery(
    trpc.cloudEnvironments.list.queryOptions(
      {
        repository: { platform: 'github', fullName: repository },
        ...(organizationId === undefined ? {} : { organizationId }),
      },
      { enabled: queryEnabled }
    )
  );
  const environments: EnvironmentSummaryRow[] = queryEnabled ? (query.data ?? []) : [];
  return {
    environments,
    isLoading: queryEnabled && query.isPending,
    // A failed background refetch over cached environments must not replace
    // the loaded list in the picker.
    isError: queryEnabled && query.data === undefined && query.isError,
    refetch: () => {
      void query.refetch();
    },
  };
}

export type TriggerChatTarget = Readonly<{
  id: string;
  title: string | null;
  workspaceName: string | null;
}>;

/**
 * The recent Cloud Agent chats a trigger can target in the current scope.
 * Idle until the picker opens, so a form that stays on a new workspace never
 * reads the chat list.
 */
export function useTriggerChatTargets(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  const query = useQuery(
    trpc.webhookTriggers.listChatTargets.queryOptions(
      organizationId === undefined ? {} : { organizationId },
      { enabled }
    )
  );
  return {
    chats: query.data ?? [],
    isLoading: enabled && query.isPending,
    // A failed background refetch over cached chats keeps the loaded list
    // selectable instead of replacing it with an error.
    isError: enabled && query.data === undefined && query.isError,
    refetch: () => {
      void query.refetch();
    },
  };
}

export type TriggerProfileOption = Readonly<{ id: string; name: string }>;

/** The scope's agent profiles, as the form's profile picker names them. */
export function useTriggerProfiles(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  const query = useQuery(
    trpc.agentProfiles.list.queryOptions(organizationId === undefined ? {} : { organizationId }, {
      enabled,
    })
  );
  const profiles = useMemo<TriggerProfileOption[]>(
    () => (query.data ?? []).map(profile => ({ id: profile.id, name: profile.name })),
    [query.data]
  );
  return {
    profiles,
    isLoading: enabled && query.isPending,
    // A failed background refetch over cached profiles must not replace the
    // loaded list in the picker.
    isError: enabled && query.data === undefined && query.isError,
    refetch: () => {
      void query.refetch();
    },
  };
}
