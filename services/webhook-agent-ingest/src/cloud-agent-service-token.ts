import { waitUntil } from 'cloudflare:workers';
import {
  createWorkerServiceTokens,
  type MintBinding,
  type ServiceTokens,
} from '@kilocode/service-token-client';
import type {
  STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS,
  STS_CLOUD_AGENT_NEXT_SESSION_PREPARE,
} from '@kilocode/sts-contracts';

type DispatchScope =
  | typeof STS_CLOUD_AGENT_NEXT_SESSION_PREPARE
  | typeof STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS;

const tokensByBinding = new WeakMap<MintBinding, ServiceTokens>();

export async function cloudAgentServiceBearer(
  binding: MintBinding | undefined,
  scope: DispatchScope
): Promise<string> {
  try {
    if (binding !== undefined) {
      let tokens = tokensByBinding.get(binding);
      if (tokens === undefined) {
        tokens = createWorkerServiceTokens(binding);
        tokensByBinding.set(binding, tokens);
      }
      return `Bearer ${await tokens.get(scope, { waitUntil })}`;
    }
  } catch {
    // The queue records the error on the request. Do not retain STS exceptions here.
  }
  throw new Error('Cloud Agent service credentials are temporarily unavailable');
}
