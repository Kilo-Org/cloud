import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  createCloudAgentNextFetchClient,
  type CloudAgentNextFetchClient,
} from '@kilocode/worker-utils/cloud-agent-next-client';
import { readCodeReviewInfraSecret } from './secrets';
import type { Env } from './types';

export type CloudAgentNextCaller = {
  client: CloudAgentNextFetchClient;
  credential(ctx?: SecretsExecutionContext): Promise<Record<string, string>>;
};

export function createCloudAgentNextCaller(env: Env): CloudAgentNextCaller {
  const mode = env.CLOUD_AGENT_NEXT_CALLER_AUTH || 'legacy';
  if (mode !== 'legacy' && mode !== 'binding') {
    throw new Error('CLOUD_AGENT_NEXT_CALLER_AUTH must be legacy or binding');
  }
  const fetcher = mode === 'binding' ? env.CLOUD_AGENT_NEXT : undefined;
  if (mode === 'binding' && fetcher === undefined) {
    throw new Error('The CLOUD_AGENT_NEXT service binding is required in binding mode');
  }
  return {
    client: createCloudAgentNextFetchClient(env.CLOUD_AGENT_NEXT_URL, fetcher),
    async credential(ctx?: SecretsExecutionContext): Promise<Record<string, string>> {
      if (mode === 'binding') return {};
      return { 'x-internal-api-key': await readCodeReviewInfraSecret(env, 'INTERNAL_API_SECRET', ctx) };
    },
  };
}
