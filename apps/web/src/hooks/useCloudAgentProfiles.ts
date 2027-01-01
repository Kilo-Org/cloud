/** React Query hooks for managing cloud agent environment profiles. */
'use client';

import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import {
  MutationObserver,
  shouldThrowError,
  useMutation,
  useQuery,
  useQueryClient,
  type DefaultError,
  type MutationObserverOptions,
  type MutationObserverResult,
  type QueryClient,
  type UseMutationOptions,
  type UseMutationResult,
} from '@tanstack/react-query';
import {
  saveNetworkSecretChanges,
  type NetworkSecretSaveFailure,
} from '@/components/cloud-agent-next/network-secrets-form';
import {
  PROFILE_COLLECTION_NAMES,
  type ProfileCollectionName,
} from '@/components/cloud-agent/profile-editor/profile-tab-collections';
import type { NetworkSecretChange } from '@kilocode/worker-utils/network-secrets';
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
  ProfileSelectorSummary,
  ProfileSkillResponse,
  ProfileSummary,
  ProfileSummaryWithOwner,
  ProfileVarResponse,
} from '@kilocode/cloud-agent-profile';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';
import { useUtsBrowserStatus } from '@/components/auth/uts-browser-status-context';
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
  ProfileSelectorSummary,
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

type ProfileQueryOptionsShape = {
  queryKey: readonly unknown[];
  enabled?: unknown;
};

type ProfileQueryGateState = {
  pending: boolean;
  requested: boolean;
};

const profileQueryGateStates = new WeakMap<object, ProfileQueryGateState>();

/**
 * Keys cloud agent profile queries by the resolved viewer identity inside UtsSessionProvider and
 * disables fetching until an authenticated viewer is available. Outside the provider, the query
 * options are returned unchanged so existing standalone callers keep their key and enabled state.
 * While the viewer gate holds an otherwise enabled query idle during a pending identity
 * resolution, the hook reports loading instead of letting consumers treat it as an empty failure.
 */
function useProfileQueryOptions<T extends ProfileQueryOptionsShape>(options: T): T {
  const uts = useUtsBrowserStatus();
  if (uts === null) return options;
  const viewer = uts.viewerUser?.id;
  const gate = uts.status === 'authenticated' && uts.viewerRetained !== false && Boolean(viewer);
  const requested = options.enabled === undefined ? true : Boolean(options.enabled);
  const gated = {
    ...options,
    queryKey: [...options.queryKey, { viewer: viewer ?? null, reset: uts.identityReset ?? 0 }],
    enabled: requested && gate,
  } as T;
  profileQueryGateStates.set(gated, {
    pending: !gate && uts.status !== 'unauthenticated',
    requested,
  });
  return gated;
}

