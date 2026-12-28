'use client';

import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import type { EnvironmentRepository } from '@/hooks/useCloudAgentEnvironments';

export type EnvironmentRepositoryChoice = {
  platform: EnvironmentRepository['platform'];
  label: string;
  repository: EnvironmentRepository;
};

export type EnvironmentRepositoryChoicesState = {
  choices: EnvironmentRepositoryChoice[];
  isLoading: boolean;
  isError: boolean;
};

/** The repositories the owner can put in an environment, with load status. */
export function useEnvironmentRepositoryChoicesState(
  organizationId: string | undefined,
  options: { enabled?: boolean } = {}
): EnvironmentRepositoryChoicesState {
  const { enabled = true } = options;
  const trpc = useTRPC();
  const {
    data: githubRepoData,
    isLoading: githubLoading,
    isError: githubError,
  } = useQuery({
    ...(organizationId
      ? trpc.organizations.cloudAgentNext.listGitHubRepositories.queryOptions({
          organizationId,
          forceRefresh: false,
        })
      : trpc.cloudAgentNext.listGitHubRepositories.queryOptions({ forceRefresh: false })),
    enabled,
  });
  const {
    data: gitlabRepoData,
    isLoading: gitlabLoading,
    isError: gitlabError,
  } = useQuery({
    ...(organizationId
      ? trpc.organizations.cloudAgentNext.listGitLabRepositories.queryOptions({
          organizationId,
          forceRefresh: false,
        })
      : trpc.cloudAgentNext.listGitLabRepositories.queryOptions({ forceRefresh: false })),
    enabled,
  });
  const {
    data: bitbucketRepoData,
    isLoading: bitbucketLoading,
    isError: bitbucketError,
  } = useQuery({
    ...trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryOptions({
      organizationId: organizationId ?? '',
      forceRefresh: false,
    }),
    enabled: enabled && !!organizationId,
  });
  const hasBitbucket = !!organizationId;

  return useMemo(() => {
    if (!enabled) {
      return { choices: [], isLoading: false, isError: false };
    }

    const github = (githubRepoData?.repositories ?? []).map(repo => ({
      platform: 'github' as const,
      label: repo.fullName,
      repository: { platform: 'github' as const, fullName: repo.fullName },
    }));
    const gitlab = (gitlabRepoData?.repositories ?? []).map(repo => ({
      platform: 'gitlab' as const,
      label: repo.fullName,
      repository: { platform: 'gitlab' as const, projectPath: repo.fullName },
    }));
    const bitbucket = (
      bitbucketRepoData?.status === 'available' ? bitbucketRepoData.repositories : []
    ).map(repo => ({
      platform: 'bitbucket' as const,
      label: repo.fullName,
      repository: {
        platform: 'bitbucket' as const,
        fullName: repo.fullName,
        workspaceUuid: repo.workspaceUuid,
        repositoryUuid: String(repo.id),
      },
    }));
    return {
      choices: [...github, ...gitlab, ...bitbucket],
      isLoading: githubLoading || gitlabLoading || (hasBitbucket && bitbucketLoading),
      isError: githubError || gitlabError || (hasBitbucket && bitbucketError),
    };
  }, [
    githubRepoData,
    gitlabRepoData,
    bitbucketRepoData,
    githubLoading,
    gitlabLoading,
    bitbucketLoading,
    githubError,
    gitlabError,
    bitbucketError,
    hasBitbucket,
    enabled,
  ]);
}

/** The repositories the owner can put in an environment: every connected platform's list. */
export function useEnvironmentRepositoryChoices(
  organizationId: string | undefined,
  options: { enabled?: boolean } = {}
): EnvironmentRepositoryChoice[] {
  return useEnvironmentRepositoryChoicesState(organizationId, options).choices;
}
