import { PREPARATION_CANCELLED_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';

import { PREPARATION_STEP_KEYS } from './preparation-steps';
import type { PreparationAttempt, PreparationStepSnapshot } from './types';

/**
 * Route allocation phase markers: `sandbox_create` maps to
 * `sandbox_provision` and `sandbox_start` maps to `sandbox_boot`. They are
 * sandbox acquisition and boot phases, not workspace preparation, so their
 * presence alone does not prove a cold start ran workspace preparation.
 */
const SYNTHETIC_PREPARATION_STEPS = new Set<PreparationStepSnapshot['key']>([
  PREPARATION_STEP_KEYS.sandboxProvision,
  PREPARATION_STEP_KEYS.sandboxBoot,
]);

/**
 * A completed attempt that only ever ran the always-on sandbox acquisition/boot
 * markers performed no real environment provisioning (warm reuse). Hide its
 * "Environment prepared" indicator so it surfaces only true cold starts.
 * Running attempts are never treated as no-ops: their substantive steps may
 * still arrive, and hiding them would risk suppressing live cold-start progress.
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