function useProfileQueryGateLoading<T extends { isLoading: boolean; data?: unknown }>(
  result: T,
  options: ProfileQueryOptionsShape
): T {
  const state = profileQueryGateStates.get(options);
  const loading = state?.pending === true && result.data === undefined && state.requested;
  const latest = useRef({ result, loading });
  latest.current.result = result;
  latest.current.loading = loading;
  const proxyRef = useRef<{ signature: string; proxy: T } | null>(null);
  if (!loading) return result;
  const signature = JSON.stringify(options.queryKey);
  if (proxyRef.current?.signature !== signature) {
    proxyRef.current = {
      signature,
      proxy: new Proxy({} as T, {
        get(_target, property) {
          const current = latest.current;
          if (current.loading) {
            if (property === 'isLoading') {
              void current.result.data;
              return true;
            }
            if (property === 'isFetching') return true;
            if (property === 'fetchStatus') return 'fetching';
            if (property === 'status') return 'pending';
            if (property === 'isPending') {
              void current.result.data;
              return true;
            }
            if (property === 'isError') return false;
            if (property === 'error') return null;
            if (property === 'isLoadingError') return false;
            if (property === 'isRefetchError') return false;
            if (property === 'isSuccess') return false;
            if (property === 'isInitialLoading') {
              void current.result.data;
              return true;
            }
            if (property === 'isPaused') return false;
          }
          return Reflect.get(current.result, property);
        },
        has(_target, property) {
          return Reflect.has(latest.current.result, property);
        },
        ownKeys() {
          return Reflect.ownKeys(latest.current.result);
        },
        getOwnPropertyDescriptor(_target, property) {
          const descriptor = Reflect.getOwnPropertyDescriptor(latest.current.result, property);
          return descriptor === undefined ? undefined : { ...descriptor, configurable: true };
        },
      }),
    };
  }
  return proxyRef.current.proxy;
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
  const queryOptions = useProfileQueryOptions(
    trpc.agentProfiles.list.queryOptions(
      { organizationId },
      {
        enabled,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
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
  const queryOptions = useProfileQueryOptions(
    trpc.agentProfiles.listMetadata.queryOptions(
      { organizationId },
      {
        enabled,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
}

/**
 * Hook to fetch profile selector summaries with only variable and command counts.
 */
export function useProfileSelectorSummaries(options: UseProfilesOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();
  const queryOptions = useProfileQueryOptions(
    trpc.agentProfiles.listSelectorSummaries.queryOptions(
      { organizationId },
      {
        enabled,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
}

/**
 * Hook to fetch single profile with vars and commands
 */
export function useProfile(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();
  const queryOptions = useProfileQueryOptions(
    trpc.agentProfiles.get.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
}

/**
 * Hook to fetch a single profile's metadata and collection counts.
 */
export function useProfileOverview(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();
  const queryOptions = useProfileQueryOptions(
    trpc.agentProfiles.overview.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
}

/**
 * Hook to fetch a single profile's environment variables.
 */
export function useProfileVars(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();
  const queryOptions = useProfileQueryOptions(
    trpc.agentProfiles.vars.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
}

/**
 * Hook to fetch a single profile's setup commands.
 */
export function useProfileCommands(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();
  const queryOptions = useProfileQueryOptions(
    trpc.agentProfiles.commands.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
}

/**
 * Hook to fetch a single profile's MCP servers.
 */
export function useProfileMcpServers(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();
  const queryOptions = useProfileQueryOptions(
    trpc.agentProfiles.mcpServers.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
}

/**
 * Hook to fetch a single profile's skills.
 */
export function useProfileSkills(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();
  const queryOptions = useProfileQueryOptions(
    trpc.agentProfiles.skills.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
}

/**
 * Hook to fetch a single profile's agents.
 */
export function useProfileAgents(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();
  const queryOptions = useProfileQueryOptions(
    trpc.agentProfiles.agents.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
}

/**
 * Hook to fetch a single profile's slash commands.
 */
export function useProfileKiloCommands(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();
  const queryOptions = useProfileQueryOptions(
    trpc.agentProfiles.kiloCommands.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
}

/**
 * Hook to fetch a single profile's instructions.
 */
export function useProfileInstructions(profileId: string, options: UseProfileOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();
  const queryOptions = useProfileQueryOptions(
    trpc.agentProfiles.instructions.queryOptions(
      { profileId, organizationId },
      {
        enabled: enabled && !!profileId,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
}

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
  for (const [key, data] of queryClient.getQueriesData<T>({ queryKey })) {
    if (data === undefined) continue;
    const next = update(data);
    if (next !== data) queryClient.setQueryData(key, next);
  }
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
  patchCachedQueryData<ProfileSelectorSummary[]>(
    queryClient,
    trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId: ownerOrganizationId }),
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

export type SaveProfileNetworkSecretsInput = {
  profileId: string;
  organizationId?: string;
  changes: readonly NetworkSecretChange[];
};

export type SaveProfileNetworkSecretsResult = {
  failures: NetworkSecretSaveFailure[];
  saved: boolean;
};

type NetworkSecretDelete = Extract<NetworkSecretChange, { delete: true }>;
type ProfileTrpcClient = ReturnType<typeof useRawTRPCClient>;

const NETWORK_SECRET_FALLBACK_FAILURE = 'Could not save this network secret.';

function networkSecretErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : NETWORK_SECRET_FALLBACK_FAILURE;
}

/**
 * Saves a batch of network secret changes for a profile: deletes run first with bounded
 * concurrency, then all upserts are sent through the atomic setVars endpoint. Failures are
 * returned in the original input order so callers can retain only unsaved values.
 */
export async function saveProfileNetworkSecrets(
  trpcClient: ProfileTrpcClient,
  input: SaveProfileNetworkSecretsInput
): Promise<SaveProfileNetworkSecretsResult> {
  const { profileId, organizationId, changes } = input;
  const failures = new Array<NetworkSecretSaveFailure | undefined>(changes.length);
  const deletes: NetworkSecretDelete[] = [];
  const deleteOrigins = new WeakMap<NetworkSecretChange, number>();
  const deleteFailures = new Map<number, string>();
  const upsertIndexes: number[] = [];
  let saved = false;

  changes.forEach((change, index) => {
    if ('delete' in change) {
      const deleteChange: NetworkSecretDelete = { key: change.key, delete: true };
      deletes.push(deleteChange);
      deleteOrigins.set(deleteChange, index);
    } else {
      upsertIndexes.push(index);
    }
  });

  await saveNetworkSecretChanges(deletes, async change => {
    try {
      await trpcClient.agentProfiles.deleteVar.mutate({
        profileId,
        organizationId,
        key: change.key,
      });
      saved = true;
    } catch (error) {
      const origin = deleteOrigins.get(change);
      if (origin !== undefined) deleteFailures.set(origin, networkSecretErrorMessage(error));
      throw error;
    }
  });

  for (const [index, message] of deleteFailures) {
    const change = changes[index];
    if (change) failures[index] = { key: change.key, message };
  }

  if (upsertIndexes.length > 0) {
    const vars = upsertIndexes.map(index => {
      const change = changes[index];
      if (!change || 'delete' in change) {
        throw new Error('Unexpected network secret change');
      }
      return {
        key: change.key,
        value: change.value,
        isSecret: true,
        networkSecret: { allowedHosts: change.allowedHosts, locations: change.locations },
      };
    });
    try {
      await trpcClient.agentProfiles.setVars.mutate({ profileId, organizationId, vars });
      saved = true;
    } catch (error) {
      const message = networkSecretErrorMessage(error);
      for (const index of upsertIndexes) {
        const change = changes[index];
        if (change) failures[index] = { key: change.key, message };
      }
    }
  }

  return {
    failures: failures.filter(
      (failure): failure is NetworkSecretSaveFailure => failure !== undefined
    ),
    saved,
  };
}

function patchCachedSkillEnabled(
  queryClient: QueryClient,
  trpc: ReturnType<typeof useTRPC>,
  profileId: string,
  organizationId: string | undefined,
  skillId: string,
  enabled: boolean,
  updatedAt: string
) {
  const patchSkills = (skills: ProfileSkill[]): ProfileSkill[] => {
    let changed = false;
    const patched = skills.map(skill => {
      if (skill.id !== skillId) return skill;
      changed = true;
      return { ...skill, enabled, updatedAt };
    });
    return changed ? patched : skills;
  };
  patchCachedQueryData<ProfileSkill[]>(
    queryClient,
    trpc.agentProfiles.skills.queryKey({ profileId, organizationId }),
    patchSkills
  );
  patchCachedQueryData<ProfileDetails>(
    queryClient,
    trpc.agentProfiles.get.queryKey({ profileId, organizationId }),
    data => {
      const skills = patchSkills(data.skills);
      return skills === data.skills ? data : { ...data, skills };
    }
  );
}

function getProfileCollectionQueryKeys(
  trpc: ReturnType<typeof useTRPC>,
  profileId: string,
  organizationId: string | undefined
): Record<ProfileCollectionName, readonly unknown[]> {
  return {
    vars: trpc.agentProfiles.vars.queryKey({ profileId, organizationId }),
    commands: trpc.agentProfiles.commands.queryKey({ profileId, organizationId }),
    mcpServers: trpc.agentProfiles.mcpServers.queryKey({ profileId, organizationId }),
    skills: trpc.agentProfiles.skills.queryKey({ profileId, organizationId }),
    agents: trpc.agentProfiles.agents.queryKey({ profileId, organizationId }),
    kiloCommands: trpc.agentProfiles.kiloCommands.queryKey({ profileId, organizationId }),
    instructions: trpc.agentProfiles.instructions.queryKey({ profileId, organizationId }),
  };
}

type ProfileMutationCoreOptions = {
  queryClient: QueryClient;
  trpc: ReturnType<typeof useTRPC>;
  trpcClient: ProfileTrpcClient;
  invalidateProfiles: () => Promise<void>;
  invalidateProfile: (
    profileId: string,
    organizationId: string | undefined,
    collections?: readonly ProfileCollectionName[]
  ) => Promise<void>;
  invalidateProfileCollection: (
    profileId: string,
    organizationId: string | undefined,
    collection: ProfileCollectionName
  ) => Promise<void>;
  invalidateDeleteSettings: (organizationId: string | undefined) => Promise<void>;
  resolveProfileOrganizationId: (mutationOrganizationId: string | undefined) => string | undefined;
  isSkillImportBatchActive: () => boolean;
};

function useSkillImportBatch() {
  const depthRef = useRef(0);
  const isSkillImportBatchActive = useCallback(() => depthRef.current > 0, []);
  const beginSkillImportBatch = useCallback(() => {
    depthRef.current += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      depthRef.current = Math.max(0, depthRef.current - 1);
    };
  }, []);
  return { beginSkillImportBatch, isSkillImportBatchActive };
}

function createProfileMutationBuilders(getOptions: () => ProfileMutationCoreOptions) {
  return {
    createProfile: () => {
      const { trpc, invalidateProfiles } = getOptions();
      return trpc.agentProfiles.create.mutationOptions({
        onSuccess: async () => {
          await invalidateProfiles();
        },
      });
    },
    updateProfile: () => {
      const { queryClient, trpc } = getOptions();
      return trpc.agentProfiles.update.mutationOptions({
        onSuccess: (_data, variables) => {
          patchCachedProfileUpdate(queryClient, trpc, variables, variables.organizationId);
        },
      });
    },
    deleteProfile: () => {
      const { trpc, invalidateProfile, invalidateDeleteSettings } = getOptions();
      return trpc.agentProfiles.delete.mutationOptions({
        onSuccess: async (_data, variables) => {
          await Promise.all([
            invalidateProfile(variables.profileId, variables.organizationId),
            invalidateDeleteSettings(variables.organizationId),
          ]);
        },
      });
    },
    setAsDefault: () => {
      const { queryClient, trpc, invalidateProfiles } = getOptions();
      return trpc.agentProfiles.setAsDefault.mutationOptions({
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
            invalidateProfiles(),
          ]);
        },
      });
    },
    clearDefault: () => {
      const { queryClient, trpc, invalidateProfiles } = getOptions();
      return trpc.agentProfiles.clearDefault.mutationOptions({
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
      });
    },
    setVar: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.setVar.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['vars']);
        },
      });
    },
    setVars: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.setVars.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['vars']);
        },
      });
    },
    deleteVar: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.deleteVar.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['vars']);
        },
      });
    },
    saveNetworkSecrets: () => {
      const { trpcClient, invalidateProfile } = getOptions();
      return {
        mutationFn: (variables: SaveProfileNetworkSecretsInput) =>
          saveProfileNetworkSecrets(trpcClient, variables),
        onSuccess: async (result, variables) => {
          if (!result.saved) return;
          await invalidateProfile(variables.profileId, variables.organizationId, ['vars']);
        },
      } satisfies UseMutationOptions<
        SaveProfileNetworkSecretsResult,
        DefaultError,
        SaveProfileNetworkSecretsInput,
        unknown
      >;
    },
    setCommands: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.setCommands.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['commands']);
        },
      });
    },
    createMcp: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.createMcp.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['mcpServers']);
        },
      });
    },
    updateMcp: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.updateMcp.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['mcpServers']);
        },
      });
    },
    deleteMcp: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.deleteMcp.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['mcpServers']);
        },
      });
    },
    setMcpEnabled: () => {
      const { trpc, invalidateProfileCollection } = getOptions();
      return trpc.agentProfiles.setMcpEnabled.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfileCollection(
            variables.profileId,
            variables.organizationId,
            'mcpServers'
          );
        },
      });
    },
    createCustomSkill: () => {
      const { trpc, invalidateProfile, isSkillImportBatchActive } = getOptions();
      return trpc.agentProfiles.createCustomSkill.mutationOptions({
        trpc: { context: { skipBatch: true } },
        onSuccess: async (_data, variables) => {
          if (isSkillImportBatchActive()) return;
          await invalidateProfile(variables.profileId, variables.organizationId, ['skills']);
        },
      });
    },
    createSkillsShSkill: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.createSkillsShSkill.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['skills']);
        },
      });
    },
    updateSkill: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.updateSkill.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['skills']);
        },
      });
    },
    deleteSkill: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.deleteSkill.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['skills']);
        },
      });
    },
    setSkillEnabled: () => {
      const { queryClient, trpc, resolveProfileOrganizationId } = getOptions();
      return trpc.agentProfiles.setSkillEnabled.mutationOptions({
        onSuccess: (_data, variables) => {
          patchCachedSkillEnabled(
            queryClient,
            trpc,
            variables.profileId,
            resolveProfileOrganizationId(variables.organizationId),
            variables.skillId,
            variables.enabled,
            new Date().toISOString()
          );
        },
      });
    },
    createAgent: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.createAgent.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['agents']);
        },
      });
    },
    updateAgent: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.updateAgent.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['agents']);
        },
      });
    },
    deleteAgent: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.deleteAgent.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['agents']);
        },
      });
    },
    createKiloCommand: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.createKiloCommand.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['kiloCommands']);
        },
      });
    },
    updateKiloCommand: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.updateKiloCommand.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['kiloCommands']);
        },
      });
    },
    deleteKiloCommand: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.deleteKiloCommand.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(variables.profileId, variables.organizationId, ['kiloCommands']);
        },
      });
    },
    setKiloCommandEnabled: () => {
      const { trpc, invalidateProfileCollection } = getOptions();
      return trpc.agentProfiles.setKiloCommandEnabled.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfileCollection(
            variables.profileId,
            variables.organizationId,
            'kiloCommands'
          );
        },
      });
    },
    reorderKiloCommands: () => {
      const { trpc, invalidateProfileCollection } = getOptions();
      return trpc.agentProfiles.reorderKiloCommands.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfileCollection(
            variables.profileId,
            variables.organizationId,
            'kiloCommands'
          );
        },
      });
    },
    previewConfigImport: () => {
      const { trpc } = getOptions();
      return trpc.agentProfiles.previewConfigImport.mutationOptions({});
    },
    applyConfigImport: () => {
      const { trpc, invalidateProfile } = getOptions();
      return trpc.agentProfiles.applyConfigImport.mutationOptions({
        onSuccess: async (_data, variables) => {
          await invalidateProfile(
            variables.profileId,
            variables.organizationId,
            PROFILE_COLLECTION_NAMES
          );
        },
      });
    },
  };
}

