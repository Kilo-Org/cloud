import {
  repositorySelectionKey,
  type RepositorySelection,
} from '@kilocode/app-shared/agent-profile';
import type { EnvironmentSummary } from '@kilocode/cloud-agent-profile';
import {
  environmentMembers,
  type EnvironmentMemberResponse,
  type EnvironmentRepository,
} from '@/hooks/useCloudAgentEnvironments';

function memberSelection(member: EnvironmentMemberResponse): RepositorySelection | null {
  switch (member.platform) {
    case 'github':
      return { platform: 'github', repoFullName: member.repoFullName };
    case 'gitlab':
      return { platform: 'gitlab', repoFullName: member.repoFullName };
    case 'bitbucket':
      if (!member.bitbucketWorkspaceUuid || !member.bitbucketRepositoryUuid) return null;
      return {
        platform: 'bitbucket',
        workspaceUuid: member.bitbucketWorkspaceUuid,
        repositoryUuid: member.bitbucketRepositoryUuid,
      };
  }
}

function repositorySelection(repository: EnvironmentRepository): RepositorySelection {
  switch (repository.platform) {
    case 'github':
      return { platform: 'github', repoFullName: repository.fullName };
    case 'gitlab':
      return { platform: 'gitlab', repoFullName: repository.projectPath };
    case 'bitbucket':
      return {
        platform: 'bitbucket',
        workspaceUuid: repository.workspaceUuid,
        repositoryUuid: repository.repositoryUuid,
      };
  }
}

/** Whether one environment member is the repository, matched as the server stores it. */
export function memberMatchesRepository(
  member: EnvironmentMemberResponse,
  repository: EnvironmentRepository
): boolean {
  const memberRepo = memberSelection(member);
  return (
    memberRepo !== null &&
    repositorySelectionKey(memberRepo) === repositorySelectionKey(repositorySelection(repository))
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
