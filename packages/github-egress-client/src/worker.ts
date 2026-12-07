import {
  createWorkerServiceTokens,
  type MintBinding,
  type ServiceTokens,
} from '@kilocode/service-token-client';
import {
  createGitHubEgressFetch,
  type GitHubEgressFetch,
  type GitHubEgressTransport,
} from './client';
import { GITHUB_EGRESS_CLIENT_FAILED_EVENT } from './contract';

/**
 * The bindings a Worker's egress client needs. `GITHUB_EGRESS_ORIGIN` is the egress HTTPS origin
 * and is required once a request selects the shared route. `STS` mints the service token.
 */
export type GitHubEgressWorkerBindings = {
  GITHUB_EGRESS_ORIGIN?: string;
  STS?: Partial<MintBinding>;
};

/** The part of an invocation context the egress token client uses. */
export type GitHubEgressWorkerExecutionContext = { waitUntil(promise: Promise<unknown>): void };

export type GitHubEgressWorkerOptions = {
  /** Keeps an STS renewal alive after the request ends. */
  ctx?: GitHubEgressWorkerExecutionContext;
  /** Mints the STS service token; defaults to the `STS` binding. Tests pass a fake. */
  serviceTokens?: ServiceTokens;
  /** The network transport under the client; tests pass a fake. */
  transport?: GitHubEgressTransport;
};

/**
 * One STS service-token client per binding, shared by every request in the isolate. The client
 * holds the token cache; nothing request-local is stored here.
 */
const serviceTokensByBinding = new WeakMap<MintBinding, ServiceTokens>();

function canMint(binding: Partial<MintBinding> | undefined): binding is MintBinding {
  return typeof binding?.mintTokens === 'function';
}

function serviceTokensFor(
  env: GitHubEgressWorkerBindings,
  options: GitHubEgressWorkerOptions
): ServiceTokens {
  if (options.serviceTokens !== undefined) return options.serviceTokens;
  if (!canMint(env.STS)) throw new Error('The STS service binding is missing');
  const existing = serviceTokensByBinding.get(env.STS);
  if (existing !== undefined) return existing;
  const created = createWorkerServiceTokens(env.STS);
  serviceTokensByBinding.set(env.STS, created);
  return created;
}

/**
 * Builds the egress `fetch` for one enrolled organization in a Worker. A missing or invalid
 * origin, or a missing STS binding, throws: a shared route must never fall back to the direct
 * path. The caller slug is the egress path prefix and the scope's permission part, so it must
 * equal the workload named in the STS policy.
 */
export function createWorkerGitHubEgressFetch(
  env: GitHubEgressWorkerBindings,
  caller: string,
  organizationId: string,
  options: GitHubEgressWorkerOptions = {}
): GitHubEgressFetch {
  const ctx = options.ctx;
  if (options.serviceTokens === undefined && !canMint(env.STS)) {
    console.log(
      JSON.stringify({
        event: GITHUB_EGRESS_CLIENT_FAILED_EVENT,
        code: 'egress_sts_binding_missing',
        duration_ms: 0,
      })
    );
    throw new Error('The STS service binding is missing');
  }
  return createGitHubEgressFetch({
    egressOrigin: env.GITHUB_EGRESS_ORIGIN ?? '',
    caller,
    organizationId,
    serviceTokens: serviceTokensFor(env, options),
    log: line => console.log(JSON.stringify(line)),
    ...(ctx === undefined
      ? {}
      : { waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise) }),
    ...(options.transport === undefined ? {} : { fetch: options.transport }),
  });
}
