import 'server-only';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import { cookies, headers } from 'next/headers';

import type { NextRequest } from 'next/server';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import type { CreateOrUpdateUserArgs, CreateOrUpdateUserTrackingContext } from '@/lib/user';
import { createOrUpdateUser, findExistingUserByAuthProvider } from '@/lib/user';
import { preferredProfileDisplayName } from '@/lib/user/profile-image-url';
import {
  verifyTurnstileJwtValue,
  type TurnstileJwtPayload,
  type TurnstileJwtVerification,
} from '@/lib/auth/verify-turnstile-jwt';
import { scheduleNewSignInCheck } from '@/lib/auth/new-sign-in-check';
import {
  discardUtsAuthHandoff,
  noteUtsAuthMethodReceipt,
  observeUtsAuthMethod,
  recordAcceptedUtsAccountImport,
  scheduleUtsAuthObservation,
  utsAuthMethodReceipt,
  utsAuthReceiptHandoffId,
} from '@/lib/auth/uts-account-import';
import { claimWebSignInDevice } from '@/lib/auth/web-sign-in-device';
import { claimAfterSignInAttributionProofUser } from '@/lib/auth/after-sign-in-attribution-proof';
import type { NextAuthOptions, Account, User as NextUser, Profile } from 'next-auth';
import NextAuth from 'next-auth';
import type { GoogleProfile } from 'next-auth/providers/google';
import type { OAuthConfig } from 'next-auth/providers/oauth';
import GoogleProvider from 'next-auth/providers/google';
import GithubProvider, { type GithubEmail } from 'next-auth/providers/github';
import type { DiscordProfile } from 'next-auth/providers/discord';
import GitlabProvider from 'next-auth/providers/gitlab';
import LinkedInProvider from 'next-auth/providers/linkedin';
import DiscordProvider from 'next-auth/providers/discord';
import WorkOSProvider from 'next-auth/providers/workos';
import AppleProvider from 'next-auth/providers/apple';
import CredentialsProvider from 'next-auth/providers/credentials';
import { allow_fake_login } from '@kilocode/web-shared/lib/constants';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { verifyAndConsumeMagicLinkToken } from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { consumeSignInTicket } from '@/lib/auth/passkey';
import { IMPACT_CLICK_ID_COOKIE } from '@/lib/impact/affiliate-utils';
import { logImpactReferralDebug } from '@/lib/impact/debug';
import { countryCodeFromHeaders, localeFromHeaders } from '@/lib/impact/referral';
import {
  parseImpactAffiliateTouchFromUrl,
  parseImpactReferralTouchFromUrl,
} from '@/lib/impact/referral-utils';
import { secondsInDay } from 'date-fns/constants';
import type { AdapterUser } from 'next-auth/adapters';
import assert from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  user_auth_provider,
} from '@kilocode/db/schema';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, inArray } from 'drizzle-orm';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import { captureException } from '@sentry/nextjs';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { AccountLinkingSession } from '@/lib/account-linking-session';
import {
  getAccountLinkingSession,
  isLinkingWebSession,
  peekAccountLinkingSession,
} from '@/lib/account-linking-session';
import {
  findUserIdByAuthProvider,
  findUserByEmail,
  findUserByEmailCaseInsensitive,
  getUserAuthProviders,
  linkAccountToExistingUser,
} from '@/lib/user';
import {
  createPendingLink,
  createPendingLinkForDifferentOAuth,
  pendingLinkCompleteUrl,
  pendingLinkPageUrl,
  setPendingLinkCookie,
} from '@/lib/auth/pending-link';
import { isSignInMethodLinkAllowed } from '@/lib/auth/sign-in-method-change';
import { googleEmailIsAuthoritative } from '@kilocode/uts-contracts';
import { hasVerifiedPrimaryAddress } from '@/lib/user/verified-address';
import {
  claimOpenAiLink,
  LEGACY_OAUTH_PKCE_COOKIE,
  legacyBrowserAttempt,
  legacyBrowserFactsSchema,
  legacyBrowserReturnPath,
  parkLegacyBrowserVerification,
} from '@/lib/auth/legacy-browser-attempt';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import type { OpenAiConnectSessionProof } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  authAuditCode,
  authAuditRequestFromCurrentRequest,
  recordAuthEvent,
} from '@/lib/auth/auth-audit';
import { runAfterResponse } from '@/lib/after-response';
import { whenOk } from '@kilocode/web-shared/lib/maybe-result';
import type { AuthErrorType, SignupStepUpMethod } from '@kilocode/web-shared/lib/auth/constants';
import { hosted_domain_specials, SSO_SIGNIN_PATH } from '@kilocode/web-shared/lib/auth/constants';
import { authFailureRedirectUrl, ssoSignInRedirectUrl } from '@/lib/auth/redirect-urls';
import { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';
import {
  OPENAI_DISCOVERY_URL,
  OPENAI_IDENTITY_SCOPE,
  OPENAI_ISSUER,
  OPENAI_REDIRECT_URI,
  OPENAI_RESOURCE,
  isOpenAiTokenSharingGrant,
} from '@kilocode/web-shared/lib/auth/openai/config';
import {
  createOpenAiChatGptConnectionSealingKey,
  markOpenAiChatGptNotEligible,
  OpenAiChatGptAuthorizationError,
  openAiChatGptPersonalOwner,
  openAiChatGptSharedServicesOwner,
  saveOpenAiChatGptConnection,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import type {
  OpenAiChatGptOwner,
  OpenAiChatGptSealingKey,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import {
  OPENAI_CHATGPT_NOT_ELIGIBLE_MESSAGE,
  probeOpenAiChatGptEligibility,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility';
import { claudeSignInProvider } from '@/lib/auth/claude/sign-in-provider';
import {
  CLAUDE_OIDC_ISSUER,
  CLAUDE_SIGN_IN_CLIENT_ID,
} from '@kilocode/web-shared/lib/auth/claude/config';
import {
  GITHUB_CLIENT_ID,
  GOOGLE_CLIENT_ID,
  ANACONDA_CLIENT_ID,
  OPENAI_CLIENT_ID,
  LINKEDIN_CLIENT_ID,
  WORKOS_CLIENT_ID,
  GITLAB_CLIENT_ID,
  DISCORD_OAUTH_CLIENT_ID,
  APPLE_CLIENT_ID,
  APPLE_TEAM_ID,
  APPLE_KEY_ID,
} from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import jwt from 'jsonwebtoken';
import { logExceptInTest, sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { processSSOUserLogin, verifyWorkOsSignInAuthority } from '@/lib/user/sso';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { z } from 'zod';
import {
  getUserFromSessionForCredentialIssuance,
  sessionAuthOptions,
} from '@kilocode/web-shared/lib/user/server';
import { isWebSessionRevoked } from '@kilocode/web-shared/lib/web-session-revocation';
import { isBlockedTLD } from '@kilocode/web-shared/lib/user/domain-gates';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import {
  effectiveMembershipRole,
  ensureMemberOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { logScopedOpenAiNextAuth } from '@kilocode/web-shared/lib/auth/next-auth-logger';

const turnstileFailureCode = {
  missing: 'TURNSTILE_REQUIRED',
  invalid: 'INVALID_VERIFICATION',
  ip_mismatch: 'IP_MISMATCH',
} as const satisfies Record<Exclude<TurnstileJwtVerification, { ok: true }>['reason'], string>;

const warnInSentry = sentryLogger('user.server', 'warning');

function generateAppleClientSecret(privateKey: string): string {
  if (!privateKey || !APPLE_KEY_ID || !APPLE_TEAM_ID || !APPLE_CLIENT_ID) {
    return '';
  }

  const now = Math.floor(Date.now() / 1000);
  const sixMonths = 180 * 24 * 60 * 60;

  return jwt.sign(
    {
      iss: APPLE_TEAM_ID,
      iat: now,
      exp: now + sixMonths,
      aud: 'https://appleid.apple.com',
      sub: APPLE_CLIENT_ID,
    },
    privateKey.replace(/\\n/g, '\n'),
    {
      algorithm: 'ES256',
      keyid: APPLE_KEY_ID,
    }
  );
}

/**
 * Anthropic's ID token carries `sub`, `email` and `name`; it does not carry
 * `email_verified`. The claim may therefore be absent, but a token that states
 * the address is unverified is still refused. An absent claim settles without
 * the auto-link step, and a `true` claim passes it on, so neither case needs a
 * different identity rule.
 */
const claudeEmailClaimSchema = z.object({
  email: z.email(),
  email_verified: z.literal(true).optional(),
});

const anacondaProfileSchema = z.object({
  sub: z.string().trim().min(1),
  email: z.string().email(),
  email_verified: z.literal(true),
  name: z.string().nullish(),
  given_name: z.string().nullish(),
  family_name: z.string().nullish(),
  picture: z.string().url().nullish(),
});

export function parseAnacondaProfile(profile: unknown) {
  const parsedProfile = anacondaProfileSchema.parse(profile);
  const fullName = [parsedProfile.given_name?.trim(), parsedProfile.family_name?.trim()]
    .filter(Boolean)
    .join(' ');

  return {
    id: parsedProfile.sub,
    email: parsedProfile.email,
    name:
      preferredProfileDisplayName(parsedProfile.name, fullName, parsedProfile.email) ||
      parsedProfile.email.split('@')[0],
    image: parsedProfile.picture ?? null,
  };
}

/**
 * The browser-session pepper the sign-in credential proved, carried on the
 * NextAuth user from credential consumption (or, for OAuth, from the sign-in
 * settlement) to the jwt callback. Account recovery rotates the pepper, so a
 * proof consumed before a recovery must not mint a session stamped with the
 * post-recovery pepper: the jwt callback compares this stamp against its
 * fresh read and refuses on mismatch. The stamp is never copied into the
 * token or session, and the session callback deletes it defensively.
 */
type PepperStampedUser = {
  webSessionPepperAtConsume?: string | null;
};

// A null capture means no account row was locked at consume time (first
// sign-up, or an alias spelling of an existing account): there is no epoch
// to compare, so nothing is stamped and the jwt callback applies no pepper
// comparison for that sign-in.
function stampPepperAtConsume(user: object, pepper: string | null): void {
  if (pepper === null) return;
  Object.assign(user as PepperStampedUser, { webSessionPepperAtConsume: pepper });
}

function pepperStampedAtConsume(user: unknown): string | undefined {
  if (!user || typeof user !== 'object') return undefined;
  const stamped = (user as PepperStampedUser).webSessionPepperAtConsume;
  return typeof stamped === 'string' ? stamped : undefined;
}

export function parseWorkOsProfile(profile: {
  id: string;
  email: string;
  first_name?: string | null;
  last_name?: string | null;
  organization_id?: string | null;
  connection_id?: string | null;
  raw_attributes?: Record<string, unknown> | null;
}) {
  const fullName = [
    typeof profile.first_name === 'string' ? profile.first_name.trim() : '',
    typeof profile.last_name === 'string' ? profile.last_name.trim() : '',
  ]
    .filter(Boolean)
    .join(' ');
  const rawAttributes = profile.raw_attributes ?? {};
  const rawName =
    typeof rawAttributes.name === 'string'
      ? rawAttributes.name
      : typeof rawAttributes.displayName === 'string'
        ? rawAttributes.displayName
        : '';
  const picture = typeof rawAttributes.picture === 'string' ? rawAttributes.picture : null;
  // The authenticated WorkOS organization and connection ride along: SSO
  // settlement binds local authority to the sign-in's connection, never to
  // the asserted mailbox alone. Only the top-level WorkOS-owned exchange
  // fields count: `raw_attributes` is IdP-controlled profile data, so an
  // IdP that asserts a mailbox could otherwise also assert the victim
  // organization's and connection's ids.
  const organizationId =
    typeof profile.organization_id === 'string' && profile.organization_id
      ? profile.organization_id
      : null;
  const connectionId =
    typeof profile.connection_id === 'string' && profile.connection_id
      ? profile.connection_id
      : null;

  return {
    id: profile.id,
    name: preferredProfileDisplayName(rawName, fullName, profile.email),
    email: profile.email,
    image: picture,
    organization_id: organizationId,
    connection_id: connectionId,
  };
}

const openAiProfileSchema = z.object({
  sub: z.string().trim().min(1),
  email: z.string().email(),
  name: z.string().nullish(),
  picture: z.string().nullish(),
});

/**
 * Maps the verified OpenAI ID-token claims to a NextAuth user. `sub` is the
 * stable external identity: it is the only claim used to bind the account, so
 * a missing or empty subject is rejected rather than coerced.
 */
export function parseOpenAiProfile(profile: unknown) {
  const parsedProfile = openAiProfileSchema.parse(profile);
  return {
    id: parsedProfile.sub,
    email: parsedProfile.email,
    name: parsedProfile.name?.trim() || parsedProfile.email.split('@')[0],
    image: parsedProfile.picture ?? null,
  };
}

function createGoogleAccountInfo(
  account: Account,
  user: NextUser | AdapterUser,
  profile: Profile | undefined
): CreateOrUpdateUserArgs | null {
  if (account.provider !== 'google') return null;
  assert(user.email, 'User email is required for Google auth');
  const googleProfile = profile as GoogleProfile | undefined;
  assert(googleProfile, 'Google profile is required for Google auth');
  assert(googleProfile.email_verified, 'Google email must be verified');

  return {
    google_user_email: user.email,
    google_user_name: user.name || '',
    google_user_image_url: user.image || '',
    hosted_domain: googleProfile.hd ?? hosted_domain_specials.non_workspace_google_account,
    provider: account.provider,
    provider_account_id: account.providerAccountId,
    display_name: null, // Google OAuth does not provide a public profile URL
  };
}

function createAnacondaAccountInfo(
  account: Account,
  user: NextUser | AdapterUser
): CreateOrUpdateUserArgs | null {
  if (account.provider !== 'anaconda') return null;
  assert(user.email, 'User email is required for Anaconda auth');

  return {
    google_user_email: user.email,
    google_user_name: user.name || user.email.split('@')[0],
    google_user_image_url: user.image || '',
    hosted_domain: hosted_domain_specials.anaconda,
    provider: account.provider,
    provider_account_id: account.providerAccountId,
    display_name: null,
  };
}

function createOpenAiAccountInfo(
  account: Account,
  user: NextUser | AdapterUser,
  profile: Profile | undefined
): CreateOrUpdateUserArgs | null {
  if (account.provider !== 'openai') return null;
  assert(user.email, 'User email is required for OpenAI auth');

  const sub = (profile as { sub?: unknown } | undefined)?.sub;
  if (typeof sub !== 'string' || sub.trim() === '') {
    throw new Error('OpenAI auth profile is missing the subject');
  }

  return {
    google_user_email: user.email,
    google_user_name: user.name || user.email.split('@')[0],
    google_user_image_url: user.image || '',
    hosted_domain: hosted_domain_specials.openai,
    provider: account.provider,
    // Issuer-qualified subject: a `sub` from any other issuer or client can
    // never collide with an OpenAI account.
    provider_account_id: `${OPENAI_ISSUER}#${sub}`,
    display_name: null,
  };
}

function createClaudeAccountInfo(
  account: Account,
  user: NextUser | AdapterUser
): CreateOrUpdateUserArgs | null {
  if (account.provider !== 'claude') return null;
  assert(user.email, 'User email is required for Claude auth');

  return {
    google_user_email: user.email,
    google_user_name: user.name || user.email.split('@')[0],
    google_user_image_url: user.image || '',
    hosted_domain: hosted_domain_specials.claude,
    provider: account.provider,
    // Issuer-qualified subject: a `sub` from any other issuer or client can
    // never collide with a Claude account. NextAuth sets `providerAccountId`
    // from `parseClaudeProfile`, which requires a non-empty `sub`.
    provider_account_id: `${CLAUDE_OIDC_ISSUER}#${account.providerAccountId}`,
    display_name: null,
  };
}

/**
 * Stores a delegated grant only. Flag-on authentication never calls this;
 * flag-off sign-in retains its combined behavior. An identity-only or refused
 * grant must not overwrite a working connection.
 */
async function saveOpenAiChatGptConnectionInCallback(
  userId: string,
  account: Account,
  profile: Profile | undefined,
  scopedOwner?: OpenAiChatGptOwner,
  options: {
    providerAccountId?: string;
    executor?: DrizzleTransaction;
    sealingKey?: OpenAiChatGptSealingKey;
    skipAssertAuthorized?: boolean;
  } = {}
): Promise<{ owner: OpenAiChatGptOwner; accessToken: string; credentialKeyId: string } | null> {
  const accessToken = account.access_token;
  const subject = (profile as { sub?: unknown } | undefined)?.sub;
  if (!accessToken || typeof subject !== 'string' || subject.trim() === '') return null;
  if (!isOpenAiTokenSharingGrant(account)) return null;

  const email = (profile as { email?: unknown } | undefined)?.email;
  const owner: OpenAiChatGptOwner = scopedOwner ?? openAiChatGptPersonalOwner(userId);
  const organizationId = owner.organizationId;
  const requiredRoles =
    owner.scope === 'shared_services' ? (['owner', 'admin'] as const) : undefined;
  const { credentialKeyId } = await saveOpenAiChatGptConnection(
    owner,
    {
      access_token: accessToken,
      ...(account.refresh_token ? { refresh_token: account.refresh_token } : {}),
      expires_at: account.expires_at ?? Math.floor(Date.now() / 1000) + 3600,
      ...(account.scope ? { scope: account.scope } : {}),
      ...(account.token_type ? { token_type: account.token_type } : {}),
      issuer: OPENAI_ISSUER,
      client_id: OPENAI_CLIENT_ID,
      subject,
      ...(typeof email === 'string' && email ? { email } : {}),
      connected_at: new Date().toISOString(),
      status: 'connected',
    },
    userId,
    organizationId || options.executor || options.sealingKey
      ? {
          ...(options.executor ? { executor: options.executor } : {}),
          ...(options.sealingKey ? { sealingKey: options.sealingKey } : {}),
          ...(organizationId && !options.skipAssertAuthorized
            ? {
                assertAuthorized: (tx: DrizzleTransaction) =>
                  assertOpenAiOrganizationConnectAuthorized(
                    tx,
                    userId,
                    organizationId,
                    requiredRoles,
                    options.providerAccountId ?? account.providerAccountId
                  ),
              }
            : {}),
        }
      : undefined
  );
  return { owner, accessToken, credentialKeyId };
}

async function probeAndMarkOpenAiChatGptEligibility(saved: {
  owner: OpenAiChatGptOwner;
  accessToken: string;
  credentialKeyId: string;
}): Promise<void> {
  if (!(await probeOpenAiChatGptEligibility(saved.accessToken))) {
    await markOpenAiChatGptNotEligible(saved.owner, {
      accessToken: saved.accessToken,
      credentialKeyId: saved.credentialKeyId,
      message: OPENAI_CHATGPT_NOT_ELIGIBLE_MESSAGE,
    });
  }
}

async function persistOpenAiChatGptConnection(
  userId: string,
  account: Account,
  profile: Profile | undefined,
  scopedOwner?: OpenAiChatGptOwner,
  providerAccountId?: string
): Promise<void> {
  try {
    const saved = await saveOpenAiChatGptConnectionInCallback(
      userId,
      account,
      profile,
      scopedOwner,
      {
        providerAccountId,
      }
    );
    if (!saved) return;
    await probeAndMarkOpenAiChatGptEligibility(saved);
  } catch (error) {
    if (error instanceof OpenAiChatGptAuthorizationError) throw error;
    if (scopedOwner !== undefined) {
      warnInSentry('Scoped ChatGPT connection could not be persisted');
      return;
    }
    captureException(error, {
      tags: { operation: 'openai_chatgpt_connection_persist' },
    });
  }
}

/**
 * Re-verifies the connector's live effective membership inside the credential
 * write transaction. Locking the organization and the connector's membership
 * rows `FOR SHARE` serializes against a concurrent demotion or removal: that
 * transaction's row update waits for the write to commit, or commits first
 * and this recheck reads the revoked role. Inherited parent-organization
 * roles count exactly as the link-start helper reads them; the Kilo
 * platform-admin flag never stands in for the role, because the connection
 * is an organization credential.
 *
 * Lock order matches account erasure — the user row first, then the
 * membership rows — so this transaction and an erasure cannot deadlock:
 * erasure takes the user row `FOR UPDATE` before it deletes memberships,
 * and this recheck takes the user row `FOR SHARE` before it locks them.
 * The target and parent organizations lock between the two, in sorted id
 * order, so concurrent connects against the same pair take them in one
 * order. A soft-deleted target never admits a write, and an admission that
 * comes only through inheritance requires a live parent.
 *
 * The recheck also refuses when another user already owns this provider
 * subject: the organization credential is written before the provider link
 * (see the signIn callback), so a foreign owner must stop the write here
 * rather than leave a credential for a link that will be refused.
 */
async function assertOpenAiOrganizationConnectAuthorized(
  tx: DrizzleTransaction,
  userId: string,
  organizationId: string,
  requiredRoles: readonly OrganizationRole[] | undefined,
  providerAccountId?: string,
  options: { userAlreadyLocked?: boolean } = {}
): Promise<boolean> {
  if (!options.userAlreadyLocked) {
    const [user] = await tx
      .select({
        id: kilocode_users.id,
        blocked_reason: kilocode_users.blocked_reason,
        blocked_at: kilocode_users.blocked_at,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userId))
      .for('share')
      .limit(1);
    if (!user || isBlockedAccount(user)) return false;
  }

  const [target] = await tx
    .select({ parentId: organizations.parent_organization_id })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!target) return false;
  const parentId = target.parentId;
  const organizationIds = [...new Set([organizationId, ...(parentId ? [parentId] : [])])].sort();
  const orgRows = await tx
    .select({
      id: organizations.id,
      deletedAt: organizations.deleted_at,
      parentId: organizations.parent_organization_id,
    })
    .from(organizations)
    .where(inArray(organizations.id, organizationIds))
    .orderBy(organizations.id)
    .for('share');
  const targetRow = orgRows.find(row => row.id === organizationId);
  // Confirm the child's parent did not change between the pre-lock read and
  // locking the hierarchy rows: a concurrent reparent could otherwise leave the
  // new parent unlocked.
  if (!targetRow || targetRow.deletedAt !== null || targetRow.parentId !== parentId) return false;

  const membershipRows = await tx
    .select({
      id: organization_memberships.id,
      organizationId: organization_memberships.organization_id,
      role: organization_memberships.role,
    })
    .from(organization_memberships)
    .where(eq(organization_memberships.kilo_user_id, userId))
    .for('share');

  if (providerAccountId) {
    const [foreignOwner] = await tx
      .select({ kiloUserId: user_auth_provider.kilo_user_id })
      .from(user_auth_provider)
      .where(
        and(
          eq(user_auth_provider.provider, 'openai'),
          eq(user_auth_provider.provider_account_id, providerAccountId)
        )
      )
      .limit(1);
    if (foreignOwner && foreignOwner.kiloUserId !== userId) return false;
  }

  const rows = await loadEffectiveMembershipRows(userId, organizationId, tx);
  if (effectiveMembershipRole(rows, requiredRoles) === null) return false;
  if (parentId) {
    const admittedDirectly = membershipRows.some(
      row =>
        row.organizationId === organizationId &&
        (requiredRoles === undefined || (requiredRoles as readonly string[]).includes(row.role))
    );
    const parentRow = orgRows.find(row => row.id === parentId);
    if (!admittedDirectly && (!parentRow || parentRow.deletedAt !== null)) return false;
  }
  return true;
}

/**
 * Where a refused shared-services authorization returns: the organization's
 * BYOK page, whose card renders the `openai_error` code. The generic
 * account-linking failure page cannot carry the organization, so the refusal
 * would land on a page with no card to show it.
 */
function openAiChatGptConnectFailureUrl(organizationId: string, error: AuthErrorType): string {
  const query = new URLSearchParams({ openai_error: error });
  return `/organizations/${organizationId}/byok?${query.toString()}`;
}

/**
 * How one run of the signIn callback ended. A deferred run handed the
 * identity to the pending-link completion route, which decides it there.
 */
type SignInDecision =
  | { outcome: 'success' }
  | { outcome: 'failure'; failureReason: string }
  | { outcome: 'deferred' };

/**
 * Records a refusal by one signIn callback run: one `auth.sign_in` row, or one
 * `auth.sign_in_method.link` row for a refused link. A success writes no row
 * here: a sign-in is recorded when its session is issued (the jwt callback,
 * {@link recordSessionIssued}), and a completed link by
 * `recordSignInMethodChange`.
 */
async function recordSignInDecision(
  decision: SignInDecision | null,
  subject: { linking: boolean; method: string | null; email: string | null; userId: string | null }
): Promise<void> {
  if (decision === null) {
    captureException(new Error('signIn callback ended without an audit decision'), {
      tags: { operation: 'auth_audit_sign_in' },
    });
    return;
  }
  if (decision.outcome !== 'failure') return;
  await recordAuthEvent(await authAuditRequestFromCurrentRequest(), {
    action: subject.linking ? 'auth.sign_in_method.link' : 'auth.sign_in',
    userId: subject.userId,
    method: subject.method,
    email: subject.email,
    outcome: 'failure',
    failureReason: authAuditCode(decision.failureReason) ?? decision.failureReason,
  });
}

/**
 * Records the end of a sign-in at the jwt callback, where NextAuth issues the
 * session: the sign-in's one success row, or, when the callback throws after
 * the signIn callback accepted, its one failure row. The error itself is
 * rethrown unchanged by the caller.
 */
async function recordSessionIssued(
  method: string,
  subject: { userId: string | null; email: string | null },
  failureReason?: string
): Promise<void> {
  const entry = { action: 'auth.sign_in' as const, method, ...subject };
  await recordAuthEvent(
    await authAuditRequestFromCurrentRequest(),
    failureReason === undefined
      ? { ...entry, outcome: 'success' }
      : { ...entry, outcome: 'failure', failureReason }
  );
}

/**
 * Records a magic link or passkey ticket that a Credentials `authorize`
 * refused. NextAuth runs no signIn callback after a refusal, so this is the
 * attempt's only row.
 */
async function recordCredentialsSignInFailure(
  method: 'email' | 'passkey',
  failureReason: string,
  userId?: string
): Promise<void> {
  await recordAuthEvent(await authAuditRequestFromCurrentRequest(), {
    action: 'auth.sign_in',
    outcome: 'failure',
    method,
    failureReason,
    userId: userId ?? null,
  });
}

/**
 * Runs a Credentials `authorize`. A throw, such as a failed lookup after the
 * ticket was spent, records `internal_error` for the account `authorize` had
 * resolved (`subject.userId`), if any, and is rethrown unchanged; NextAuth
 * runs no signIn callback after it either.
 */
async function authorizeWithAudit<T>(
  method: 'email' | 'passkey',
  authorize: (subject: { userId?: string }) => Promise<T>
): Promise<T> {
  const subject: { userId?: string } = {};
  try {
    return await authorize(subject);
  } catch (error) {
    await recordCredentialsSignInFailure(method, 'internal_error', subject.userId);
    throw error;
  }
}

function createAppleAccountInfo(
  account: Account,
  user: NextUser | AdapterUser
): CreateOrUpdateUserArgs | null {
  if (account.provider !== 'apple') return null;
  assert(user.email, 'User email is required for Apple auth');

  return {
    google_user_email: user.email,
    google_user_name: user.name || user.email.split('@')[0],
    google_user_image_url: '',
    hosted_domain: hosted_domain_specials.apple,
    provider: account.provider,
    provider_account_id: account.providerAccountId,
    display_name: null,
  };
}

function createGitHubAccountInfo(
  account: Account,
  user: NextUser | AdapterUser,
  profile: Profile | undefined
): CreateOrUpdateUserArgs | null {
  if (account.provider !== 'github') return null;
  assert(user.email, 'User email is required for GitHub auth');
  assert(user.name, 'User name is required for GitHub auth');

  const githubProfile = profile as { login?: string } | undefined;
  const login = githubProfile?.login;
  const validLogin =
    login && /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(login) ? login : null;

  return {
    google_user_email: user.email,
    google_user_name: user.name || '',
    hosted_domain: hosted_domain_specials.github,
    google_user_image_url: user.image || '',
    provider: account.provider,
    provider_account_id: account.providerAccountId,
    display_name: validLogin,
  };
}

function createGitlabAccountInfo(
  account: Account,
  user: NextUser | AdapterUser
): CreateOrUpdateUserArgs | null {
  if (account.provider !== PLATFORM.GITLAB) return null;
  assert(user.email, 'User email is required for GitLab auth');
  assert(user.name, 'User name is required for GitLab auth');

  return {
    google_user_email: user.email,
    google_user_name: user.name || '',
    hosted_domain: hosted_domain_specials.gitlab,
    google_user_image_url: user.image || '',
    provider: account.provider,
    provider_account_id: account.providerAccountId,
    display_name: null, // TODO: populate with profile.username when GitLab auto-link is implemented
  };
}

function createLinkedInAccountInfo(
  account: Account,
  user: NextUser | AdapterUser
): CreateOrUpdateUserArgs | null {
  if (account.provider !== 'linkedin') return null;
  assert(user.email, 'User email is required for LinkedIn auth');
  assert(user.name, 'User name is required for LinkedIn auth');

  return {
    google_user_email: user.email,
    google_user_name: user.name || '',
    hosted_domain: hosted_domain_specials.linkedin,
    google_user_image_url: user.image || '',
    provider: account.provider,
    provider_account_id: account.providerAccountId,
    display_name: null, // LinkedIn OAuth response does not include the vanity URL slug needed to construct a profile link
  };
}

function createDiscordAccountInfo(
  account: Account,
  user: NextUser | AdapterUser
): CreateOrUpdateUserArgs | null {
  if (account.provider !== 'discord') return null;
  if (!user.email) return null;

  return {
    google_user_email: user.email,
    google_user_name: user.name || '',
    hosted_domain: hosted_domain_specials.discord,
    google_user_image_url: user.image || '',
    provider: account.provider as AuthProviderId,
    provider_account_id: account.providerAccountId,
    display_name: user.name || null,
  };
}

function createFakeAccountInfo(
  account: Account,
  user: NextUser | AdapterUser
): CreateOrUpdateUserArgs | null {
  if (account.provider !== 'fake-login') return null;
  assert(user.email, 'User email is required for fake login');
  assert(user.image, 'User image is required for fake login');
  assert(user.name, 'Fake login should make a fake name');

  return {
    google_user_email: user.email,
    google_user_name: user.name,
    google_user_image_url: user.image,
    hosted_domain: hosted_domain_specials.fake_devonly,
    provider: account.provider,
    provider_account_id: account.providerAccountId,
    display_name: null,
  };
}

function createSSOAccountInfo(
  account: Account,
  user: NextUser | AdapterUser,
  profile: Profile | undefined
): CreateOrUpdateUserArgs | null {
  if (account.provider !== 'workos') return null;
  assert(user.email, 'User email is required for SSO auth');

  const rawProfile = profile as { organization_id?: unknown; connection_id?: unknown } | undefined;
  const profileWithIds = user as unknown as {
    organization_id?: unknown;
    connection_id?: unknown;
  };
  const organizationId =
    typeof rawProfile?.organization_id === 'string' && rawProfile.organization_id
      ? rawProfile.organization_id
      : typeof profileWithIds.organization_id === 'string' && profileWithIds.organization_id
        ? profileWithIds.organization_id
        : null;
  const connectionId =
    typeof rawProfile?.connection_id === 'string' && rawProfile.connection_id
      ? rawProfile.connection_id
      : typeof profileWithIds.connection_id === 'string' && profileWithIds.connection_id
        ? profileWithIds.connection_id
        : null;

  return {
    google_user_email: user.email,
    google_user_name: user.name || '',
    hosted_domain: getLowerDomainFromEmail(user.email) || '@@sso_unknown@@',
    google_user_image_url: user.image || '',
    provider: account.provider,
    provider_account_id: account.providerAccountId,
    display_name: null, // WorkOS SSO does not provide an upstream IdP profile URL
    organization_id: organizationId,
    connection_id: connectionId,
  };
}

/**
 * Parses a name from LinkedIn profile fields, ensuring it always returns a string.
 * This function guards against operator precedence bugs that could cause boolean values
 * to be returned instead of strings.
 *
 * @param profile - LinkedIn profile with name fields
 * @returns A string name, never a boolean
 */
export function parseLinkedInProfileName(profile: {
  name?: string;
  given_name?: string;
  family_name?: string;
}): string {
  return (
    profile.name ||
    (profile.given_name && profile.family_name
      ? `${profile.given_name} ${profile.family_name}`.trim()
      : profile.given_name || profile.family_name || 'LinkedIn User')
  );
}

const emailVerifiedClaimSchema = z.object({
  email_verified: z.union([z.boolean(), z.string()]).optional(),
});

const googleOwnershipClaimSchema = z.object({
  email: z.string().optional(),
  hd: z.string().optional(),
});

const discordVerifiedSchema: z.ZodType<Partial<Pick<DiscordProfile, 'verified'>>> = z.object({
  verified: z.boolean().optional(),
});

const githubEmailsSchema: z.ZodType<Array<Pick<GithubEmail, 'email' | 'verified'>>> = z.array(
  z.object({
    email: z.string(),
    verified: z.boolean(),
  })
);

/** Whether the GitHub `/user/emails` payload marks `email` as verified. */
export function githubEmailsProveOwnership(payload: unknown, email: string): boolean {
  const parsed = githubEmailsSchema.safeParse(payload);
  if (!parsed.success) return false;
  const target = email.trim().toLowerCase();
  return parsed.data.some(entry => entry.verified && entry.email.trim().toLowerCase() === target);
}

const githubCallbackEmails = new WeakMap<Account, Promise<unknown>>();

async function fetchGitHubEmails(accessToken: string): Promise<unknown> {
  try {
    const response = await fetch('https://api.github.com/user/emails', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/vnd.github+json',
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return undefined;
    return await response.json();
  } catch {
    return undefined;
  }
}

function githubEmailsForCallback(account: Account): Promise<unknown> {
  if (!account.access_token) return Promise.resolve(undefined);
  let emails = githubCallbackEmails.get(account);
  if (!emails) {
    emails = fetchGitHubEmails(account.access_token);
    githubCallbackEmails.set(account, emails);
  }
  return emails;
}

async function githubCallbackProvesEmail(account: Account, email: string): Promise<boolean> {
  return githubEmailsProveOwnership(await githubEmailsForCallback(account), email);
}

function readImportObservation(
  method: CreateOrUpdateUserArgs,
  account: Account,
  profile: Profile | undefined
) {
  const receipt = utsAuthMethodReceipt(account);
  if (!receipt) return undefined;
  return async () => {
    const received = await receipt;
    return received === undefined
      ? undefined
      : observeUtsAuthMethod(
          method,
          account,
          profile,
          () => githubEmailsForCallback(account),
          received
        );
  };
}

/**
 * Whether an OAuth/OIDC profile proves ownership of its email. The generic
 * rule is the provider-asserted `email_verified` claim (Apple delivers the
 * string "true"). Discord carries the same fact in its typed `verified`
 * field. GitHub has no such claim in its profile; its proof comes from
 * `/user/emails` via `githubCallbackProvesEmail`. GitLab emits the standard
 * `email_verified` claim from its OIDC provider, so the generic rule already
 * covers it. Google is authoritative only for a Gmail address or a Workspace
 * account (`hd`): another address it verified once may have changed hands.
 */
export function profileProvesEmailOwnership(profile: unknown, provider?: string): boolean {
  if (provider === 'discord') {
    const parsed = discordVerifiedSchema.safeParse(profile);
    return parsed.success && parsed.data.verified === true;
  }
  const parsed = emailVerifiedClaimSchema.safeParse(profile);
  if (!parsed.success) return false;
  if (parsed.data.email_verified !== true && parsed.data.email_verified !== 'true') return false;
  if (provider !== 'google') return true;
  const google = googleOwnershipClaimSchema.safeParse(profile);
  return (
    google.success &&
    google.data.email !== undefined &&
    googleEmailIsAuthoritative(google.data.email.toLowerCase(), !!google.data.hd)
  );
}

function createEmailAccountInfo(
  account: Account,
  user: NextUser | AdapterUser
): CreateOrUpdateUserArgs | null {
  if (account.provider !== 'email') return null;
  assert(user.email, 'User email is required for email auth');

  // Extract the actual domain from the email address
  // This ensures admin detection works correctly for @kilocode.ai emails
  const emailDomain = user.email.split('@')[1];
  const hosted_domain = emailDomain || hosted_domain_specials.email;

  return {
    google_user_email: user.email,
    google_user_name: user.name || user.email.split('@')[0],
    google_user_image_url: user.image || '',
    hosted_domain,
    provider: account.provider,
    provider_account_id: user.email,
    display_name: null,
  };
}

/**
 * A passkey sign-in is resolved by its ticket, so the credentials `authorize`
 * returns the Kilo user id as the account id and this is the identity the
 * provider carries. A passkey never owns a `user_auth_provider` row: the
 * credential lives in `passkey_credentials`, keyed by user id.
 */
function createPasskeyAccountInfo(
  account: Account,
  user: NextUser | AdapterUser
): CreateOrUpdateUserArgs | null {
  if (account.provider !== 'passkey') return null;
  assert(user.email, 'User email is required for passkey auth');

  return {
    google_user_email: user.email,
    google_user_name: user.name || user.email.split('@')[0],
    google_user_image_url: user.image || '',
    // Never used for a passkey: the sign-in callback returns before user
    // settlement and the jwt callback resolves the account by user id without
    // rewriting its hosted domain.
    hosted_domain: getLowerDomainFromEmail(user.email) ?? null,
    provider: 'passkey',
    provider_account_id: account.providerAccountId,
    display_name: null,
  };
}

function createAccountInfo(
  account: Account,
  user: NextUser | AdapterUser,
  profile: Profile | undefined
): CreateOrUpdateUserArgs {
  const accountInfo =
    createGoogleAccountInfo(account, user, profile) ??
    createAnacondaAccountInfo(account, user) ??
    createOpenAiAccountInfo(account, user, profile) ??
    createClaudeAccountInfo(account, user) ??
    createAppleAccountInfo(account, user) ??
    createGitHubAccountInfo(account, user, profile) ??
    createGitlabAccountInfo(account, user) ??
    createLinkedInAccountInfo(account, user) ??
    createDiscordAccountInfo(account, user) ??
    createEmailAccountInfo(account, user) ??
    createPasskeyAccountInfo(account, user) ??
    createFakeAccountInfo(account, user) ??
    createSSOAccountInfo(account, user, profile);

  if (!accountInfo) {
    throw new Error(`Unsupported provider: ${account.provider}`);
  }

  return accountInfo;
}

export type SignInRedirectContext = {
  callbackPath?: string;
  signup?: boolean;
};

/**
 * Extracts the sign-in redirect context from the NextAuth callback-url cookie
 * value. Exported so the parsing logic can be tested without mocking the
 * next/headers cookie store.
 *
 * The NextAuth callback-url cookie holds the post-auth destination, e.g.
 * `/users/after-sign-in?callbackPath=/device-auth?code=<CODE>`. We lift
 * `callbackPath` and `signup` out so that bouncing back to `/users/sign_in`
 * on an auth error preserves the mobile device-auth context and the signup
 * UI mode the user originally requested.
 */
export function parseSignInRedirectContext(
  callbackUrlCookieValue: string | undefined
): SignInRedirectContext {
  if (!callbackUrlCookieValue) return {};

  let callbackUrl: URL;
  try {
    callbackUrl = new URL(callbackUrlCookieValue, 'http://localhost');
  } catch {
    return {};
  }

  const nestedCallbackPath = callbackUrl.searchParams.get('callbackPath')?.trim();
  const nestedSignup = callbackUrl.searchParams.get('signup') === 'true';

  return {
    callbackPath:
      nestedCallbackPath && isValidCallbackPath(nestedCallbackPath)
        ? nestedCallbackPath
        : undefined,
    signup: nestedSignup || undefined,
  };
}

export function getInvitationTokenFromCallbackPath(callbackPath?: string): string | undefined {
  const match = callbackPath?.match(/^\/users\/accept-invite\/([^/?#]+)(?:[?#].*)?$/);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

export function preserveSignInRedirectContext(url: string, context: SignInRedirectContext): string {
  const destination = new URL(url, 'http://localhost');
  if (context.callbackPath && isValidCallbackPath(context.callbackPath)) {
    destination.searchParams.set('callbackPath', context.callbackPath);
  }
  if (context.signup) {
    destination.searchParams.set('signup', 'true');
  }
  return `${destination.pathname}${destination.search}`;
}

async function readCallbackUrlCookie(): Promise<string | undefined> {
  const scopedReturnPath = legacyBrowserAttempt()?.returnPath;
  if (scopedReturnPath !== undefined) return scopedReturnPath;
  const cookieStore = await cookies();
  return (
    cookieStore.get('__Secure-next-auth.callback-url')?.value ??
    cookieStore.get('next-auth.callback-url')?.value
  );
}

async function getSignInRedirectContext(): Promise<SignInRedirectContext> {
  return parseSignInRedirectContext(await readCallbackUrlCookie());
}

/**
 * Where a completed account link returns: the page that started it, which
 * NextAuth keeps in its callback-url cookie, when that is an allowed callback
 * path. Only the path and query are kept, so the cookie can not redirect off
 * the site. Without one, the connected-accounts page reports the link.
 */
export function accountLinkCompletionPath(
  callbackUrlCookieValue: string | undefined,
  provider: string
): string {
  if (callbackUrlCookieValue) {
    try {
      const callbackUrl = new URL(callbackUrlCookieValue, 'http://localhost');
      const path = `${callbackUrl.pathname}${callbackUrl.search}`;
      if (isValidCallbackPath(path)) return path;
    } catch {
      // A malformed cookie falls back to the connected-accounts page.
    }
  }
  return `/connected-accounts?linked=${encodeURIComponent(provider)}`;
}

export async function getImpactTrackingContextFromAuthFlow(requestHeaders?: Headers): Promise<{
  affiliateTrackingId: string | null;
  trackingContext: CreateOrUpdateUserTrackingContext;
}> {
  const cookieStore = await cookies();

  const callbackUrlCookie =
    cookieStore.get('__Secure-next-auth.callback-url')?.value ??
    cookieStore.get('next-auth.callback-url')?.value;
  const cookieTrackingId = cookieStore.get(IMPACT_CLICK_ID_COOKIE)?.value?.trim() || null;

  if (callbackUrlCookie) {
    try {
      const callbackUrl = new URL(callbackUrlCookie, 'http://localhost');
      const referralTouch = parseImpactReferralTouchFromUrl(callbackUrl);
      const urlImRefParam = callbackUrl.searchParams.get('im_ref')?.trim() || null;
      const ignoreUrlImRefForReferralTouch = Boolean(
        referralTouch?.opaqueTrackingValue && urlImRefParam
      );
      const affiliateCookieFallbackUrl = new URL('http://localhost/users/after-sign-in');
      const callbackPath = callbackUrl.searchParams.get('callbackPath')?.trim();
      if (callbackPath) {
        affiliateCookieFallbackUrl.searchParams.set('callbackPath', callbackPath);
      }
      const affiliateTouch = ignoreUrlImRefForReferralTouch
        ? cookieTrackingId && cookieTrackingId !== urlImRefParam
          ? parseImpactAffiliateTouchFromUrl(affiliateCookieFallbackUrl, cookieTrackingId)
          : null
        : (parseImpactAffiliateTouchFromUrl(callbackUrl) ??
          (cookieTrackingId
            ? parseImpactAffiliateTouchFromUrl(affiliateCookieFallbackUrl, cookieTrackingId)
            : null));

      logImpactReferralDebug('Auth flow parsed Impact tracking context from callback URL cookie', {
        affiliateTouchPresent: Boolean(affiliateTouch),
        referralTouchPresent: Boolean(referralTouch),
        referralCookieValuePresent: Boolean(referralTouch?.opaqueTrackingValue),
        affiliateTrackingIdPresent: Boolean(affiliateTouch?.trackingId?.trim()),
        urlImRefParamPresent: Boolean(urlImRefParam),
        ignoredUrlImRefForReferralTouch: ignoreUrlImRefForReferralTouch,
        affiliateCookieFallbackPresent: Boolean(cookieTrackingId?.trim()),
        callbackPath: callbackUrl.pathname,
      });

      return {
        affiliateTrackingId: affiliateTouch?.trackingId ?? null,
        trackingContext: {
          affiliateTouch,
          referralTouch,
          locale: localeFromHeaders(requestHeaders),
          countryCode: countryCodeFromHeaders(requestHeaders),
        },
      };
    } catch {
      // fall through to cookie fallback
    }
  }

  const fallbackUrl = new URL('http://localhost/users/after-sign-in');
  const affiliateTouch = cookieTrackingId
    ? parseImpactAffiliateTouchFromUrl(fallbackUrl, cookieTrackingId)
    : null;

  logImpactReferralDebug('Auth flow parsed Impact tracking context from cookie fallback', {
    affiliateTouchPresent: Boolean(affiliateTouch),
    referralTouchPresent: false,
    affiliateTrackingIdPresent: Boolean(cookieTrackingId?.trim()),
    cookieTrackingIdLength: cookieTrackingId?.length ?? 0,
  });

  return {
    affiliateTrackingId: cookieTrackingId,
    trackingContext: {
      affiliateTouch,
      referralTouch: null,
      locale: localeFromHeaders(requestHeaders),
      countryCode: countryCodeFromHeaders(requestHeaders),
    },
  };
}

type ExtendedProfile = Profile & {
  isNewUser?: boolean; // Add isNewUser to the user type
};

const posthogClient = PostHogClient();

/**
 * OpenAI ("Sign in with ChatGPT") provider.
 *
 * The OAuth client's registered callback path is `/auth/openai/callback`
 * (`OPENAI_REDIRECT_PATH`). NextAuth rewrites a provider's `callbackUrl` to its
 * own `/api/auth/callback/<id>` at request time, so the registered path is
 * declared on the openid-client metadata (`client.redirect_uris`) for the
 * authorization request and repeated explicitly when the code is exchanged.
 * `callbackUrl` is kept because it names the registered path the route serves.
 */
const openAiProvider: Omit<OAuthConfig<Profile>, 'clientSecret'> & { callbackUrl: string } = {
  id: 'openai',
  name: 'ChatGPT',
  type: 'oauth',
  wellKnown: OPENAI_DISCOVERY_URL,
  issuer: OPENAI_ISSUER,
  idToken: true,
  checks: ['pkce', 'state', 'nonce'],
  client: {
    token_endpoint_auth_method: 'client_secret_basic',
    redirect_uris: [OPENAI_REDIRECT_URI],
  },
  clientId: OPENAI_CLIENT_ID,
  callbackUrl: OPENAI_REDIRECT_URI,
  authorization: { params: { scope: OPENAI_IDENTITY_SCOPE, resource: OPENAI_RESOURCE } },
  token: {
    params: { resource: OPENAI_RESOURCE },
    // openid-client builds the code exchange from a fixed field set and drops
    // the resource, so an authorization that requested a resource is redeemed
    // without one and OpenAI rejects it with `invalid_grant`. `exchangeBody`
    // merges the resource back into the same token request.
    request: async ({ params, checks, client }) => ({
      tokens: await client.callback(OPENAI_REDIRECT_URI, params, checks, {
        exchangeBody: { resource: OPENAI_RESOURCE },
      }),
    }),
  },
  profile: parseOpenAiProfile,
};

const serverSessionCallback = sessionAuthOptions.callbacks?.session;

/**
 * Records an OAuth callback that NextAuth refused before the signIn callback
 * ran: the provider answered with an error (`error=access_denied`), logged as
 * `OAUTH_CALLBACK_HANDLER_ERROR` with the provider's error fields, or a state,
 * PKCE, nonce or token check failed, logged as `OAUTH_CALLBACK_ERROR` with the
 * provider id. No account is known yet, so the `auth_action` line is the only
 * record (design Q56). It carries the code alone: never the error message,
 * the description, or the callback query.
 */
function recordOAuthCallbackRefusal(code: string, metadata: unknown): void {
  if (typeof metadata !== 'object' || metadata === null || !('providerId' in metadata)) return;
  const failureReason =
    code === 'OAUTH_CALLBACK_HANDLER_ERROR' && 'error_description' in metadata
      ? 'provider_error'
      : code === 'OAUTH_CALLBACK_ERROR'
        ? 'oauth_callback_error'
        : null;
  if (failureReason === null) return;
  const method = typeof metadata.providerId === 'string' ? metadata.providerId : null;
  // NextAuth's logger is synchronous, so the line is scheduled to finish after
  // the response instead of being left to an unawaited promise the runtime may
  // drop. The attribution is read now, inside the request.
  const request = authAuditRequestFromCurrentRequest();
  void runAfterResponse(async () => {
    await recordAuthEvent(await request, {
      action: 'auth.sign_in',
      outcome: 'failure',
      method,
      failureReason,
    });
  });
}

let appleAssertion: { privateKey: string; clientSecret: string } | undefined;

async function readAppleClientSecret(): Promise<string> {
  const apple = await readServerSecret('APPLE_PRIVATE_KEY');
  if (appleAssertion?.privateKey !== apple) {
    appleAssertion = { privateKey: apple, clientSecret: generateAppleClientSecret(apple) };
  }
  return appleAssertion.clientSecret;
}

type AuthProviderDefinition = {
  create: (clientSecret?: string) => NextAuthOptions['providers'][number];
  readClientSecret?: () => Promise<string>;
};

const authProviders = new Map<string, AuthProviderDefinition>(
  Object.entries({
    google: {
      create: clientSecret =>
        GoogleProvider({ clientId: GOOGLE_CLIENT_ID, clientSecret: clientSecret ?? '' }),
      readClientSecret: () => readServerSecret('GOOGLE_CLIENT_SECRET'),
    },
    openai: {
      create: clientSecret => ({ ...openAiProvider, clientSecret }),
      readClientSecret: () => readServerSecret('OPENAI_CLIENT_SECRET'),
    },
    // Registered only where the Claude sign-in app is configured.
    ...(CLAUDE_SIGN_IN_CLIENT_ID ? { claude: { create: () => claudeSignInProvider } } : {}),
    anaconda: {
      create: clientSecret => ({
        id: 'anaconda',
        name: 'Anaconda',
        type: 'oauth',
        issuer: 'https://auth.anaconda.com/api/auth',
        wellKnown: 'https://anaconda.com/.well-known/openid-configuration',
        authorization: {
          params: { scope: 'openid profile email' },
        },
        idToken: true,
        checks: ['pkce', 'state', 'nonce'],
        client: {
          token_endpoint_auth_method: 'client_secret_post',
        },
        clientId: ANACONDA_CLIENT_ID,
        clientSecret,
        profile: parseAnacondaProfile,
      }),
      readClientSecret: () => readServerSecret('ANACONDA_CLIENT_SECRET'),
    },
    apple: {
      create: clientSecret =>
        AppleProvider({ clientId: APPLE_CLIENT_ID ?? '', clientSecret: clientSecret ?? '' }),
      readClientSecret: readAppleClientSecret,
    },
    github: {
      create: clientSecret =>
        GithubProvider({ clientId: GITHUB_CLIENT_ID, clientSecret: clientSecret ?? '' }),
      readClientSecret: () => readServerSecret('GITHUB_CLIENT_SECRET'),
    },
    gitlab: {
      create: clientSecret =>
        GitlabProvider({ clientId: GITLAB_CLIENT_ID, clientSecret: clientSecret ?? '' }),
      readClientSecret: () => readServerSecret('GITLAB_CLIENT_SECRET'),
    },
    discord: {
      create: clientSecret =>
        DiscordProvider({
          clientId: DISCORD_OAUTH_CLIENT_ID ?? '',
          clientSecret: clientSecret ?? '',
          issuer: 'https://discord.com',
        }),
      readClientSecret: () => readServerSecret('DISCORD_OAUTH_CLIENT_SECRET'),
    },
    linkedin: {
      create: clientSecret =>
        LinkedInProvider({
          clientSecret: clientSecret ?? '',
          clientId: LINKEDIN_CLIENT_ID,
          issuer: 'https://www.linkedin.com/oauth',
          wellKnown: 'https://www.linkedin.com/oauth/.well-known/openid-configuration',
          client: {
            token_endpoint_auth_method: 'client_secret_post',
          },
          authorization: {
            params: {
              scope: 'openid profile email',
            },
          },
          userinfo: {
            // Use OpenID Connect userinfo endpoint instead of legacy REST API
            url: 'https://api.linkedin.com/v2/userinfo',
          },
          profile(profile) {
            // LinkedIn OpenID Connect returns profile in this format
            const email = profile.email || profile.email_address;
            const name = parseLinkedInProfileName(profile);
            const picture = profile.picture || profile.profile_picture;

            return {
              id: profile.sub,
              email: email,
              name: name,
              image: picture,
            };
          },
        }),
      readClientSecret: () => readServerSecret('LINKEDIN_CLIENT_SECRET'),
    },
    workos: {
      create: clientSecret =>
        WorkOSProvider({
          clientSecret: clientSecret ?? '',
          clientId: WORKOS_CLIENT_ID,
          client: {
            token_endpoint_auth_method: 'client_secret_post',
          },
          profile: parseWorkOsProfile,
        }),
      readClientSecret: () => readServerSecret('WORKOS_API_KEY'),
    },
    // The magic-link flow uses CredentialsProvider because EmailProvider requires an adapter.
    email: {
      create: () =>
        CredentialsProvider({
          id: 'email',
          name: 'Email',
          credentials: {
            token: { label: 'Token', type: 'text' },
          },
          authorize: credentials =>
            authorizeWithAudit('email', async () => {
              if (servesUtsBrowserSignIn() && !legacyBrowserAttempt()?.original) {
                return null;
              }
              if (!credentials?.token) {
                await recordCredentialsSignInFailure('email', 'missing_token');
                return null;
              }

              const tokenData = await verifyAndConsumeMagicLinkToken(credentials.token);

              if (!tokenData) {
                // Unknown, expired, or already used.
                await recordCredentialsSignInFailure('email', 'invalid_token');
                return null;
              }

              // Carry the epoch the consume transaction locked: if a
              // recovery rotates the pepper before the jwt callback mints,
              // that callback refuses instead of stamping the new pepper.
              // A null capture (no account row at consume) stamps nothing.
              const stamped = {
                id: `email-${tokenData.email}`,
                email: tokenData.email,
                name: tokenData.email.split('@')[0],
                image: '',
              };
              stampPepperAtConsume(stamped, tokenData.webSessionPepperAtConsume);
              return stamped;
            }),
        }),
    },
    // The authenticate route verifies the WebAuthn assertion and mints a one-time ticket.
    passkey: {
      create: () =>
        CredentialsProvider({
          id: 'passkey',
          name: 'Passkey',
          credentials: {
            ticket: { label: 'Ticket', type: 'text' },
          },
          authorize: credentials =>
            authorizeWithAudit('passkey', async subject => {
              if (servesUtsBrowserSignIn()) {
                return null;
              }
              if (!credentials?.ticket) {
                await recordCredentialsSignInFailure('passkey', 'missing_ticket');
                return null;
              }

              const ticket = await consumeSignInTicket(credentials.ticket);
              if (!ticket) {
                // Unknown, expired, or already redeemed: a replayed ticket yields no session.
                await recordCredentialsSignInFailure('passkey', 'invalid_ticket');
                return null;
              }
              subject.userId = ticket.kilo_user_id;

              const user = await findUserById(ticket.kilo_user_id);
              if (!user) {
                await recordCredentialsSignInFailure(
                  'passkey',
                  'user_not_found',
                  ticket.kilo_user_id
                );
                return null;
              }

              const stamped = {
                id: user.id,
                email: user.google_user_email,
                name: user.google_user_name || user.google_user_email.split('@')[0],
                image: user.google_user_image_url,
              };
              // The ticket was consumed just above; stamp its epoch so a
              // recovery landing before the jwt callback cannot be laundered
              // into a live session by that callback's fresh pepper read.
              stampPepperAtConsume(stamped, user.web_session_pepper);
              return stamped;
            }),
        }),
    },
    // Fake login provider for development and testing.
    ...(allow_fake_login
      ? {
          'fake-login': {
            create: () =>
              CredentialsProvider({
                id: 'fake-login',
                name: 'Fake Login',
                credentials: {
                  email: { label: 'Email', type: 'email' },
                },
                async authorize(credentials) {
                  console.log('Fake login attempt', credentials?.email);
                  return !credentials?.email
                    ? null
                    : {
                        id: `fake-${credentials.email}`,
                        email: credentials.email,
                        name: credentials.email.split('@')[0],
                        image:
                          'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="beige"/><circle cx="16" cy="12" r="5" fill="red"/><path d="M6 26c0-5.5 4.5-10 10-10s10 4.5 10 10" fill="blue"/></svg>',
                      };
                },
              }),
          },
        }
      : {}),
  } satisfies Record<string, AuthProviderDefinition>)
);

const baseAuthOptions: Omit<NextAuthOptions, 'providers' | 'secret'> = {
  ...sessionAuthOptions,
  logger: {
    ...sessionAuthOptions.logger,
    error(code, metadata) {
      if (logScopedOpenAiNextAuth('error', code)) return;
      sessionAuthOptions.logger.error(code, metadata);
      recordOAuthCallbackRefusal(code, metadata);
    },
  },
  cookies: {
    // Apple Sign In uses response_mode=form_post, which is a cross-site POST
    // from appleid.apple.com. SameSite=Lax (the default) cookies are not sent
    // on cross-site POSTs, so the PKCE code_verifier cookie gets dropped.
    pkceCodeVerifier: {
      name: LEGACY_OAUTH_PKCE_COOKIE,
      options: {
        httpOnly: true,
        sameSite: 'none',
        path: '/',
        secure: true,
      },
    },
  },
  callbacks: {
    ...sessionAuthOptions.callbacks,
    // `webSessionId` and `webSessionPepper` are server-side bindings for MFA
    // step-up proofs and session revocation. Server reads use
    // `sessionAuthOptions` and see them; the browser-facing
    // `/api/auth/session` response must expose neither.
    async session({ session, token, user, trigger, newSession }) {
      if (!serverSessionCallback) return session;
      const result = await serverSessionCallback({
        session,
        token,
        user,
        trigger,
        newSession,
      });
      if (result) {
        delete result.webSessionId;
        delete result.webSessionPepper;
        delete (result as PepperStampedUser).webSessionPepperAtConsume;
      }
      return result;
    },
    // NOTE(bmc): Errors thrown from this function have their messages sent to the client.
    // Realistically the entire thing should be wrapped in a try/catch and handle errors appropriately.
    // any string returned from here is a redirect URL and returning "true" is considered a successful login.
    // next-auth is...special.
    async signIn({ user, account, profile }) {
      let receiptHandoff = noteUtsAuthMethodReceipt(account);
      let accountInfo: CreateOrUpdateUserArgs | undefined;
      let isAccountLinking: boolean | null = null;
      let linkingSession: AccountLinkingSession | null = null;
      let connectSession: OpenAiConnectSessionProof | undefined;
      // Every return below sets the decision that the `finally` records.
      let decision: SignInDecision | null = null;
      let auditUserId: string | null = null;
      // A link row hashes the linked account's email, never the provider identity's.
      let auditLinkEmail: string | null = null;
      // A sign-in row hashes the resolved account's email; until an account is
      // resolved, the address the person presented.
      let auditSignInEmail: string | null = null;
      const refuse = (failureReason: string) => {
        decision = { outcome: 'failure', failureReason };
      };
      const browserAttempt = legacyBrowserAttempt();
      const utsBrowserSignIn = servesUtsBrowserSignIn();
      const scopedOpenAi = account?.provider === 'openai' && utsBrowserSignIn;
      const openAiLink = scopedOpenAi ? browserAttempt?.openAiLink : undefined;
      const connectingOpenAi = openAiLink?.kind === 'connect';
      const redirectContext = await getSignInRedirectContext();
      const redirectUrlForCode = (
        error: AuthErrorType,
        stepUpMethods?: readonly SignupStepUpMethod[]
      ): string => {
        refuse(error);
        if (openAiLink?.kind === 'connect' && browserAttempt?.returnPath) {
          return `${browserAttempt.returnPath}?${new URLSearchParams({ openai_error: error })}`;
        }
        const redirectUrl = new URL(
          authFailureRedirectUrl(error, Boolean(isAccountLinking), stepUpMethods),
          'http://localhost'
        );
        if (!isAccountLinking) {
          if (redirectContext.callbackPath) {
            redirectUrl.searchParams.set('callbackPath', redirectContext.callbackPath);
          }
          if (redirectContext.signup) {
            redirectUrl.searchParams.set('signup', 'true');
          }
        }
        return `${redirectUrl.pathname}?${redirectUrl.searchParams.toString()}`;
      };
      // An organization-scoped OpenAI connect returns its refusal to the card
      // that started it.
      const openAiConnectRefusal = (organizationId: string, error: AuthErrorType): string => {
        refuse(error);
        return openAiChatGptConnectFailureUrl(organizationId, error);
      };
      try {
        if (!account) {
          refuse('no_account');
          return `TRAP: No account found`;
        }

        // early return for fake auth
        const isFakeLogin = account.provider === 'fake-login';
        if (isFakeLogin && !allow_fake_login) {
          refuse('fake_login_disabled');
          return 'Fake login is not available in production mode';
        }

        // early return for email auth (magic link)
        const isEmailAuth = account.provider === 'email';

        // A provider that shares no address cannot name an account: the
        // address is the account key, so refuse with a specific reason instead
        // of an internal error.
        if (!user.email) {
          return redirectUrlForCode('EMAIL-REQUIRED');
        }

        // normalize the account, user, and profile objects into a single object
        // why does next-auth have 3 separate objects for this? who knows.
        accountInfo = createAccountInfo(account, user, profile);
        const readProof = readImportObservation(accountInfo, account, profile);

        if (scopedOpenAi) {
          if (browserAttempt?.provider !== 'openai' || !browserAttempt.savedStart) {
            refuse('legacy_authority_unavailable');
            return preserveSignInRedirectContext(
              `${SSO_SIGNIN_PATH}?error=SIGN-IN-UNFINISHED`,
              redirectContext
            );
          }
          if (openAiLink) {
            isAccountLinking = true;
            if (openAiLink.kind === 'connect') {
              const pending = await peekAccountLinkingSession();
              if (
                pending?.fingerprint === openAiLink.fingerprint &&
                pending.session.openAiIntentId === openAiLink.intentId
              )
                linkingSession = pending.session;
            } else {
              linkingSession = await getAccountLinkingSession(openAiLink.fingerprint);
            }
            if (
              linkingSession?.targetProvider !== 'openai' ||
              linkingSession.openAiIntent !== openAiLink.kind
            )
              return redirectUrlForCode('LINKING-FAILED');
          }
        } else {
          linkingSession = await getAccountLinkingSession(browserAttempt?.linkFingerprint);
          isAccountLinking =
            linkingSession && linkingSession.targetProvider === accountInfo.provider;
        }
        if (browserAttempt?.mode === 'link' && !isAccountLinking) {
          return redirectUrlForCode('LINKING-FAILED');
        }
        if (isAccountLinking && browserAttempt?.mode === 'reauth') {
          return redirectUrlForCode('LINKING-FAILED');
        }

        // Account linking requires the person who started it: the pending link
        // names a user and the browser session that started it, and the
        // request must carry that same live web session (not a revoked one, a
        // different session of the same user, or a bearer credential). A
        // request whose session does not match is refused with the ordinary
        // linking failure. Other link callbacks consume their cookie when reading
        // it; scoped connect claims its database intent only after all checks.
        if (isAccountLinking && linkingSession) {
          auditUserId = linkingSession.existingUserId;
          // The link start checked the domain's SSO policy; the callback checks
          // it again so a policy change in between, or a link started before
          // the policy applied, can not add a method SSO forbids.
          const linkTarget = await findUserById(linkingSession.existingUserId);
          auditLinkEmail = linkTarget?.google_user_email ?? null;
          const linkRefusal: AuthErrorType | null = !linkTarget
            ? 'LINKING-FAILED'
            : (await isSignInMethodLinkAllowed(linkTarget, accountInfo.provider))
              ? null
              : 'SIGN-IN-METHOD-SSO-REQUIRED';
          if (linkRefusal) {
            if (account.provider === 'openai' && linkingSession.organizationId) {
              return openAiConnectRefusal(linkingSession.organizationId, linkRefusal);
            }
            return redirectUrlForCode(linkRefusal);
          }
          const linkingSessionRead =
            connectingOpenAi && browserAttempt?.original?.state === 'initial'
              ? await getUserFromSessionForCredentialIssuance({ includeVerifiedExpiry: true })
              : await getUserFromSessionForCredentialIssuance();
          const linkingPrincipal = linkingSessionRead.user;
          if (linkingPrincipal?.id !== linkingSession.existingUserId) {
            // Apple answers with a cross-site form POST that cannot carry the
            // Lax session cookie. Park the identity as an explicit pending
            // link and bounce to the same-site completion route, which has
            // the session and performs the equality check there.
            if (account.provider === 'apple') {
              if (await isEmailBlacklisted(accountInfo.google_user_email)) {
                return redirectUrlForCode('BLOCKED');
              }
              const appleOwnerId = await findUserIdByAuthProvider(
                'apple',
                accountInfo.provider_account_id
              );
              if (appleOwnerId && appleOwnerId !== linkingSession.existingUserId) {
                return redirectUrlForCode('ACCOUNT-ALREADY-LINKED');
              }
              const targetProviders = await getUserAuthProviders(linkingSession.existingUserId);
              if (targetProviders.some(p => p.provider === 'apple')) {
                return redirectUrlForCode('PROVIDER-ALREADY-LINKED');
              }
              const handoffId = receiptHandoff;
              const created = await createPendingLink({
                kiloUserId: linkingSession.existingUserId,
                kind: 'explicit_link',
                identity: accountInfo,
                emailCodeAllowed: false,
                utsImportHandoffId: handoffId,
              });
              await setPendingLinkCookie(created.secret);
              if (handoffId && readProof)
                await scheduleUtsAuthObservation(
                  handoffId,
                  linkingSession.existingUserId,
                  readProof
                );
              decision = { outcome: 'deferred' };
              return pendingLinkCompleteUrl;
            }
            warnInSentry('SECURITY: Account link refused: the session does not match the link', {
              extra: { provider: accountInfo.provider },
            });
            // An organization-scoped connect starts on the organization's BYOK
            // card, which reads `openai_error`.
            if (account.provider === 'openai' && linkingSession.organizationId) {
              return openAiConnectRefusal(linkingSession.organizationId, 'LINKING-FAILED');
            }
            return redirectUrlForCode('LINKING-FAILED');
          }
          if (!isLinkingWebSession(linkingSession, linkingSessionRead.webSessionId)) {
            warnInSentry('SECURITY: Account link refused: another browser session finished it', {
              extra: { provider: accountInfo.provider },
            });
            if (account.provider === 'openai' && linkingSession.organizationId) {
              return openAiConnectRefusal(linkingSession.organizationId, 'LINKING-FAILED');
            }
            return redirectUrlForCode('LINKING-FAILED');
          }
          if (openAiLink && browserAttempt) {
            if (isBlockedAccount(linkingPrincipal)) return redirectUrlForCode('BLOCKED');
            if (linkingSession.organizationId) {
              const allowed = await ensureMemberOrganizationAccess(
                linkingPrincipal,
                linkingSession.organizationId,
                linkingSession.chatGptScope === 'shared_services' ? ['owner', 'admin'] : undefined
              ).catch(() => null);
              if (allowed === null) return redirectUrlForCode('LINKING-FAILED');
            }
            if (
              openAiLink.kind === 'link' &&
              !(await claimOpenAiLink(browserAttempt, linkingPrincipal.id))
            )
              return redirectUrlForCode('LINKING-FAILED');
            if (connectingOpenAi && linkingSessionRead.webSessionPepper !== undefined) {
              connectSession = {
                webSessionPepper: linkingSessionRead.webSessionPepper,
                verifiedExpiresAt: linkingSessionRead.verifiedExpiresAt,
              };
            }
          }
          if (!scopedOpenAi && account.provider === 'openai' && linkingSession.organizationId) {
            const { organizationId, chatGptScope } = linkingSession;
            // The same effective-membership helper the link start and the
            // scoped callback use: a direct member passes, and a parent
            // organization's owner or admin inherits access to the child. A
            // direct-only membership read refused inherited managers the
            // link start had admitted.
            const allowed = await ensureMemberOrganizationAccess(
              linkingPrincipal,
              organizationId,
              chatGptScope === 'shared_services' ? ['owner', 'admin'] : undefined
            ).catch(() => null);
            if (allowed === null) return openAiConnectRefusal(organizationId, 'LINKING-FAILED');
          }
        }
        if (account.provider === 'claude' && !isAccountLinking) {
          const claims = claudeEmailClaimSchema.safeParse(profile);
          if (!claims.success) {
            console.warn('[claude-auth] authorization refused', {
              reason: 'invalid_profile_claims',
              claimNames: Object.keys(profile ?? {}).filter(
                key => key === 'sub' || key === 'email' || key === 'name'
              ),
              rejectedClaims: claims.error.issues.map(issue => issue.path.map(String).join('.')),
            });
            return redirectUrlForCode('UNKNOWN-ERROR');
          }
          if (claims.data.email !== accountInfo.google_user_email) {
            console.warn('[claude-auth] authorization refused', { reason: 'email_mismatch' });
            return redirectUrlForCode('UNKNOWN-ERROR');
          }
        }
        if (
          !isAccountLinking &&
          (account.provider !== 'openai' || scopedOpenAi) &&
          (browserAttempt !== undefined || utsBrowserSignIn)
        ) {
          if (account.provider === 'workos') {
            // Verify the domain WorkOS authority live before any continuation
            // row is written, so a foreign tenant's IdP is refused here and
            // never parked. Parking strips the ids from the main proof row
            // and keeps them on a sibling provenance receipt; completion
            // restores them from that receipt and settles strictly.
            try {
              await verifyWorkOsSignInAuthority(accountInfo);
            } catch {
              refuse('sso_refused');
              return `${SSO_SIGNIN_PATH}?error=OAUTH_ERROR`;
            }
          }
          const attempt = browserAttempt;
          if (attempt === undefined || (!attempt.original && !attempt.savedStart)) {
            refuse('legacy_authority_unavailable');
            return `${SSO_SIGNIN_PATH}?error=SIGN-IN-UNFINISHED`;
          }
          let captchaGuid: string | null = null;
          if (!isFakeLogin && !isEmailAuth && account.provider !== 'workos') {
            const captcha = await verifyTurnstileJwtValue(
              (await cookies()).get('turnstile_jwt')?.value,
              attempt.request.headers
            );
            if (!captcha.ok) return redirectUrlForCode(turnstileFailureCode[captcha.reason]);
            captchaGuid = captcha.payload.guid;
          }
          const existingId = await findUserIdByAuthProvider(
            accountInfo.provider,
            accountInfo.provider_account_id
          );
          let verifiedEmail =
            isEmailAuth || isFakeLogin || profileProvesEmailOwnership(profile, account.provider);
          let githubMailboxProof: boolean | null = null;
          if (
            !existingId &&
            !verifiedEmail &&
            account.provider === 'github' &&
            account.access_token
          ) {
            const collision = await findUserByEmail(accountInfo.google_user_email);
            if (!collision) {
              verifiedEmail = await githubCallbackProvesEmail(
                account,
                accountInfo.google_user_email
              );
            } else {
              const providers = await getUserAuthProviders(collision.id);
              if (
                !providers.some(p => p.provider === 'github') &&
                !(providers.length === 1 && providers[0].provider === 'fake-login') &&
                (providers.length === 0 ||
                  hasVerifiedPrimaryAddress(collision.google_user_email, providers))
              ) {
                githubMailboxProof = await githubCallbackProvesEmail(
                  account,
                  accountInfo.google_user_email
                );
              }
            }
          }
          const handoffId = receiptHandoff;
          const facts = legacyBrowserFactsSchema.safeParse({
            account: accountInfo,
            verifiedEmail,
            githubMailboxProof,
            utsImportHandoffId: handoffId,
            returnPath: legacyBrowserReturnPath(
              await readCallbackUrlCookie(),
              attempt.request.nextUrl.origin
            ),
          });
          const continuation = facts.success
            ? await parkLegacyBrowserVerification(
                facts.data,
                captchaGuid,
                existingId ?? null
              ).catch(() => null)
            : null;
          if (continuation === null) {
            refuse('legacy_authority_unavailable');
            return `${SSO_SIGNIN_PATH}?error=SIGN-IN-UNFINISHED`;
          }
          if (handoffId && readProof) {
            const authenticatedMethod = accountInfo;
            await scheduleUtsAuthObservation(handoffId, existingId ?? null, async () => {
              const owner = existingId
                ? await findUserById(existingId)
                : await findUserByEmail(authenticatedMethod.google_user_email);
              if ((existingId && !owner) || (owner && isBlockedAccount(owner))) return;
              if (await isEmailBlacklisted(authenticatedMethod.google_user_email)) return;
              const domain = getLowerDomainFromEmail(
                owner?.google_user_email ?? authenticatedMethod.google_user_email
              );
              if (
                !domain ||
                (!owner && (await isBlockedTLD(authenticatedMethod.google_user_email)))
              )
                return;
              if (
                domain !== 'gmail.com' &&
                authenticatedMethod.provider !== 'workos' &&
                (await resolveSsoAuthorityForDomain(domain)).status !== 'not_required'
              )
                return;
              return readProof();
            });
          }
          decision = { outcome: 'deferred' };
          return continuation;
        }

        // if a user's email domain matches any organization's SSO domain and they are not logging in with SSO, force them to use SSO immediately
        const domain = getLowerDomainFromEmail(accountInfo.google_user_email);

        if (!domain) {
          return redirectUrlForCode('USER-NOT-FOUND');
        }

        if (await isEmailBlacklisted(accountInfo.google_user_email)) {
          sentryLogger('auth', 'warning')('SECURITY: Blocked sign-in email', {
            provider: accountInfo.provider,
            outcome: 'blocked_email',
          });

          return redirectUrlForCode(`BLOCKED`);
        }

        let domainToCheck = domain;

        // A scoped connect must not sync profile fields before it wins the claim.
        const existingProviderOwnerId = connectingOpenAi
          ? await findUserIdByAuthProvider(accountInfo.provider, accountInfo.provider_account_id)
          : null;
        if (existingProviderOwnerId && existingProviderOwnerId !== linkingSession?.existingUserId) {
          return redirectUrlForCode('ACCOUNT-ALREADY-LINKED');
        }
        const existingUser = connectingOpenAi
          ? null
          : await findExistingUserByAuthProvider(accountInfo);
        if (!isAccountLinking) {
          auditUserId = existingUser?.id ?? null;
          auditSignInEmail = existingUser?.google_user_email ?? null;
        }

        if (existingUser && isBlockedAccount(existingUser)) {
          return redirectUrlForCode('BLOCKED');
        }

        // Block new signups from blocked TLDs (existing users can still sign in)
        if (
          !existingUser &&
          !existingProviderOwnerId &&
          (await isBlockedTLD(accountInfo.google_user_email))
        ) {
          return redirectUrlForCode(`BLOCKED`);
        }

        if (existingUser) {
          const primaryEmailDomain = getLowerDomainFromEmail(existingUser.google_user_email);
          if (primaryEmailDomain) {
            domainToCheck = primaryEmailDomain;
          }
        }

        // we don't need to check gmail domains for SSO for now.
        // This is mostly an optimization so we don't hit the DB on every gmail login since they defacto aren't using SSO
        //
        // Account linking is not a sign-in: it attaches a provider to the
        // account of the live session that started it and ends without a new
        // session (see the end of this callback). The link's own SSO policy
        // check ran above, so the sign-in redirect to SSO does not apply here.
        if (domainToCheck !== 'gmail.com' && !isAccountLinking) {
          // Fake login is intentionally exempt in supported non-production environments.
          if (accountInfo.provider !== 'workos' && accountInfo.provider !== 'fake-login') {
            const ssoAuthority = await resolveSsoAuthorityForDomain(domainToCheck);
            if (ssoAuthority.status === 'misconfigured') {
              warnInSentry('SSO authority is misconfigured', {
                extra: { domain: domainToCheck, reason: ssoAuthority.reason },
              });
              return redirectUrlForCode('UNKNOWN-ERROR');
            }
            if (ssoAuthority.status === 'required') {
              refuse('sso_required');
              return preserveSignInRedirectContext(
                ssoSignInRedirectUrl(domainToCheck),
                redirectContext
              );
            }
          }
        }

        // The link start offers neither SSO nor passkeys as a method to link,
        // so a link callback for one is refused instead of running as a
        // sign-in that would issue a new session.
        if (
          isAccountLinking &&
          (accountInfo.provider === 'workos' || accountInfo.provider === 'passkey')
        ) {
          return redirectUrlForCode('LINKING-FAILED');
        }

        // A redeemed passkey ticket already proved identity, so a passkey skips
        // both Turnstile and user settlement. This return sits after the domain
        // blacklist, the account-status gate and the SSO-authority checks above,
        // so a passkey can never bypass a domain that enforces SSO. The
        // account-status gate refuses a blocked account for every provider: a
        // deletion in progress writes its `blocked_reason` through
        // `disableUserAccessForDeletion`, and the `isBlockedAccount` check right
        // after `findExistingUserByAuthProvider` then answers the BLOCKED redirect. No
        // `user_auth_provider` row is written for a passkey: the jwt callback
        // resolves it by user id.
        if (accountInfo.provider === 'passkey') {
          // The authorize stamp already names the consumed ticket's epoch;
          // only fill it when that read found no account row.
          if (existingUser && pepperStampedAtConsume(user) === undefined) {
            stampPepperAtConsume(user, existingUser.web_session_pepper);
          }
          decision = { outcome: 'success' };
          return true;
        }

        const requestHeaders = await headers();

        if (accountInfo.provider === 'workos') {
          const { affiliateTrackingId, trackingContext } =
            await getImpactTrackingContextFromAuthFlow(requestHeaders);

          logImpactReferralDebug(
            'Auth flow forwarding Impact tracking context to SSO user upsert',
            {
              provider: accountInfo.provider,
              affiliateTrackingIdPresent: Boolean(affiliateTrackingId?.trim()),
              affiliateTouchPresent: Boolean(trackingContext.affiliateTouch),
              referralTouchPresent: Boolean(trackingContext.referralTouch),
            }
          );

          const result = await processSSOUserLogin(
            accountInfo,
            requestHeaders,
            affiliateTrackingId,
            trackingContext,
            getInvitationTokenFromCallbackPath(redirectContext.callbackPath)
          );
          if (typeof result === 'string') {
            refuse(new URL(result, 'http://localhost').searchParams.get('error') ?? 'sso_refused');
            return preserveSignInRedirectContext(result, redirectContext);
          }
          // Settlement may have rotated the pepper (a claimed account); stamp
          // the settled epoch so the jwt callback mints against it, not
          // against a recovery that lands after this point.
          const settledUser = (
            await findUserByEmailCaseInsensitive(accountInfo.google_user_email)
          )[0];
          if (settledUser && pepperStampedAtConsume(user) === undefined) {
            stampPepperAtConsume(user, settledUser.web_session_pepper);
          }
          decision = { outcome: 'success' };
          return result;
        }

        // Validate Turnstile JWT for real OAuth logins (not fake logins or email auth)
        let verifiedToken: TurnstileJwtPayload | null = null;
        if (!isFakeLogin && !isEmailAuth && !isAccountLinking) {
          const userCookies = await cookies();
          const turnstileJwtCookie = userCookies.get('turnstile_jwt');
          userCookies.delete('turnstile_jwt');

          const verification = await verifyTurnstileJwtValue(
            turnstileJwtCookie?.value,
            requestHeaders
          );
          if (!verification.ok) {
            if (verification.reason === 'missing') {
              warnInSentry('SECURITY: Missing Turnstile verification token');
            } else if (verification.reason === 'invalid') {
              sentryLogger('turnstile-auth')('SECURITY: Invalid Turnstile JWT', {
                provider: accountInfo.provider,
                outcome: 'invalid_token',
              });
            } else {
              sentryLogger('turnstile-auth')('SECURITY: IP mismatch', {
                provider: accountInfo.provider,
                outcome: verification.clientIp ? 'address_mismatch' : 'address_unresolved',
              });
            }
            return redirectUrlForCode(turnstileFailureCode[verification.reason]);
          }
          verifiedToken = verification.payload;

          console.log('Turnstile verification validated', {
            provider: accountInfo.provider,
            outcome: 'validated',
          });
        }

        // Check if this is an account linking operation
        // Auto-link only when the credential proves ownership of the email:
        // a magic link consumes an inbox token; fake-login is dev-only; an
        // OAuth profile proves it via the provider's email_verified claim.
        // Methods without proof keep the DIFFERENT-OAUTH refusal. The GitHub
        // email list is read lazily, only when the email collides.
        const oauthProvesEmailOwnership = profileProvesEmailOwnership(profile, account.provider);
        const githubEmailProof =
          account.provider === 'github' && account.access_token
            ? githubCallbackProvesEmail.bind(null, account, accountInfo.google_user_email)
            : undefined;
        const autoLinkToExistingUser = isEmailAuth || isFakeLogin || oauthProvesEmailOwnership;
        // Mailbox-control attestation for the settlement boundary: a new
        // account may reserve its primary email only on verified control.
        // Existing stable-subject links never consult it. GitHub has no
        // profile claim, so a brand-new GitHub sign-in proves ownership from
        // the emails API here; collisions keep the lazy proof below.
        accountInfo.email_verified =
          autoLinkToExistingUser ||
          (account.provider === 'github' &&
          !isAccountLinking &&
          !existingUser &&
          !existingProviderOwnerId &&
          githubEmailProof !== undefined
            ? await githubEmailProof()
            : false);
        if (isAccountLinking) {
          logImpactReferralDebug('Auth flow skipped Impact tracking context extraction', {
            provider: accountInfo.provider,
            isAccountLinking: Boolean(isAccountLinking),
            isFakeLogin,
          });
        }

        const { affiliateTrackingId, trackingContext } = !isAccountLinking
          ? await getImpactTrackingContextFromAuthFlow(requestHeaders)
          : { affiliateTrackingId: null, trackingContext: {} };

        logImpactReferralDebug('Auth flow forwarding Impact tracking context to user upsert', {
          provider: accountInfo.provider,
          affiliateTrackingIdPresent: Boolean(affiliateTrackingId?.trim()),
          affiliateTouchPresent: Boolean(trackingContext.affiliateTouch),
          referralTouchPresent: Boolean(trackingContext.referralTouch),
        });
        if (connectingOpenAi) {
          if (!linkingSession || !browserAttempt || connectSession === undefined) {
            return redirectUrlForCode('LINKING-FAILED');
          }
          if (!existingProviderOwnerId) {
            const providers = await getUserAuthProviders(linkingSession.existingUserId);
            const linked = providers.find(provider => provider.provider === 'openai');
            if (linked && linked.provider_account_id !== accountInfo.provider_account_id) {
              return redirectUrlForCode('PROVIDER-ALREADY-LINKED');
            }
          }
          if (
            !(await claimOpenAiLink(browserAttempt, linkingSession.existingUserId, connectSession))
          ) {
            return redirectUrlForCode('LINKING-FAILED');
          }
        }
        // For an organization ChatGPT connect, the write-boundary authorization
        // recheck and credential upsert ride inside `linkAccountToExistingUser`'s
        // own `kilocode_users FOR UPDATE` transaction (`assertAuthorized` +
        // `afterLinkInTx`), so both `user_auth_provider` and
        // `openai_chatgpt_connections` commit or roll back atomically with zero
        // nested transactions, zero self-deadlock, and erasure-safe lock order.
        // External eligibility probing runs after the transaction commits.
        let organizationConnectionPersisted = false;
        let savedOrganizationConnection: {
          owner: OpenAiChatGptOwner;
          accessToken: string;
          credentialKeyId: string;
        } | null = null;
        const orgOpenAiConnect =
          isAccountLinking &&
          linkingSession?.organizationId &&
          account.provider === 'openai' &&
          account.access_token &&
          (!scopedOpenAi || openAiLink?.kind === 'connect')
            ? {
                userId: linkingSession.existingUserId,
                organizationId: linkingSession.organizationId,
                providerAccountId: accountInfo.provider_account_id,
                requiredRoles:
                  linkingSession.chatGptScope === 'shared_services'
                    ? (['owner', 'admin'] as const)
                    : undefined,
                owner:
                  linkingSession.chatGptScope === 'shared_services'
                    ? openAiChatGptSharedServicesOwner(linkingSession.organizationId)
                    : {
                        kiloUserId: linkingSession.existingUserId,
                        organizationId: linkingSession.organizationId,
                      },
              }
            : null;
        let preparedOrgSealingKey: OpenAiChatGptSealingKey | undefined;
        const linkTxHooks = orgOpenAiConnect
          ? {
              beforeTx: async () => {
                if (isOpenAiTokenSharingGrant(account)) {
                  preparedOrgSealingKey = await createOpenAiChatGptConnectionSealingKey(
                    orgOpenAiConnect.owner,
                    orgOpenAiConnect.userId
                  );
                }
              },
              assertAuthorized: (tx: DrizzleTransaction) =>
                assertOpenAiOrganizationConnectAuthorized(
                  tx,
                  orgOpenAiConnect.userId,
                  orgOpenAiConnect.organizationId,
                  orgOpenAiConnect.requiredRoles,
                  orgOpenAiConnect.providerAccountId,
                  { userAlreadyLocked: true }
                ),
              // Propagate every credential-write error so Postgres rolls back
              // both `user_auth_provider` and `openai_chatgpt_connections`
              // atomically instead of committing a partial link.
              afterLinkInTx: async (tx: DrizzleTransaction) => {
                savedOrganizationConnection = await saveOpenAiChatGptConnectionInCallback(
                  orgOpenAiConnect.userId,
                  account,
                  profile,
                  orgOpenAiConnect.owner,
                  {
                    providerAccountId: orgOpenAiConnect.providerAccountId,
                    executor: tx,
                    sealingKey: preparedOrgSealingKey,
                    skipAssertAuthorized: true,
                  }
                );
                organizationConnectionPersisted = true;
              },
            }
          : undefined;
        let result;
        try {
          result =
            isAccountLinking && linkingSession
              ? whenOk(
                  linkTxHooks
                    ? await linkAccountToExistingUser(
                        linkingSession.existingUserId,
                        accountInfo,
                        linkTxHooks
                      )
                    : await linkAccountToExistingUser(linkingSession.existingUserId, accountInfo),
                  v => ({ ...v, isNew: false })
                )
              : await createOrUpdateUser(
                  accountInfo,
                  verifiedToken?.guid,
                  autoLinkToExistingUser,
                  requestHeaders,
                  affiliateTrackingId,
                  trackingContext,
                  false,
                  undefined,
                  githubEmailProof ? { resolveEmailProof: githubEmailProof } : {}
                );
        } catch (error) {
          if (orgOpenAiConnect) {
            if (!(error instanceof OpenAiChatGptAuthorizationError)) {
              warnInSentry('Scoped ChatGPT connection could not be persisted');
            }
            return scopedOpenAi
              ? redirectUrlForCode('LINKING-FAILED')
              : openAiConnectRefusal(orgOpenAiConnect.organizationId, 'LINKING-FAILED');
          }
          throw error;
        }

        if (result.success === false) {
          if (
            result.error === 'DIFFERENT-OAUTH' &&
            !isAccountLinking &&
            !result.providerAlreadyPresent
          ) {
            const handoffId = receiptHandoff;
            const created = await createPendingLinkForDifferentOAuth(
              accountInfo,
              result,
              redirectContext.callbackPath ?? null,
              handoffId
            );
            if (created) {
              await setPendingLinkCookie(created.secret);
              if (handoffId && readProof)
                await scheduleUtsAuthObservation(
                  handoffId,
                  created.pendingLink.kilo_user_id,
                  readProof
                );
              receiptHandoff = undefined;
              refuse('DIFFERENT-OAUTH');
              return pendingLinkPageUrl;
            }
          }
          // Expected user errors that shouldn't be logged to Sentry
          const expectedErrors: AuthErrorType[] = [
            'ACCOUNT-ALREADY-LINKED',
            'PROVIDER-ALREADY-LINKED',
            'DIFFERENT-OAUTH',
            'SIGNUP-RATE-LIMITED',
            'SIGNUP-STEP-UP',
            'EMAIL-ALREADY-USED',
            'EMAIL-SIGNUP-DISABLED',
          ];

          // Only log unexpected errors to Sentry
          if (!expectedErrors.includes(result.error)) {
            sentryLogger('auth-linking', 'error')(
              `[AUTH][signIn] Operation failed: ${result.error}`,
              {
                isAccountLinking,
                provider: accountInfo.provider,
              }
            );
          }
          if (!scopedOpenAi && orgOpenAiConnect) {
            return openAiConnectRefusal(orgOpenAiConnect.organizationId, result.error);
          }
          return redirectUrlForCode(
            result.error,
            result.error === 'SIGNUP-STEP-UP' ? result.methods : undefined
          );
        }

        auditUserId = result.user.id;
        auditSignInEmail = result.user.google_user_email;
        if (isBlockedAccount(result.user)) {
          return redirectUrlForCode(`BLOCKED`);
        }

        // A link keeps the session that started it. Returning a redirect makes
        // NextAuth stop before the jwt callback, so no new session token is
        // issued and the session keeps its sign-in time and its expiry: a link
        // can never refresh how recently the session proved its holder. The
        // ChatGPT credential the jwt callback stores on a sign-in is stored
        // here for a link.
        if (isAccountLinking) {
          if (savedOrganizationConnection !== null) {
            try {
              await probeAndMarkOpenAiChatGptEligibility(savedOrganizationConnection);
            } catch {
              warnInSentry('Scoped ChatGPT connection could not be persisted');
            }
          }
          if (
            !organizationConnectionPersisted &&
            account.provider === 'openai' &&
            account.access_token
          ) {
            if (!scopedOpenAi) {
              // The link session supplies the owner, never the provider profile.
              const { organizationId, chatGptScope } = linkingSession ?? {};
              const owner =
                organizationId && chatGptScope === 'shared_services'
                  ? openAiChatGptSharedServicesOwner(organizationId)
                  : organizationId
                    ? { kiloUserId: result.user.id, organizationId }
                    : openAiChatGptPersonalOwner(result.user.id);
              try {
                await persistOpenAiChatGptConnection(
                  result.user.id,
                  account,
                  profile,
                  owner,
                  accountInfo.provider_account_id
                );
              } catch (error) {
                if (error instanceof OpenAiChatGptAuthorizationError && organizationId) {
                  return openAiConnectRefusal(organizationId, 'LINKING-FAILED');
                }
                throw error;
              }
            } else if (openAiLink?.kind === 'connect' && linkingSession) {
              const { organizationId, chatGptScope } = linkingSession;
              const owner =
                organizationId && chatGptScope === 'shared_services'
                  ? openAiChatGptSharedServicesOwner(organizationId)
                  : { kiloUserId: result.user.id, organizationId: organizationId ?? null };
              try {
                await persistOpenAiChatGptConnection(
                  result.user.id,
                  account,
                  profile,
                  owner,
                  accountInfo.provider_account_id
                );
              } catch (error) {
                if (error instanceof OpenAiChatGptAuthorizationError && organizationId) {
                  return redirectUrlForCode('LINKING-FAILED');
                }
                throw error;
              }
            }
          }
          await recordAcceptedUtsAccountImport(
            result.user.id,
            accountInfo,
            readProof,
            receiptHandoff
          );
          decision = { outcome: 'success' };
          if (openAiLink?.kind === 'connect' && browserAttempt?.returnPath)
            return browserAttempt.returnPath;
          return accountLinkCompletionPath(await readCallbackUrlCookie(), accountInfo.provider);
        }

        // NOTE(bmc): this is sad but its here for a reason, don't change it
        if (profile) {
          const extendedProfile = profile as ExtendedProfile;
          // mutate the profile to track if its new (only for new user registrations)
          extendedProfile.isNewUser = 'isNew' in result ? result.isNew : false; // Add isNewUser to the profile
        }
        // Stamp the settled epoch for the jwt callback (see the WorkOS branch
        // above); the authorize stamp of a credentials provider already won.
        if (pepperStampedAtConsume(user) === undefined) {
          stampPepperAtConsume(user, result.user.web_session_pepper);
        }
        decision = { outcome: 'success' };
        return true;
      } catch {
        if (scopedOpenAi) {
          warnInSentry('Scoped ChatGPT callback failed');
          const redirect = redirectUrlForCode('UNKNOWN-ERROR');
          refuse('unexpected_error');
          return redirect;
        }
        const operation = isAccountLinking ? 'account_linking' : 'user_creation';
        // Diagnostics carry fixed codes and the provider name only: raw
        // errors and the linking objects can hold emails, names, and
        // provider subject ids outside the sanitized audit path.
        console.error(`[AUTH][${operation}] Unexpected error`);
        captureException(new Error(`${operation} callback failed`), {
          tags: {
            operation,
            provider: accountInfo?.provider,
          },
          extra: {
            isAccountLinking,
          },
        });
        if (accountInfo)
          posthogClient.capture({
            distinctId: createHash('sha256').update(accountInfo.google_user_email).digest('hex'),
            event: operation + '_failed',
            properties: {
              errorCode: 'unexpected_error',
              isAccountLinking,
            },
          });

        // Clear linking session if it was an account linking attempt
        const redirect = redirectUrlForCode('UNKNOWN-ERROR');
        refuse('unexpected_error');
        return redirect;
      } finally {
        if (decision?.outcome !== 'success' && decision?.outcome !== 'deferred')
          await discardUtsAuthHandoff(receiptHandoff);
        await recordSignInDecision(decision, {
          linking: Boolean(isAccountLinking),
          method: account?.provider ?? null,
          email: isAccountLinking ? auditLinkEmail : (auditSignInEmail ?? user.email ?? null),
          userId: auditUserId,
        });
      }
    },
    async jwt({ token, account, user, trigger, profile }) {
      // A session read (no trigger) or update is a rolling renewal: NextAuth re-encodes
      // the returned token with a fresh `exp` while preserving
      // `webSessionId`. A locally revoked legacy session must never be
      // renewed, or the copied JWT would outlive its 30-day revocation row
      // and resurrect. Throwing here makes NextAuth clear the session cookie
      // instead of re-signing it; a failed revocation read also throws, so
      // renewal fails closed. Sign-in triggers mint a fresh id below.
      if (
        trigger !== 'signIn' &&
        trigger !== 'signUp' &&
        typeof token.webSessionId === 'string' &&
        token.webSessionId !== ''
      ) {
        if (await isWebSessionRevoked(token.webSessionId)) {
          throw new Error('Web session revoked');
        }
      }
      let accountInfo: CreateOrUpdateUserArgs | undefined = undefined;
      let signedInUser: { id: string; google_user_email: string } | null = null;
      try {
        if (!trigger) return token;
        if (!account) throw new Error(`TRAP: No account found: ${trigger}`);
        if (account.provider === 'openai' && servesUtsBrowserSignIn()) {
          throw new Error('ChatGPT sign-in requires the scoped browser handoff');
        }

        accountInfo = createAccountInfo(account, user, profile);
        const existingUser = await findExistingUserByAuthProvider(accountInfo);

        assert(existingUser, `TRAP: No existing user found for ${accountInfo.google_user_email}`);
        signedInUser = existingUser;

        // A credential consumed before an account recovery proved the old
        // pepper; stamping the fresh one would launder the pre-recovery
        // holder into a post-recovery session. Refuse the mint instead.
        const pepperAtConsume = pepperStampedAtConsume(user);
        if (pepperAtConsume !== undefined && pepperAtConsume !== existingUser.web_session_pepper) {
          throw new Error('Sign-in superseded by account recovery');
        }

        token.kiloUserId = existingUser.id;

        // Flag-off ChatGPT sign-in retains the combined authorization.
        if (account.provider === 'openai' && account.access_token) {
          await persistOpenAiChatGptConnection(existingUser.id, account, profile);
        }

        token.version = KILO_TOKEN_VERSION;
        token.exp = Math.floor(Date.now() / 1000) + secondsInDay * 30;
        token.iat = Math.floor(Date.now() / 1000);
        token.isNewUser = (profile as ExtendedProfile)?.isNewUser || false;
        token.webSessionPepper = existingUser.web_session_pepper;
        // Minted only on sign-in. NextAuth re-encodes the JWT on every session
        // read (`trigger` absent), and that path returns the token unchanged, so
        // one browser session keeps one id for its whole life.
        token.webSessionId = randomBytes(32).toString('base64url');
        token.isAdmin = existingUser.is_admin;
        token.authProvider = accountInfo.provider;
        token.authenticatedAt = token.iat;
        delete token.ssoSourceOrganizationId;

        if (accountInfo.provider === 'workos') {
          const domain = getLowerDomainFromEmail(existingUser.google_user_email);
          assert(domain, 'WorkOS user must have a valid primary email domain');
          const ssoAuthority = await resolveSsoAuthorityForDomain(domain);
          assert(
            ssoAuthority.status === 'required',
            `WorkOS user does not have one active SSO authority for ${domain}`
          );
          token.ssoSourceOrganizationId = ssoAuthority.sourceOrganizationId;
        }

        if (existingUser.is_admin) {
          // Admin audit trail: identify which Kilocode admin authenticated.
          // Emitted only after JWT creation is guaranteed to succeed.
          logExceptInTest(
            JSON.stringify({
              event: 'admin_login_succeeded',
              kiloUserId: existingUser.id,
              email: existingUser.google_user_email,
              provider: accountInfo.provider,
              adminTier: existingUser.is_super_admin ? 'super_admin' : 'platform_admin',
            })
          );
        }

        // The session is issued once this callback returns; recording never
        // throws, so it cannot turn the sign-in into a failure.
        await recordSessionIssued(account.provider, {
          userId: existingUser.id,
          email: existingUser.google_user_email,
        });

        // A completed browser sign-in (not a session update), checked for a
        // new device on a new network after the response. Fake login is the
        // local test sign-in and is not a posture change.
        if (
          (trigger === 'signIn' || trigger === 'signUp') &&
          accountInfo.provider !== 'fake-login'
        ) {
          const webSignIn = claimWebSignInDevice();
          if (webSignIn) {
            await scheduleNewSignInCheck({
              user: existingUser,
              method: accountInfo.provider,
              device: webSignIn.device,
              headers: webSignIn.headers,
            });
          }
          await recordAcceptedUtsAccountImport(
            existingUser.id,
            accountInfo,
            readImportObservation(accountInfo, account, profile),
            utsAuthReceiptHandoffId(account)
          );
        }
        if (trigger === 'signIn' || trigger === 'signUp') {
          claimAfterSignInAttributionProofUser(existingUser.id);
        }
      } catch (error) {
        if (account) await discardUtsAuthHandoff(utsAuthReceiptHandoffId(account));
        captureException(new Error('user_sync_jwt failed'), {
          tags: {
            operation: 'user_sync_jwt',
            provider: accountInfo?.provider,
          },
        });

        console.error('Failed to create or update user JWT');
        // A sign-in the signIn callback accepted ends here without a session.
        if (account) {
          await recordSessionIssued(
            account.provider,
            {
              userId: signedInUser?.id ?? null,
              email: signedInUser?.google_user_email ?? accountInfo?.google_user_email ?? null,
            },
            'session_issue_failed'
          );
        }
        throw error;
      }
      return token;
    },
  },
};

function buildAuthOptions(
  secret: string,
  providers: NextAuthOptions['providers']
): NextAuthOptions {
  return { ...baseAuthOptions, secret, providers };
}

export async function readAuthOptions(providerId?: string): Promise<NextAuthOptions> {
  const provider = providerId === undefined ? undefined : authProviders.get(providerId);
  const [secret, clientSecret] = await Promise.all([
    readNextAuthSecret(),
    provider?.readClientSecret?.(),
  ]);
  return buildAuthOptions(secret, provider ? [provider.create(clientSecret)] : []);
}

export async function nextAuthHttpHandler(
  request: NextRequest,
  context: { params: Promise<{ nextauth: string[] }> },
  configure?: (options: NextAuthOptions) => NextAuthOptions
): Promise<Response> {
  const { nextauth } = await context.params;
  const [action, provider] = nextauth;
  // GET sign-in and discovery only expose provider metadata. NextAuth executes
  // a provider on POST sign-in or a callback, never on the other controls.
  const listing = request.method === 'GET' && (action === 'providers' || action === 'signin');
  const usesProvider =
    (request.method === 'POST' && (action === 'signin' || action === 'callback')) ||
    (request.method === 'GET' && action === 'callback');
  const options = listing
    ? buildAuthOptions(
        await readNextAuthSecret(),
        Array.from(authProviders.values(), entry => entry.create())
      )
    : await readAuthOptions(usesProvider ? provider : undefined);
  return NextAuth(configure ? configure(options) : options)(request, context);
}
