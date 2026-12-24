/** React Query hooks for managing cloud agent environment profiles. */
'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CombinedProfileMetadataResult as CanonicalCombinedProfileMetadataResult,
  CombinedProfilesResult as CanonicalCombinedProfilesResult,
  ProfileAgentResponse,
  ProfileCommandResponse,
  ProfileInstructionResponse,
  ProfileKiloCommandResponse,
  ProfileMcpServerResponse,
  ProfileMetadata,
  ProfileMetadataWithOwner,
  ProfileOwnerType,
  ProfileOverview,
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
export type {
  ProfileMetadata,
  ProfileMetadataWithOwner,
  ProfileOwnerType,
  ProfileOverview,
  ProfileSummary,
  ProfileSummaryWithOwner,
};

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

// Combined metadata-only profiles result for org context
export type CombinedProfileMetadataResult = CanonicalCombinedProfileMetadataResult & {
  /** Convenience: all profiles with org profiles first, then personal */
  allProfiles: ProfileMetadataWithOwner[];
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
 * Hook to fetch and cache profile metadata without collection counts.
 */
export function useProfileMetadata(options: UseProfilesOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.listMetadata.queryOptions(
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

/**
 * Hook to fetch a single profile's metadata and collection counts.
 */
export function useProfileOverview(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.overview.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );
}

/**
 * Hook to fetch a single profile's environment variables.
 */
export function useProfileVars(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.vars.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );
}

/**
 * Hook to fetch a single profile's setup commands.
 */
export function useProfileCommands(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.commands.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );
}

/**
 * Hook to fetch a single profile's MCP servers.
 */
export function useProfileMcpServers(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.mcpServers.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );
}

/**
 * Hook to fetch a single profile's skills.
 */
export function useProfileSkills(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.skills.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );
}

/**
 * Hook to fetch a single profile's agents.
 */
export function useProfileAgents(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.agents.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );
}

/**
 * Hook to fetch a single profile's slash commands.
 */
export function useProfileKiloCommands(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.kiloCommands.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );
}

/**
 * Hook to fetch a single profile's instructions.
 */
export function useProfileInstructions(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.instructions.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );
}

type ProfileCollectionName =
  | 'vars'
  | 'commands'
  | 'mcpServers'
  | 'skills'
  | 'agents'
  | 'kiloCommands'
  | 'instructions';

const ALL_PROFILE_COLLECTIONS: ProfileCollectionName[] = [
  'vars',
  'commands',
  'mcpServers',
  'skills',
  'agents',
  'kiloCommands',
  'instructions',
];

type ProfileMetadataPatch = { name?: string; description?: string };

function applyProfileMetadataPatch<T extends { name: string; description: string | null }>(
  profile: T,
  patch: ProfileMetadataPatch
): T {
  const name = patch.name !== undefined ? patch.name : profile.name;
  const description = patch.description !== undefined ? patch.description : profile.description;
  if (name === profile.name && description === profile.description) {
    return profile;
  }
  return { ...profile, name, description };
}

function patchProfileList<T extends { id: string; name: string; description: string | null }>(
  profiles: T[],
  profileId: string,
  patch: ProfileMetadataPatch,
  compare?: (a: T, b: T) => number
): T[];
function patchProfileList<T extends { id: string; name: string; description: string | null }>(
  profiles: T[] | undefined,
  profileId: string,
  patch: ProfileMetadataPatch,
  compare?: (a: T, b: T) => number
): T[] | undefined;
function patchProfileList<T extends { id: string; name: string; description: string | null }>(
  profiles: T[] | undefined,
  profileId: string,
  patch: ProfileMetadataPatch,
  compare: (a: T, b: T) => number = (a, b) => a.name.localeCompare(b.name)
): T[] | undefined {
  if (!Array.isArray(profiles)) return profiles;
  let matched = false;
  let changed = false;
  const next = profiles.map(profile => {
    if (profile.id !== profileId) return profile;
    matched = true;
    const patched = applyProfileMetadataPatch(profile, patch);
    if (patched !== profile) changed = true;
    return patched;
  });
  if (!matched || !changed) return profiles;
  if (patch.name !== undefined) next.sort(compare);
  return next;
}

