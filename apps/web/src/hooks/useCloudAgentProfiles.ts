/** React Query hooks for managing cloud agent environment profiles. */
'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CombinedProfilesResult as CanonicalCombinedProfilesResult,
  ProfileAgentResponse,
  ProfileCommandResponse,
  ProfileInstructionResponse,
  ProfileKiloCommandResponse,
  ProfileMcpServerResponse,
  ProfileOwnerType,
  ProfileResponse,
  ProfileSkillResponse,
  ProfileSummary,
  ProfileSummaryWithOwner,
  ProfileVarResponse,
} from '@kilocode/cloud-agent-profile';
import { useTRPC } from '@/lib/trpc/utils';
import { CLOUD_AGENT_METADATA_STALE_TIME } from '@/lib/cloud-agent/constants';
import { useInvalidateCloudAgentSettings } from './useCloudAgentSettings';

// Types from the tRPC router outputs
export type { ProfileOwnerType, ProfileSummary, ProfileSummaryWithOwner };

export type ProfileVar = ProfileVarResponse;

export type ProfileCommand = ProfileCommandResponse;

export type ProfileMcpServer = ProfileMcpServerResponse;

export type ProfileSkill = ProfileSkillResponse;

export type ProfileAgent = ProfileAgentResponse;

export type ProfileKiloCommand = ProfileKiloCommandResponse;

export type ProfileInstruction = ProfileInstructionResponse;

export type ProfileDetails = ProfileResponse;

// Combined profiles result for org context
export type CombinedProfilesResult = CanonicalCombinedProfilesResult & {
  /** Convenience: all profiles with org profiles first, then personal */
  allProfiles: ProfileSummaryWithOwner[];
};

type UseProfilesOptions = {
  organizationId?: string;
  enabled?: boolean;
};

/**
 * Hook to fetch and cache list of profiles for org or user
 */
export function useProfiles(options: UseProfilesOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.list.queryOptions(
      { organizationId },
      {
        enabled,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );
}

type UseProfileOptions = {
  organizationId?: string;
  enabled?: boolean;
};

/**
 * Hook to fetch single profile with vars and commands
 */
export function useProfile(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.get.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );
}

type UseProfileMutationsOptions = {
  organizationId?: string;
};

/**
 * Hook returning all profile mutation functions
 */
export function useProfileMutations(options: UseProfileMutationsOptions = {}) {
  const { organizationId } = options;
  const invalidateSettings = useInvalidateCloudAgentSettings(organizationId);
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  const invalidateProfiles = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.list.queryKey({ organizationId }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.listCombined.queryKey(),
      }),
    ]);
  };

  const invalidateProfile = async (profileId: string) => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.get.queryKey({ profileId, organizationId }),
      }),
      invalidateProfiles(),
    ]);
  };

  const createProfile = useMutation(
    trpc.agentProfiles.create.mutationOptions({
      onSuccess: async () => {
        await invalidateProfiles();
      },
    })
  );

  const updateProfile = useMutation(
    trpc.agentProfiles.update.mutationOptions({
      onSuccess: async (_data, variables) => {
        await Promise.all([invalidateProfile(variables.profileId), invalidateSettings()]);
      },
    })
  );

  const deleteProfile = useMutation(
    trpc.agentProfiles.delete.mutationOptions({
      onSuccess: async (_data, variables) => {
        await Promise.all([invalidateProfile(variables.profileId), invalidateSettings()]);
      },
    })
  );

  const setAsDefault = useMutation(
    trpc.agentProfiles.setAsDefault.mutationOptions({
      onSuccess: async () => {
        // Setting a default flips isDefault on both the new and previous default,
        // so invalidate every single-profile get query in addition to the list.
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.get.queryKey(),
          }),
          invalidateProfiles(),
        ]);
      },
    })
  );

  const clearDefault = useMutation(
    trpc.agentProfiles.clearDefault.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.get.queryKey(),
          }),
          invalidateProfiles(),
        ]);
      },
    })
  );

  const setVar = useMutation(
    trpc.agentProfiles.setVar.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );

  const deleteVar = useMutation(
    trpc.agentProfiles.deleteVar.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );

  const setCommands = useMutation(
    trpc.agentProfiles.setCommands.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );

  const createMcp = useMutation(
    trpc.agentProfiles.createMcp.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );
  const updateMcp = useMutation(
    trpc.agentProfiles.updateMcp.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );
  const deleteMcp = useMutation(
    trpc.agentProfiles.deleteMcp.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );
  const setMcpEnabled = useMutation(
    trpc.agentProfiles.setMcpEnabled.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );

  const createCustomSkill = useMutation(
    trpc.agentProfiles.createCustomSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );
  const createSkillsShSkill = useMutation(
    trpc.agentProfiles.createSkillsShSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );
  const updateSkill = useMutation(
    trpc.agentProfiles.updateSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );
  const deleteSkill = useMutation(
    trpc.agentProfiles.deleteSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );
  const setSkillEnabled = useMutation(
    trpc.agentProfiles.setSkillEnabled.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );

  const createAgent = useMutation(
    trpc.agentProfiles.createAgent.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );
  const updateAgent = useMutation(
    trpc.agentProfiles.updateAgent.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );
  const deleteAgent = useMutation(
    trpc.agentProfiles.deleteAgent.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );

  const createKiloCommand = useMutation(
    trpc.agentProfiles.createKiloCommand.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );
  const updateKiloCommand = useMutation(
    trpc.agentProfiles.updateKiloCommand.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );
  const deleteKiloCommand = useMutation(
    trpc.agentProfiles.deleteKiloCommand.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );
  const setKiloCommandEnabled = useMutation(
    trpc.agentProfiles.setKiloCommandEnabled.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );
  const reorderKiloCommands = useMutation(
    trpc.agentProfiles.reorderKiloCommands.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );

  const previewConfigImport = useMutation(
    trpc.agentProfiles.previewConfigImport.mutationOptions({})
  );

  const applyConfigImport = useMutation(
    trpc.agentProfiles.applyConfigImport.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId);
      },
    })
  );

  return {
    createProfile,
    updateProfile,
    deleteProfile,
    setAsDefault,
    clearDefault,
    setVar,
    deleteVar,
    setCommands,
    createMcp,
    updateMcp,
    deleteMcp,
    setMcpEnabled,
    createCustomSkill,
    createSkillsShSkill,
    updateSkill,
    deleteSkill,
    setSkillEnabled,
    createAgent,
    updateAgent,
    deleteAgent,
    createKiloCommand,
    updateKiloCommand,
    deleteKiloCommand,
    setKiloCommandEnabled,
    reorderKiloCommands,
    previewConfigImport,
    applyConfigImport,
    /** Manually invalidate profiles list */
    invalidateProfiles,
    /** Manually invalidate specific profile */
    invalidateProfile,
  };
}

