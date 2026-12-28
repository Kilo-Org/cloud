import { stsBrokerProof, type StsBrokerEnv } from '../secrets.js';
import type { GitHubEgressFetch, GitHubEgressTransport } from '@kilocode/github-egress-client';
import { createWorkerGitHubEgressFetch } from '@kilocode/github-egress-client/worker';
import type { MintBinding, ServiceTokens } from '@kilocode/service-token-client';

/** The caller slug the egress path prefix and the STS scope use. */
export const GITHUB_EGRESS_CALLER = 'cloud-agent-next';

/**
 * The bindings this Worker's egress client needs. `GITHUB_EGRESS_ORIGIN` is the egress HTTPS origin
 * and is required for the hosted-workspace pull-request read of an enrolled organization. `STS`
 * mints the service token.
 */
export type GitHubEgressBindings = StsBrokerEnv & {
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
 * Builds the egress `fetch` for one enrolled organization. A missing or invalid origin, or a
 * missing STS binding, throws: the hosted read fails closed and never falls back to the direct path.
 */
export function createGitHubEgressFetchForOrganization(
  env: GitHubEgressBindings,
  organizationId: string,
  options: GitHubEgressOptions = {}
): GitHubEgressFetch {
  const ctx = options.ctx;
  const common = {
    ...(ctx === undefined ? {} : { ctx }),
    ...(options.transport === undefined ? {} : { transport: options.transport }),
  };
  if (options.serviceTokens !== undefined) {
    return createWorkerGitHubEgressFetch(env, GITHUB_EGRESS_CALLER, organizationId, {
      serviceTokens: options.serviceTokens,
      ...common,
    });
  }
  return createWorkerGitHubEgressFetch(env, GITHUB_EGRESS_CALLER, organizationId, {
    brokerProof: () => stsBrokerProof(env),
    ...common,
  });
}