type ProfileMutationBuilders = ReturnType<typeof createProfileMutationBuilders>;
type ProfileMutationKey = keyof ProfileMutationBuilders;
type ProfileMutationResult<K extends ProfileMutationKey> =
  ReturnType<ProfileMutationBuilders[K]> extends UseMutationOptions<
    infer TData,
    infer TError,
    infer TVariables,
    infer TContext
  >
    ? UseMutationResult<TData, TError, TVariables, TContext>
    : never;
type ProfileMutations = {
  [K in ProfileMutationKey]: ProfileMutationResult<K>;
};

function prependLazyMutations<TMutations extends object, TRest extends object>(
  mutations: TMutations,
  rest: TRest
): TMutations & TRest {
  const bundle = {} as TMutations & TRest;
  Object.defineProperties(bundle, Object.getOwnPropertyDescriptors(mutations));
  Object.assign(bundle, rest);
  return bundle;
}

function appendLazyMutations<TBase extends object, TMutations extends object>(
  base: TBase,
  mutations: TMutations
): TBase & TMutations {
  const bundle = { ...base } as TBase & TMutations;
  Object.defineProperties(bundle, Object.getOwnPropertyDescriptors(mutations));
  return bundle;
}

type UnknownMutationOptions = MutationObserverOptions<unknown, DefaultError, unknown, unknown>;
type UnknownMutationObserver = MutationObserver<unknown, DefaultError, unknown, unknown>;
type UnknownMutationResult = UseMutationResult<unknown, DefaultError, unknown, unknown>;
type UnknownMutationObserverResult = MutationObserverResult<
  unknown,
  DefaultError,
  unknown,
  unknown
