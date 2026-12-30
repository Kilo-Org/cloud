/* eslint-disable max-lines -- one module owns the shared profile mutation cache invalidation and optimistic helpers */
import { type MutationOptions, type QueryClient, type QueryKey } from '@tanstack/react-query';

import {
  type AgentProfileListCombined,
  type AgentProfileListItem,
} from '@/lib/hooks/agent-profile-types';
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
    return;
  }
  void queryClient.invalidateQueries({ queryKey: trpc.list.queryKey({ organizationId }) });
  void queryClient.invalidateQueries(trpc.listCombined.pathFilter());
}

/**
 * Invalidate the effective default profile agents read for one owner scope.
 *
 * An organization mutation refetches only that organization's cache. A
 * personal mutation refetches every effective-default read, because a personal
 * default takes precedence over an organization default in organization
 * contexts too.
 */
export function invalidateEffectiveDefaultAgents(
  queryClient: QueryClient,
  trpc: AgentProfilesTrpc,
  organizationId: string | undefined
): void {
  if (organizationId !== undefined) {
    void queryClient.invalidateQueries({
      queryKey: trpc.effectiveDefaultAgents.queryKey({ organizationId }),
    });
    return;
  }
  void queryClient.invalidateQueries(trpc.effectiveDefaultAgents.pathFilter());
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

/** The full summary a create inserts into the scope's list cache before refetch. */
type CreatedAgentProfileSummary = Omit<AgentProfileListItem, 'ownerType'>;

/**
 * Build the row a successful create optimistically writes into the list cache.
 *
 * The create response carries only the id, so the rest comes from the submitted
 * input and the same rules the create stores: whitespace-only commands never
 * reach the table, while every submitted variable is stored. The counts for
 * collections the create cannot populate are zero.
 */
export function createdAgentProfileSummary({
  id,
  name,
  description,
  vars,
  commands,
  isDefault,
  createdAt,
}: {
  id: string;
  name: string;
  description?: string;
  vars?: readonly unknown[];
  commands?: readonly string[];
  isDefault: boolean;
  createdAt: string;
}): CreatedAgentProfileSummary {
  return {
    id,
    name,
    description: description ?? null,
    isDefault,
    createdAt,
    updatedAt: createdAt,
    varCount: vars?.length ?? 0,
    commandCount: commands?.filter(command => command.trim().length > 0).length ?? 0,
    mcpServerCount: 0,
    skillCount: 0,
    agentCount: 0,
    kiloCommandCount: 0,
    instructionCount: 0,
  };
}

function withoutDefault<T extends { id: string; isDefault: boolean }>(row: T): T {
  return row.isDefault ? { ...row, isDefault: false } : row;
}

/**
 * Insert the created row at the end of the matching owner bucket and, when it is
 * the default, clear the previous default sibling. A row with the same id is
 * replaced so a duplicate create retry cannot list it twice.
 */
function withCreatedProfileRow<T extends { id: string; isDefault: boolean }>(
  rows: readonly T[],
  created: T
): T[] {
  return [
    ...rows
      .filter(row => row.id !== created.id)
      .map(row => (created.isDefault ? withoutDefault(row) : row)),
    created,
  ];
}

function withCreatedProfileInCombined(
  combined: AgentProfileListCombined,
  created: AgentProfileListCombined['orgProfiles'][number]
): AgentProfileListCombined {
  const orgProfiles =
    created.ownerType === 'organization'
      ? withCreatedProfileRow(combined.orgProfiles, created)
      : combined.orgProfiles;
  const personalProfiles =
    created.ownerType === 'user'
      ? withCreatedProfileRow(combined.personalProfiles, created)
      : combined.personalProfiles;
  return {
    ...combined,
    orgProfiles,
    personalProfiles,
    // Personal defaults outrank organization defaults, matching listCombined.
    effectiveDefaultId:
      (
        personalProfiles.find(profile => profile.isDefault) ??
        orgProfiles.find(profile => profile.isDefault)
      )?.id ?? null,
  };
}

/**
 * Write a created profile's summary into the canonical list caches for its owner
 * scope before the mutation invalidates them. A personal create updates the
 * personal list and the personal bucket of every combined list (each embeds
 * personal profiles); an organization create updates only that organization's
 * list and combined read. Matching in-flight reads are cancelled before the
 * write so the invalidation that follows starts a fresh read instead of joining
 * a pre-create response that would overwrite this row. Invalidation remains
 * authoritative afterwards.
 */
export async function insertCreatedProfileInLists(
  queryClient: QueryClient,
  trpc: AgentProfilesTrpc,
  {
    organizationId,
    profile,
  }: { organizationId: string | undefined; profile: CreatedAgentProfileSummary }
): Promise<void> {
  if (organizationId === undefined) {
    await Promise.all([
      // The empty input is a partial-match filter; exact stops it cancelling
      // organization-scoped list reads as well as the personal list.
      queryClient.cancelQueries({ queryKey: trpc.list.queryKey({}), exact: true }),
      queryClient.cancelQueries({ queryKey: trpc.listCombined.pathFilter().queryKey }),
    ]);
    queryClient.setQueryData<AgentProfileListItem[]>(trpc.list.queryKey({}), old =>
      old ? withCreatedProfileRow<AgentProfileListItem>(old, profile) : old
    );
    queryClient.setQueriesData<AgentProfileListCombined>(
      { queryKey: trpc.listCombined.pathFilter().queryKey },
      old => (old ? withCreatedProfileInCombined(old, { ...profile, ownerType: 'user' }) : old)
    );
    return;
  }
  await Promise.all([
    queryClient.cancelQueries({ queryKey: trpc.list.queryKey({ organizationId }) }),
    queryClient.cancelQueries({ queryKey: trpc.listCombined.queryKey({ organizationId }) }),
  ]);
  queryClient.setQueryData<AgentProfileListItem[]>(trpc.list.queryKey({ organizationId }), old =>
    old ? withCreatedProfileRow<AgentProfileListItem>(old, profile) : old
  );
  queryClient.setQueryData<AgentProfileListCombined>(
    trpc.listCombined.queryKey({ organizationId }),
    old =>
      old ? withCreatedProfileInCombined(old, { ...profile, ownerType: 'organization' }) : old
  );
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
      void queryClient.invalidateQueries(trpc.instructionsMetadata.queryFilter(input));
      return;
    }
    case 'agents': {
      // Match only `profileId` so a personal profile's agents cached under an
      // organization context that requested the personal fallback are
      // invalidated too, in a single call with no overlapping filters.
      void queryClient.invalidateQueries(trpc.agents.queryFilter({ profileId }));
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
