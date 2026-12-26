import { type MutationOptions, type QueryClient, type QueryKey } from '@tanstack/react-query';

import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { type useTRPC } from '@/lib/trpc';

type AgentProfilesTrpc = ReturnType<typeof useTRPC>['agentProfiles'];

/** The per-profile section reads a profile mutation can affect. */
export type AgentProfileSection =
  | 'vars'
  | 'commands'
  | 'mcpServers'
  | 'skills'
  | 'kiloCommands'
  | 'instructions'
  | 'agents';

/**
 * Add the hook's context organization to a mutation's input, so every screen
 * under the same context does not repeat `organizationId` at each call site.
 * `organizationId` is optional in every `agentProfiles.*` input, so the merged
 * object is still the procedure's input type.
 *
 * Shared by the profile-management mutation hooks so their inputs carry the same
 * organization context.
 */
export function withOrganization<
  TData,
  TError,
  TVariables extends { organizationId?: string },
  TContext,
>(
  options: MutationOptions<TData, TError, TVariables, TContext>,
  organizationId: string | undefined
): MutationOptions<TData, TError, TVariables, TContext> {
  const mutationFn = options.mutationFn;
  if (!mutationFn || organizationId === undefined) {
    return options;
  }
  return {
    ...options,
    // The wrapper must return the underlying promise unchanged; `async` without
    // an await trips `require-await` (same conflict noted in use-code-reviewer).
    // eslint-disable-next-line typescript-eslint/promise-function-async -- wraps a promise-returning mutationFn
    mutationFn: (variables, context) => mutationFn({ ...variables, organizationId }, context),
  };
}

/**
 * Invalidate the profile list queries for one owner scope.
 *
 * An organization mutation refetches only that organization's `list` and
 * `listCombined` reads. A personal mutation refetches the personal `list`
 * (`organizationId: undefined`, which partial-matches the empty input the list
 * hook uses) and every `listCombined` read, because an organization's combined
 * list embeds the personal profiles and `effectiveDefaultId`.
 */
export function invalidateAgentProfileLists(
  queryClient: QueryClient,
  trpc: AgentProfilesTrpc,
  organizationId: string | undefined
): void {
  if (organizationId !== undefined) {
    void queryClient.invalidateQueries({ queryKey: trpc.list.queryKey({ organizationId }) });
    void queryClient.invalidateQueries({
      queryKey: trpc.listCombined.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.resolvedAgents.queryKey({ organizationId }),
    });
    return;
  }
  void queryClient.invalidateQueries({ queryKey: trpc.list.queryKey({ organizationId }) });
  void queryClient.invalidateQueries(trpc.listCombined.pathFilter());
  void queryClient.invalidateQueries(trpc.resolvedAgents.pathFilter());
}

/** Lists plus repo bindings for the owner scope, as a profile deletion needs. */
export function invalidateAgentProfileListsAndBindings(
  queryClient: QueryClient,
  trpc: AgentProfilesTrpc,
  organizationId: string | undefined
): void {
  invalidateAgentProfileLists(queryClient, trpc, organizationId);
  void queryClient.invalidateQueries({
    queryKey: trpc.listRepoBindings.queryKey({ organizationId }),
  });
}

/** The profile's `overview` and `get` summary reads in this owner scope. */
export function invalidateAgentProfileSummary(
  queryClient: QueryClient,
  trpc: AgentProfilesTrpc,
  { profileId, organizationId }: { profileId: string; organizationId: string | undefined }
): void {
  void queryClient.invalidateQueries({
    queryKey: trpc.overview.queryKey({ profileId, organizationId }),
  });
  void queryClient.invalidateQueries({
    queryKey: trpc.get.queryKey({ profileId, organizationId }),
  });
}

/**
 * Every profile summary in one owner scope, for a default-owner switch that
 * changes sibling profiles' `isDefault` without touching any section read or
 * another organization's cache.
 */
export function invalidateAgentProfileOwnerSummaries(
  queryClient: QueryClient,
  trpc: AgentProfilesTrpc,
  organizationId: string | undefined
): void {
  // The owner-only input is a partial profile input: the query key matches
  // every profile summary whose input carries the same organizationId.
  const scope = { organizationId };
  void queryClient.invalidateQueries({ queryKey: trpc.overview.queryKey(scope) });
  void queryClient.invalidateQueries({ queryKey: trpc.get.queryKey(scope) });
}

