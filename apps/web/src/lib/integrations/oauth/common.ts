import 'server-only';
import { z } from 'zod';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getUserFromAuth, type GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import {
  assertOrganizationSso,
  type InteractiveOrganizationSsoContext,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { browserSsoFromProvenance } from '@kilocode/app-shared/organizations/sso-policy';
import {
  assertSignedOrganizationScope,
  ensureMemberOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { User } from '@kilocode/db/schema';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { createOAuthState, verifyOAuthState } from '@/lib/integrations/oauth-state';
import { APP_SHELL_PREFIX, buildAppShellIntegrationPath } from '@/lib/app-shell/shell-paths';
import { appShellRedirect } from '@/lib/app-shell/redirect';
import { loadAppShellUser, type AppShellSession } from '@/lib/app-shell/session';
import {
  APP_SHELL_FLOW_COOKIE,
  attachAppShellFlowCookie,
  verifyAppShellFlowToken,
} from '@/lib/integrations/oauth/app-shell-flow';
import { beginProviderOAuthAttempt } from '@/lib/integrations/provider-oauth-attempts';
import {
  cancelProviderOAuthAttempt,
  type ReservedOAuthProvider,
} from '@/lib/integrations/provider-oauth-attempts';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';
import { safeCallbackContext } from '@/lib/integrations/oauth/callback-safety';
import type { Owner } from '@/lib/integrations/core/types';
import type { OAuthConnectPlatform, StandardOAuthPlatform } from '@/lib/integrations/oauth/paths';

/**
 * A live organization SSO policy refused the caller's verified interactive
 * credential. Distinct from other TRPCError FORBIDDEN failures (for example an
 * expired trial from subscription checks) so only SSO refusals map to
 * `sso_required`.
 */
export class OrganizationSsoRequiredError extends Error {
  constructor(message = 'This organization requires SSO sign-in') {
    super(message);
    this.name = 'OrganizationSsoRequiredError';
  }
}

/**
 * Enforces an organization's live SSO policy for an organization-scoped OAuth
 * flow. `assertOrganizationSso` answers a policy refusal with TRPCError
 * FORBIDDEN and a policy read failure with SERVICE_UNAVAILABLE; the former
 * becomes `OrganizationSsoRequiredError` (mapped to `sso_required`) and the
 * latter propagates so every route fails closed.
 */
export async function assertOAuthOrganizationSso(
  context: InteractiveOrganizationSsoContext,
  organizationId: string | null | undefined
): Promise<void> {
  if (!organizationId) return;
  try {
    await assertOrganizationSso(context, organizationId.toLowerCase());
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'FORBIDDEN') {
      throw new OrganizationSsoRequiredError(error.message);
    }
    throw error;
  }
}

/**
 * Maps an organization-access denial to a user-facing OAuth error code.
 * `ensureMemberOrganizationAccess` throws the same UNAUTHORIZED code for both
 * "no membership" and "insufficient role", so the message distinguishes them.
 * Returns null when the error is not an expected access denial.
 */
export function organizationAccessDenialErrorCode(error: unknown): string | null {
  if (error instanceof OrganizationSsoRequiredError) return 'sso_required';
  if (!(error instanceof TRPCError) || error.code !== 'UNAUTHORIZED') return null;
  if (error.message === 'You do not have access to this organization') {
    return 'organization_access_required';
  }
  return 'permission_required';
}

type AuthenticatedOAuthUser = User;

/**
 * An organization OAuth connect stores a credential, so it is membership-only:
 * a staff or support grant never stands in (SUPPORT_NEVER_KEYS), and OAuth
 * state never carries staff authority.
 */
export type ResolveConnectOwnerOptions = {
  organizationRoles?: readonly OrganizationRole[];
  requireActiveOrganizationSubscription?: boolean;
  /** Verified interactive SSO provenance of the caller; required so org SSO is always enforced. */
  ssoContext: InteractiveOrganizationSsoContext;
};

export type HandleStatefulOAuthConnectOptions = Omit<ResolveConnectOwnerOptions, 'ssoContext'> & {
  platform: StandardOAuthPlatform;
  source: string;
  buildOAuthUrl: (state: string) => string;
  /** Overrides the `organizationId` query parameter, for path-parameter routes. */
  organizationId?: string | null;
};

export type StartStatefulOAuthConnectOptions = HandleStatefulOAuthConnectOptions & {
  /** The caller the flow is minted for; the shell supplies its own session. */
  user: AuthenticatedOAuthUser;
  /** Verified interactive SSO provenance of the caller; required so org SSO is always enforced. */
  ssoContext: InteractiveOrganizationSsoContext;
  /** Present only when the attempt was started with a validated shell session. */
  shellSession?: AppShellSession;
};

function ownerToOAuthStateOwner(owner: Owner): string {
  return owner.type === 'org' ? `org_${owner.id}` : `user_${owner.id}`;
}

export type SignedOrganizationScopeCredential = {
  signedOrganizationId?: string;
  utsSignedOrganizationId?: string;
  utsPersonalScopeOnly?: true;
};

/**
 * Refuses a request whose signed credential is scoped to a different tenant
 * than the OAuth target. An empty target is personal scope.
 */
export function signedOrganizationScopeMismatchResponse(
  credential: SignedOrganizationScopeCredential,
  organizationId: string | null | undefined
): Response | null {
  try {
    assertSignedOrganizationScope(credential, organizationId || undefined);
    return null;
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'FORBIDDEN') {
      return NextResponse.json(
        { error: 'org_mismatch' },
        { status: 403, headers: { 'cache-control': 'no-store' } }
      );
    }
    throw error;
  }
}

