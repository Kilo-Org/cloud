import { type PreparationAttempt, type PreparationStepSnapshot } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

import { environmentBuildRecoveryOffered } from './environment-build-recovery';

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
  return { ...input, triggerMessageId: 'm1', revision: 1 };
}

describe('environmentBuildRecoveryOffered', () => {
  const failedAtEnvironment = attempt({
    id: 'a1',
    status: 'failed',
    startedAt: 10,
    steps: [phase('sandbox_provision', 11), phase('environment_snapshot', 12)],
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

  it('uses the last phase step even when a non-phase step follows it', () => {
    expect(
      environmentBuildRecoveryOffered({
        cloudStatus: { type: 'error' },
        attempts: [
          attempt({
            id: 'a1',
            status: 'failed',
            startedAt: 10,
            steps: [
              phase('environment_snapshot', 11),
              {
                id: 'command:1',
                key: 'setup_commands',
                kind: 'setup_command',
                label: 'setup',
                status: 'completed',
                startedAt: 12,
                revision: 4,
              },
            ],
          }),
        ],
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
            steps: [phase('environment_snapshot', 11), phase('cloning', 12)],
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
    expect(
      environmentBuildRecoveryOffered({
        cloudStatus: { type: 'error' },
        attempts: [
          failedAtEnvironment,
          attempt({ id: 'a2', status: 'running', startedAt: 20, steps: [] }),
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
    expect(
      environmentBuildRecoveryOffered({
        cloudStatus: null,
        attempts: [failedAtEnvironment],
        environmentId: 'env-1',
      })
    ).toBeNull();
  });
});
