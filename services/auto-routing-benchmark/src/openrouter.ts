import {
  createSystemOneClient as createSharedSystemOneClient,
  OPENROUTER_APP_TITLE,
  OPENROUTER_HTTP_REFERER,
  type SystemOneClient,
} from '@kilocode/auto-routing-contracts/classifier';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { readAutoRoutingBenchmarkSecret, type StsBrokerEnv } from './secrets';

type OpenRouterEnv = Pick<Env, 'STS'> & StsBrokerEnv;

export { OPENROUTER_APP_TITLE, OPENROUTER_HTTP_REFERER };

export async function createSystemOneClient(
  env: OpenRouterEnv,
  ctx?: SecretsExecutionContext
): Promise<SystemOneClient> {
  const apiKey = await readAutoRoutingBenchmarkSecret(env, 'OPENROUTER_API_KEY', ctx);
  return createSharedSystemOneClient(apiKey);
}
