import 'server-only';

import type { User } from '@kilocode/db/schema';

import { device_refresh_tokens, device_sessions, kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import {
  resolveEffectiveOrganizationSsoPolicy,
  type SsoDomainAuthority,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { kiloApiBearerFamily } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import {
  ssoAuthorityForUser,
  ssoClaimsJoinCondition,
  ssoClaimsLateral,
  userEmailDomain,
} from '@kilocode/web-shared/lib/uts-bff/user-sso-authority';
import { liveDeviceSessionCondition } from '@kilocode/db/device-session-condition';
import { and, eq, gt, isNull } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { getResourceDelegationAuthority } from './resource-delegation';
import { authenticateUtsHomeWidget, type HomeWidgetPrincipal } from './home-widget-uts-receiver';
import { checkDomainSignInEligibility } from './email-signin-eligibility';

export const HOME_WIDGET_AUDIENCE = 'kilo-home-widget';
export const HOME_WIDGET_CREDENTIAL_SECONDS = 30 * 24 * 60 * 60;

const claimsSchema = z
  .object({
    widgetUserId: z.string().min(1),
    apiTokenPepper: z.string().nullable(),
    organizationId: z.uuid().nullable(),
    // Every minted credential carries a device session: the issuer refuses an
    // authority without one, so the verifier always rechecks that session.
    deviceSessionId: z.uuid(),
    env: z.string(),
    tokenPurpose: z.literal('home-widget'),
    aud: z.literal(HOME_WIDGET_AUDIENCE),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
  })
  .strict();
type WidgetClaims = z.infer<typeof claimsSchema>;

function unauthorized(): never {
  throw new TRPCError({
    code: 'UNAUTHORIZED',
    message: 'Widget credential is no longer authorized',
  });
}

type WidgetPrincipalRow = Pick<
  User,
  'id' | 'blocked_at' | 'blocked_reason' | 'api_token_pepper' | 'google_user_email'
> & {
  ssoAuthority: SsoDomainAuthority | undefined;
};

async function loadWidgetPrincipal(
  claims: Pick<WidgetClaims, 'widgetUserId' | 'deviceSessionId'>
): Promise<WidgetPrincipalRow | undefined> {
  // A user, live device session, and unconsumed refresh token are all required;
  // inner joins collapse the three reads into one round trip and yield no row
  // when any link is missing, revoked, consumed, or expired. The domain SSO
  // claims share that round trip; when SQL cannot prove the JS-normalized
  // domain authority, sign-in eligibility resolves it live.
  const ssoClaims = ssoClaimsLateral(db);
  const [row] = await db
    .select({
      id: kilocode_users.id,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
      api_token_pepper: kilocode_users.api_token_pepper,
      google_user_email: kilocode_users.google_user_email,
      ssoClaims: ssoClaims.claims,
      ssoDomain: userEmailDomain,
    })
    .from(kilocode_users)
    .innerJoin(
      device_sessions,
      liveDeviceSessionCondition({
        deviceSessionId: claims.deviceSessionId,
        userId: claims.widgetUserId,
      })
    )
    .innerJoin(
      device_refresh_tokens,
      and(
        eq(device_refresh_tokens.device_session_id, device_sessions.id),
        isNull(device_refresh_tokens.consumed_at),
        gt(device_refresh_tokens.expires_at, new Date().toISOString())
      )
    )
    .leftJoinLateral(ssoClaims, ssoClaimsJoinCondition)
    .where(eq(kilocode_users.id, claims.widgetUserId))
    .limit(1);
  if (row === undefined) return undefined;
  const principal = {
    id: row.id,
    blocked_at: row.blocked_at,
    blocked_reason: row.blocked_reason,
    api_token_pepper: row.api_token_pepper,
    google_user_email: row.google_user_email,
  };
  return {
    ...principal,
    ssoAuthority: ssoAuthorityForUser(principal, row.ssoClaims, row.ssoDomain),
  };
}

function assertActivePrincipal(
  principal: WidgetPrincipalRow | undefined,
  claims: Pick<WidgetClaims, 'apiTokenPepper'>
): asserts principal is WidgetPrincipalRow {
  if (
    !principal ||
    isBlockedAccount(principal) ||
    principal.api_token_pepper !== claims.apiTokenPepper
  ) {
    unauthorized();
  }
}

async function assertCurrentPrincipal(
  claims: Pick<
    WidgetClaims,
    'widgetUserId' | 'apiTokenPepper' | 'deviceSessionId' | 'organizationId'
  >
): Promise<void> {
  const [principal, organization] = await Promise.all([
    loadWidgetPrincipal(claims),
    claims.organizationId === null
      ? null
      : Promise.all([
          loadEffectiveMembershipRows(claims.widgetUserId, claims.organizationId),
          resolveEffectiveOrganizationSsoPolicy(claims.organizationId),
        ]),
  ]);
  assertActivePrincipal(principal, claims);
  if (organization !== null) {
    const [memberships, policy] = organization;
    if (memberships.length === 0 || policy.status !== 'not_required') unauthorized();
  }
  // Legacy credentials carry no SSO provenance, even for an organization.
  const eligibility = await checkDomainSignInEligibility(principal.google_user_email, {
    knownExistingUser: { google_user_email: principal.google_user_email },
    ...(principal.ssoAuthority !== undefined
      ? { preloadedSsoAuthority: principal.ssoAuthority }
      : {}),
  });
  if (!eligibility.ok) unauthorized();
}

export async function issueHomeWidgetCredential(
  user: User,
  organizationId: string | null,
  requestHeaders?: Headers
): Promise<{ token: string; expiresAt: number }> {
  const authority = await getResourceDelegationAuthority(user, {
    headers: requestHeaders,
    organizationId: organizationId ?? undefined,
  });
  if (authority.user.id !== user.id || authority.deviceSessionId === undefined) {
    unauthorized();
  }
  if (authority.organizationId && authority.organizationId !== organizationId) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Scoped credentials cannot mint widget credentials for another organization',
    });
  }
  const now = Math.floor(Date.now() / 1000);
  if (authority.expiresAt !== undefined && authority.expiresAt <= now) unauthorized();
  // The widget never outlives the shorter source authority: a copied
  // short-lived access credential cannot extend read authority to 30 days.
  const widgetExpiresAt =
    authority.expiresAt !== undefined
      ? Math.min(now + HOME_WIDGET_CREDENTIAL_SECONDS, authority.expiresAt)
      : now + HOME_WIDGET_CREDENTIAL_SECONDS;
  if (widgetExpiresAt <= now) unauthorized();
  const claims = {
    widgetUserId: authority.user.id,
    apiTokenPepper: authority.user.api_token_pepper,
    organizationId,
    deviceSessionId: authority.deviceSessionId,
    env: process.env.NODE_ENV,
    tokenPurpose: 'home-widget' as const,
    aud: HOME_WIDGET_AUDIENCE,
    iat: now,
    exp: widgetExpiresAt,
  };
  const validated = claimsSchema.parse(claims);
  await assertCurrentPrincipal(validated);
  return {
    token: jwt.sign(validated, await readNextAuthSecret(), {
      algorithm: 'HS256',
    }),
    expiresAt: validated.exp * 1000,
  };
}

