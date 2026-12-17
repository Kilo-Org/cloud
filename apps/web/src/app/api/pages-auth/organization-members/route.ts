import { NextResponse } from 'next/server';
import { z } from 'zod';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import {
  admitsSsoPolicy,
  resolveEffectiveOrganizationSsoPolicy,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import {
  checkFirewallRateLimit,
  firewallRateLimitHeaders,
  firewallRateLimitRefusal,
} from '@/lib/auth/firewall-rate-limit';
import {
  findOrganizationMembers,
  OrganizationMemberSearchQuerySchema,
} from '@/lib/organizations/organization-member-search';
import { PAGES_AUTH_MEMBERS_GRANT, pagesAuthCaller } from '@/lib/pages-auth/pages-auth-caller';
import { isPagesMemberSearchEnabled } from '@/lib/pages-auth/pages-directory';
import { verifyPagesMemberSearchProof } from '@/lib/pages-auth/pages-member-search-proof';

/**
 * Vercel Firewall rules this route counts against. Both must exist in the
 * project's firewall configuration before member search is turned on: a
 * missing rule answers 503.
 *
 * The searcher's rule is checked first, so a request it refuses never spends
 * the deployment's shared budget. One person looping searches is cut off alone
 * instead of locking every owner on the deployment out of search and grants.
 */
const SEARCHER_RATE_LIMIT_ID = 'pages-member-search-searcher';
const DEPLOYMENT_RATE_LIMIT_ID = 'pages-member-search-deployment';

/**
 * The window both firewall rules count over; keep it equal to theirs. The
 * firewall answers only "limited", with no reset time, so a 429's
 * `Retry-After` is this whole window: never too early, at most one window
 * late. Pages reads it as whole seconds, at most an hour.
 */
const RATE_LIMIT_WINDOW_SECONDS = 60;

const UserIdSchema = z.string().min(1).max(500);

const common = {
  audience: z.string().min(1).max(200),
  searcher_id: UserIdSchema,
  organization_id: z.uuid(),
  proof: z.string().min(1).max(4096),
};

const RequestSchema = z.union([
  z.object({ ...common, query: OrganizationMemberSearchQuerySchema }).strict(),
  z.object({ ...common, member_id: UserIdSchema }).strict(),
]);

function refuse(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * Searches one organization's members, or confirms one member, for a person
 * signed in to a Pages deployment.
 *
 * A Pages deployment calls this from its server with a scoped STS token for the `pages-dev`
 * workload as a bearer credential, and one of:
 *
 *     { audience, searcher_id, organization_id, proof, query }
 *     { audience, searcher_id, organization_id, proof, member_id }
 *
 * `proof` is the `member_search_proof` from the searcher's exchange. `query`
 * is 2 to 100 characters after trimming and matches the start of any word of
 * a name. `member_id` resolves one pick at grant time, so Pages never grants an
 * id or name its browser sent.
 *
 * The answer is `{ "members": [{ "id", "name", "image_url" }] }`, at most 10,
 * and empty when nobody matches. `image_url` is null when the account has
 * none. Ids are raw Kilo user ids.
 *
 * While `PAGES_MEMBER_SEARCH_ENABLED` is off, every call answers 404
 * `not_found`, and the exchange advertises no `member_search`.
 *
 * Otherwise, refusals in the order they are checked: 400 `invalid_request` for
 * a body that is not exactly one of the shapes above; 401 `invalid_client` for
 * a caller that is not a configured deployment; 401 `invalid_proof` for a proof
 * that is forged, expired, or minted for another person or deployment; 429,
 * with `Retry-After`, and 503 from the rate limits, per searcher first, then
 * per deployment; 403 `not_a_member` when the searcher's account is missing or
 * blocked, or holds no membership of its own in a live organization.
 */
export const POST = withRestTiming(
  '/api/pages-auth/organization-members',
  async (request: Request) => {
    if (!isPagesMemberSearchEnabled()) return refuse(404, 'not_found');

    const body: unknown = await request.json().catch(() => null);
    const parsed = RequestSchema.safeParse(body);
    if (!parsed.success) return refuse(400, 'invalid_request');
    const input = parsed.data;
    const { audience, searcher_id: searcherId } = input;

    const caller = await pagesAuthCaller(request, audience, PAGES_AUTH_MEMBERS_GRANT);
    if ('refusal' in caller) return caller.refusal;

    const verifiedProof = await verifyPagesMemberSearchProof(input.proof, {
      userId: searcherId,
      audience,
    });
    if (!verifiedProof) {
      return refuse(401, 'invalid_proof');
    }

    // The credential and the proof both validated: this is an accepted caller.
    observeInternalAuth('web', 'pages_auth_organization_members', caller.auth, caller.caller);

    const rateLimitHeaders = firewallRateLimitHeaders(request);

    const searcherRefusal = firewallRateLimitRefusal(
      await checkFirewallRateLimit(SEARCHER_RATE_LIMIT_ID, {
        source: 'pages_member_search_searcher',
        headers: rateLimitHeaders,
        rateLimitKey: `${audience}:${searcherId}`,
        unavailableOnThrow: true,
        unavailableOnBlocked: true,
      }),
      { retryAfterSeconds: RATE_LIMIT_WINDOW_SECONDS }
    );
    if (searcherRefusal) return searcherRefusal;

    const deploymentRefusal = firewallRateLimitRefusal(
      await checkFirewallRateLimit(DEPLOYMENT_RATE_LIMIT_ID, {
        source: 'pages_member_search_deployment',
        headers: rateLimitHeaders,
        rateLimitKey: audience,
        unavailableOnThrow: true,
        unavailableOnBlocked: true,
      }),
      { retryAfterSeconds: RATE_LIMIT_WINDOW_SECONDS }
    );
    if (deploymentRefusal) return deploymentRefusal;

    let policy: EffectiveOrganizationSsoPolicy;
    try {
      policy = await resolveEffectiveOrganizationSsoPolicy(input.organization_id);
    } catch {
      return NextResponse.json(
        { error: 'temporarily_unavailable' },
        {
          status: 503,
          headers: {
            'Cache-Control': 'no-store',
            'Retry-After': String(RATE_LIMIT_WINDOW_SECONDS),
          },
        }
      );
    }
    if (!admitsSsoPolicy(policy, verifiedProof.ssoProof)) {
      return refuse(403, 'sso_required');
    }

    const members = await findOrganizationMembers(
      searcherId,
      input.organization_id,
      'query' in input ? { query: input.query } : { memberId: input.member_id }
    );
    if (!members) return refuse(403, 'not_a_member');

    return NextResponse.json({ members }, { headers: { 'Cache-Control': 'no-store' } });
  }
);