/**
 * Convenience hook combining list query with mutations
 */
export function useProfilesWithMutations(options: UseProfilesOptions = {}) {
  const { organizationId, enabled = true } = options;
  const profilesQuery = useProfiles({ organizationId, enabled });
  const mutations = useProfileMutations({ organizationId });

  return {
    ...profilesQuery,
    ...mutations,
  };
}

type UseCombinedProfilesOptions = {
  organizationId: string;
  enabled?: boolean;
};

/**
 * Hook to fetch both org and personal profiles when in org context.
 * Returns profiles grouped by owner type with effective default resolution.
 * Personal default takes precedence over org default.
 */
export function useCombinedProfiles(options: UseCombinedProfilesOptions) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.listCombined.queryOptions(
      { organizationId },
      {
        enabled,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
        select: data => ({
          ...data,
          allProfiles: [...data.orgProfiles, ...data.personalProfiles],
        }),
      }
    )
  );
}

type UseCombinedProfileMutationsOptions = {
  organizationId: string;
};

/**
 * Hook returning profile mutation functions that work with combined profiles.
 * Invalidates both org and personal profile caches.
 */
export function useCombinedProfileMutations(options: UseCombinedProfileMutationsOptions) {
  const { organizationId } = options;
  const invalidateOrgSettings = useInvalidateCloudAgentSettings(organizationId);
  const invalidatePersonalSettings = useInvalidateCloudAgentSettings();
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  const invalidateCombinedProfiles = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.listCombined.queryKey(),
      }),
      // Also invalidate individual list queries
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.list.queryKey({ organizationId }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.list.queryKey({ organizationId: undefined }),
      }),
    ]);
  };

  const invalidateProfile = async (profileId: string, profileOrgId?: string) => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.get.queryKey({ profileId, organizationId: profileOrgId }),
      }),
      invalidateCombinedProfiles(),
    ]);
  };

  const createProfile = useMutation(
    trpc.agentProfiles.create.mutationOptions({
      onSuccess: async () => {
        await invalidateCombinedProfiles();
      },
    })
  );

  const updateProfile = useMutation(
    trpc.agentProfiles.update.mutationOptions({
      onSuccess: async (_data, variables) => {
        await Promise.all([
          invalidateProfile(variables.profileId, variables.organizationId),
          variables.organizationId ? invalidateOrgSettings() : invalidatePersonalSettings(),
        ]);
      },
    })
  );

  const deleteProfile = useMutation(
    trpc.agentProfiles.delete.mutationOptions({
      onSuccess: async (_data, variables) => {
        await Promise.all([
          invalidateProfile(variables.profileId, variables.organizationId),
          variables.organizationId ? invalidateOrgSettings() : invalidatePersonalSettings(),
        ]);
      },
    })
  );

  const setAsDefault = useMutation(
    trpc.agentProfiles.setAsDefault.mutationOptions({
      onSuccess: async () => {
        // Setting a default flips isDefault on both the new and previous default,
        // so invalidate every single-profile get query in addition to the lists.
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.get.queryKey(),
          }),
          invalidateCombinedProfiles(),
        ]);
      },
    })
  );

  const clearDefault = useMutation(
    trpc.agentProfiles.clearDefault.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.get.queryKey(),
          }),
          invalidateCombinedProfiles(),
        ]);
      },
    })
  );

  const setVar = useMutation(
    trpc.agentProfiles.setVar.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );

  const deleteVar = useMutation(
    trpc.agentProfiles.deleteVar.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );

  const setCommands = useMutation(
    trpc.agentProfiles.setCommands.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );

  const createMcp = useMutation(
    trpc.agentProfiles.createMcp.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );
  const updateMcp = useMutation(
    trpc.agentProfiles.updateMcp.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );
  const deleteMcp = useMutation(
    trpc.agentProfiles.deleteMcp.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );
  const setMcpEnabled = useMutation(
    trpc.agentProfiles.setMcpEnabled.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );

  const createCustomSkill = useMutation(
    trpc.agentProfiles.createCustomSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );
  const createSkillsShSkill = useMutation(
    trpc.agentProfiles.createSkillsShSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );
  const updateSkill = useMutation(
    trpc.agentProfiles.updateSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );
  const deleteSkill = useMutation(
    trpc.agentProfiles.deleteSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );
  const setSkillEnabled = useMutation(
    trpc.agentProfiles.setSkillEnabled.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );

  const createAgent = useMutation(
    trpc.agentProfiles.createAgent.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );
  const updateAgent = useMutation(
    trpc.agentProfiles.updateAgent.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );
  const deleteAgent = useMutation(
    trpc.agentProfiles.deleteAgent.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );

  const createKiloCommand = useMutation(
    trpc.agentProfiles.createKiloCommand.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );
  const updateKiloCommand = useMutation(
    trpc.agentProfiles.updateKiloCommand.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );
  const deleteKiloCommand = useMutation(
    trpc.agentProfiles.deleteKiloCommand.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );
  const setKiloCommandEnabled = useMutation(
    trpc.agentProfiles.setKiloCommandEnabled.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );
  const reorderKiloCommands = useMutation(
    trpc.agentProfiles.reorderKiloCommands.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );

  const previewConfigImport = useMutation(
    trpc.agentProfiles.previewConfigImport.mutationOptions({})
  );

  const applyConfigImport = useMutation(
    trpc.agentProfiles.applyConfigImport.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId);
      },
    })
  );

  return {
    createProfile,
    updateProfile,
    deleteProfile,
    setAsDefault,
    clearDefault,
    setVar,
    deleteVar,
    setCommands,
    createMcp,
    updateMcp,
    deleteMcp,
    setMcpEnabled,
    createCustomSkill,
    createSkillsShSkill,
    updateSkill,
    deleteSkill,
    setSkillEnabled,
    createAgent,
    updateAgent,
    deleteAgent,
    createKiloCommand,
    updateKiloCommand,
    deleteKiloCommand,
    setKiloCommandEnabled,
    reorderKiloCommands,
    previewConfigImport,
    applyConfigImport,
    /** Manually invalidate combined profiles */
    invalidateCombinedProfiles,
    /** Manually invalidate specific profile */
    invalidateProfile,
  };
}

