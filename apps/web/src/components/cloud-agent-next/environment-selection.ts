import {
  type EnvironmentSelection as SharedEnvironmentSelection,
  requestedEnvironmentForSelection as sharedRequestedEnvironmentForSelection,
} from '@kilocode/cloud-agent-sdk/environment-selection';
import type { RequestedEnvironment } from '@kilocode/worker-utils/cloud-agent-authority';
import {
  environmentMembers,
  type EnvironmentMemberResponse,
  type EnvironmentRepository,
  type EnvironmentSummary,
} from '@/hooks/useCloudAgentEnvironments';
import { memberMatchesRepository } from './environment-display';

/**
 * Which environment a new session in the selected repository uses. One match
 * needs no choice. Several matches need the user to choose, and the server fails
 * a start that does not name one.
 */
export type EnvironmentSelection = SharedEnvironmentSelection<EnvironmentSummary>;

export {
  selectEnvironment,
  selectedEnvironment,
  environmentBlocksStart,
  requiresEnvironmentChoice,
} from '@kilocode/cloud-agent-sdk/environment-selection';

/** Whether the environment is multi-repository (V2). */
export function isMultiRepositoryEnvironment(environment: EnvironmentSummary): boolean {
  return environment.repositories !== undefined;
}

/**
 * The repositories a V2 session clones beside the launch repository. A V1
 * environment has none.
 */
export function additionalRepositories(
  environment: EnvironmentSummary,
  launch: EnvironmentRepository
): EnvironmentMemberResponse[] {
  if (!isMultiRepositoryEnvironment(environment)) return [];
  return environmentMembers(environment).filter(member => !memberMatchesRepository(member, launch));
}

/** Branch inputs by lowercased `repoFullName`. An empty input means no branch. */
export type AdditionalBranches = Readonly<Record<string, string>>;

export function branchKey(member: Pick<EnvironmentMemberResponse, 'repoFullName'>): string {
  return member.repoFullName.toLowerCase();
}

/**
 * The `requestedEnvironment` of the create request. It names the environment
 * only when the user chose it or named a branch for an additional repository;
 * otherwise the server resolves the single match itself.
 */
export function buildRequestedEnvironment(
  selection: EnvironmentSelection,
  launch: EnvironmentRepository,
  branches: AdditionalBranches
): RequestedEnvironment | undefined {
  if (selection.status !== 'selected') return undefined;
  const { environment } = selection;
  const repositories = additionalRepositories(environment, launch).flatMap(member => {
    const branch = branches[branchKey(member)]?.trim();
    return branch ? [{ repoFullName: member.repoFullName, branch }] : [];
  });
  if (repositories.length > 0) return { id: environment.id, repositories };
  return sharedRequestedEnvironmentForSelection(selection);
}
