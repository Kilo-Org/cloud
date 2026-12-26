import { clientRepositoryIdentityKey } from '@kilocode/app-shared/agent-profile';
import type { EnvironmentSummary } from '@kilocode/cloud-agent-profile';
import {
  environmentMembers,
  type EnvironmentMemberResponse,
  type EnvironmentRepository,
} from '@/hooks/useCloudAgentEnvironments';

/** Whether one environment member is the repository, matched as the server stores it. */
export function memberMatchesRepository(
  member: EnvironmentMemberResponse,
  repository: EnvironmentRepository
): boolean {
  if (repository.platform === 'bitbucket') {
    if (
      member.platform !== 'bitbucket' ||
      member.bitbucketWorkspaceUuid === null ||
      member.bitbucketRepositoryUuid === null
    ) {
      return false;
    }
    return (
      clientRepositoryIdentityKey({
        platform: 'bitbucket',
        workspaceUuid: member.bitbucketWorkspaceUuid,
        repositoryUuid: member.bitbucketRepositoryUuid,
      }) ===
      clientRepositoryIdentityKey({
        platform: 'bitbucket',
        workspaceUuid: repository.workspaceUuid,
        repositoryUuid: repository.repositoryUuid,
      })
    );
  }
  if (member.platform !== repository.platform) {
    return false;
  }
  if (repository.platform === 'gitlab') {
    return (
      clientRepositoryIdentityKey({
        platform: 'gitlab',
        path: member.repoFullName,
      }) === clientRepositoryIdentityKey({ platform: 'gitlab', path: repository.projectPath })
    );
  }
  return (
    clientRepositoryIdentityKey({
      platform: 'github',
      path: member.repoFullName,
    }) === clientRepositoryIdentityKey({ platform: 'github', path: repository.fullName })
  );
}

/**
 * Repositories to list under an environment: none when it holds a single
 * repository, otherwise only the extras beyond the selected repository.
 */
export function additionalEnvironmentMembers(
  environment: EnvironmentSummary,
  repository: EnvironmentRepository
): EnvironmentMemberResponse[] {
  const members = environmentMembers(environment);
  if (members.length <= 1) return [];
  return members.filter(member => !memberMatchesRepository(member, repository));
}
