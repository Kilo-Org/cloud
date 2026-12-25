/** React Query hooks for managing cloud agent environment profiles. */
'use client';

import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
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
import {
  useInvalidateCloudAgentSettings,
  type CloudAgentSettingsData,
} from './useCloudAgentSettings';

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

type ProfileUpdatePatch = {
  profileId: string;
  name?: string;
  description?: string;
};

type ProfileMetadataFields = {
  id: string;
  name: string;
  description: string | null;
  updatedAt: string;
};

function patchProfileMetadata<T extends ProfileMetadataFields>(
  profile: T,
  variables: ProfileUpdatePatch,
  updatedAt: string
): T {
  if (profile.id !== variables.profileId) return profile;
  if (variables.name === undefined && variables.description === undefined) return profile;
  const name = variables.name !== undefined ? variables.name : profile.name;
  const description =
    variables.description !== undefined ? variables.description : profile.description;
  return { ...profile, name, description, updatedAt } as T;
}

function patchProfileMetadataList<T extends ProfileMetadataFields>(
  profiles: T[],
  variables: ProfileUpdatePatch,
  updatedAt: string
): T[] {
  let changed = false;
  let nameChanged = false;
  const patched = profiles.map(profile => {
    const next = patchProfileMetadata(profile, variables, updatedAt);
    if (next !== profile) {
      changed = true;
      if (next.name !== profile.name) nameChanged = true;
    }
    return next;
  });
  if (!changed) return profiles;
  if (nameChanged) {
    patched.sort((a, b) => a.name.localeCompare(b.name));
  }
  return patched;
}

type CombinedProfileMetadataCache = {
  orgProfiles: ProfileMetadataFields[];
  personalProfiles: ProfileMetadataFields[];
};

function patchCombinedProfileMetadata<T extends CombinedProfileMetadataCache>(
  data: T,
  variables: ProfileUpdatePatch,
  ownerOrganizationId: string | undefined,
  updatedAt: string
): T {
  const key = ownerOrganizationId !== undefined ? 'orgProfiles' : 'personalProfiles';
  const profiles = data[key];
  const patched = patchProfileMetadataList(profiles, variables, updatedAt);
  if (patched === profiles) return data;
  return { ...data, [key]: patched } as T;
}

type ProfileNamedRow = {
  profileId?: string | null;
  profileName?: string | null;
};

function patchProfileNamedRows<T extends ProfileNamedRow>(
  rows: T[],
  profileId: string,
  name: string
): T[] {
  let changed = false;
  const patched = rows.map(row => {
    if (row.profileId !== profileId || row.profileName === name) return row;
    changed = true;
    return { ...row, profileName: name } as T;
  });
  return changed ? patched : rows;
}

function patchCachedQueryData<T>(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  update: (data: T) => T
) {
  const data = queryClient.getQueryData<T>(queryKey);
  if (data === undefined) return;
  const next = update(data);
  if (next !== data) queryClient.setQueryData(queryKey, next);
}

function patchCachedCombinedProfileQueries<T extends CombinedProfileMetadataCache>(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  variables: ProfileUpdatePatch,
  ownerOrganizationId: string | undefined,
  updatedAt: string
) {
  for (const [key, data] of queryClient.getQueriesData<T>({ queryKey })) {
    if (data === undefined) continue;
    const next = patchCombinedProfileMetadata(data, variables, ownerOrganizationId, updatedAt);
    if (next !== data) queryClient.setQueryData(key, next);
  }
}

type RepoBindingCacheRow = {
  repoFullName: string;
  platform: string;
  profileId: string;
  profileName: string;
};

function patchCachedProfileUpdate(
  queryClient: QueryClient,
  trpc: ReturnType<typeof useTRPC>,
  variables: ProfileUpdatePatch,
  ownerOrganizationId: string | undefined
) {
  if (variables.name === undefined && variables.description === undefined) return;
  const { profileId } = variables;
  const updatedAt = new Date().toISOString();
  patchCachedQueryData<ProfileDetails>(
    queryClient,
    trpc.agentProfiles.get.queryKey({ profileId, organizationId: ownerOrganizationId }),
    data => patchProfileMetadata(data, variables, updatedAt)
  );
  patchCachedQueryData<ProfileOverview>(
    queryClient,
    trpc.agentProfiles.overview.queryKey({ profileId, organizationId: ownerOrganizationId }),
    data => patchProfileMetadata(data, variables, updatedAt)
  );
  patchCachedQueryData<ProfileSummary[]>(
    queryClient,
    trpc.agentProfiles.list.queryKey({ organizationId: ownerOrganizationId }),
    data => patchProfileMetadataList(data, variables, updatedAt)
  );
  patchCachedQueryData<ProfileMetadata[]>(
    queryClient,
    trpc.agentProfiles.listMetadata.queryKey({ organizationId: ownerOrganizationId }),
    data => patchProfileMetadataList(data, variables, updatedAt)
  );
  patchCachedCombinedProfileQueries<CombinedProfileMetadataCache>(
    queryClient,
    trpc.agentProfiles.listCombined.queryKey(),
    variables,
    ownerOrganizationId,
    updatedAt
  );
  patchCachedCombinedProfileQueries<CombinedProfileMetadataCache>(
    queryClient,
    trpc.agentProfiles.listCombinedMetadata.queryKey(),
    variables,
    ownerOrganizationId,
    updatedAt
  );

  if (variables.name === undefined) return;
  const name = variables.name;
  patchCachedQueryData<CloudAgentSettingsData>(
    queryClient,
    trpc.cloudAgentSettings.get.queryKey({ organizationId: ownerOrganizationId }),
    data => {
      const repositories = patchProfileNamedRows(data.repositories, profileId, name);
      return repositories === data.repositories ? data : { ...data, repositories };
    }
  );
  patchCachedQueryData<RepoBindingCacheRow[]>(
    queryClient,
    trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: ownerOrganizationId }),
    data => patchProfileNamedRows(data, profileId, name)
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
        patchCachedProfileUpdate(queryClient, trpc, variables, variables.organizationId);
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

  const setVars = useMutation(
    trpc.agentProfiles.setVars.mutationOptions({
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
    setVars,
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
        patchCachedProfileUpdate(queryClient, trpc, variables, variables.organizationId);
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

  const setVars = useMutation(
    trpc.agentProfiles.setVars.mutationOptions({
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
    setVars,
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
