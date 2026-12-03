import { bindingCallerAcceptance } from '@kilocode/worker-utils/service-binding-caller';
import {
  SECURITY_CALLBACK_BINDING_TARGET,
  SecurityCallbackAttemptSchema,
  type SecurityCallbackAttempt,
  type SecurityCallbackTarget,
} from '@kilocode/worker-utils/security-callback-binding';
import { z } from 'zod';

const LEGACY_RESTART_PROOF_PREFIX = 'manual-restart:';

export function isLegacyRestartProof(proof: string): boolean {
  return (
    proof.startsWith(LEGACY_RESTART_PROOF_PREFIX) &&
    z.uuid().safeParse(proof.slice(LEGACY_RESTART_PROOF_PREFIX.length)).success
  );
}

type SecurityCallbackEnv = {
  SECURITY_CALLBACK_CREDENTIAL_ACCEPT?: string;
  SECURITY_CALLBACK_TARGET_AUTH?: string;
};

export function securityCallbackAcceptMode(env: CloudflareEnv & SecurityCallbackEnv) {
  const mode = env.SECURITY_CALLBACK_CREDENTIAL_ACCEPT;
  return mode === 'disabled' || mode === 'legacy-binding-and-sts'
    ? mode
    : bindingCallerAcceptance(mode);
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
  if (kind === 'analysis' && isLegacyRestartProof(attemptProof)) {
    const acceptMode = securityCallbackAcceptMode(env);
    if (
      acceptMode !== 'legacy-only' &&
      acceptMode !== 'legacy-and-binding' &&
      acceptMode !== 'legacy-binding-and-sts'
    ) {
      throw new Error('Security callback receiver does not accept legacy restart targets');
    }
    return null;
  }
  const parsed = SecurityCallbackAttemptSchema.safeParse({ kind, resourceId, attemptProof });
  if (!parsed.success) throw new Error('Security callback binding target is invalid');
  return { url: SECURITY_CALLBACK_BINDING_TARGET, securityCallback: parsed.data };
}
