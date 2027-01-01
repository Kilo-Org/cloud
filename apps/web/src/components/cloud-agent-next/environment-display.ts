import type { EnvironmentSummary } from '@kilocode/cloud-agent-profile';
import {
  environmentMembers,
  type EnvironmentMemberResponse,
  type EnvironmentRepository,
} from '@/hooks/useCloudAgentEnvironments';
import { memberKey, repositoryKey } from './environment-repositories';

/** Whether one environment member is the repository, matched as the server stores it. */
export function memberMatchesRepository(
  member: EnvironmentMemberResponse,
  repository: EnvironmentRepository
): boolean {
  const key = memberKey(member);
  return key !== null && key === repositoryKey(repository);
}

/**
 * Repositories to list under an environment: none when it holds a single
 * repository, otherwise only the extras beyond the selected repository.
 */
export function additionalEnvironmentMembers(
  environment: EnvironmentSummary,
  repository: EnvironmentRepository,
  members: EnvironmentMemberResponse[] = environmentMembers(environment)
): EnvironmentMemberResponse[] {
  if (members.length <= 1) return [];
  return members.filter(member => !memberMatchesRepository(member, repository));
}

export type EnvironmentPickerOption = {
  environment: EnvironmentSummary;
  members: EnvironmentMemberResponse[];
  additionalMembers: EnvironmentMemberResponse[];
};

/**
 * Candidate environments for the picker, mapping each environment's
 * repositories once for both its member count and additional members.
 */
export function environmentPickerOptions(
  environments: EnvironmentSummary[],
  repository: EnvironmentRepository
): EnvironmentPickerOption[] {
  return environments.map(environment => {
    const members = environmentMembers(environment);
    return {
      environment,
      members,
      additionalMembers: additionalEnvironmentMembers(environment, repository, members),
    };
  });
}
