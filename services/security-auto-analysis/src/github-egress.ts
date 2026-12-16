import { stsBrokerProof, type StsBrokerEnv } from './secrets';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { createWorkerGitHubEgressFetch } from '@kilocode/github-egress-client/worker';
import { resolveGitHubEgressRouteForOrganization } from '@kilocode/worker-utils/github-egress-route';

/** The caller slug the egress path prefix and the STS scope use. */
export const GITHUB_EGRESS_CALLER = 'security-auto-analysis';

/** The bindings the egress client needs. `STS` mints the service token. */
export type GitHubEgressEnv = StsBrokerEnv & {
  GITHUB_EGRESS_ORG_IDS?: string;
  GITHUB_EGRESS_ORIGIN?: string;
  STS?: CloudflareEnv['STS'];
};

/**
 * The egress `fetch` for one organization the caller already proved, or `null` for the direct
 * path. Only an organization in `GITHUB_EGRESS_ORG_IDS` selects the shared route; a missing
 * organization, an unlisted one, or any user-owned analysis stays direct. An enrolled
 * organization with no usable origin or STS binding fails closed: the request throws instead of
 * going direct.
 */
export function gitHubEgressFetchForOrganization(
  env: GitHubEgressEnv,
  organizationId: string | null | undefined
): GitHubEgressFetch | null {
  if (!organizationId) return null;
  const route = resolveGitHubEgressRouteForOrganization({
    organizationId,
    organizationIds: env.GITHUB_EGRESS_ORG_IDS,
  });
  if (route === 'direct') return null;
  const brokerProof = stsBrokerProof(env);
  return brokerProof === undefined
    ? createWorkerGitHubEgressFetch(env, GITHUB_EGRESS_CALLER, organizationId)
    : createWorkerGitHubEgressFetch(env, GITHUB_EGRESS_CALLER, organizationId, { brokerProof });
}