function patchCachedQuery<T>(
  queryClient: ReturnType<typeof useQueryClient>,
  key: readonly unknown[],
  patch: (data: T) => T
) {
  if (queryClient.getQueryState(key) === undefined) return;
  queryClient.setQueryData<T>(key, old => {
    if (old === undefined) return old;
    return patch(old);
  });
}

type CombinedProfilesCacheData = {
  orgProfiles?: Array<{
    id: string;
    name: string;
    description: string | null;
    ownerType?: ProfileOwnerType;
  }>;
  personalProfiles?: Array<{
    id: string;
    name: string;
    description: string | null;
    ownerType?: ProfileOwnerType;
  }>;
  allProfiles?: Array<{
    id: string;
    name: string;
    description: string | null;
    ownerType?: ProfileOwnerType;
  }>;
};

function patchCombinedProfileCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  trpc: ReturnType<typeof useTRPC>,
  organizationId: string | undefined,
  profileId: string,
  patch: ProfileMetadataPatch
) {
  const bucket = organizationId ? 'orgProfiles' : 'personalProfiles';
  const patchCombined = (data: CombinedProfilesCacheData): CombinedProfilesCacheData => {
    const nextBucket = patchProfileList(data[bucket], profileId, patch);
    const hasAllProfiles = Array.isArray(data.allProfiles);
    const nextAllProfiles = hasAllProfiles
      ? patchProfileList(data.allProfiles, profileId, patch, (a, b) => {
          const aPersonal = a.ownerType === 'user' ? 1 : 0;
          const bPersonal = b.ownerType === 'user' ? 1 : 0;
          return aPersonal - bPersonal || a.name.localeCompare(b.name);
        })
      : data.allProfiles;
    if (nextBucket === data[bucket] && nextAllProfiles === data.allProfiles) return data;
    const allProfiles = hasAllProfiles ? { allProfiles: nextAllProfiles } : {};
    return bucket === 'orgProfiles'
      ? { ...data, ...allProfiles, orgProfiles: nextBucket }
      : { ...data, ...allProfiles, personalProfiles: nextBucket };
  };

  for (const method of [trpc.agentProfiles.listCombined, trpc.agentProfiles.listCombinedMetadata]) {
    queryClient.setQueriesData<CombinedProfilesCacheData>(
      { queryKey: organizationId ? method.queryKey({ organizationId }) : method.queryKey() },
      old => (old ? patchCombined(old) : old)
    );
  }
}

function patchProfileMetadataCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  trpc: ReturnType<typeof useTRPC>,
  profileId: string,
  organizationId: string | undefined,
  patch: ProfileMetadataPatch
) {
  const ownerScope = { organizationId };

  patchCachedQuery<ProfileResponse>(
    queryClient,
    trpc.agentProfiles.get.queryKey({ profileId, ...ownerScope }),
    data => applyProfileMetadataPatch(data, patch)
  );
  patchCachedQuery<ProfileOverview>(
    queryClient,
    trpc.agentProfiles.overview.queryKey({ profileId, ...ownerScope }),
    data => applyProfileMetadataPatch(data, patch)
  );
  patchCachedQuery<ProfileSummary[]>(
    queryClient,
    trpc.agentProfiles.list.queryKey(ownerScope),
    data => patchProfileList(data, profileId, patch)
  );
  patchCachedQuery<ProfileMetadata[]>(
    queryClient,
    trpc.agentProfiles.listMetadata.queryKey(ownerScope),
    data => patchProfileList(data, profileId, patch)
  );

  patchCombinedProfileCaches(queryClient, trpc, organizationId, profileId, patch);

  const name = patch.name;
  if (name === undefined) return;

  type SettingsCacheData = {
    repositories: Array<{ profileId: string | null; profileName: string | null }>;
  };
  type RepoBindingCacheRow = { profileId: string; profileName: string };

  patchCachedQuery<SettingsCacheData>(
    queryClient,
    trpc.cloudAgentSettings.get.queryKey(ownerScope),
    data => {
      if (!Array.isArray(data.repositories)) return data;
      let changed = false;
      const repositories = data.repositories.map(repository => {
        if (repository.profileId !== profileId) return repository;
        changed = true;
        return { ...repository, profileName: name };
      });
      return changed ? { ...data, repositories } : data;
    }
  );
  patchCachedQuery<RepoBindingCacheRow[]>(
    queryClient,
    trpc.agentProfiles.listRepoBindings.queryKey(ownerScope),
    data => {
      if (!Array.isArray(data)) return data;
      let changed = false;
      const bindings = data.map(binding => {
        if (binding.profileId !== profileId) return binding;
        changed = true;
        return { ...binding, profileName: name };
      });
      return changed ? bindings : data;
    }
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
        queryKey: trpc.agentProfiles.listMetadata.queryKey({ organizationId }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.listCombined.queryKey(),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.listCombinedMetadata.queryKey(),
      }),
    ]);
  };

  const invalidateProfile = async (
    profileId: string,
    collections: ProfileCollectionName[] = []
  ) => {
    const collectionKeys: Record<ProfileCollectionName, readonly unknown[]> = {
      vars: trpc.agentProfiles.vars.queryKey({ profileId, organizationId }),
      commands: trpc.agentProfiles.commands.queryKey({ profileId, organizationId }),
      mcpServers: trpc.agentProfiles.mcpServers.queryKey({ profileId, organizationId }),
      skills: trpc.agentProfiles.skills.queryKey({ profileId, organizationId }),
      agents: trpc.agentProfiles.agents.queryKey({ profileId, organizationId }),
      kiloCommands: trpc.agentProfiles.kiloCommands.queryKey({ profileId, organizationId }),
      instructions: trpc.agentProfiles.instructions.queryKey({ profileId, organizationId }),
    };
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.get.queryKey({ profileId, organizationId }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.overview.queryKey({ profileId, organizationId }),
      }),
      ...collections.map(collection =>
        queryClient.invalidateQueries({ queryKey: collectionKeys[collection] })
      ),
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
      onSuccess: (_data, variables) => {
        patchProfileMetadataCaches(
          queryClient,
          trpc,
          variables.profileId,
          variables.organizationId,
          { name: variables.name, description: variables.description }
        );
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
        // so invalidate every single-profile query in addition to the list.
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.get.queryKey(),
          }),
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.overview.queryKey(),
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
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.overview.queryKey(),
          }),
          invalidateProfiles(),
        ]);
      },
    })
  );

  const setVar = useMutation(
    trpc.agentProfiles.setVar.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['vars']);
      },
    })
  );

  const deleteVar = useMutation(
    trpc.agentProfiles.deleteVar.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['vars']);
      },
    })
  );

  const setCommands = useMutation(
    trpc.agentProfiles.setCommands.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['commands']);
      },
    })
  );

  const createMcp = useMutation(
    trpc.agentProfiles.createMcp.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['mcpServers']);
      },
    })
  );
  const updateMcp = useMutation(
    trpc.agentProfiles.updateMcp.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['mcpServers']);
      },
    })
  );
  const deleteMcp = useMutation(
    trpc.agentProfiles.deleteMcp.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['mcpServers']);
      },
    })
  );
  const setMcpEnabled = useMutation(
    trpc.agentProfiles.setMcpEnabled.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['mcpServers']);
      },
    })
  );

  const createCustomSkill = useMutation(
    trpc.agentProfiles.createCustomSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['skills']);
      },
    })
  );
  const createSkillsShSkill = useMutation(
    trpc.agentProfiles.createSkillsShSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['skills']);
      },
    })
  );
  const updateSkill = useMutation(
    trpc.agentProfiles.updateSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['skills']);
      },
    })
  );
  const deleteSkill = useMutation(
    trpc.agentProfiles.deleteSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['skills']);
      },
    })
  );
  const setSkillEnabled = useMutation(
    trpc.agentProfiles.setSkillEnabled.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['skills']);
      },
    })
  );

  const createAgent = useMutation(
    trpc.agentProfiles.createAgent.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['agents']);
      },
    })
  );
  const updateAgent = useMutation(
    trpc.agentProfiles.updateAgent.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['agents']);
      },
    })
  );
  const deleteAgent = useMutation(
    trpc.agentProfiles.deleteAgent.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['agents']);
      },
    })
  );

  const createKiloCommand = useMutation(
    trpc.agentProfiles.createKiloCommand.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['kiloCommands']);
      },
    })
  );
  const updateKiloCommand = useMutation(
    trpc.agentProfiles.updateKiloCommand.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['kiloCommands']);
      },
    })
  );
  const deleteKiloCommand = useMutation(
    trpc.agentProfiles.deleteKiloCommand.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['kiloCommands']);
      },
    })
  );
  const setKiloCommandEnabled = useMutation(
    trpc.agentProfiles.setKiloCommandEnabled.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['kiloCommands']);
      },
    })
  );
  const reorderKiloCommands = useMutation(
    trpc.agentProfiles.reorderKiloCommands.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ['kiloCommands']);
      },
    })
  );

  const previewConfigImport = useMutation(
    trpc.agentProfiles.previewConfigImport.mutationOptions({})
  );

  const applyConfigImport = useMutation(
    trpc.agentProfiles.applyConfigImport.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, ALL_PROFILE_COLLECTIONS);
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

