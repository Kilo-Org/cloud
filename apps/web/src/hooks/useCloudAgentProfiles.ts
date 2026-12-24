/** React Query hooks for managing cloud agent environment profiles. */
'use client';

import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type {
  CombinedProfilesResult as CanonicalCombinedProfilesResult,
  ProfileAgentResponse,
  ProfileCommandResponse,
  ProfileInstructionResponse,
  ProfileKiloCommandResponse,
  ProfileMcpServerResponse,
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
export type { ProfileOwnerType, ProfileOverview, ProfileSummary, ProfileSummaryWithOwner };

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

type ProfileMetadataItem = Pick<ProfileSummary, 'id' | 'name' | 'description' | 'updatedAt'>;

type ProfileMetadataUpdate = {
  profileId: string;
  name?: string;
  description?: string;
};

type ProfileMetadataPatch = ProfileMetadataUpdate & {
  updatedAt: string;
};

type ProfileRepoBinding = {
  repoFullName: string;
  platform: string;
  profileId: string;
  profileName: string;
};

function patchProfileMetadataItem<T extends ProfileMetadataItem>(
  item: T,
  update: ProfileMetadataPatch
): T | null {
  if (item.id !== update.profileId) return null;
  const name = update.name ?? item.name;
  const description = update.description !== undefined ? update.description : item.description;
  if (name === item.name && description === item.description) return null;
  return { ...item, name, description, updatedAt: update.updatedAt } as T;
}

function patchProfileMetadataList<T extends ProfileMetadataItem>(
  items: T[],
  update: ProfileMetadataPatch
): T[] {
  const index = items.findIndex(item => item.id === update.profileId);
  if (index === -1) return items;
  const patched = patchProfileMetadataItem(items[index], update);
  if (!patched) return items;
  const next = items.slice();
  next[index] = patched;
  return next;
}

async function patchProfileMetadataCaches(
  queryClient: QueryClient,
  trpc: ReturnType<typeof useTRPC>,
  update: ProfileMetadataUpdate & { organizationId?: string }
) {
  const metadataUpdate: ProfileMetadataPatch = {
    profileId: update.profileId,
    name: update.name,
    description: update.description,
    updatedAt: new Date(Date.now()).toISOString(),
  };
  const queryOrganizationId = update.organizationId;

  const combinedQueryKeys: Array<readonly unknown[]> =
    queryOrganizationId !== undefined
      ? [trpc.agentProfiles.listCombined.queryKey({ organizationId: queryOrganizationId })]
      : queryClient
          .getQueryCache()
          .findAll({ queryKey: trpc.agentProfiles.listCombined.queryKey() })
          .map(query => query.queryKey);

  const metadataQueryKeys: Array<readonly unknown[]> = [
    trpc.agentProfiles.get.queryKey({
      profileId: update.profileId,
      organizationId: queryOrganizationId,
    }),
    trpc.agentProfiles.overview.queryKey({
      profileId: update.profileId,
      organizationId: queryOrganizationId,
    }),
    trpc.agentProfiles.list.queryKey({ organizationId: queryOrganizationId }),
    ...combinedQueryKeys,
  ];

  const name = update.name;
  const bindingQueryKeys: Array<readonly unknown[]> =
    name !== undefined
      ? [
          trpc.cloudAgentSettings.get.queryKey({ organizationId: queryOrganizationId }),
          trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: queryOrganizationId }),
        ]
      : [];

  const queryKeys = [...metadataQueryKeys, ...bindingQueryKeys];

  // Cancel any fetch that may have started before this update committed. Otherwise it
  // can resolve afterwards and overwrite the patched metadata with pre-update values.
  const fetchingBeforeCancel = new Set<string>();
  for (const queryKey of queryKeys) {
    const query = queryClient.getQueryCache().find({ queryKey, exact: true });
    if (query?.state.fetchStatus === 'fetching') {
      fetchingBeforeCancel.add(query.queryHash);
    }
  }
  await Promise.all(
    queryKeys.map(queryKey => queryClient.cancelQueries({ queryKey, exact: true }))
  );

  const patchCached = <T>(queryKey: readonly unknown[], transform: (current: T) => T | null) => {
    const query = queryClient.getQueryCache().find({ queryKey, exact: true });
    // `setQueryData` clears `isInvalidated`, so leave pending invalidations untouched;
    // those entries refetch when next mounted instead of dropping the invalidation.
    if (!query || query.state.isInvalidated || query.state.data === undefined) return;
    const current = query.state.data as T;
    const next = transform(current);
    if (next !== null && next !== current) {
      // Keep the previous freshness timestamp so unpatched fields do not appear fresher
      // than they are.
      queryClient.setQueryData<T>(queryKey, next, {
        updatedAt: query.state.dataUpdatedAt,
      });
    }
  };

  patchCached<ProfileDetails>(
    trpc.agentProfiles.get.queryKey({
      profileId: update.profileId,
      organizationId: queryOrganizationId,
    }),
    current => patchProfileMetadataItem(current, metadataUpdate)
  );
  patchCached<ProfileOverview>(
    trpc.agentProfiles.overview.queryKey({
      profileId: update.profileId,
      organizationId: queryOrganizationId,
    }),
    current => patchProfileMetadataItem(current, metadataUpdate)
  );
  patchCached<ProfileSummary[]>(
    trpc.agentProfiles.list.queryKey({ organizationId: queryOrganizationId }),
    current => patchProfileMetadataList(current, metadataUpdate)
  );

  if (queryOrganizationId !== undefined) {
    patchCached<CanonicalCombinedProfilesResult>(
      trpc.agentProfiles.listCombined.queryKey({ organizationId: queryOrganizationId }),
      current => {
        const orgProfiles = patchProfileMetadataList(current.orgProfiles, metadataUpdate);
        return orgProfiles === current.orgProfiles ? null : { ...current, orgProfiles };
      }
    );
  } else {
    for (const queryKey of combinedQueryKeys) {
      patchCached<CanonicalCombinedProfilesResult>(queryKey, current => {
        const personalProfiles = patchProfileMetadataList(current.personalProfiles, metadataUpdate);
        return personalProfiles === current.personalProfiles
          ? null
          : { ...current, personalProfiles };
      });
    }
  }

  if (name !== undefined) {
    patchCached<CloudAgentSettingsData>(
      trpc.cloudAgentSettings.get.queryKey({ organizationId: queryOrganizationId }),
      current => {
        let changed = false;
        const repositories = current.repositories.map(row => {
          if (row.profileId !== update.profileId || row.profileName === name) return row;
          changed = true;
          return { ...row, profileName: name };
        });
        return changed ? { ...current, repositories } : null;
      }
    );
    patchCached<ProfileRepoBinding[]>(
      trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: queryOrganizationId }),
      current => {
        let changed = false;
        const bindings = current.map(binding => {
          if (binding.profileId !== update.profileId || binding.profileName === name) {
            return binding;
          }
          changed = true;
          return { ...binding, profileName: name };
        });
        return changed ? bindings : null;
      }
    );
  }

  // Canceled reads must refetch so an active observer receives post-update server state
  // (including other fields changed since the canceled fetch started) instead of staying
  // idle, and entries with pending invalidations keep their refetch contract.
  for (const queryKey of queryKeys) {
    const query = queryClient.getQueryCache().find({ queryKey, exact: true });
    if (!query || !fetchingBeforeCancel.has(query.queryHash)) continue;
    void queryClient.invalidateQueries({ queryKey, exact: true });
  }
}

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
      onSuccess: async (_data, variables) => {
        await patchProfileMetadataCaches(queryClient, trpc, variables);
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
      onSuccess: async (_data, variables) => {
        await patchProfileMetadataCaches(queryClient, trpc, variables);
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
