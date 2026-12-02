import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  createWorkerServiceTokens,
  ServiceTokenError,
  type MintBinding,
  type ServiceTokenRequest,
  type ServiceTokens,
} from '@kilocode/service-token-client';
import { readAutoRoutingSecret, type AutoRoutingSecretsEnv } from './secrets';

// The lookup sits on the routing decision path, inside the caller's 5s deadline.
export const INTERNAL_TOKEN_WAIT_MS = 2_000;

type SenderEnv = AutoRoutingSecretsEnv & { STS?: MintBinding };

let tokens: ServiceTokens | undefined;
let latestBinding: MintBinding | undefined;

function tokensFor(binding: MintBinding): ServiceTokens {
  latestBinding = binding;
  return (tokens ??= createWorkerServiceTokens({
    mintTokens: request => (latestBinding ?? binding).mintTokens(request),
  }));
}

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
  if (env.STS === undefined) throw refused('sts_binding_missing');
  const attempt = tokensFor(env.STS).get(target, ctx);
  const expired = Promise.withResolvers<'deadline'>();
  const timer = setTimeout(() => expired.resolve('deadline'), waitMs);
  try {
    const outcome = await Promise.race([attempt, expired.promise]);
    if (outcome !== 'deadline') return `Bearer ${outcome}`;
    // Let the isolate's in-flight mint serve the next request, not this one.
    const abandoned = attempt.catch(() => {});
    ctx?.waitUntil(abandoned);
    throw refused('token_deadline');
  } catch (error) {
    if (!(error instanceof ServiceTokenError)) throw error;
    throw error.reason === 'denied'
      ? refused('token_denied', { denied_reason: error.deniedReason ?? 'unknown' })
      : refused('token_unavailable');
  } finally {
    clearTimeout(timer);
  }
}
