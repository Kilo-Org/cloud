import { stsBrokerProof, type StsBrokerEnv } from './secrets';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { createWorkerGitHubEgressFetch } from '@kilocode/github-egress-client/worker';
import {
  resolveGitHubEgressRouteForOrganization,
  type GitHubEgressRouteDb,
} from '@kilocode/worker-utils/github-egress-route';

/** The caller slug the egress path prefix and the STS scope use. */
export const GITHUB_EGRESS_CALLER = 'cloudflare-security-sync';

/** The bindings the egress client needs. `STS` mints the service token. */
export type GitHubEgressEnv = StsBrokerEnv & {
  GITHUB_EGRESS_ORG_IDS?: string;
  GITHUB_EGRESS_ORIGIN?: string;
  STS?: CloudflareEnv['STS'];
};

/**
 * The egress `fetch` for one organization the caller already proved, or `null` for the direct
 * path. An organization with the GitHub egress admin setting enabled or listed in the legacy
 * `GITHUB_EGRESS_ORG_IDS` fallback selects the shared route; a missing organization, a disabled
 * one, or any user-owned job stays direct. A shared-route organization with no usable origin or
 * STS binding fails closed: the request throws instead of going direct.
 */
export async function gitHubEgressFetchForOrganization(
  env: GitHubEgressEnv,
  db: GitHubEgressRouteDb,
  organizationId: string | null | undefined
): Promise<GitHubEgressFetch | null> {
  if (!organizationId) return null;
  const route = await resolveGitHubEgressRouteForOrganization({
    organizationId,
    legacyOrganizationIds: env.GITHUB_EGRESS_ORG_IDS,
    db,
  });
  if (route === 'direct') return null;
  const brokerProof = stsBrokerProof(env);
  return brokerProof === undefined
    ? createWorkerGitHubEgressFetch(env, GITHUB_EGRESS_CALLER, organizationId)
    : createWorkerGitHubEgressFetch(env, GITHUB_EGRESS_CALLER, organizationId, { brokerProof });
}
