import { PREPARATION_CANCELLED_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';

import { PREPARATION_STEP_KEYS } from './preparation-steps';
import type { PreparationAttempt, PreparationStepSnapshot } from './types';

/**
 * Sandbox allocation acquisition/boot progress markers recorded by the control
 * plane while the session's sandbox allocation is created or started, before
 * the wrapper reports its own preparation progress. Their presence alone does
 * not prove substantive workspace preparation happened.
 */
const SYNTHETIC_PREPARATION_STEPS = new Set<PreparationStepSnapshot['key']>([
  PREPARATION_STEP_KEYS.sandboxProvision,
  PREPARATION_STEP_KEYS.sandboxBoot,
]);

/**
 * A completed attempt whose steps are empty or consist solely of sandbox
 * acquisition/boot markers performed no substantive environment provisioning.
 * Hide its "Environment prepared" indicator so it surfaces only attempts with
 * real preparation progress.
 * Running attempts are never treated as no-ops: their substantive steps may
 * still arrive, and hiding them would risk suppressing live progress.
 */
export function isNoOpCompletedPreparationAttempt(attempt: PreparationAttempt): boolean {
  if (attempt.status !== 'completed') return false;
  return attempt.steps.every(step => SYNTHETIC_PREPARATION_STEPS.has(step.key));
}

/**
 * The control plane settled a preparation route because the user pressed
 * Stop. It stores the reason code itself, so a reader that renders the attempt
 * or the replayed cloud status would otherwise show the raw code as a failure.
 */
export const PREPARATION_CANCELLED_CODE = 'preparation_cancelled';
export { PREPARATION_CANCELLED_MESSAGE };

export function isPreparationCancellation(value: string | undefined): boolean {
  if (value === undefined) return false;
  const text = value.trim();
  return text === PREPARATION_CANCELLED_CODE || text === PREPARATION_CANCELLED_MESSAGE;
}
