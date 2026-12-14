import 'server-only';

import type { User } from '@kilocode/db/schema';

import { device_refresh_tokens, device_sessions, kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { kiloApiBearerFamily } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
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

async function assertCurrentPrincipal(
  claims: Pick<
    WidgetClaims,
    'widgetUserId' | 'apiTokenPepper' | 'deviceSessionId' | 'organizationId'
  >
): Promise<void> {
  const user = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, claims.widgetUserId),
  });
  if (
    !user ||
    user.blocked_at ||
    user.blocked_reason ||
    user.api_token_pepper !== claims.apiTokenPepper
  ) {
    unauthorized();
  }
  const session = await db.query.device_sessions.findFirst({
    where: and(
      eq(device_sessions.id, claims.deviceSessionId),
      eq(device_sessions.kilo_user_id, user.id),
      isNull(device_sessions.revoked_at)
    ),
  });
  if (!session) unauthorized();
  // Sessions have no expires_at. Their live, unconsumed refresh credential
  // defines the device-auth lifetime; widgets never consume or rotate it.
  const refresh = await db.query.device_refresh_tokens.findFirst({
    where: and(
      eq(device_refresh_tokens.device_session_id, session.id),
      isNull(device_refresh_tokens.consumed_at),
      gt(device_refresh_tokens.expires_at, new Date().toISOString())
    ),
  });
  if (!refresh) unauthorized();
  if (claims.organizationId !== null) {
    // The same effective-membership rule the minting context and UTS use: a role inherited from
    // a live parent organization reads here exactly as it read when the credential was minted.
    const memberships = await loadEffectiveMembershipRows(user.id, claims.organizationId);
    if (memberships.length === 0) unauthorized();
    // Widget receipt answers to the live organization SSO policy, not only
    // the SSO method the credential was minted under.
    const policy = await resolveEffectiveOrganizationSsoPolicy(claims.organizationId);
    if (policy.status !== 'not_required') unauthorized();
  } else {
    // A personal legacy credential carries no SSO provenance, so it answers
    // to the account domain's live sign-in eligibility exactly as a device
    // session renewal does: a domain that became SSO-required (or blocked)
    // after minting refuses it.
    const eligibility = await checkDomainSignInEligibility(user.google_user_email, {
      knownExistingUser: { google_user_email: user.google_user_email },
    });
    if (!eligibility.ok) unauthorized();
  }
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
