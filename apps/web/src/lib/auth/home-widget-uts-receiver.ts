import 'server-only';

import { kilocode_users, type User } from '@kilocode/db/schema';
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
  type SsoDomainAuthority,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  ssoAuthorityForUser,
  ssoClaimsJoinCondition,
  ssoClaimsLateral,
  userEmailDomain,
} from '@kilocode/web-shared/lib/uts-bff/user-sso-authority';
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

type WidgetUtsUser = Pick<User, 'blocked_at' | 'blocked_reason' | 'google_user_email'>;

/**
 * The personal widget's live account state and domain SSO authority in one primary SELECT,
 * matching the native token paths. A lateral read carries the claims for the account's domain;
 * when its SQL match cannot be proven equal to the JS-normalized domain `ssoAuthorityForUser`
 * answers undefined, so sign-in eligibility resolves the authority live and a refusal resolves it
 * only if the proof needs it.
 */
async function loadWidgetUtsUser(
  userId: string
): Promise<{ user: WidgetUtsUser; ssoAuthority: SsoDomainAuthority | undefined } | null> {
  const ssoClaims = ssoClaimsLateral(db);
  const [row] = await db
    .select({
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
      google_user_email: kilocode_users.google_user_email,
      ssoClaims: ssoClaims.claims,
      ssoDomain: userEmailDomain,
    })
    .from(kilocode_users)
    .leftJoinLateral(ssoClaims, ssoClaimsJoinCondition)
    .where(eq(kilocode_users.id, userId))
    .limit(1);
  if (row === undefined) return null;
  const user: WidgetUtsUser = {
    blocked_at: row.blocked_at,
    blocked_reason: row.blocked_reason,
    google_user_email: row.google_user_email,
  };
  return {
    user,
    ssoAuthority: ssoAuthorityForUser(user, row.ssoClaims, row.ssoDomain),
  };
}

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
    // Session-required receiver: it holds no request address, and a PAT is refused here anyway.
    { waitUntil, clientAddress: null }
  );
  if (!result.ok) {
    // A PAT presented here fails verification as a 400 (no client address on this path, so its
    // lookup never runs); it is a rejected credential, not a transient outage.
    throw new TRPCError({
      code:
        result.status === 401 || result.status === 400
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
  const proof = interactiveSsoProof({
    amr: parsed.data.amr,
    workosOrganizationId: parsed.data.sso_org,
    tokenOrganizationId: organizationId ?? undefined,
  });
  const domainProof = interactiveSsoProof({
    amr: parsed.data.amr,
    workosOrganizationId: parsed.data.sso_org,
  });
  async function enforceAccountDomainEligibility(
    user: { google_user_email: string },
    ssoAuthority?: SsoDomainAuthority
  ) {
    const eligibility = await checkDomainSignInEligibility(user.google_user_email, {
      knownExistingUser: { google_user_email: user.google_user_email },
      ...(ssoAuthority !== undefined ? { preloadedSsoAuthority: ssoAuthority } : {}),
    });
    if (eligibility.ok) return;
    if (eligibility.status === 503) {
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE' });
    }
    let authority = ssoAuthority;
    if (
      eligibility.status === 403 &&
      eligibility.errorCode === 'SSO_ERROR' &&
      authority === undefined
    ) {
      // The folded read could not prove the domain authority; resolve it only on
      // this refusal branch so a resolver failure cannot mask a blacklist refusal.
      const domain = getLowerDomainFromEmail(user.google_user_email);
      const normalizedDomain = domain !== null ? normalizeSsoDomain(domain) : null;
      if (normalizedDomain !== null && domain !== null && !isGmailDomain(normalizedDomain)) {
        authority = await resolveSsoAuthorityForDomain(domain);
      }
    }
    const ssoProven =
      eligibility.status === 403 &&
      eligibility.errorCode === 'SSO_ERROR' &&
      authority !== undefined &&
      authority.status === 'required' &&
      authority.workosOrganizationId !== null &&
      eligibility.ssoOrganizationId === authority.workosOrganizationId &&
      admitsSsoPolicy(authority, domainProof);
    if (!ssoProven) throw new TRPCError({ code: 'UNAUTHORIZED' });
  }

  if (organizationId !== null) {
    // The grant carries the organization the member picked at sign-in. Read it through the same
    // effective-membership rule UTS uses to offer that organization, so a role inherited from a
    // live parent accepts exactly where the picker offered it, and a lost role still denies.
    // The user and domain authority, membership, and SSO policy reads are independent, so
    // overlap them.
    const [loaded, memberships, sso] = await Promise.all([
      loadWidgetUtsUser(userId),
      loadEffectiveMembershipRows(userId, organizationId),
      resolveEffectiveOrganizationSsoPolicy(organizationId.toLowerCase()),
    ]);
    if (!loaded || isBlockedAccount(loaded.user)) {
      throw new TRPCError({ code: 'UNAUTHORIZED' });
    }
    if (memberships.length === 0) throw new TRPCError({ code: 'UNAUTHORIZED' });
    if (!admitsSsoPolicy(sso, proof)) throw new TRPCError({ code: 'UNAUTHORIZED' });
    await enforceAccountDomainEligibility(loaded.user, loaded.ssoAuthority);
  } else {
    // A personal widget still answers to the account domain's sign-in policy:
    // a domain that became SSO-required refuses a non-SSO personal token, and
    // an SSO token that carries `sso_org` must name that domain's WorkOS organization.
    // The user row and its domain authority share one primary read, so the common
    // path adds no serial resolver round trip in front of sign-in eligibility.
    const loaded = await loadWidgetUtsUser(userId);
    if (!loaded || isBlockedAccount(loaded.user)) {
      throw new TRPCError({ code: 'UNAUTHORIZED' });
    }
    await enforceAccountDomainEligibility(loaded.user, loaded.ssoAuthority);
  }

  return {
    userId,
    organizationId,
    grantId,
    grantRevision,
    grantExpiresAt,
  };
}
