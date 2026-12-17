import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { stsBrokerProof, readAutoRoutingSecret, type AutoRoutingSecretsEnv } from './secrets';

// The lookup sits on the routing decision path, inside the caller's 5s deadline.
export const INTERNAL_TOKEN_WAIT_MS = 2_000;

type SenderEnv = AutoRoutingSecretsEnv;

export async function internalAuthorization(
  env: SenderEnv,
  auth: string | undefined,
  target: ServiceTokenRequest,
  event: string,
  ctx?: SecretsExecutionContext,
  waitMs = INTERNAL_TOKEN_WAIT_MS
): Promise<string> {
  if (auth === undefined || auth === '' || auth === 'legacy') {
    return `Bearer ${await readAutoRoutingSecret(env, 'INTERNAL_API_SECRET', ctx)}`;
  }
  const refused = (reason: string, detail: Record<string, string> = {}) => {
    console.warn(JSON.stringify({ event, scope: target.scope, reason, ...detail }));
    return new Error(`internal request not sent: ${reason}`);
  };
  if (auth !== 'sts') throw refused('auth_misconfigured');
  const signal = AbortSignal.timeout(waitMs);
  const read = await readStsToken(env.STS, target, ctx, {
    signal,
    brokerProof: stsBrokerProof(env),
  });
  if (read.kind === 'token') return `Bearer ${read.token}`;
  if (read.reason === 'sts_binding_missing') throw refused('sts_binding_missing');
  if (read.reason === 'token_denied') {
    throw refused('token_denied', { denied_reason: read.deniedReason ?? 'unknown' });
  }
  // The client aborts its read at the deadline; that failure is this request's timeout, not a
  // mint that failed on its own.
  throw refused(signal.aborted ? 'token_deadline' : 'token_unavailable');
}
