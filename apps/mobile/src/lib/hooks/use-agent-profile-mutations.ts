/* eslint-disable max-lines -- one hook owns the profile CRUD, default switch, vars, commands, and skills mutation contracts */
import { type QueryKey, useMutation, useQueryClient } from '@tanstack/react-query';

import { announcingToast } from '@/lib/a11y/announcing-toast';

import { agentProfileMutationErrorMessage } from '@/lib/agent-profile-error-copy';
import { invalidateAgentProfileAgents } from '@/lib/hooks/agent-profile-agents-invalidation';
import {
  applyOptimisticFilterUpdate,
  createdAgentProfileSummary,
  insertCreatedProfileInLists,
  invalidateAgentProfileLists,
  invalidateAgentProfileListsAndBindings,
  invalidateAgentProfileOwnerSummaries,
  invalidateAgentProfileSection,
  invalidateAgentProfileSectionToggle,
  invalidateAgentProfileSummary,
  type OptimisticMutationContext,
  rollbackOptimisticMutation,
  scopedMutationKey,
  withOrganization,
  withRowEnabled,
} from '@/lib/hooks/agent-profile-mutation-helpers';
import {
  type AgentProfileDetail,
  type AgentProfileListCombined,
  type AgentProfileListItem,
  type AgentProfileOverview,
  type AgentProfileSkillRow,
} from '@/lib/hooks/agent-profile-types';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { useTRPC } from '@/lib/trpc';

// Optimistic writes on the same cache region are generation-stamped so an older
// mutation's rollback cannot stomp a newer mutation's optimistic value.
const DEFAULT_MUTATION_KEY = 'agentProfiles:default';
// A default switch owns one field of each `listCombined` entry: an organization
// switch writes `orgProfiles` in that organization's read, while a personal
// switch writes `personalProfiles` in every combined read. Rollback restores
// only the owned field, so personal and organization switches can settle in any
// order without restoring each other's optimistic value. Same-field switches
// share this key and stay generation-serialized.
const DEFAULT_COMBINED_MUTATION_KEY = 'agentProfiles:defaultCombined';
const SKILL_MUTATION_KEY = 'agentProfiles:skill';

type CombinedDefaultField = 'orgProfiles' | 'personalProfiles';

function effectiveDefaultIdFor({
  orgProfiles,
  personalProfiles,
}: Pick<AgentProfileListCombined, 'orgProfiles' | 'personalProfiles'>): string | null {
  return (
    (
      personalProfiles.find(profile => profile.isDefault) ??
      orgProfiles.find(profile => profile.isDefault)
    )?.id ?? null
  );
}

type ProfileDefaultMutationContext = {
  scoped: OptimisticMutationContext;
  combined: {
    generation: number;
    field: CombinedDefaultField;
    previous: [QueryKey, AgentProfileListCombined | undefined][];
  };
};

function withDefaultFlag<T extends { id: string; isDefault: boolean }>(
  profiles: readonly T[],
  profileId: string,
  setDefault: boolean
): T[] {
  return profiles.map(profile => withDefaultDetail(profile, profileId, setDefault));
}

function withDefaultDetail<T extends { id: string; isDefault: boolean }>(
  profile: T,
  profileId: string,
  setDefault: boolean
): T {
  const isDefault = setDefault
    ? profile.id === profileId
    : profile.id !== profileId && profile.isDefault;
  return profile.isDefault === isDefault ? profile : { ...profile, isDefault };
}

/**
 * How a caller wants this hook's failures surfaced.
 *
 * `quietCreateErrorToast` silences the error toast of `create` alone, for a
 * caller that already renders the refusal on its own failure surface (the
 * Save-as-profile sheet states the server's sentence inline). Every other
 * mutation, and `create` without this option, keeps the toast.
 */
export type AgentProfileMutationOptions = Readonly<{ quietCreateErrorToast?: boolean }>;

/**
 * Every mutation the profile-management screens call for the profile itself, its
 * variables, setup commands, and skills. Each mutation carries the hook's
 * organization context, toasts a failed server call exactly once, and
 * invalidates only the owner-scoped lists, profile summary, and affected
 * section queries so they reconcile with server truth. `options` moves only
 * `create`'s error toast, for a screen that shows the refusal itself.
 *
 * The section editors (MCP servers, agents, kilo commands) have their own hook
 * in `use-agent-profile-section-mutations`.
 *
 * `setAsDefault`, `clearDefault` and `setSkillEnabled` are optimistic: they
 * snapshot the affected cache in `onMutate`, roll back in `onError` (latest
 * generation only), and invalidate again in `onSettled` to reconcile.
 */
