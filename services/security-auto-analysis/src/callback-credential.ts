import { bindingCallerAcceptance } from '@kilocode/worker-utils/service-binding-caller';
import {
  SECURITY_CALLBACK_BINDING_TARGET,
  SecurityCallbackAttemptSchema,
  type SecurityCallbackAttempt,
  type SecurityCallbackTarget,
} from '@kilocode/worker-utils/security-callback-binding';

type SecurityCallbackEnv = {
  SECURITY_CALLBACK_CREDENTIAL_ACCEPT?: string;
  SECURITY_CALLBACK_TARGET_AUTH?: string;
};

/**
 * Production (`ENVIRONMENT=production`) always requires the service binding: a stale or missing
 * switch can never re-admit a legacy HTTP HMAC there. The switch governs the development
 * environment only; `disabled` and invalid values keep their closed meanings.
 */
export function securityCallbackAcceptMode(env: CloudflareEnv & SecurityCallbackEnv) {
  const mode = env.SECURITY_CALLBACK_CREDENTIAL_ACCEPT;
  if (mode === 'disabled') return 'disabled';
  if (mode === 'legacy-binding-and-sts') {
    return env.ENVIRONMENT === 'production' ? 'binding-only' : mode;
  }
  const acceptance = bindingCallerAcceptance(mode);
  if (env.ENVIRONMENT !== 'production') return acceptance;
  return acceptance === null || acceptance === 'binding-only' ? acceptance : 'binding-only';
}

export function legacyCallbackRefusal(env: CloudflareEnv): Response | null {
  switch (securityCallbackAcceptMode(env)) {
    case 'legacy-only':
    case 'legacy-and-binding':
    case 'legacy-binding-and-sts':
      return null;
    case 'disabled':
    case 'binding-only':
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    case null:
      return Response.json({ error: 'Service misconfigured' }, { status: 500 });
  }
}

export function securityBindingTarget(
  env: CloudflareEnv & SecurityCallbackEnv,
  kind: SecurityCallbackAttempt['kind'],
  resourceId: string,
  attemptProof: string
): SecurityCallbackTarget | null {
  const mode = env.SECURITY_CALLBACK_TARGET_AUTH;
  if (mode === undefined || mode === '' || mode === 'legacy') return null;
  if (mode !== 'binding' || env.SECURITY_ANALYSIS_CALLBACK_ROUTING_MODE !== 'worker') {
    throw new Error('Security callback target credential is misconfigured');
  }
  const parsed = SecurityCallbackAttemptSchema.safeParse({ kind, resourceId, attemptProof });
  if (!parsed.success) throw new Error('Security callback binding target is invalid');
  return { url: SECURITY_CALLBACK_BINDING_TARGET, securityCallback: parsed.data };
}
