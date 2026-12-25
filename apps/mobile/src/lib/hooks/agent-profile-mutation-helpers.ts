import { type MutationOptions, type QueryClient } from '@tanstack/react-query';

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
    return;
  }
  void queryClient.invalidateQueries({ queryKey: trpc.list.queryKey({ organizationId }) });
  void queryClient.invalidateQueries(trpc.listCombined.pathFilter());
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
