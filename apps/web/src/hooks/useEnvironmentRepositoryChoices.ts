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
  refetch: () => void;
};

/** The repositories the owner can put in an environment: every connected platform's list. */
export function useEnvironmentRepositoryChoices(
  organizationId: string | undefined
): EnvironmentRepositoryChoicesState {
  const trpc = useTRPC();
  const github = useQuery(
    organizationId
      ? trpc.organizations.cloudAgentNext.listGitHubRepositories.queryOptions({
          organizationId,
          forceRefresh: false,
        })
      : trpc.cloudAgentNext.listGitHubRepositories.queryOptions({ forceRefresh: false })
  );
  const gitlab = useQuery(
    organizationId
      ? trpc.organizations.cloudAgentNext.listGitLabRepositories.queryOptions({
          organizationId,
          forceRefresh: false,
        })
      : trpc.cloudAgentNext.listGitLabRepositories.queryOptions({ forceRefresh: false })
  );
  const bitbucketEnabled = !!organizationId;
  const bitbucket = useQuery({
    ...trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryOptions({
      organizationId: organizationId ?? '',
      forceRefresh: false,
    }),
    enabled: bitbucketEnabled,
  });

  const choices = useMemo(() => {
    const githubChoices = (github.data?.repositories ?? []).map(repo => ({
      platform: 'github' as const,
      label: repo.fullName,
      repository: { platform: 'github' as const, fullName: repo.fullName },
    }));
    const gitlabChoices = (gitlab.data?.repositories ?? []).map(repo => ({
      platform: 'gitlab' as const,
      label: repo.fullName,
      repository: { platform: 'gitlab' as const, projectPath: repo.fullName },
    }));
    const bitbucketChoices = (
      bitbucket.data?.status === 'available' ? bitbucket.data.repositories : []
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
    return [...githubChoices, ...gitlabChoices, ...bitbucketChoices];
  }, [github.data, gitlab.data, bitbucket.data]);

  const isLoading =
    (github.isFetching && github.data === undefined) ||
    (gitlab.isFetching && gitlab.data === undefined) ||
    (bitbucketEnabled && bitbucket.isFetching && bitbucket.data === undefined);
  const isError = github.isError || gitlab.isError || (bitbucketEnabled && bitbucket.isError);
  const refetch = () => {
    void Promise.all([
      github.refetch(),
      gitlab.refetch(),
      ...(bitbucketEnabled ? [bitbucket.refetch()] : []),
    ]);
  };

  return { choices, isLoading, isError, refetch };
}
