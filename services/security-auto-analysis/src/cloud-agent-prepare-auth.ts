import {
  createWorkerServiceTokens,
  type InvalidatableServiceTokens,
  type MintBinding,
} from '@kilocode/service-token-client';
import { STS_CLOUD_AGENT_NEXT_SESSION_PREPARE } from '@kilocode/sts-contracts';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';

const tokensByBinding = new WeakMap<MintBinding, InvalidatableServiceTokens>();

export async function cloudAgentPrepareHeaders(
  binding: MintBinding | undefined,
  controlToken: string
): Promise<HeadersInit> {
  if (!binding) throw new Error('Cloud Agent preparation requires the STS binding');
  let tokens = tokensByBinding.get(binding);
  if (!tokens) {
    tokens = createWorkerServiceTokens(binding);
    tokensByBinding.set(binding, tokens);
  }
  const serviceToken = await tokens.get(STS_CLOUD_AGENT_NEXT_SESSION_PREPARE);
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${controlToken}`,
    [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${serviceToken}`,
  };
}
