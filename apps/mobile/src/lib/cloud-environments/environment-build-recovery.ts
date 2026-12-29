import {
  type CloudStatus,
  PREPARATION_STEP_KEYS,
  type PreparationAttempt,
} from '@kilocode/cloud-agent-sdk';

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
  // Walk backward instead of `findLast`: keep to what every Hermes build ships.
  for (let index = latest.steps.length - 1; index >= 0; index -= 1) {
    const step = latest.steps[index];
    if (step?.kind === 'phase') {
      return step.key === PREPARATION_STEP_KEYS.environmentSnapshot ? input.environmentId : null;
    }
  }
  return null;
}
