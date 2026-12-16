import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  isLocalFacadeUrl,
  runtimeCredentialProxyFacadeBaseUrl,
} from '../../runtime-credential-proxy.js';
import { runtimeProxyOriginProof } from '../../runtime-credential-proxy-origin.js';
import { isOrgInList } from '../../sandbox-id.js';
import type { CloudAgentNextSecretsEnv } from '../../secrets.js';
import {
  isRetiredSandboxProvider,
  providerAddsRuntimeProxyOriginProof,
  type AgentSandboxProvider,
} from '../../shared/sandbox-provider.js';
import { constantTimeEqual } from './accepted-handles.js';

/**
 * The allocation that started after origin proofs shipped. An allocation that
 * started earlier may run with a network policy that does not add the proof,
 * so it stays exempt until it stops.
 */
const RUNTIME_PROXY_ORIGIN_ALLOCATION_KEY = 'runtime_proxy_origin_allocation';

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

type RuntimeProxyOriginInput = {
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
};

export async function runtimeProxyOriginStatus(input: RuntimeProxyOriginInput) {
  // A retired runtime starts no compute, so no caller can prove its origin.
  if (isRetiredSandboxProvider(input.provider)) return 'provider_retired';
  if (!providerAddsRuntimeProxyOriginProof(input.provider)) return 'unsupported_provider';
  if (input.outboundId === null) return 'outbound_unavailable';
  if (input.storage.get(RUNTIME_PROXY_ORIGIN_ALLOCATION_KEY) !== input.allocationId)
    return 'allocation_unmarked';
  if (!input.presented) return 'proof_missing';
  const expected = await runtimeProxyOriginProof(input.env, input.outboundId, input.ctx);
  if (expected === null) return 'proof_unavailable';
  return constantTimeEqual(expected, input.presented) ? 'verified' : 'proof_mismatch';
}

export async function runtimeProxyOriginAdmitted(input: RuntimeProxyOriginInput): Promise<boolean> {
  // A retired runtime has no live compute, whatever the enforcement cohort.
  if (isRetiredSandboxProvider(input.provider)) return false;
  const enforceIds = input.env.RUNTIME_PROXY_ORIGIN_ENFORCE_IDS;
  const enforced =
    isOrgInList(enforceIds, input.owner.userId) || isOrgInList(enforceIds, input.owner.orgId);
  if (!enforced) return true;
  if (isLocalFacade(input.env.WORKER_URL)) return true;
  const status = await runtimeProxyOriginStatus(input);
  return (
    status === 'verified' ||
    status === 'unsupported_provider' ||
    status === 'outbound_unavailable' ||
    status === 'allocation_unmarked'
  );
}