>;

type ProfileMutationEntry = {
  observer: UnknownMutationObserver;
  rawResult: UnknownMutationObserverResult;
  result: UnknownMutationResult;
  unsubscribe: (() => void) | null;
};

type ProfileMutationRegistry = {
  optionsRef: { current: ProfileMutationCoreOptions };
  builders: ProfileMutationBuilders;
  entries: Map<ProfileMutationKey, ProfileMutationEntry>;
  listeners: Set<() => void>;
  version: number;
};

function buildProfileMutationResult(
  observer: UnknownMutationObserver,
  rawResult: UnknownMutationObserverResult
): UnknownMutationResult {
  return {
    ...rawResult,
    mutate: (variables, options) => {
      observer.mutate(variables, options).catch(() => {});
    },
    mutateAsync: rawResult.mutate,
  } as UnknownMutationResult;
}

function refreshProfileMutationEntry(entry: ProfileMutationEntry) {
  const rawResult = entry.observer.getCurrentResult();
  if (rawResult === entry.rawResult) return entry.result;
  entry.rawResult = rawResult;
  entry.result = buildProfileMutationResult(entry.observer, rawResult);
  return entry.result;
}

function subscribeProfileMutationEntry(
  registry: ProfileMutationRegistry,
  entry: ProfileMutationEntry
) {
  if (entry.unsubscribe) return;
  entry.unsubscribe = entry.observer.subscribe(() => {
    refreshProfileMutationEntry(entry);
    registry.version += 1;
    for (const listener of registry.listeners) listener();
  });
}