export function appendIntegrationOAuthRedirectQuery(path: string, queryParam: string): string {
  const hashIndex = path.indexOf('#');
  const pathWithoutHash = hashIndex === -1 ? path : path.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : path.slice(hashIndex);

  return `${pathWithoutHash}${pathWithoutHash.includes('?') ? '&' : '?'}${queryParam}${hash}`;
}

export function parseOAuthStateOwner(owner: string): Owner | null {
  if (owner.startsWith('org_') && owner.length > 'org_'.length) {
    return { type: 'org', id: owner.slice('org_'.length) };
  }

  if (owner.startsWith('user_') && owner.length > 'user_'.length) {
    return { type: 'user', id: owner.slice('user_'.length) };
  }

  return null;
}

export async function cancelMissingCodeProviderOAuthAttempt(input: {
  state: string | null;
  user: AuthenticatedOAuthUser;
  provider: ReservedOAuthProvider;
  ssoContext: InteractiveOrganizationSsoContext;
}): Promise<boolean> {
  const verified = await verifyOAuthState(input.state);
  if (!input.state || !verified || verified.purpose !== 'provider_install') return false;
  if (verified.userId !== input.user.id) return false;
  const owner = parseOAuthStateOwner(verified.owner);
  if (!owner) return false;
  if (owner.type === 'org') {
    await ensureMemberOrganizationAccess(input.user, owner.id);
    await assertOAuthOrganizationSso(input.ssoContext, owner.id);
  } else if (owner.id !== input.user.id) return false;
  return cancelProviderOAuthAttempt({
    actorUserId: input.user.id,
    owner,
    provider: input.provider,
    state: input.state,
    purpose: 'provider_install',
  });
}

export function buildIntegrationOAuthRedirectPath(
  platform: StandardOAuthPlatform,
  owner: Owner | null | undefined,
  queryParam: string,
  returnTo?: string
): string {
  if (returnTo) {
    return appendIntegrationOAuthRedirectQuery(returnTo, queryParam);
  }

  if (owner?.type === 'org') {
    return `/organizations/${owner.id}/integrations/${platform}?${queryParam}`;
  }

  if (owner?.type === 'user') {
    return `/integrations/${platform}?${queryParam}`;
  }

  return `/integrations?${queryParam}`;
}

export function buildIntegrationOAuthRedirectPathFromOwner(
  platform: StandardOAuthPlatform,
  owner: string | null | undefined,
  queryParam: string,
  returnTo?: string
): string {
  return buildIntegrationOAuthRedirectPath(
    platform,
    owner ? parseOAuthStateOwner(owner) : null,
    queryParam,
    returnTo
  );
}

export async function buildIntegrationOAuthRedirectPathFromState(
  platform: StandardOAuthPlatform,
  state: string | null,
  queryParam: string
): Promise<string> {
  const verified = state ? await verifyOAuthState(state) : null;

  return buildIntegrationOAuthRedirectPathFromOwner(
    platform,
    verified?.owner,
    queryParam,
    verified?.returnTo
  );
}

