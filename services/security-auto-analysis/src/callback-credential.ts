import {
  SECURITY_CALLBACK_BINDING_TARGET,
  SecurityCallbackAttemptSchema,
  type SecurityCallbackAttempt,
  type SecurityCallbackTarget,
} from '@kilocode/worker-utils/security-callback-binding';

export function securityBindingTarget(
  env: CloudflareEnv,
  kind: SecurityCallbackAttempt['kind'],
  resourceId: string,
  attemptProof: string
): SecurityCallbackTarget | null {
  if (env.ENVIRONMENT !== 'production') return null;
  if (env.SECURITY_ANALYSIS_CALLBACK_ROUTING_MODE !== 'worker') {
    throw new Error('Security callback target credential is misconfigured');
  }
  const parsed = SecurityCallbackAttemptSchema.safeParse({ kind, resourceId, attemptProof });
  if (!parsed.success) throw new Error('Security callback binding target is invalid');
  return { url: SECURITY_CALLBACK_BINDING_TARGET, securityCallback: parsed.data };
}