function unsubscribeProfileMutationEntry(entry: ProfileMutationEntry) {
  const unsubscribe = entry.unsubscribe;
  if (!unsubscribe) return;
  entry.unsubscribe = null;
  unsubscribe();
}

function subscribeToProfileMutations(registry: ProfileMutationRegistry, listener: () => void) {
  registry.listeners.add(listener);
  if (registry.listeners.size === 1) {
    for (const entry of registry.entries.values()) {
      subscribeProfileMutationEntry(registry, entry);
    }
  }
  return () => {
    registry.listeners.delete(listener);
    if (registry.listeners.size === 0) {
      for (const entry of registry.entries.values()) {
        unsubscribeProfileMutationEntry(entry);
      }
    }
  };
}

function getProfileMutation<K extends ProfileMutationKey>(
  registry: ProfileMutationRegistry,
  key: K
): ProfileMutationResult<K> {
  let entry = registry.entries.get(key);
  if (!entry) {
    const { queryClient } = registry.optionsRef.current;
    const observer = new MutationObserver(
      queryClient,
      registry.builders[key]() as UnknownMutationOptions
    );
    const rawResult = observer.getCurrentResult();
    entry = {
      observer,
      rawResult,
      result: buildProfileMutationResult(observer, rawResult),
      unsubscribe: null,
    };
    registry.entries.set(key, entry);
    if (registry.listeners.size > 0) {
      subscribeProfileMutationEntry(registry, entry);
    }
  }
  const result = refreshProfileMutationEntry(entry);
  if (result.error && shouldThrowError(entry.observer.options.throwOnError, [result.error])) {
    throw result.error;
  }
  return result as ProfileMutationResult<K>;
}

