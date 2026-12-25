/* eslint-disable max-lines -- one hook owns the profile CRUD, default switch, vars, commands, and skills mutation contracts */
import { type QueryKey, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner-native';

import { agentProfileMutationErrorMessage } from '@/lib/agent-profile-error-copy';
import {
  invalidateAgentProfileLists,
  invalidateAgentProfileListsAndBindings,
  invalidateAgentProfileOwnerSummaries,
  invalidateAgentProfileSection,
  invalidateAgentProfileSectionToggle,
  invalidateAgentProfileSummary,
  withOrganization,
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
const SKILL_MUTATION_KEY = 'agentProfiles:skill';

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

function withSkillEnabled(
  skills: AgentProfileSkillRow[],
  skillId: string,
  enabled: boolean
): AgentProfileSkillRow[] {
  return skills.map(skill => (skill.id === skillId ? { ...skill, enabled } : skill));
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

  const combinedFilter = trpc.agentProfiles.listCombined.pathFilter();
  const defaultListKey = trpc.agentProfiles.list.queryKey({ organizationId });
  const defaultDetailKey = trpc.agentProfiles.get.queryKey({ organizationId });
  const defaultOverviewKey = trpc.agentProfiles.overview.queryKey({ organizationId });
  const defaultCombinedKey = organizationId
    ? trpc.agentProfiles.listCombined.queryKey({ organizationId })
    : combinedFilter.queryKey;

  const invalidateLists = (scope: string | undefined = organizationId) => {
    invalidateAgentProfileLists(queryClient, trpc.agentProfiles, scope);
  };
  const invalidateListsAndBindings = (scope: string | undefined = organizationId) => {
    invalidateAgentProfileListsAndBindings(queryClient, trpc.agentProfiles, scope);
  };
  const invalidateSummary = (profileId: string, scope: string | undefined = organizationId) => {
    invalidateAgentProfileSummary(queryClient, trpc.agentProfiles, {
      profileId,
      organizationId: scope,
    });
  };
  const invalidateSection = (section: 'vars' | 'commands' | 'skills', profileId: string) => {
    invalidateAgentProfileSection(queryClient, trpc.agentProfiles, {
      section,
      profileId,
      organizationId,
    });
  };
  const toastError = (error: { message: string }) => {
    toast.error(agentProfileMutationErrorMessage(error.message));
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
        effectiveDefaultId:
          (
            personalProfiles.find(profile => profile.isDefault) ??
            orgProfiles.find(profile => profile.isDefault)
          )?.id ?? null,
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

  const snapshotProfiles = async () => {
    await queryClient.cancelQueries({ queryKey: defaultListKey });
    await queryClient.cancelQueries({ queryKey: defaultCombinedKey });
    await queryClient.cancelQueries({ queryKey: defaultDetailKey });
    await queryClient.cancelQueries({ queryKey: defaultOverviewKey });
    const previous: [QueryKey, unknown][] = [
      ...queryClient.getQueriesData<AgentProfileListItem[]>({ queryKey: defaultListKey }),
      ...queryClient.getQueriesData<AgentProfileListCombined>({
        queryKey: defaultCombinedKey,
      }),
      ...queryClient.getQueriesData<AgentProfileDetail>({ queryKey: defaultDetailKey }),
      ...queryClient.getQueriesData<AgentProfileOverview>({ queryKey: defaultOverviewKey }),
    ];
    return { generation: nextMutationGeneration(DEFAULT_MUTATION_KEY), previous };
  };

  const rollbackProfiles = (
    context: { generation: number; previous: [QueryKey, unknown][] } | undefined
  ) => {
    if (!context || !isLatestMutationGeneration(DEFAULT_MUTATION_KEY, context.generation)) {
      return;
    }
    for (const [key, data] of context.previous) {
      queryClient.setQueryData(key, data);
    }
  };

  // The quiet create keeps the same settling and the same invalidation, and
  // drops only the toast: the caller states the refusal on its own surface, so
  // the same failure must not appear twice.
  const create = useMutation(
    withOrganization(
      trpc.agentProfiles.create.mutationOptions({
        ...(options.quietCreateErrorToast ? { networkMode: callbacks.networkMode } : callbacks),
        onSuccess: (_data, variables) => {
          // New Profile creates with no hook-level organization and passes the
          // owner in the mutation input, so invalidate from the effective one.
          const scope = variables.organizationId ?? organizationId;
          invalidateLists(scope);
          if (variables.setAsDefault === true) {
            // The server clears `isDefault` on the previous default sibling.
            invalidateAgentProfileOwnerSummaries(queryClient, trpc.agentProfiles, scope);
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
          // A rename changes the `profileName` embedded in every binding row.
          invalidateListsAndBindings(scope);
          invalidateSummary(profileId, scope);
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
        // only the scoped lists and repo bindings refetch.
        onSuccess: () => {
          invalidateListsAndBindings();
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
          invalidateSection('skills', profileId);
          invalidateSummary(profileId);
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
        },
      }),
      organizationId
    )
  );

  const setSkillEnabled = useMutation(
    withOrganization(
      trpc.agentProfiles.setSkillEnabled.mutationOptions({
        ...callbacks,
        onMutate: async variables => {
          const skillsFilter = trpc.agentProfiles.skills.queryFilter({
            profileId: variables.profileId,
            organizationId,
          });
          await queryClient.cancelQueries(skillsFilter);
          const generation = nextMutationGeneration(SKILL_MUTATION_KEY);
          const previous = queryClient.getQueriesData<AgentProfileSkillRow[]>(skillsFilter);
          queryClient.setQueriesData<AgentProfileSkillRow[]>(skillsFilter, old =>
            old ? withSkillEnabled(old, variables.skillId, variables.enabled) : old
          );
          return { generation, previous };
        },
        onError: (error, _variables, context) => {
          if (context && isLatestMutationGeneration(SKILL_MUTATION_KEY, context.generation)) {
            for (const [key, data] of context.previous) {
              queryClient.setQueryData(key, data);
            }
          }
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