/** Only dedicated native widget routes call this verifier; ordinary API auth rejects this audience. */
export async function authenticateHomeWidget(
  requestHeaders: Headers
): Promise<HomeWidgetPrincipal> {
  const authorization = requestHeaders.get('authorization');
  const bearer = authorization?.match(/^Bearer (\S+)$/i)?.[1];
  if (!authorization || !bearer) unauthorized();
  if (kiloApiBearerFamily(bearer) === 'uts') {
    const principal = await authenticateUtsHomeWidget(authorization, bearer);
    if (principal !== null) return principal;
    unauthorized();
  }
  let secret: string;
  try {
    secret = await readNextAuthSecret();
  } catch {
    // A secret-provider or configuration outage says nothing about the credential: answer it as
    // retryable so the client keeps its otherwise valid widget credential.
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Widget credential verification is temporarily unavailable',
    });
  }
  let claims: WidgetClaims;
  try {
    claims = claimsSchema.parse(
      jwt.verify(bearer, secret, {
        algorithms: ['HS256'],
        audience: HOME_WIDGET_AUDIENCE,
      })
    );
  } catch {
    unauthorized();
  }
  const now = Math.floor(Date.now() / 1000);
  if (
    claims.env !== process.env.NODE_ENV ||
    claims.iat > now ||
    claims.exp <= now ||
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > HOME_WIDGET_CREDENTIAL_SECONDS
  ) {
    unauthorized();
  }
  await assertCurrentPrincipal(claims);
  return {
    userId: claims.widgetUserId,
    organizationId: claims.organizationId,
    grantId: null,
    grantRevision: null,
    grantExpiresAt: null,
  };
}
