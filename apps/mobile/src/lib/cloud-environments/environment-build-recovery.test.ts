import {
  PREPARATION_STEP_KEYS,
  type PreparationAttempt,
  type PreparationStepSnapshot,
} from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

import {
  environmentBuildRecoveryOffered,
  environmentListRepositoryForSession,
} from './environment-build-recovery';

function phase(key: string, startedAt: number): PreparationStepSnapshot {
  return {
    id: `phase:${key}`,
    key,
    kind: 'phase',
    label: key,
    status: 'completed',
    startedAt,
    revision: startedAt,
  };
}

function attempt(input: {
  id: string;
  status: PreparationAttempt['status'];
  startedAt: number;
  steps: PreparationStepSnapshot[];
}): PreparationAttempt {
  return {
    id: input.id,
    triggerMessageId: 'm1',
    status: input.status,
    startedAt: input.startedAt,
    revision: 1,
    steps: input.steps,
  };
}

describe('environmentBuildRecoveryOffered', () => {
  const failedAtEnvironment = attempt({
    id: 'a1',
    status: 'failed',
    startedAt: 10,
    steps: [phase('sandbox_provision', 11), phase(PREPARATION_STEP_KEYS.environmentSnapshot, 12)],
  });

  it('offers the environment when the latest attempt failed at the environment snapshot', () => {
    expect(
      environmentBuildRecoveryOffered({
        cloudStatus: { type: 'error' },
        attempts: [failedAtEnvironment],
        environmentId: 'env-1',
      })
    ).toBe('env-1');
  });

  it('does not offer it when the attempt failed at a later step', () => {
    expect(
      environmentBuildRecoveryOffered({
        cloudStatus: { type: 'error' },
        attempts: [
          attempt({
            id: 'a1',
            status: 'failed',
            startedAt: 10,
            steps: [phase(PREPARATION_STEP_KEYS.environmentSnapshot, 11), phase('cloning', 12)],
          }),
        ],
        environmentId: 'env-1',
      })
    ).toBeNull();
  });

  it('uses only the latest attempt', () => {
    expect(
      environmentBuildRecoveryOffered({
        cloudStatus: { type: 'error' },
        attempts: [
          failedAtEnvironment,
          attempt({ id: 'a2', status: 'failed', startedAt: 20, steps: [phase('cloning', 21)] }),
        ],
        environmentId: 'env-1',
      })
    ).toBeNull();
  });

  it('does not offer it without an environment or outside the error state', () => {
    expect(
      environmentBuildRecoveryOffered({
        cloudStatus: { type: 'error' },
        attempts: [failedAtEnvironment],
        environmentId: null,
      })
    ).toBeNull();
    expect(
      environmentBuildRecoveryOffered({
        cloudStatus: { type: 'error' },
        attempts: [failedAtEnvironment],
        environmentId: '',
      })
    ).toBeNull();
    expect(
      environmentBuildRecoveryOffered({
        cloudStatus: { type: 'ready' },
        attempts: [failedAtEnvironment],
        environmentId: 'env-1',
      })
    ).toBeNull();
  });

  it('does not offer it when the latest attempt did not fail', () => {
    expect(
      environmentBuildRecoveryOffered({
        cloudStatus: { type: 'error' },
        attempts: [
          attempt({
            id: 'a1',
            status: 'completed',
            startedAt: 20,
            steps: [phase(PREPARATION_STEP_KEYS.environmentSnapshot, 21)],
          }),
        ],
        environmentId: 'env-1',
      })
    ).toBeNull();
  });
});

describe('environmentListRepositoryForSession', () => {
  it('derives a GitHub repository from the session git URL', () => {
    expect(
      environmentListRepositoryForSession({
        gitUrl: 'https://github.com/Kilo-Org/cloud.git',
        repository: null,
      })
    ).toEqual({ platform: 'github', fullName: 'Kilo-Org/cloud' });
  });

  it('derives a GitLab project from the session git URL', () => {
    expect(
      environmentListRepositoryForSession({
        gitUrl: 'https://gitlab.com/group/subgroup/project.git',
        repository: null,
      })
    ).toEqual({ platform: 'gitlab', projectPath: 'group/subgroup/project' });
  });

  it('falls back to the recorded GitHub repository when no git URL is present', () => {
    expect(
      environmentListRepositoryForSession({
        gitUrl: null,
        repository: 'owner/repo',
      })
    ).toEqual({ platform: 'github', fullName: 'owner/repo' });
  });

  it('returns no filter for a Bitbucket session or a session without a repository', () => {
    expect(
      environmentListRepositoryForSession({
        gitUrl: 'https://bitbucket.org/workspace/repo.git',
        repository: null,
      })
    ).toBeNull();
    expect(environmentListRepositoryForSession({ gitUrl: null, repository: null })).toBeNull();
  });
});
