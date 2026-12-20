import 'server-only';

import { kilocode_users } from '@kilocode/db/schema';
import {
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import {
  admitsSsoPolicy,
  interactiveSsoProof,
} from '@kilocode/app-shared/organizations/sso-policy';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import {
  resolveEffectiveOrganizationSsoPolicy,
  resolveSsoAuthorityForDomain,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { isGmailDomain } from '@kilocode/web-shared/lib/auth/constants';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import { checkDomainSignInEligibility } from './email-signin-eligibility';
import {
  kiloApiBearerFamily,
  prewarmsFeedToken,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import { kiloApiUserVerifier } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import { TRPCError } from '@trpc/server';
import { waitUntil } from '@vercel/functions';
import { eq } from 'drizzle-orm';
import { z } from 'zod';

export type HomeWidgetPrincipal = {
  userId: string;
  organizationId: string | null;
  // The UTS grant (`sid`) that authorized the request; null for a legacy
  // widget credential, which binds no grant.
  grantId: string | null;
  // The verified grant's `grant_rev` and `grant_exp` claims; null for a legacy credential.
  grantRevision: number | null;
  grantExpiresAt: number | null;
};

// UTS sign-in grants derive v8 IDs from codes; only the widget exchange creates
// v4 grants that sign a direct kilo-mobile token for this scope.
const WidgetGrantIdSchema = z.uuidv4();

/** Only this read and push-registration receiver takes the scope. A UTS refusal never selects legacy. */
export async function authenticateUtsHomeWidget(
  authorization: string,
  bearer: string
): Promise<HomeWidgetPrincipal | null> {
  if (kiloApiBearerFamily(bearer) === 'legacy') return null;
  const state = kiloApiUserVerifier();
  if (state.status !== 'ready') throw new TRPCError({ code: 'SERVICE_UNAVAILABLE' });
  if (prewarmsFeedToken(bearer)) state.prewarmFeedToken(waitUntil);
  const result = await state.verifier.verify(
    authorization,
    { issuer: 'uts', scope: KILO_API_HOME_WIDGET_SCOPE, requiresSession: true },
    { waitUntil }
  );
  if (!result.ok) {
    throw new TRPCError({
      code:
        result.status === 401
          ? 'UNAUTHORIZED'
          : result.status === 403
            ? 'FORBIDDEN'
            : 'SERVICE_UNAVAILABLE',
    });
  }
  const parsed =
    result.credential === 'access_token'
      ? UtsAccessTokenClaimsSchema.safeParse(result.claims)
      : null;
  if (
    !parsed?.success ||
    result.caller.kind !== 'user' ||
    result.caller.clientId !== KILO_MOBILE_CLIENT_ID ||
    result.caller.actor !== null ||
    parsed.data.bot_user === true ||
    parsed.data.req !== undefined
  ) {
    throw new TRPCError({ code: 'UNAUTHORIZED' });
  }
  const grantId = parsed.data.sid;
  const grantRevision = parsed.data.grant_rev;
  const grantExpiresAt = parsed.data.grant_exp;
  if (
    grantId === undefined ||
    !WidgetGrantIdSchema.safeParse(grantId).success ||
    grantRevision === undefined ||
    grantExpiresAt === undefined
  ) {
    throw new TRPCError({ code: 'UNAUTHORIZED' });
  }

  const { subject: userId, org: organizationId } = result.caller;
  const userPromise = db.query.kilocode_users.findFirst({
    columns: { blocked_at: true, blocked_reason: true, google_user_email: true },
    where: eq(kilocode_users.id, userId),
  });
  const proof = interactiveSsoProof({
    amr: parsed.data.amr,
    workosOrganizationId: parsed.data.sso_org,
    tokenOrganizationId: organizationId ?? undefined,
  });
  if (organizationId !== null) {
    // The grant carries the organization the member picked at sign-in. Read it through the same
    // effective-membership rule UTS uses to offer that organization, so a role inherited from a
    // live parent accepts exactly where the picker offered it, and a lost role still denies.
    // The user, membership, and SSO policy reads are independent, so overlap them.
    const [user, memberships, sso] = await Promise.all([
      userPromise,
      loadEffectiveMembershipRows(userId, organizationId),
      resolveEffectiveOrganizationSsoPolicy(organizationId.toLowerCase()),
    ]);
    if (!user || isBlockedAccount(user)) {
      throw new TRPCError({ code: 'UNAUTHORIZED' });
    }
    if (memberships.length === 0) throw new TRPCError({ code: 'UNAUTHORIZED' });
    if (!admitsSsoPolicy(sso, proof)) throw new TRPCError({ code: 'UNAUTHORIZED' });
  } else {
    const user = await userPromise;
    if (!user || isBlockedAccount(user)) {
      throw new TRPCError({ code: 'UNAUTHORIZED' });
    }
    // A personal widget still answers to the account domain's sign-in policy:
    // a domain that became SSO-required refuses a non-SSO personal token, and
    // an SSO token that carries `sso_org` must name that domain's WorkOS organization.
    // Resolve the domain authority once for non-Gmail domains and reuse it for the refusal.
    const domain = getLowerDomainFromEmail(user.google_user_email);
    const normalizedDomain = domain !== null ? normalizeSsoDomain(domain) : null;
    const ssoAuthority =
      normalizedDomain !== null && !isGmailDomain(normalizedDomain)
        ? await resolveSsoAuthorityForDomain(normalizedDomain)
        : undefined;
    const eligibility = await checkDomainSignInEligibility(user.google_user_email, {
      knownExistingUser: { google_user_email: user.google_user_email },
      ...(ssoAuthority !== undefined ? { preloadedSsoAuthority: ssoAuthority } : {}),
    });
    if (!eligibility.ok) {
      if (eligibility.status === 503) {
        throw new TRPCError({ code: 'SERVICE_UNAVAILABLE' });
      }
      const ssoProven =
        eligibility.status === 403 &&
        eligibility.errorCode === 'SSO_ERROR' &&
        ssoAuthority !== undefined &&
        ssoAuthority.status === 'required' &&
        ssoAuthority.workosOrganizationId !== null &&
        eligibility.ssoOrganizationId === ssoAuthority.workosOrganizationId &&
        admitsSsoPolicy(ssoAuthority, proof);
      if (!ssoProven) throw new TRPCError({ code: 'UNAUTHORIZED' });
    }
  }

  return {
    userId,
    organizationId,
    grantId,
    grantRevision,
    grantExpiresAt,
  };
}