function useProfileMutationsCore(options: ProfileMutationCoreOptions): ProfileMutations {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const registryRef = useRef<ProfileMutationRegistry | null>(null);
  if (registryRef.current === null) {
    registryRef.current = {
      optionsRef,
      builders: createProfileMutationBuilders(() => optionsRef.current),
      entries: new Map(),
      listeners: new Set(),
      version: 0,
    };
  }
  const registry = registryRef.current;
  const subscribe = useCallback(
    (listener: () => void) => subscribeToProfileMutations(registry, listener),
    [registry]
  );
  const getSnapshot = useCallback(() => registry.version, [registry]);
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    for (const [key, entry] of registry.entries) {
      entry.observer.setOptions(registry.builders[key]() as UnknownMutationOptions);
    }
  });

  return {
    get createProfile() {
      return getProfileMutation(registry, 'createProfile');
    },
    get updateProfile() {
      return getProfileMutation(registry, 'updateProfile');
    },
    get deleteProfile() {
      return getProfileMutation(registry, 'deleteProfile');
    },
    get setAsDefault() {
      return getProfileMutation(registry, 'setAsDefault');
    },
    get clearDefault() {
      return getProfileMutation(registry, 'clearDefault');
    },
    get setVar() {
      return getProfileMutation(registry, 'setVar');
    },
    get setVars() {
      return getProfileMutation(registry, 'setVars');
    },
    get deleteVar() {
      return getProfileMutation(registry, 'deleteVar');
    },
    get saveNetworkSecrets() {
      return getProfileMutation(registry, 'saveNetworkSecrets');
    },
    get setCommands() {
      return getProfileMutation(registry, 'setCommands');
    },
    get createMcp() {
      return getProfileMutation(registry, 'createMcp');
    },
    get updateMcp() {
      return getProfileMutation(registry, 'updateMcp');
    },
    get deleteMcp() {
      return getProfileMutation(registry, 'deleteMcp');
    },
    get setMcpEnabled() {
      return getProfileMutation(registry, 'setMcpEnabled');
    },
    get createCustomSkill() {
      return getProfileMutation(registry, 'createCustomSkill');
    },
    get createSkillsShSkill() {
      return getProfileMutation(registry, 'createSkillsShSkill');
    },
    get updateSkill() {
      return getProfileMutation(registry, 'updateSkill');
    },
    get deleteSkill() {
      return getProfileMutation(registry, 'deleteSkill');
    },
    get setSkillEnabled() {
      return getProfileMutation(registry, 'setSkillEnabled');
    },
    get createAgent() {
      return getProfileMutation(registry, 'createAgent');
    },
    get updateAgent() {
      return getProfileMutation(registry, 'updateAgent');
    },
    get deleteAgent() {
      return getProfileMutation(registry, 'deleteAgent');
    },
    get createKiloCommand() {
      return getProfileMutation(registry, 'createKiloCommand');
    },
    get updateKiloCommand() {
      return getProfileMutation(registry, 'updateKiloCommand');
    },
    get deleteKiloCommand() {
      return getProfileMutation(registry, 'deleteKiloCommand');
    },
    get setKiloCommandEnabled() {
      return getProfileMutation(registry, 'setKiloCommandEnabled');
    },
    get reorderKiloCommands() {
      return getProfileMutation(registry, 'reorderKiloCommands');
    },
    get previewConfigImport() {
      return getProfileMutation(registry, 'previewConfigImport');
    },
    get applyConfigImport() {
      return getProfileMutation(registry, 'applyConfigImport');
    },
  };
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
  const trpcClient = useRawTRPCClient();
  const { beginSkillImportBatch, isSkillImportBatchActive } = useSkillImportBatch();

  const invalidateProfiles = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.list.queryKey({ organizationId }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.listMetadata.queryKey({ organizationId }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId }),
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
    collections: readonly ProfileCollectionName[] = []
  ) => {
    const collectionKeys = getProfileCollectionQueryKeys(trpc, profileId, organizationId);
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

  const invalidateProfileCollection = async (
    profileId: string,
    collection: ProfileCollectionName
  ) => {
    const collectionKeys = getProfileCollectionQueryKeys(trpc, profileId, organizationId);
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.get.queryKey({ profileId, organizationId }),
      }),
      queryClient.invalidateQueries({ queryKey: collectionKeys[collection] }),
    ]);
  };

  const mutations = useProfileMutationsCore({
    queryClient,
    trpc,
    trpcClient,
    invalidateProfiles,
    invalidateProfile: (profileId, _organizationId, collections = []) =>
      invalidateProfile(profileId, collections),
    invalidateProfileCollection: (profileId, _organizationId, collection) =>
      invalidateProfileCollection(profileId, collection),
    invalidateDeleteSettings: () => invalidateSettings(),
    resolveProfileOrganizationId: () => organizationId,
    isSkillImportBatchActive,
  });

  return prependLazyMutations(mutations, {
    /** Manually invalidate profiles list */
    invalidateProfiles,
    /** Manually invalidate specific profile */
    invalidateProfile,
    /** Defer per-skill invalidation until the returned callback is invoked. */
    beginSkillImportBatch,
  });
}