/** Replace only the matching row's `enabled` flag, leaving every other row intact. */
export function withRowEnabled<T extends { id: string; enabled: boolean }>(
  rows: readonly T[],
  id: string,
  enabled: boolean
): T[] {
  return rows.map(row => (row.id === id ? { ...row, enabled } : row));
}

/** The generation-stamped rollback data recorded before an optimistic write. */
export type OptimisticMutationContext = {
  generation: number;
  previous: [QueryKey, unknown][];
};

/**
 * Cancel and snapshot every query matching `filters`, stamping one mutation
 * generation so an older mutation's failure cannot roll back a newer write.
 */
export async function snapshotOptimisticQueries(
  queryClient: QueryClient,
  mutationKey: string,
  filters: readonly { queryKey: QueryKey }[]
): Promise<OptimisticMutationContext> {
  await Promise.all(filters.map(filter => queryClient.cancelQueries(filter)));
  const previous = filters.flatMap(filter =>
    queryClient.getQueriesData({ queryKey: filter.queryKey })
  );
  return { generation: nextMutationGeneration(mutationKey), previous };
}

/**
 * Snapshot every query matching `filter`, then apply an optimistic row update
 * to the cached lists that exist.
 */
export async function applyOptimisticFilterUpdate<T>({
  queryClient,
  mutationKey,
  filter,
  update,
}: {
  queryClient: QueryClient;
  mutationKey: string;
  filter: { queryKey: QueryKey };
  update: (rows: T[]) => T[];
}): Promise<OptimisticMutationContext> {
  const context = await snapshotOptimisticQueries(queryClient, mutationKey, [filter]);
  queryClient.setQueriesData<T[]>(filter, old => (old ? update(old) : old));
  return context;
}

/** Restore a snapshot unless a newer mutation already owns that cache region. */
export function rollbackOptimisticMutation(
  queryClient: QueryClient,
  mutationKey: string,
  context: OptimisticMutationContext | undefined
): void {
  if (!context || !isLatestMutationGeneration(mutationKey, context.generation)) {
    return;
  }
  for (const [key, data] of context.previous) {
    queryClient.setQueryData(key, data);
  }
}

/** One per-profile section read in this owner scope. */
export function invalidateAgentProfileSection(
  queryClient: QueryClient,
  trpc: AgentProfilesTrpc,
  {
    section,
    profileId,
    organizationId,
  }: { section: AgentProfileSection; profileId: string; organizationId: string | undefined }
): void {
  const input = { profileId, organizationId };
  switch (section) {
    case 'vars': {
      void queryClient.invalidateQueries(trpc.vars.queryFilter(input));
      return;
    }
    case 'commands': {
      void queryClient.invalidateQueries(trpc.commands.queryFilter(input));
      return;
    }
    case 'mcpServers': {
      void queryClient.invalidateQueries(trpc.mcpServers.queryFilter(input));
      return;
    }
    case 'skills': {
      void queryClient.invalidateQueries(trpc.skills.queryFilter(input));
      return;
    }
    case 'kiloCommands': {
      void queryClient.invalidateQueries(trpc.kiloCommands.queryFilter(input));
      return;
    }
    case 'instructions': {
      void queryClient.invalidateQueries(trpc.instructions.queryFilter(input));
      return;
    }
    case 'agents': {
      void queryClient.invalidateQueries(trpc.agents.queryFilter(input));
      void queryClient.invalidateQueries(trpc.resolvedAgents.queryFilter(input));
      void queryClient.invalidateQueries({
        queryKey: trpc.resolvedAgents.queryKey(
          organizationId === undefined ? {} : { organizationId }
        ),
      });
      return;
    }
    default: {
      const exhaustive: never = section;
      throw new Error(`Unhandled agent profile section: ${String(exhaustive)}`);
    }
  }
}

/**
 * A section toggle or reorder only changes the section read and the whole
 * profile detail; it leaves collection counts and lists untouched.
 */
export function invalidateAgentProfileSectionToggle(
  queryClient: QueryClient,
  trpc: AgentProfilesTrpc,
  {
    section,
    profileId,
    organizationId,
  }: { section: AgentProfileSection; profileId: string; organizationId: string | undefined }
): void {
  invalidateAgentProfileSection(queryClient, trpc, { section, profileId, organizationId });
  void queryClient.invalidateQueries({
    queryKey: trpc.get.queryKey({ profileId, organizationId }),
  });
}
