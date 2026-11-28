import { timingSafeEqual } from '@kilocode/encryption';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  bindingCallerAcceptance,
  serviceBindingCallerSchema,
} from '@kilocode/worker-utils/service-binding-caller';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { readCloudAgentNextSecret } from './secrets.js';
import { logger } from './logger.js';
import type { Env } from './types.js';

const InternalBindingCallerSchema = serviceBindingCallerSchema([
  'kilo-code-review-worker',
  'cloudflare-webhook-agent-ingest',
  'security-auto-analysis',
]);

export type InternalCallerAdmission =
  | { kind: 'misconfigured' | 'unauthorized' }
  | { kind: 'legacy' | 'binding'; caller: string };

export async function internalCallerAdmission(
  env: Env,
  request: Request | undefined,
  ctx?: SecretsExecutionContext
): Promise<InternalCallerAdmission> {
  const mode = bindingCallerAcceptance(env.INTERNAL_API_CALLER_ACCEPT);
  if (mode === null) return { kind: 'misconfigured' };
  if (mode !== 'legacy-only') {
    const props = InternalBindingCallerSchema.safeParse(
      ctx && 'props' in ctx ? ctx.props : undefined
    );
    if (props.success) return { kind: 'binding', caller: props.data.caller };
    if (mode === 'binding-only') return { kind: 'unauthorized' };
  }
  const provided = request?.headers.get('x-internal-api-key');
  const expected = await readCloudAgentNextSecret(env, 'INTERNAL_API_SECRET', ctx).catch(
    () => undefined
  );
  if (!expected) return { kind: 'misconfigured' };
  if (!provided || !timingSafeEqual(provided, expected)) return { kind: 'unauthorized' };
  return { kind: 'legacy', caller: callerLabel(request?.headers.get(INTERNAL_CALLER_HEADER)) };
}

export function observeInternalCallerAdmission(
  route: string,
  admission: InternalCallerAdmission
): void {
  if (admission.kind === 'legacy') {
    observeInternalAuth('cloud-agent-next', route, 'legacy_shared_secret', admission.caller);
  } else if (admission.kind === 'binding') {
    logger.withFields({ route, caller: admission.caller }).info('Internal binding caller admitted');
  }
}
