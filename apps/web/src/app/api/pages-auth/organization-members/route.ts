import { NextResponse } from 'next/server';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import { observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import {
  WEB_FIREWALL_RATE_LIMIT_WINDOWS_SECONDS,
  type WebFirewallRateLimitId,
} from '@kilocode/web-shared/lib/firewall-rate-limit-manifest';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  assertOrganizationSso,
  type InteractiveOrganizationSsoContext,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import {
  checkFirewallRateLimit,
  firewallRateLimitHeaders,
  firewallRateLimitRefusal,
} from '@/lib/auth/firewall-rate-limit';
import {
  findOrganizationMembers,
  OrganizationMemberSearchEmailSchema,
  OrganizationMemberSearchQuerySchema,
} from '@/lib/organizations/organization-member-search';
import { PAGES_AUTH_MEMBERS_SCOPE, pagesAuthCaller } from '@/lib/pages-auth/pages-auth-caller';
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
const SEARCHER_RATE_LIMIT_ID = 'pages-member-search-searcher' satisfies WebFirewallRateLimitId;
const DEPLOYMENT_RATE_LIMIT_ID = 'pages-member-search-deployment' satisfies WebFirewallRateLimitId;
const MAX_ORGANIZATION_MEMBERS_BODY_BYTES = 64 * 1024;

const UserIdSchema = z.string().min(1).max(500);

const common = {
  audience: z.string().min(1).max(200),
  searcher_id: UserIdSchema,
  organization_id: z.uuid(),
  proof: z.string().min(1).max(4096),
};

const RequestSchema = z.union([
  z.object({ ...common, query: OrganizationMemberSearchQuerySchema }).strict(),
  z.object({ ...common, email: OrganizationMemberSearchEmailSchema }).strict(),
  z.object({ ...common, member_id: UserIdSchema }).strict(),
]);

function refuse(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * Searches one organization's members, or confirms one member, for a person
 * signed in to a Pages deployment.
 *
 * A Pages deployment calls this from its server with a scoped STS token for that deployment's
 * workload (`pages` or `pages-dev`) as a bearer credential, and one of:
 *
 *     POST /api/pages-auth/organization-members
 *     { audience, searcher_id, organization_id, proof, query }
 *     { audience, searcher_id, organization_id, proof, email }
 *     { audience, searcher_id, organization_id, proof, member_id }
 *
 * `proof` is the `member_search_proof` from the searcher's exchange. `query`
 * is 2 to 100 characters after trimming and matches the start of any word of
 * a name. `email` is a complete email address matched case-insensitively
 * against direct members of `organization_id` (returning only `{ id, name,
 * image_url }`, never echoing addresses or confirming non-members). `member_id`
 * resolves one pick at grant time, so Pages never grants an id or name its
 * browser sent.
 *
 * The answer is `{ "members": [{ "id", "name", "image_url" }] }`, at most 10,
 * and empty when nobody matches. `image_url` is null when the account has
 * none. Ids are raw Kilo user ids.
 *
 * While `PAGES_MEMBER_SEARCH_ENABLED` is off, every call answers 404
 * `not_found`, and the exchange advertises no `member_search`.
 *
 * Otherwise, refusals in the order they are checked: 413 `invalid_request` for
 * a body larger than 64 KiB; 400 `invalid_request` for a body that is not
 * exactly one of the shapes above; 401 `invalid_client` for
 * a caller that is not a configured deployment; 401 `invalid_proof` for a proof
 * that is forged, expired, or minted for another person or deployment; 429,
 * with `Retry-After`, and 503 from the rate limits, per searcher first, then
 * per deployment; 403 `account_unavailable` when the searcher's account is
 * missing or blocked, or its email domain is blacklisted; 403 `not_a_member`
 * when the searcher holds no membership of its own in a live organization;
 * 403 `sso_required` when the organization's live SSO policy refuses the
 * searcher's sign-in; 503 `temporarily_unavailable` when that policy cannot be
 * read.
 */
export const POST = withRestTiming(
  '/api/pages-auth/organization-members',
  async (request: Request) => {
    if (!isPagesMemberSearchEnabled()) return refuse(404, 'not_found');

    let body: unknown;
    try {
      body = await readBoundedJson(request, MAX_ORGANIZATION_MEMBERS_BODY_BYTES);
    } catch (error) {
      if (!(error instanceof BoundedJsonTooLargeError)) throw error;
      return refuse(413, 'invalid_request');
    }
    const parsed = RequestSchema.safeParse(body);
    if (!parsed.success) return refuse(400, 'invalid_request');
    const input = parsed.data;
    const { audience, searcher_id: searcherId } = input;

    const caller = await pagesAuthCaller(request, audience, PAGES_AUTH_MEMBERS_SCOPE);
    if ('refusal' in caller) return caller.refusal;

    const verifiedProof = await verifyPagesMemberSearchProof(input.proof, {
      userId: searcherId,
      audience,
    });
    if (!verifiedProof) return refuse(401, 'invalid_proof');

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
      { retryAfterSeconds: WEB_FIREWALL_RATE_LIMIT_WINDOWS_SECONDS[SEARCHER_RATE_LIMIT_ID] }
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
      {
        retryAfterSeconds: WEB_FIREWALL_RATE_LIMIT_WINDOWS_SECONDS[DEPLOYMENT_RATE_LIMIT_ID],
      }
    );
    if (deploymentRefusal) return deploymentRefusal;

    const organizationId = input.organization_id.toLowerCase();
    const browserSso = verifiedProof.browserSso;
    const ssoContext: InteractiveOrganizationSsoContext =
      browserSso.amr === undefined
        ? { browserSso }
        : {
            userBearerFamily: 'uts',
            utsInteractiveSso: {
              amr: browserSso.amr,
              ...(browserSso.workosOrganizationId === undefined
                ? {}
                : { ssoOrganizationId: browserSso.workosOrganizationId }),
            },
          };

    const searcherUnavailable = (async () => {
      const searcher = await findUserById(searcherId);
      if (!searcher || isBlockedAccount(searcher)) return true;
      return isUserBlacklistedByDomain(searcher);
    })();
    const memberLookup = findOrganizationMembers(
      searcherId,
      organizationId,
      'query' in input
        ? { query: input.query }
        : 'email' in input
          ? { email: input.email }
          : { memberId: input.member_id }
    );
    const ssoLookup = assertOrganizationSso(ssoContext, organizationId);

    const [searcherResult, membersResult, ssoResult] = await Promise.allSettled([
      searcherUnavailable,
      memberLookup,
      ssoLookup,
    ]);

    if (searcherResult.status === 'rejected') throw searcherResult.reason;
    if (searcherResult.value) return refuse(403, 'account_unavailable');

    if (membersResult.status === 'rejected') throw membersResult.reason;
    if (membersResult.value === null) return refuse(403, 'not_a_member');

    if (ssoResult.status === 'rejected') {
      const error = ssoResult.reason;
      if (!(error instanceof TRPCError)) throw error;
      if (error.code === 'FORBIDDEN') return refuse(403, 'sso_required');
      if (error.code === 'SERVICE_UNAVAILABLE') {
        return refuse(503, 'temporarily_unavailable');
      }
      throw error;
    }

    return NextResponse.json(
      { members: membersResult.value },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }
);
