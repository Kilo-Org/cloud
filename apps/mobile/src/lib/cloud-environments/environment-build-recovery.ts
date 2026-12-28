import {
  type CloudStatus,
  PREPARATION_STEP_KEYS,
  type PreparationAttempt,
} from '@kilocode/cloud-agent-sdk';
import { formatGitUrlProject } from '@kilocode/app-shared/git-url-project';

import { detectRepositoryPlatform } from '@/components/agents/new-session-repository-state';

import { type EnvironmentRepositoryInput } from './environment-selection';

/**
 * The environment whose build the user should open after a failed start. A
 * session whose environment has build commands starts only from that
 * environment's snapshot; when the snapshot is missing, still building, failed
 * or cannot start, preparation fails at the environment snapshot step. Returns
 * the environment id when the latest attempt failed there.
 */
export function environmentBuildRecoveryOffered(input: {
  cloudStatus: Pick<CloudStatus, 'type'> | null | undefined;
  attempts: readonly PreparationAttempt[];
  environmentId: string | null | undefined;
}): string | null {
  if (input.cloudStatus?.type !== 'error' || !input.environmentId) {
    return null;
  }
  let latest: PreparationAttempt | undefined = undefined;
  for (const attempt of input.attempts) {
    if (latest === undefined || attempt.startedAt >= latest.startedAt) {
      latest = attempt;
    }
  }
  if (latest?.status !== 'failed') {
    return null;
  }
  let lastPhaseKey: string | undefined = undefined;
  for (const step of latest.steps) {
    if (step.kind === 'phase') {
      lastPhaseKey = step.key;
    }
  }
  return lastPhaseKey === PREPARATION_STEP_KEYS.environmentSnapshot ? input.environmentId : null;
}

/**
 * The repository filter `cloudEnvironments.list` needs to resolve a session's
 * environment. GitHub and GitLab sessions derive their repository from the git
 * URL; Bitbucket sessions need workspace and repository UUIDs the session row
 * does not expose, so no filter is available for them.
 */
export function environmentListRepositoryForSession(input: {
  gitUrl: string | null | undefined;
  repository: string | null | undefined;
}): EnvironmentRepositoryInput | null {
  const gitUrl = input.gitUrl ?? '';
  const platform = detectRepositoryPlatform(gitUrl);
  const project = gitUrl === '' ? '' : formatGitUrlProject(gitUrl);
  if (platform === 'github' && project.includes('/')) {
    return { platform: 'github', fullName: project };
  }
  if (platform === 'gitlab' && project.includes('/')) {
    return { platform: 'gitlab', projectPath: project };
  }
  if (platform === 'bitbucket') {
    return null;
  }
  const repository = input.repository?.trim() ?? '';
  return repository.includes('/') ? { platform: 'github', fullName: repository } : null;
}