/**
 * Hook to fetch org and personal profile metadata without collection counts.
 */
export function useCombinedProfileMetadata(options: UseCombinedProfilesOptions) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.agentProfiles.listCombinedMetadata.queryOptions(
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
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.listCombinedMetadata.queryKey(),
      }),
      // Also invalidate individual list queries
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.list.queryKey({ organizationId }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.list.queryKey({ organizationId: undefined }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.listMetadata.queryKey({ organizationId }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.listMetadata.queryKey({ organizationId: undefined }),
      }),
    ]);
  };

  const invalidateProfile = async (
    profileId: string,
    profileOrgId?: string,
    collections: ProfileCollectionName[] = []
  ) => {
    const collectionKeys: Record<ProfileCollectionName, readonly unknown[]> = {
      vars: trpc.agentProfiles.vars.queryKey({ profileId, organizationId: profileOrgId }),
      commands: trpc.agentProfiles.commands.queryKey({ profileId, organizationId: profileOrgId }),
      mcpServers: trpc.agentProfiles.mcpServers.queryKey({
        profileId,
        organizationId: profileOrgId,
      }),
      skills: trpc.agentProfiles.skills.queryKey({ profileId, organizationId: profileOrgId }),
      agents: trpc.agentProfiles.agents.queryKey({ profileId, organizationId: profileOrgId }),
      kiloCommands: trpc.agentProfiles.kiloCommands.queryKey({
        profileId,
        organizationId: profileOrgId,
      }),
      instructions: trpc.agentProfiles.instructions.queryKey({
        profileId,
        organizationId: profileOrgId,
      }),
    };
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.get.queryKey({ profileId, organizationId: profileOrgId }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.overview.queryKey({ profileId, organizationId: profileOrgId }),
      }),
      ...collections.map(collection =>
        queryClient.invalidateQueries({ queryKey: collectionKeys[collection] })
      ),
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
      onSuccess: (_data, variables) => {
        patchProfileMetadataCaches(
          queryClient,
          trpc,
          variables.profileId,
          variables.organizationId,
          { name: variables.name, description: variables.description }
        );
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
        // so invalidate every single-profile query in addition to the lists.
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.get.queryKey(),
          }),
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.overview.queryKey(),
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
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.overview.queryKey(),
          }),
          invalidateCombinedProfiles(),
        ]);
      },
    })
  );

  const setVar = useMutation(
    trpc.agentProfiles.setVar.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['vars']);
      },
    })
  );

  const deleteVar = useMutation(
    trpc.agentProfiles.deleteVar.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['vars']);
      },
    })
  );

  const setCommands = useMutation(
    trpc.agentProfiles.setCommands.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['commands']);
      },
    })
  );

  const createMcp = useMutation(
    trpc.agentProfiles.createMcp.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['mcpServers']);
      },
    })
  );
  const updateMcp = useMutation(
    trpc.agentProfiles.updateMcp.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['mcpServers']);
      },
    })
  );
  const deleteMcp = useMutation(
    trpc.agentProfiles.deleteMcp.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['mcpServers']);
      },
    })
  );
  const setMcpEnabled = useMutation(
    trpc.agentProfiles.setMcpEnabled.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['mcpServers']);
      },
    })
  );

  const createCustomSkill = useMutation(
    trpc.agentProfiles.createCustomSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['skills']);
      },
    })
  );
  const createSkillsShSkill = useMutation(
    trpc.agentProfiles.createSkillsShSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['skills']);
      },
    })
  );
  const updateSkill = useMutation(
    trpc.agentProfiles.updateSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['skills']);
      },
    })
  );
  const deleteSkill = useMutation(
    trpc.agentProfiles.deleteSkill.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['skills']);
      },
    })
  );
  const setSkillEnabled = useMutation(
    trpc.agentProfiles.setSkillEnabled.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['skills']);
      },
    })
  );

  const createAgent = useMutation(
    trpc.agentProfiles.createAgent.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['agents']);
      },
    })
  );
  const updateAgent = useMutation(
    trpc.agentProfiles.updateAgent.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['agents']);
      },
    })
  );
  const deleteAgent = useMutation(
    trpc.agentProfiles.deleteAgent.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['agents']);
      },
    })
  );

  const createKiloCommand = useMutation(
    trpc.agentProfiles.createKiloCommand.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['kiloCommands']);
      },
    })
  );
  const updateKiloCommand = useMutation(
    trpc.agentProfiles.updateKiloCommand.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['kiloCommands']);
      },
    })
  );
  const deleteKiloCommand = useMutation(
    trpc.agentProfiles.deleteKiloCommand.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['kiloCommands']);
      },
    })
  );
  const setKiloCommandEnabled = useMutation(
    trpc.agentProfiles.setKiloCommandEnabled.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['kiloCommands']);
      },
    })
  );
  const reorderKiloCommands = useMutation(
    trpc.agentProfiles.reorderKiloCommands.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(variables.profileId, variables.organizationId, ['kiloCommands']);
      },
    })
  );

  const previewConfigImport = useMutation(
    trpc.agentProfiles.previewConfigImport.mutationOptions({})
  );

  const applyConfigImport = useMutation(
    trpc.agentProfiles.applyConfigImport.mutationOptions({
      onSuccess: async (_data, variables) => {
        await invalidateProfile(
          variables.profileId,
          variables.organizationId,
          ALL_PROFILE_COLLECTIONS
        );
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
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.listMetadata.queryKey({ organizationId }),
          }),
          ...(organizationId
            ? [
                queryClient.invalidateQueries({
                  queryKey: trpc.agentProfiles.listCombined.queryKey({ organizationId }),
                }),
                queryClient.invalidateQueries({
                  queryKey: trpc.agentProfiles.listCombinedMetadata.queryKey({ organizationId }),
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
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.listMetadata.queryKey({ organizationId }),
          }),
          ...(organizationId
            ? [
                queryClient.invalidateQueries({
                  queryKey: trpc.agentProfiles.listCombined.queryKey({ organizationId }),
                }),
                queryClient.invalidateQueries({
                  queryKey: trpc.agentProfiles.listCombinedMetadata.queryKey({ organizationId }),
                }),
              ]
            : []),
        ]);
      },
    })
  );
}
