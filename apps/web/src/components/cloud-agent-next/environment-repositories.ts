import {
  canonicalRepoFullName,
  environmentRepositoryMemberOf,
  environmentRepositoryMembers,
  type EnvironmentIdentityResponse,
  type EnvironmentRepositoryEntry,
  type EnvironmentRepositoryMember,
} from '@kilocode/cloud-agent-profile';
import { gitUrlHost } from '@kilocode/app-shared/git-url-project';
import { parseGitLabCloneUrl } from '@kilocode/worker-utils/gitlab-url';
import type { EnvironmentRepository } from '@/hooks/useCloudAgentEnvironments';
import { parseGitLabProjectPath } from './cloud-session-fork';

export function repositoryName(repository: EnvironmentRepository): string {
  return repository.platform === 'gitlab' ? repository.projectPath : repository.fullName;
}

/** Identity of a repository as the server compares it: the UUID pair for Bitbucket, else the path. */
export function repositoryKey(repository: EnvironmentRepository): string {
  return repository.platform === 'bitbucket'
    ? `bitbucket:${repository.workspaceUuid.toLowerCase()}:${repository.repositoryUuid.toLowerCase()}`
    : `${repository.platform}:${canonicalRepoFullName(repositoryName(repository))}`;
}

function gitlabSaaSInstance(hostname: string): boolean {
  return hostname === 'gitlab.com';
}

function gitlabCloneUrlHost(cloneUrl: string): string | null {
  return gitUrlHost(cloneUrl.trim()) ?? null;
}

/** Project path derived from the GitLab clone URL when present, preserving original case. */
export function gitlabProjectPath(
  repoFullName: string,
  cloneUrl: string | null | undefined
): string {
  const trimmed = cloneUrl?.trim();
  if (!trimmed) {
    return repoFullName;
  }
  const clonePath = parseGitLabProjectPath(trimmed);
  if (clonePath === null) {
    return repoFullName;
  }

  const host = gitlabCloneUrlHost(trimmed);
  if (host !== null && gitlabSaaSInstance(host)) {
    const parsed = parseGitLabCloneUrl(trimmed);
    return parsed.success ? parsed.projectPath : clonePath;
  }
  // A self-hosted clone URL may include an instance base path that cannot be
  // distinguished from a leading namespace without the configured instance
  // URL. Prefer the full clone URL path so a stale saved name never drops
  // namespace segments.
  return clonePath;
}

function memberToRepository(member: EnvironmentRepositoryMember): EnvironmentRepository {
  switch (member.platform) {
    case 'github':
      return { platform: 'github', fullName: member.repoFullName };
    case 'gitlab':
      return {
        platform: 'gitlab',
        projectPath: gitlabProjectPath(member.repoFullName, member.gitlabCloneUrl),
      };
    case 'bitbucket':
      if (!member.bitbucketWorkspaceUuid || !member.bitbucketRepositoryUuid) {
        throw new Error('Environment Bitbucket repository identity is incomplete');
      }
      return {
        platform: 'bitbucket',
        fullName: member.repoFullName,
        workspaceUuid: member.bitbucketWorkspaceUuid,
        repositoryUuid: member.bitbucketRepositoryUuid,
      };
  }
}

/** Identity of a member using the same normalization as repository comparison. */
export function memberKey(member: EnvironmentRepositoryMember): string | null {
  if (
    member.platform === 'bitbucket' &&
    (!member.bitbucketWorkspaceUuid || !member.bitbucketRepositoryUuid)
  ) {
    return null;
  }
  return repositoryKey(memberToRepository(member));
}

/** A stored V2 repository as the create and update inputs take it. */
export function entryToRepository(entry: EnvironmentRepositoryEntry): EnvironmentRepository {
  return memberToRepository(environmentRepositoryMemberOf(entry));
}

/** Normalize saved environments to the repository list used by the editor. */
export function repositoriesForEnvironment(
  environment: EnvironmentIdentityResponse
): EnvironmentRepository[] {
  return environmentRepositoryMembers(environment).map(memberToRepository);
}

/** Adds a repository at the end. A repository already in the list stays where it is. */
export function addRepository(
  repositories: readonly EnvironmentRepository[],
  repository: EnvironmentRepository
): EnvironmentRepository[] {
  const key = repositoryKey(repository);
  return repositories.some(existing => repositoryKey(existing) === key)
    ? [...repositories]
    : [...repositories, repository];
}

export function removeRepository(
  repositories: readonly EnvironmentRepository[],
  repository: EnvironmentRepository
): EnvironmentRepository[] {
  const key = repositoryKey(repository);
  return repositories.filter(existing => repositoryKey(existing) !== key);
}

export function sameRepositories(
  left: readonly EnvironmentRepository[],
  right: readonly EnvironmentRepository[]
): boolean {
  return (
    left.length === right.length &&
    left.every((repository, index) => {
      const other = right[index];
      return other !== undefined && repositoryKey(repository) === repositoryKey(other);
    })
  );
}
