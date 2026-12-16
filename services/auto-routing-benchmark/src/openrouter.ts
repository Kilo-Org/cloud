import type { SystemOneClient } from '@kilocode/auto-routing-contracts/classifier';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { readAutoRoutingBenchmarkSecret, type StsBrokerEnv } from './secrets';

type OpenRouterEnv = Pick<Env, 'STS'> & StsBrokerEnv;

export const OPENROUTER_HTTP_REFERER = 'https://kilocode.ai';
export const OPENROUTER_APP_TITLE = 'Kilo Code';

export async function createSystemOneClient(
  env: OpenRouterEnv,
  ctx?: SecretsExecutionContext
): Promise<SystemOneClient> {
  const apiKey = await readAutoRoutingBenchmarkSecret(env, 'OPENROUTER_API_KEY', ctx);
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is not configured');

  return {
    apiKey,
    attributionHeaders: {
      'HTTP-Referer': OPENROUTER_HTTP_REFERER,
      'X-Title': OPENROUTER_APP_TITLE,
    },
  };
}