/**
 * Convenience hook combining list query with mutations
 */
export function useProfilesWithMutations(options: UseProfilesOptions = {}) {
  const { organizationId, enabled = true } = options;
  const profilesQuery = useProfiles({ organizationId, enabled });
  const mutations = useProfileMutations({ organizationId });

  return appendLazyMutations(profilesQuery, mutations);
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
  const queryOptions = useProfileQueryOptions(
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

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
}

/**
 * Hook to fetch org and personal profile metadata without collection counts.
 */
export function useCombinedProfileMetadata(options: UseCombinedProfilesOptions) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();
  const queryOptions = useProfileQueryOptions(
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

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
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
  const trpcClient = useRawTRPCClient();
  const { beginSkillImportBatch, isSkillImportBatchActive } = useSkillImportBatch();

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
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId: undefined }),
      }),
    ]);
  };

  const invalidateProfile = async (
    profileId: string,
    profileOrgId?: string,
    collections: readonly ProfileCollectionName[] = []
  ) => {
    const collectionKeys = getProfileCollectionQueryKeys(trpc, profileId, profileOrgId);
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

  const invalidateProfileCollection = async (
    profileId: string,
    profileOrgId: string | undefined,
    collection: ProfileCollectionName
  ) => {
    const collectionKeys = getProfileCollectionQueryKeys(trpc, profileId, profileOrgId);
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.get.queryKey({ profileId, organizationId: profileOrgId }),
      }),
      queryClient.invalidateQueries({ queryKey: collectionKeys[collection] }),
    ]);
  };

  const mutations = useProfileMutationsCore({
    queryClient,
    trpc,
    trpcClient,
    invalidateProfiles: invalidateCombinedProfiles,
    invalidateProfile: (profileId, profileOrgId, collections = []) =>
      invalidateProfile(profileId, profileOrgId, collections),
    invalidateProfileCollection,
    invalidateDeleteSettings: profileOrgId =>
      profileOrgId ? invalidateOrgSettings() : invalidatePersonalSettings(),
    resolveProfileOrganizationId: profileOrgId => profileOrgId,
    isSkillImportBatchActive,
  });

  return prependLazyMutations(mutations, {
    /** Manually invalidate combined profiles */
    invalidateCombinedProfiles,
    /** Manually invalidate specific profile */
    invalidateProfile,
    /** Defer per-skill invalidation until the returned callback is invoked. */
    beginSkillImportBatch,
  });
}

/**
 * Convenience hook combining combined profiles query with mutations.
 * Use this when in org context to get both org and personal profiles.
 */
export function useCombinedProfilesWithMutations(options: UseCombinedProfilesOptions) {
  const { organizationId, enabled = true } = options;
  const profilesQuery = useCombinedProfiles({ organizationId, enabled });
  const mutations = useCombinedProfileMutations({ organizationId });

  return appendLazyMutations(profilesQuery, mutations);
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
  const queryOptions = useProfileQueryOptions(
    trpc.agentProfiles.listRepoBindings.queryOptions(
      { organizationId },
      {
        enabled,
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }
    )
  );

  return useProfileQueryGateLoading(useQuery(queryOptions), queryOptions);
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
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId }),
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
          queryClient.invalidateQueries({
            queryKey: trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId }),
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
