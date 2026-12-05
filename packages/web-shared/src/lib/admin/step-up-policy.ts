import type { PrivilegedActionClass } from '@kilocode/web-shared/lib/admin/privileged-access';

/**
 * Two step-up policies.
 *
 * Read-grade classes and `platform_write` use one session policy: a passkey
 * verification proves it is the admin for the next 30 minutes.
 *
 * The three classes that change another account or the platform configuration
 * use one operation policy: every proof names the single action class and the
 * single operation it was minted for, including the target account where the
 * caller knows it. The guard claims the proof when it authorizes the request,
 * so a proof authorizes one operation and is spent.
 */
export const STEP_UP_ORDINARY_TTL_MS = 30 * 60 * 1000;
export const STEP_UP_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const STEP_UP_ENROLLMENT_FRESH_SIGNIN_MS = 10 * 60 * 1000;
export const STEP_UP_RETENTION_AFTER_EXPIRY_MS = 24 * 60 * 60 * 1000;

export type StepUpProofPurpose = 'session' | 'operation';

export type StepUpPolicy = {
  purpose: StepUpProofPurpose;
  maxAgeMs: number;
};

const SESSION: StepUpPolicy = {
  purpose: 'session',
  maxAgeMs: STEP_UP_ORDINARY_TTL_MS,
};

const OPERATION: StepUpPolicy = {
  purpose: 'operation',
  maxAgeMs: STEP_UP_CHALLENGE_TTL_MS,
};

export const STEP_UP_POLICY: Record<PrivilegedActionClass, StepUpPolicy> = {
  platform_read: SESSION,
  platform_write: SESSION,
  sensitive_write: OPERATION,
  support_read: SESSION,
  support_write: OPERATION,
  worker_admin: OPERATION,
};

export function stepUpPolicyFor(actionClass: PrivilegedActionClass): StepUpPolicy {
  return STEP_UP_POLICY[actionClass];
}

export function isOperationStepUpClass(actionClass: PrivilegedActionClass): boolean {
  return STEP_UP_POLICY[actionClass].purpose === 'operation';
}

export type AdminStepUpDeploymentCheck =
  | { kind: 'skipped' }
  | { kind: 'valid' }
  | { kind: 'refused'; message: string };

/**
 * The check `apps/web` runs before `next build`. Only a Vercel deployment
 * build is checked: local, CI and `vercel build` development builds have no
 * `VERCEL`, matching `checkAdminAllowedNetworksForDeployment`. Production
 * always enforces step-up at runtime, so its build refuses unless the variable
 * is explicitly `true`. A preview may leave it unset, but a value that is
 * neither `true` nor `false` fails the build instead of silently turning the
 * proof off.
 */
export function checkAdminStepUpForDeployment(
  env: Readonly<Record<string, string | undefined>>
): AdminStepUpDeploymentCheck {
  if (!env.VERCEL) return { kind: 'skipped' };

  if (env.VERCEL_ENV === 'production') {
    if (env.ADMIN_STEP_UP_ENABLED !== 'true') {
      return {
        kind: 'refused',
        message:
          'ADMIN_STEP_UP_ENABLED must be "true" for the production environment; the deployment would otherwise be refused or misconfigured.',
      };
    }
    return { kind: 'valid' };
  }

  if (env.VERCEL_ENV === 'preview') {
    const value = env.ADMIN_STEP_UP_ENABLED;
    if (value !== undefined && value !== '' && value !== 'true' && value !== 'false') {
      return {
        kind: 'refused',
        message:
          'ADMIN_STEP_UP_ENABLED is invalid; set it to "true" or "false", or leave it unset.',
      };
    }
    return { kind: 'valid' };
  }

  return { kind: 'skipped' };
}
