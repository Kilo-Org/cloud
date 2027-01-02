import {
  environmentRepositoryKey,
  environmentRepositoryMemberOf,
  environmentRepositoryMembers,
  gitlabProjectPath,
  type EnvironmentIdentityResponse,
  type EnvironmentRepositoryEntry,
  type EnvironmentRepositoryMember,
} from '@kilocode/cloud-agent-profile';
import type { EnvironmentRepository } from '@/hooks/useCloudAgentEnvironments';

export { gitlabProjectPath };

export function repositoryName(repository: EnvironmentRepository): string {
  return repository.platform === 'gitlab' ? repository.projectPath : repository.fullName;
}

/** Identity of a repository as the server compares it. */
export function repositoryKey(repository: EnvironmentRepository): string {
  switch (repository.platform) {
    case 'github':
      return environmentRepositoryKey({ platform: 'github', repoFullName: repository.fullName });
    case 'gitlab':
      return environmentRepositoryKey({ platform: 'gitlab', repoFullName: repository.projectPath });
    case 'bitbucket':
      return environmentRepositoryKey({
        platform: 'bitbucket',
        repoFullName: repository.fullName,
        bitbucketWorkspaceUuid: repository.workspaceUuid,
        bitbucketRepositoryUuid: repository.repositoryUuid,
      });
  }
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
  return environmentRepositoryKey(member);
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