/**
 * Classifies, reports, and redirects an unexpected OAuth callback failure.
 * Expected organization access denials skip telemetry and surface their denial
 * code; everything else is reported and lands on the shared failure redirect.
 */
export async function handleOAuthCallbackFailure(
  request: NextRequest,
  platform: StandardOAuthPlatform,
  error: unknown,
  source: string
): Promise<Response> {
  const searchParams = request.nextUrl.searchParams;
  const state = searchParams.get('state');
  const denialCode = organizationAccessDenialErrorCode(error);

  if (!denialCode) {
    captureException(error, {
      tags: {
        endpoint: `${platform}/callback`,
        source,
      },
      extra: safeCallbackContext(searchParams),
    });
  }

  const redirectPath = await buildIntegrationOAuthRedirectPathFromState(
    platform,
    state,
    denialCode ? `error=${denialCode}` : 'error=installation_failed'
  );
  return NextResponse.redirect(new URL(redirectPath, APP_URL));
}

export const OrganizationIdSchema = z.uuid();

export function parseOptionalOrganizationId(
  raw: string | null | undefined
): { ok: true; organizationId: string | null } | { ok: false } {
  if (!raw) return { ok: true, organizationId: null };
  const parsed = OrganizationIdSchema.safeParse(raw);
  return parsed.success ? { ok: true, organizationId: parsed.data } : { ok: false };
}

export function invalidOrganizationIdResponse(): Response {
  return NextResponse.json(
    { error: 'Invalid organization ID' },
    { status: 400, headers: { 'Cache-Control': 'no-store' } }
  );
}

export function buildIntegrationOAuthConnectErrorPath(
  platform: OAuthConnectPlatform,
  organizationId: string | null | undefined,
  errorCode: string
): string {
  const queryParam = `error=${encodeURIComponent(errorCode)}`;

  if (organizationId && OrganizationIdSchema.safeParse(organizationId).success) {
    return `/organizations/${organizationId}/integrations/${platform}?${queryParam}`;
  }

  return `/integrations/${platform}?${queryParam}`;
}

export function redirectToSignInForOAuthConnect(
  request: NextRequest,
  callbackPath = `${request.nextUrl.pathname}${request.nextUrl.search}`
): Response {
  const signInUrl = new URL('/users/sign_in', APP_URL);
  signInUrl.searchParams.set('callbackPath', callbackPath);
  return NextResponse.redirect(signInUrl);
}

async function resolveOAuthConnectOwner(
  organizationId: string | null,
  user: AuthenticatedOAuthUser,
  options: ResolveConnectOwnerOptions
): Promise<{ owner: Owner; organizationId: string | null }> {
  if (!organizationId) {
    return {
      owner: { type: 'user', id: user.id },
      organizationId: null,
    };
  }

  const [membership, sso, subscription] = await Promise.allSettled([
    ensureMemberOrganizationAccess(user, organizationId, options.organizationRoles),
    assertOAuthOrganizationSso(options.ssoContext, organizationId),
    options.requireActiveOrganizationSubscription
      ? requireActiveSubscriptionOrTrial(organizationId)
      : undefined,
  ]);
  if (membership.status === 'rejected') throw membership.reason;
  if (sso.status === 'rejected') throw sso.reason;
  if (subscription.status === 'rejected') throw subscription.reason;

  return {
    owner: { type: 'org', id: organizationId },
    organizationId,
  };
}

function parseConnectOrganizationId(
  request: NextRequest,
  organizationIdOverride: string | null | undefined
): { ok: true; organizationId: string | null } | { ok: false } {
  if (organizationIdOverride !== undefined) {
    return parseOptionalOrganizationId(organizationIdOverride);
  }
  return parseOptionalOrganizationId(request.nextUrl.searchParams.get('organizationId'));
}

export async function handleStatefulPlatformOAuthConnect(
  request: NextRequest,
  options: HandleStatefulOAuthConnectOptions
): Promise<Response> {
  const parsed = parseConnectOrganizationId(request, options.organizationId);
  if (!parsed.ok) return invalidOrganizationIdResponse();
  const { organizationId } = parsed;
  try {
    const auth = await getUserFromAuth({ adminOnly: false });
    if (auth.authFailedResponse || !auth.user) {
      return redirectToSignInForOAuthConnect(request);
    }
    const scopeMismatch = signedOrganizationScopeMismatchResponse(auth, organizationId);
    if (scopeMismatch) return scopeMismatch;
    return await startStatefulOAuthConnect(request, {
      ...options,
      organizationId,
      user: auth.user,
      ssoContext: buildInteractiveOrganizationSsoContext(auth),
    });
  } catch (error) {
    return oauthConnectFailure(request, options.platform, error, options.source, organizationId);
  }
}

