import {
  createGitHubEgressFetch,
  type GitHubEgressFetch,
  type GitHubEgressTransport,
} from '@kilocode/github-egress-client';
import {
  createWorkerServiceTokens,
  type MintBinding,
  type ServiceTokens,
} from '@kilocode/service-token-client';

/** The caller slug the egress path prefix and the STS scope use. */
export const GITHUB_EGRESS_CALLER = 'cloud-agent-next';

/**
 * The bindings this Worker's egress client needs. `GITHUB_EGRESS_ORIGIN` is the egress HTTPS origin
 * and is required for the hosted-workspace pull-request read of an enrolled organization. `STS`
 * mints the service token.
 */
export type GitHubEgressBindings = {
  GITHUB_EGRESS_ORIGIN?: string;
  STS?: Partial<MintBinding>;
};

/** The part of an invocation context the egress token client uses. */
export type GitHubEgressExecutionContext = { waitUntil(promise: Promise<unknown>): void };

export type GitHubEgressOptions = {
  /** Keeps an STS renewal alive after the request ends. */
  ctx?: GitHubEgressExecutionContext;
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

/**
 * The STS service binding is required to mint the egress service token. Typed so a caller can
 * log its own countable refusal without changing the fail-closed behavior.
 */
export class GitHubEgressStsBindingMissingError extends Error {
  constructor() {
    super('The STS service binding is missing');
    this.name = 'GitHubEgressStsBindingMissingError';
  }
}

function serviceTokensFor(env: GitHubEgressBindings, options: GitHubEgressOptions): ServiceTokens {
  if (options.serviceTokens !== undefined) return options.serviceTokens;
  if (!canMint(env.STS)) throw new GitHubEgressStsBindingMissingError();
  const existing = serviceTokensByBinding.get(env.STS);
  if (existing !== undefined) return existing;
  const created = createWorkerServiceTokens(env.STS);
  serviceTokensByBinding.set(env.STS, created);
  return created;
}

/**
 * Builds the egress `fetch` for one enrolled organization. A missing or invalid origin, or a
 * missing STS binding, throws: the hosted read fails closed and never falls back to the direct path.
 */
export function createGitHubEgressFetchForOrganization(
  env: GitHubEgressBindings,
  organizationId: string,
  options: GitHubEgressOptions = {}
): GitHubEgressFetch {
  const ctx = options.ctx;
  return createGitHubEgressFetch({
    egressOrigin: env.GITHUB_EGRESS_ORIGIN ?? '',
    caller: GITHUB_EGRESS_CALLER,
    organizationId,
    serviceTokens: serviceTokensFor(env, options),
    log: line => console.log(JSON.stringify(line)),
    ...(ctx === undefined
      ? {}
      : { waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise) }),
    ...(options.transport === undefined ? {} : { fetch: options.transport }),
  });
}
