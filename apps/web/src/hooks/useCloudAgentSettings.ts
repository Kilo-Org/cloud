/** React Query hooks for context-scoped Cloud Agent sandbox settings. */
'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { CLOUD_AGENT_METADATA_STALE_TIME } from '@/lib/cloud-agent/constants';

type UseCloudAgentSettingsOptions = {
  organizationId?: string;
  enabled?: boolean;
};

export function useCloudAgentSettings(options: UseCloudAgentSettingsOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.cloudAgentSettings.get.queryOptions(
      { organizationId },
      {
        enabled,
        staleTime: 30_000,
      }
    )
  );
}

export type CloudAgentSettingsData = NonNullable<ReturnType<typeof useCloudAgentSettings>['data']>;

export type CloudAgentSettingsRepositoryRow = CloudAgentSettingsData['repositories'][number];

export function useBuiltinAgentSettings() {
  const trpc = useTRPC();

  return useQuery(
    trpc.cloudAgentSettings.getBuiltinAgents.queryOptions(undefined, {
      staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
      gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
    })
  );
}

export function useCloudAgentSettingsCanManage(options: UseCloudAgentSettingsOptions = {}) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.cloudAgentSettings.canManage.queryOptions(
      { organizationId },
      {
        enabled,
        staleTime: 30_000,
      }
    )
  );
}

export function useInvalidateCloudAgentSettings(organizationId?: string) {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.cloudAgentSettings.get.queryKey({ organizationId }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.agentProfiles.listRepoBindings.queryKey({ organizationId }),
      }),
      queryClient.invalidateQueries({
        queryKey:
          organizationId !== undefined
            ? trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryKey({
                organizationId,
              })
            : trpc.cloudAgentNext.getSandboxSelectionOptions.queryKey(),
      }),
    ]);
  };
}

export function useSetContextAllocationMutation(organizationId?: string) {
  const invalidate = useInvalidateCloudAgentSettings(organizationId);
  const trpc = useTRPC();

  return useMutation(
    trpc.cloudAgentSettings.setContextAllocation.mutationOptions({
      onSuccess: invalidate,
    })
  );
}

export function useSetRepositorySettingsMutation(organizationId?: string) {
  const invalidate = useInvalidateCloudAgentSettings(organizationId);
  const trpc = useTRPC();

  return useMutation(
    trpc.cloudAgentSettings.setRepositorySettings.mutationOptions({
      onSuccess: invalidate,
    })
  );
}

export function useRemoveRepositorySettingsMutation(organizationId?: string) {
  const invalidate = useInvalidateCloudAgentSettings(organizationId);
  const trpc = useTRPC();

  return useMutation(
    trpc.cloudAgentSettings.removeRepositorySettings.mutationOptions({
      onSuccess: invalidate,
    })
  );
}

/**
 * Built-in agent overrides are personal (user-scoped) even when the dialog is
 * showing organization settings, so this mutation records the user's settings
 * and refreshes both the current context and the personal settings query.
 */
export function useSetBuiltinAgentsMutation(organizationId?: string) {
  const invalidateCurrent = useInvalidateCloudAgentSettings(organizationId);
  const invalidatePersonal = useInvalidateCloudAgentSettings();
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return useMutation(
    trpc.cloudAgentSettings.setBuiltinAgents.mutationOptions({
      onSuccess: async ({ agents }) => {
        queryClient.setQueryData(trpc.cloudAgentSettings.getBuiltinAgents.queryKey(), agents);
        await (organizationId === undefined
          ? invalidatePersonal()
          : Promise.all([invalidateCurrent(), invalidatePersonal()]));
      },
    })
  );
}

/**
 * Model context limits are personal (user-scoped) even when the dialog shows
 * organization settings, so this mutation records the user's settings and
 * refreshes both the current context and the personal settings query.
 */
export function useSetModelContextLimitsMutation(organizationId?: string) {
  const invalidateCurrent = useInvalidateCloudAgentSettings(organizationId);
  const invalidatePersonal = useInvalidateCloudAgentSettings();
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const currentKey = trpc.cloudAgentSettings.get.queryKey({ organizationId });
  const personalKey = trpc.cloudAgentSettings.get.queryKey({});
  const keys = organizationId === undefined ? [personalKey] : [currentKey, personalKey];

  return useMutation(
    trpc.cloudAgentSettings.setModelContextLimits.mutationOptions({
      onMutate: async settings => {
        const previous = keys.map(
          key => [key, queryClient.getQueryData<CloudAgentSettingsData>(key)] as const
        );
        for (const [key] of previous) {
          queryClient.setQueryData<CloudAgentSettingsData>(key, data =>
            data ? { ...data, modelContextLimits: settings.limits } : data
          );
        }
        return { previous };
      },
      onError: (_error, _settings, context) => {
        for (const [key, data] of context?.previous ?? []) {
          if (data) queryClient.setQueryData(key, data);
        }
      },
      onSuccess: async ({ limits }) => {
        for (const key of keys) {
          queryClient.setQueryData<CloudAgentSettingsData>(key, data =>
            data ? { ...data, modelContextLimits: limits } : data
          );
        }
        queryClient.setQueryData(trpc.cloudAgentSettings.getModelContextLimits.queryKey(), limits);
        await (organizationId === undefined
          ? invalidatePersonal()
          : Promise.all([invalidateCurrent(), invalidatePersonal()]));
      },
    })
  );
}

/**
 * Automatic git settings are personal (user-scoped) even when the dialog shows
 * organization settings. The switch must move at once, so the cached data of
 * the current context and the personal context updates optimistically and goes
 * back when the write fails.
 */
export function useSetAutoGitMutation(organizationId?: string) {
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const currentKey = trpc.cloudAgentSettings.get.queryKey({ organizationId });
  const personalKey = trpc.cloudAgentSettings.get.queryKey({});
  const keys = organizationId === undefined ? [personalKey] : [currentKey, personalKey];

  return useMutation(
    trpc.cloudAgentSettings.setAutoGit.mutationOptions({
      onMutate: async settings => {
        const previous = keys.map(
          key => [key, queryClient.getQueryData<CloudAgentSettingsData>(key)] as const
        );
        for (const [key, data] of previous) {
          if (data) {
            queryClient.setQueryData(key, {
              ...data,
              autoGit: { ...data.autoGit, ...settings },
            });
          }
        }
        return { previous };
      },
      onError: (_error, _settings, context) => {
        for (const [key, data] of context?.previous ?? []) {
          if (data) queryClient.setQueryData(key, data);
        }
      },
      onSuccess: async () => {
        await Promise.all(keys.map(key => queryClient.invalidateQueries({ queryKey: key })));
      },
    })
  );
}
