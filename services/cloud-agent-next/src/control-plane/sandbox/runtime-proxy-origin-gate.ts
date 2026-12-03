import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  isLocalFacadeUrl,
  runtimeCredentialProxyFacadeBaseUrl,
} from '../../runtime-credential-proxy.js';
import { runtimeProxyOriginProof } from '../../runtime-credential-proxy-origin.js';
import { isOrgInList } from '../../sandbox-id.js';
import type { CloudAgentNextSecretsEnv } from '../../secrets.js';
import { PROVIDER_DESCRIPTORS, type AgentSandboxProvider } from '../../shared/sandbox-provider.js';
import { constantTimeEqual } from './accepted-handles.js';

/**
 * The allocation that started after origin proofs shipped. An allocation that
 * started earlier may run with a network policy that does not add the proof,
 * so it stays exempt until it stops.
 */
export const RUNTIME_PROXY_ORIGIN_ALLOCATION_KEY = 'runtime_proxy_origin_allocation';

type OriginStorage = {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
  delete(key: string): boolean;
};

/** The sandbox owner and paying organization that `RUNTIME_PROXY_ORIGIN_ENFORCE_IDS` matches. */
export type RuntimeProxyOriginOwner = { userId?: string; orgId?: string };

/** Call atomically with the allocation write, only when its identity changes. */
export function markRuntimeProxyOriginAllocation(
  storage: OriginStorage,
  allocationId: string | null
): void {
  if (allocationId === null) storage.delete(RUNTIME_PROXY_ORIGIN_ALLOCATION_KEY);
  else storage.put(RUNTIME_PROXY_ORIGIN_ALLOCATION_KEY, allocationId);
}

/**
 * Local workerd intercepts container egress only on ports 80 and 443, so a
 * local development facade (`http://host.docker.internal:<port>`) never gets a
 * proof. Production facades are HTTPS without a port.
 */
function isLocalFacade(workerUrl: string | undefined): boolean {
  const facade = workerUrl ? runtimeCredentialProxyFacadeBaseUrl(workerUrl) : null;
  if (facade === null) return false;
  const url = new URL(facade);
  return url.protocol === 'http:' && isLocalFacadeUrl(url);
}

export async function runtimeProxyOriginAdmitted(input: {
  storage: OriginStorage;
  env: CloudAgentNextSecretsEnv & {
    WORKER_URL?: string;
    RUNTIME_PROXY_ORIGIN_ENFORCE_IDS?: string;
  };
  ctx?: SecretsExecutionContext;
  owner: RuntimeProxyOriginOwner;
  provider: AgentSandboxProvider;
  allocationId: string;
  outboundId: string | null;
  presented: string | undefined;
}): Promise<boolean> {
  if (!PROVIDER_DESCRIPTORS[input.provider].addsRuntimeProxyOriginProof) return true;
  const enforceIds = input.env.RUNTIME_PROXY_ORIGIN_ENFORCE_IDS;
  const enforced =
    isOrgInList(enforceIds, input.owner.userId) || isOrgInList(enforceIds, input.owner.orgId);
  if (!enforced) return true;
  if (input.outboundId === null || isLocalFacade(input.env.WORKER_URL)) return true;
  if (input.storage.get(RUNTIME_PROXY_ORIGIN_ALLOCATION_KEY) !== input.allocationId) return true;
  if (typeof input.presented !== 'string' || input.presented.length === 0) return false;
  const expected = await runtimeProxyOriginProof(input.env, input.outboundId, input.ctx);
  return expected !== null && constantTimeEqual(expected, input.presented);
}