/**
 * Starts the provider dance for an already-identified caller. The web entry
 * point supplies the web session's user; the app shell supplies the shell
 * session, which keeps the flow inside the shell.
 */
export async function startStatefulOAuthConnect(
  request: NextRequest,
  options: StartStatefulOAuthConnectOptions
): Promise<Response> {
  const {
    user,
    shellSession,
    platform,
    buildOAuthUrl,
    organizationRoles,
    requireActiveOrganizationSubscription,
    ssoContext,
  } = options;
  const parsed = parseConnectOrganizationId(request, options.organizationId);
  if (!parsed.ok) return invalidOrganizationIdResponse();
  const { organizationId } = parsed;
  const { owner } = await resolveOAuthConnectOwner(organizationId, user, {
    organizationRoles,
    requireActiveOrganizationSubscription,
    ssoContext,
  });
  const returnToParam = request.nextUrl.searchParams.get('returnTo');
  const returnTo = shellSession
    ? buildAppShellIntegrationPath(platform, organizationId ?? undefined)
    : returnToParam
      ? validateReturnPath(returnToParam)
      : null;
  const state = await createOAuthState(
    ownerToOAuthStateOwner(owner),
    user.id,
    returnTo ?? undefined,
    {
      provider: platform,
      appShell: shellSession !== undefined,
      ...(platform === 'slack' || platform === 'linear' || platform === 'discord'
        ? { purpose: 'provider_install' as const }
        : {}),
    }
  );
  if (platform === 'slack' || platform === 'linear' || platform === 'discord') {
    await beginProviderOAuthAttempt({
      actorUserId: user.id,
      owner,
      provider: platform,
      state,
      purpose: 'provider_install',
    });
  }

  const response = NextResponse.redirect(buildOAuthUrl(state));
  if (shellSession) {
    await attachAppShellFlowCookie(response, { session: shellSession, state });
  }
  return response;
}

/** Reports a connect that could not start and returns its user-facing reason. */
function reportOAuthConnectFailure(
  platform: string,
  error: unknown,
  source: string,
  organizationId: string | null
): string | null {
  const denialCode = organizationAccessDenialErrorCode(error);
  if (!denialCode) {
    captureException(error, {
      tags: {
        endpoint: `${platform}/connect`,
        source,
      },
      extra: {
        organizationId,
      },
    });
  }

  return denialCode;
}

/**
 * The redirect an aborted connect lands on: the shell page when the shell
 * started it, the full web page otherwise.
 */
function oauthConnectFailure(
  request: NextRequest,
  platform: OAuthConnectPlatform,
  error: unknown,
  source: string,
  organizationId: string | null
): Response {
  const errorCode =
    reportOAuthConnectFailure(platform, error, source, organizationId) ?? 'oauth_init_failed';

  if (request.nextUrl.pathname.startsWith(APP_SHELL_PREFIX)) {
    return appShellConnectFailureRedirect(platform, organizationId, errorCode);
  }

  return NextResponse.redirect(
    new URL(buildIntegrationOAuthConnectErrorPath(platform, organizationId, errorCode), APP_URL)
  );
}

/**
 * The shell's own failure outcome. The shell connect route resolves its session
 * itself, so it cannot use `handleStatefulPlatformOAuthConnect`'s catch and
 * calls this instead: an error becomes the shell page that renders the reason,
 * never a framework error page.
 */
export function respondToAppShellOAuthConnectFailure(
  request: NextRequest,
  platform: string,
  error: unknown,
  source: string
): Response {
  const parsed = parseOptionalOrganizationId(request.nextUrl.searchParams.get('organizationId'));
  if (!parsed.ok) return invalidOrganizationIdResponse();
  const { organizationId } = parsed;
  const errorCode =
    reportOAuthConnectFailure(platform, error, source, organizationId) ?? 'oauth_init_failed';
  return appShellConnectFailureRedirect(platform, organizationId, errorCode);
}

