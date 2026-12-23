import { SecretUnavailableError, type SecretsExecutionContext } from '@kilocode/secrets-client';
import { withTimeout } from '@kilocode/worker-utils';
import { readAutoRoutingSecret, type AutoRoutingSecretsEnv } from './secrets';

/**
 * Kilo's Vercel AI Gateway key for region-bound organizations, or null while it is not configured.
 * That is an expected state, so it is not an error; an unreadable bundle still throws. A cold
 * bundle can take many seconds, so `waitMs` bounds the read.
 */
export async function readRegionalClassifierKey(
  env: AutoRoutingSecretsEnv,
  ctx?: SecretsExecutionContext,
  waitMs?: number
): Promise<string | null> {
  const read = readAutoRoutingSecret(env, 'AUTO_ROUTING_VERCEL_AI_GATEWAY_API_KEY', ctx);
  try {
    const key = await (waitMs === undefined
      ? read
      : withTimeout(read, waitMs, 'Regional classifier key read timed out'));
    return key || null;
  } catch (error) {
    if (
      error instanceof SecretUnavailableError &&
      (error.reason === 'missing' || error.reason === 'not_granted')
    ) {
      return null;
    }
    throw error;
  }
}