export function useAgentProfileMutations(
  organizationId?: string,
  options: AgentProfileMutationOptions = {}
) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const defaultMutationKey = scopedMutationKey(DEFAULT_MUTATION_KEY, organizationId);
  const combinedMutationKey = scopedMutationKey(DEFAULT_COMBINED_MUTATION_KEY, organizationId);
  const combinedPathFilter = trpc.agentProfiles.listCombined.pathFilter();
  const defaultListKey = trpc.agentProfiles.list.queryKey({ organizationId });
  const defaultDetailKey = trpc.agentProfiles.get.queryKey({ organizationId });
  const defaultOverviewKey = trpc.agentProfiles.overview.queryKey({ organizationId });
  const defaultCombinedKey = organizationId
    ? trpc.agentProfiles.listCombined.queryKey({ organizationId })
    : combinedPathFilter.queryKey;

  const invalidateLists = (scope: string | undefined = organizationId) => {
    invalidateAgentProfileLists(queryClient, trpc.agentProfiles, scope);
  };
  const invalidateListsAndBindings = (scope: string | undefined = organizationId) => {
    invalidateAgentProfileListsAndBindings(queryClient, trpc.agentProfiles, scope);
  };
  const invalidateMetadata = (scope: string | undefined = organizationId) => {
    // Always include `organizationId` so a personal mutation's `{ organizationId:
    // undefined }` key partial-matches the personal `{}` read without matching
    // every organization's metadata cache.
    void queryClient.invalidateQueries({
      queryKey: trpc.agentProfiles.listMetadata.queryKey({ organizationId: scope }),
    });
  };
  const invalidateSummary = (profileId: string, scope: string | undefined = organizationId) => {
    invalidateAgentProfileSummary(queryClient, trpc.agentProfiles, {
      profileId,
      organizationId: scope,
    });
  };
  const invalidateAgents = () => {
    invalidateAgentProfileAgents(queryClient, trpc.agentProfiles);
  };
  const invalidateSection = (section: 'vars' | 'commands' | 'skills', profileId: string) => {
    invalidateAgentProfileSection(queryClient, trpc.agentProfiles, {
      section,
      profileId,
      organizationId,
    });
  };
  const toastError = (error: { message: string }) => {
    announcingToast.error(agentProfileMutationErrorMessage(error.message));
  };
  // `networkMode: 'always'` keeps a save settling while the online manager is
  // offline (NetInfo can misreport while the backend is reachable): the request
  // either succeeds or fails fast, so `isPending` can never stick and the save
  // button always returns to idle.
  const callbacks = {
    networkMode: 'always' as const,
    onError: (error: { message: string }) => {
      toastError(error);
    },
  };
  const applyDefault = (profileId: string, setDefault: boolean) => {
    queryClient.setQueriesData<AgentProfileListItem[]>({ queryKey: defaultListKey }, old =>
      old ? withDefaultFlag(old, profileId, setDefault) : old
    );
    queryClient.setQueriesData<AgentProfileListCombined>({ queryKey: defaultCombinedKey }, old => {
      if (!old) {
        return old;
      }
      const orgProfiles = organizationId
        ? withDefaultFlag(old.orgProfiles, profileId, setDefault)
        : old.orgProfiles;
      const personalProfiles = organizationId
        ? old.personalProfiles
        : withDefaultFlag(old.personalProfiles, profileId, setDefault);
      return {
        ...old,
        orgProfiles,
        personalProfiles,
        effectiveDefaultId: effectiveDefaultIdFor({ orgProfiles, personalProfiles }),
      };
    });
    queryClient.setQueriesData<AgentProfileDetail>({ queryKey: defaultDetailKey }, old =>
      old ? withDefaultDetail(old, profileId, setDefault) : old
    );
    // The Overview renders `isDefault` from the counts read; without this the
    // switch would only move after the invalidation refetch lands.
    queryClient.setQueriesData<AgentProfileOverview>(
      { queryKey: defaultOverviewKey },
      (old: AgentProfileOverview | undefined) =>
        old ? withDefaultDetail(old, profileId, setDefault) : old
    );
  };

  const snapshotProfiles = async (): Promise<ProfileDefaultMutationContext> => {
    const scopedFilters = [
      { queryKey: defaultListKey },
      { queryKey: defaultDetailKey },
      { queryKey: defaultOverviewKey },
    ];
    const combinedFilter = { queryKey: defaultCombinedKey };
    await Promise.all(
      [...scopedFilters, combinedFilter].map(filter => queryClient.cancelQueries(filter))
    );
    const previous = scopedFilters.flatMap(filter =>
      queryClient.getQueriesData({ queryKey: filter.queryKey })
    );
    return {
      scoped: { generation: nextMutationGeneration(defaultMutationKey), previous },
      combined: {
        generation: nextMutationGeneration(combinedMutationKey),
        field: organizationId ? 'orgProfiles' : 'personalProfiles',
        previous: queryClient.getQueriesData<AgentProfileListCombined>({
          queryKey: defaultCombinedKey,
        }),
      },
    };
  };

  const rollbackProfiles = (context: ProfileDefaultMutationContext | undefined) => {
    if (!context) {
      return;
    }
    rollbackOptimisticMutation(queryClient, defaultMutationKey, context.scoped);
    const { combined } = context;
    if (!isLatestMutationGeneration(combinedMutationKey, combined.generation)) {
      return;
    }
    for (const [key, previous] of combined.previous) {
      if (previous) {
        const current = queryClient.getQueryData<AgentProfileListCombined>(key);
        if (!current) {
          queryClient.setQueryData(key, previous);
        } else {
          const orgProfiles =
            combined.field === 'orgProfiles' ? previous.orgProfiles : current.orgProfiles;
          const personalProfiles =
            combined.field === 'personalProfiles'
              ? previous.personalProfiles
              : current.personalProfiles;
          queryClient.setQueryData(key, {
            ...current,
            orgProfiles,
            personalProfiles,
            effectiveDefaultId: effectiveDefaultIdFor({ orgProfiles, personalProfiles }),
          });
        }
      }
    }
  };

  // The quiet create keeps the same settling and the same invalidation, and
  // drops only the toast: the caller states the refusal on its own surface, so
  // the same failure must not appear twice.
  const create = useMutation(
    withOrganization(
      trpc.agentProfiles.create.mutationOptions({
        ...(options.quietCreateErrorToast ? { networkMode: callbacks.networkMode } : callbacks),
        onSuccess: async (data, variables) => {
          // New Profile creates with no hook-level organization and passes the
          // owner in the mutation input, so invalidate from the effective one.
          const scope = variables.organizationId ?? organizationId;
          // Keep the selector's counts current before the invalidated refetch
          // lands, in the canonical list cache rather than component state.
          await insertCreatedProfileInLists(queryClient, trpc.agentProfiles, {
            organizationId: scope,
            profile: createdAgentProfileSummary({
              id: data.id,
              name: variables.name,
              description: variables.description,
              vars: variables.vars,
              commands: variables.commands,
              isDefault: variables.setAsDefault === true,
              createdAt: new Date().toISOString(),
            }),
          });
          invalidateLists(scope);
          invalidateMetadata(scope);
          if (variables.setAsDefault === true) {
            // The server clears `isDefault` on the previous default sibling.
            invalidateAgentProfileOwnerSummaries(queryClient, trpc.agentProfiles, scope);
            invalidateAgents();
          }
        },
      }),
      organizationId
    )
  );
  const update = useMutation(
    withOrganization(
      trpc.agentProfiles.update.mutationOptions({
        ...callbacks,
        onSuccess: (_data, { profileId, organizationId: inputOrganizationId }) => {
          const scope = inputOrganizationId ?? organizationId;
          // A rename changes the `profileName` embedded in every binding row
          // and the section headers' metadata list.
          invalidateListsAndBindings(scope);
          invalidateSummary(profileId, scope);
          invalidateMetadata(scope);
        },
      }),
      organizationId
    )
  );
  const deleteProfile = useMutation(
    withOrganization(
      trpc.agentProfiles.delete.mutationOptions({
        ...callbacks,
        // The deleted profile's screens stay mounted until navigation ends.
        // Refetching that profile's own reads can only fail with NOT_FOUND, so
        // only the scoped lists, metadata list, repo bindings, and default
        // (omitted-`profileId`) agents reads refetch.
        onSuccess: (_data, variables) => {
          const scope = variables.organizationId ?? organizationId;
          invalidateListsAndBindings(scope);
          invalidateMetadata(scope);
          // A deleted default can change which profile's agents the omitted
          // `profileId` reads resolve to; the predicate leaves the deleted
          // profile's explicit reads alone.
          invalidateAgents();
        },
      }),
      organizationId
    )
  );
  const setVar = useMutation(
    withOrganization(
      trpc.agentProfiles.setVar.mutationOptions({
        ...callbacks,
        onSuccess: (_data, { profileId }) => {
          invalidateSection('vars', profileId);
          invalidateSummary(profileId);
          invalidateLists();
        },
      }),
      organizationId
    )
  );
  const deleteVar = useMutation(
    withOrganization(
      trpc.agentProfiles.deleteVar.mutationOptions({
        ...callbacks,
        onSuccess: (_data, { profileId }) => {
          invalidateSection('vars', profileId);
          invalidateSummary(profileId);
          invalidateLists();
        },
      }),
      organizationId
    )
  );
  const setCommands = useMutation(
    withOrganization(
      trpc.agentProfiles.setCommands.mutationOptions({
        ...callbacks,
        onSuccess: (_data, { profileId }) => {
          invalidateSection('commands', profileId);
          invalidateSummary(profileId);
          invalidateLists();
        },
      }),
      organizationId
    )
  );
  const createCustomSkill = useMutation(
    withOrganization(
      trpc.agentProfiles.createCustomSkill.mutationOptions({
        ...callbacks,
        onSuccess: (_data, { profileId }) => {
          invalidateSection('skills', profileId);
          invalidateSummary(profileId);
          invalidateLists();
        },
      }),
      organizationId
    )
  );
  const updateSkill = useMutation(
    withOrganization(
      trpc.agentProfiles.updateSkill.mutationOptions({
        ...callbacks,
        onSuccess: (_data, { profileId }) => {
          invalidateAgentProfileSectionToggle(queryClient, trpc.agentProfiles, {
            section: 'skills',
            profileId,
            organizationId,
          });
        },
      }),
      organizationId
    )
  );
  const deleteSkill = useMutation(
    withOrganization(
      trpc.agentProfiles.deleteSkill.mutationOptions({
        ...callbacks,
        onSuccess: (_data, { profileId }) => {
          invalidateSection('skills', profileId);
          invalidateSummary(profileId);
          invalidateLists();
        },
      }),
      organizationId
    )
  );

  const setAsDefault = useMutation(
    withOrganization(
      trpc.agentProfiles.setAsDefault.mutationOptions({
        ...callbacks,
        onMutate: async variables => {
          const context = await snapshotProfiles();
          applyDefault(variables.profileId, true);
          return context;
        },
        onError: (error, _variables, context) => {
          rollbackProfiles(context);
          toastError(error);
        },
        onSettled: () => {
          invalidateLists();
          invalidateAgentProfileOwnerSummaries(queryClient, trpc.agentProfiles, organizationId);
          invalidateAgents();
        },
      }),
      organizationId
    )
  );

  const clearDefault = useMutation(
    withOrganization(
      trpc.agentProfiles.clearDefault.mutationOptions({
        ...callbacks,
        onMutate: async variables => {
          const context = await snapshotProfiles();
          applyDefault(variables.profileId, false);
          return context;
        },
        onError: (error, _variables, context) => {
          rollbackProfiles(context);
          toastError(error);
        },
        onSettled: () => {
          invalidateLists();
          invalidateAgentProfileOwnerSummaries(queryClient, trpc.agentProfiles, organizationId);
          invalidateAgents();
        },
      }),
      organizationId
    )
  );

  const setSkillEnabled = useMutation(
    withOrganization(
      trpc.agentProfiles.setSkillEnabled.mutationOptions({
        ...callbacks,
        onMutate: variables => {
          const skillsFilter = trpc.agentProfiles.skills.queryFilter({
            profileId: variables.profileId,
            organizationId,
          });
          return applyOptimisticFilterUpdate<AgentProfileSkillRow>({
            queryClient,
            mutationKey: scopedMutationKey(SKILL_MUTATION_KEY, organizationId, variables.profileId),
            filter: skillsFilter,
            update: old => withRowEnabled(old, variables.skillId, variables.enabled),
          });
        },
        onError: (error, variables, context) => {
          rollbackOptimisticMutation(
            queryClient,
            scopedMutationKey(SKILL_MUTATION_KEY, organizationId, variables.profileId),
            context
          );
          toastError(error);
        },
        onSettled: (_data, _error, variables) => {
          invalidateAgentProfileSectionToggle(queryClient, trpc.agentProfiles, {
            section: 'skills',
            profileId: variables.profileId,
            organizationId,
          });
        },
      }),
      organizationId
    )
  );

  return {
    create,
    update,
    deleteProfile,
    setAsDefault,
    clearDefault,
    setVar,
    deleteVar,
    setCommands,
    createCustomSkill,
    updateSkill,
    deleteSkill,
    setSkillEnabled,
  };
}