function appShellConnectFailureRedirect(
  platform: string,
  organizationId: string | null | undefined,
  errorCode: string
): Response {
  return appShellRedirect(
    appendIntegrationOAuthRedirectQuery(
      buildAppShellIntegrationPath(platform, organizationId ?? undefined),
      `error=${encodeURIComponent(errorCode)}`
    )
  );
}

type AuthenticatedOAuthResponse = Extract<GetAuthResponse, { authFailedResponse: null }>;

/**
 * Builds the organization SSO context from an authenticated request's
 * verified credential. Browser and legacy-bearer credentials always carry
 * `browserSso` (possibly empty) so `assertOrganizationSso` enforces live
 * organization policy instead of silently skipping it.
 */
export function buildInteractiveOrganizationSsoContext(
  auth: AuthenticatedOAuthResponse
): InteractiveOrganizationSsoContext {
  return {
    ...(auth.userBearerFamily !== undefined && {
      userBearerFamily: auth.userBearerFamily,
    }),
    ...(auth.utsInteractiveSso !== undefined && {
      utsInteractiveSso: auth.utsInteractiveSso,
    }),
    ...(auth.signedOrganizationId !== undefined && {
      signedOrganizationId: auth.signedOrganizationId,
    }),
    ...(auth.userBearerFamily !== 'uts' && {
      browserSso: browserSsoFromProvenance(auth),
    }),
  };
}

export type OAuthCallbackActor =
  | { status: 'web_session'; user: AuthenticatedOAuthUser; auth: AuthenticatedOAuthResponse }
  | {
      status: 'app_shell';
      user: AuthenticatedOAuthUser;
      /** Undefined for legacy pepper-only shell sessions; an object (possibly empty) for UTS-backed sessions. */
      browserSso?: InteractiveOrganizationSsoContext['browserSso'];
    }
  | { status: 'unauthenticated' };

/**
 * Builds an interactive SSO context from verified browser SSO provenance.
 * Legacy pepper-only app-shell sessions (`undefined`) map to `{ browserSso: {} }`
 * so SSO-required organizations fail closed while non-SSO organizations stay
 * admitted.
 */
export function buildBrowserSsoContext(
  browserSso: InteractiveOrganizationSsoContext['browserSso']
): InteractiveOrganizationSsoContext {
  return { browserSso: browserSso ?? {} };
}

/** The interactive SSO context for an authenticated OAuth callback actor. */
export function oauthCallbackActorSsoContext(
  actor: OAuthCallbackActor
): InteractiveOrganizationSsoContext {
  if (actor.status === 'web_session') return buildInteractiveOrganizationSsoContext(actor.auth);
  if (actor.status === 'app_shell') return buildBrowserSsoContext(actor.browserSso);
  return { browserSso: {} };
}

/**
 * Who is completing this OAuth callback.
 *
 * Shell state requires the matching flow cookie and its still-current session
 * binding. A full web session is only an actor for flows started on the web.
 */
export async function resolveOAuthCallbackActor(input: {
  request: NextRequest;
  rawState: string | null;
  verified: { userId: string; appShell?: boolean } | null;
}): Promise<OAuthCallbackActor> {
  if (!input.verified?.appShell) {
    const auth = await getUserFromAuth({ adminOnly: false });
    if (auth.authFailedResponse) return { status: 'unauthenticated' };
    return { status: 'web_session', user: auth.user, auth };
  }
  if (!input.rawState) return { status: 'unauthenticated' };

  const flow = await verifyAppShellFlowToken(input.request, input.rawState);
  if (!flow || flow.userId !== input.verified.userId) return { status: 'unauthenticated' };

  const lookup = await loadAppShellUser(flow, {
    cookieHeader: input.request.headers.get('cookie'),
  });
  return lookup.status === 'active'
    ? {
        status: 'app_shell',
        user: lookup.user,
        ...(lookup.browserSso === undefined ? {} : { browserSso: lookup.browserSso }),
      }
    : { status: 'unauthenticated' };
}

/**
 * Where a failed OAuth callback lands. A browser that carries the shell's flow
 * cookie gets the shell's terminal page instead of the full web app's hub.
 */
export function oauthCallbackRedirectPath(request: NextRequest, webPath: string): string {
  if (request.cookies.has(APP_SHELL_FLOW_COOKIE)) return `${APP_SHELL_PREFIX}/expired`;
  return webPath;
}