/**
 * Convenience hook combining combined profiles query with mutations.
 * Use this when in org context to get both org and personal profiles.
 */
export function useCombinedProfilesWithMutations(options: UseCombinedProfilesOptions) {
  const { organizationId, enabled = true } = options;
  const profilesQuery = useCombinedProfiles({ organizationId, enabled });
  const mutations = useCombinedProfileMutations({ organizationId });

  return {
    ...profilesQuery,
    ...mutations,
  };
}

type UseRepoBindingsOptions = {
  organizationId?: string;
  enabled?: boolean;
};

/**
 * Hook to fetch repo-profile bindings for user or organization.
 */
export function useRepoBindings(options: UseRepoBindingsOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.listRepoBindings.queryOptions(
      { organizationId },
      {
        enabled,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );
}

/**
 * Mutation hook to bind an environment profile to a repository.
 * Invalidates listRepoBindings and profile caches on success.
 */
export function useBindRepoMutation(organizationId?: string) {
  const invalidateSettings = useInvalidateCloudAgentSettings(organizationId);
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return useMutation(
    trpc.agentProfiles.bindToRepo.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          invalidateSettings(),
          // Also invalidate profile queries to ensure UI consistency
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.list.queryKey({ organizationId }),
          }),
          ...(organizationId
            ? [
                queryClient.invalidateQueries({
                  queryKey: trpc.agentProfiles.listCombined.queryKey({ organizationId }),
                }),
              ]
            : []),
        ]);
      },
    })
  );
}

/**
 * Mutation hook to remove a profile binding from a repository.
 * Invalidates listRepoBindings and profile caches on success.
 */
export function useUnbindRepoMutation(organizationId?: string) {
  const invalidateSettings = useInvalidateCloudAgentSettings(organizationId);
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return useMutation(
    trpc.agentProfiles.unbindRepo.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          invalidateSettings(),
          // Also invalidate profile queries to ensure UI consistency
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.list.queryKey({ organizationId }),
          }),
          ...(organizationId
            ? [
                queryClient.invalidateQueries({
                  queryKey: trpc.agentProfiles.listCombined.queryKey({ organizationId }),
                }),
              ]
            : []),
        ]);
      },
    })
  );
}
