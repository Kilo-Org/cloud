import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import type { User } from '@kilocode/db/schema';
import { captureException } from '@sentry/nextjs';
import { buildGitLabOAuthUrl } from '@/lib/integrations/platforms/gitlab/adapter';
import { createGitLabOAuthState } from '@/lib/integrations/platforms/gitlab/oauth-state';
import {
  isDefaultGitLabInstanceUrl,
  normalizeGitLabInstanceUrl,
} from '@/lib/integrations/platforms/gitlab/instance-url';
import { storeGitLabOAuthCredentials } from '@/lib/integrations/platforms/gitlab/oauth-credentials';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';
import {
  appendIntegrationOAuthRedirectQuery,
  assertOAuthOrganizationSso,
  buildIntegrationOAuthConnectErrorPath,
  buildInteractiveOrganizationSsoContext,
  organizationAccessDenialErrorCode,
  OrganizationIdSchema,
  invalidOrganizationIdResponse,
  parseOptionalOrganizationId,
  redirectToSignInForOAuthConnect,
  signedOrganizationScopeMismatchResponse,
  type SignedOrganizationScopeCredential,
} from '@/lib/integrations/oauth/common';
import type { InteractiveOrganizationSsoContext } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  APP_SHELL_FLOW_COOKIE,
  appShellFlowCookieOptions,
  createAppShellFlowToken,
} from '@/lib/integrations/oauth/app-shell-flow';
import { APP_SHELL_PREFIX, buildAppShellIntegrationPath } from '@/lib/app-shell/shell-paths';
import { appShellRedirect } from '@/lib/app-shell/redirect';
import type { AppShellSession } from '@/lib/app-shell/session';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import type { Owner } from '@/lib/integrations/core/types';

type AuthenticatedOAuthUser = User;

const GitLabOAuthConnectPostBodySchema = z.object({
  organizationId: OrganizationIdSchema.optional(),
  instanceUrl: z.string().max(2048).optional(),
  clientId: z.string().max(512).optional(),
  clientSecret: z.string().max(512).optional(),
  returnTo: z.string().max(2048).optional(),
});

type GitLabOAuthConnectOptions = {
  organizationId: string | null;
  instanceUrl?: string;
  clientId?: string;
  clientSecret?: string;
  returnTo?: string | null;
  /** Set when the app shell started the flow; see `VerifiedOAuthState.appShell`. */
  appShell?: boolean;
  /** Verified interactive SSO context of the caller. */
  ssoContext: InteractiveOrganizationSsoContext;
};

type GitLabConnectCaller = {
  user: AuthenticatedOAuthUser;
  /** Present only for a web session; the app shell has no signed tenant credential. */
  credential?: SignedOrganizationScopeCredential;
  /** The app shell supplies its own session, and every redirect stays on its page. */
  shellSession?: AppShellSession;
  /** Verified interactive SSO context of the caller. */
  ssoContext: InteractiveOrganizationSsoContext;
};

/**
 * GitLab OAuth Connect
 *
 * Initiates the GitLab OAuth authorization flow.
 * Redirects the user to GitLab's authorization page.
 *
 * Query parameters:
 * - organizationId: (optional) Organization ID for org-owned integrations
 * - instanceUrl: (optional) Self-hosted GitLab instance URL
 * - returnTo: (optional) Relative path to return to after OAuth
 */
export async function handleGitLabOAuthConnect(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const parsed = parseOptionalOrganizationId(searchParams.get('organizationId'));
  if (!parsed.ok) return invalidOrganizationIdResponse();
  const { organizationId } = parsed;

  try {
    const auth = await getUserFromAuth({ adminOnly: false });
    if (auth.authFailedResponse) {
      const hasLegacyQueryCredentials =
        searchParams.has('clientId') || searchParams.has('clientSecret');

      return redirectToSignInForOAuthConnect(
        request,
        hasLegacyQueryCredentials ? buildGitLabDetailCallbackPath(organizationId) : undefined
      );
    }
    const scopeMismatch = signedOrganizationScopeMismatchResponse(auth, organizationId);
    if (scopeMismatch) return scopeMismatch;

    return await startGitLabOAuthConnect(request, {
      user: auth.user,
      ssoContext: buildInteractiveOrganizationSsoContext(auth),
    });
  } catch (error) {
    return gitLabConnectFailure(request, error);
  }
}

/**
 * Starts the GitLab dance for an already-identified caller. The web entry point
 * supplies the web session's user; the app shell supplies its own session and
 * that session pins the callback to the shell page.
 */
export async function startGitLabOAuthConnect(
  request: NextRequest,
  { user, shellSession, ssoContext }: GitLabConnectCaller
): Promise<Response> {
  const searchParams = request.nextUrl.searchParams;
  const parsed = parseOptionalOrganizationId(searchParams.get('organizationId'));
  if (!parsed.ok) return invalidOrganizationIdResponse();
  const { organizationId } = parsed;
  const instanceUrl = searchParams.get('instanceUrl') || undefined;
  const returnToParam = searchParams.get('returnTo') || undefined;
  const returnTo = shellSession
    ? buildAppShellIntegrationPath(PLATFORM.GITLAB, organizationId ?? undefined)
    : returnToParam
      ? validateReturnPath(returnToParam)
      : null;

  const { url, state } = await buildGitLabConnectOAuthUrl(user, {
    organizationId,
    instanceUrl,
    returnTo,
    appShell: shellSession !== undefined,
    ssoContext,
  });

  const response = NextResponse.redirect(url);
  if (shellSession) {
    response.cookies.set(
      APP_SHELL_FLOW_COOKIE,
      await createAppShellFlowToken({
        session: shellSession,
        state,
      }),
      appShellFlowCookieOptions()
    );
  }
  return response;
}

/** The redirect an aborted connect lands on: the shell page when the shell started it. */
function gitLabConnectFailure(request: NextRequest, error: unknown): Response {
  const parsed = parseOptionalOrganizationId(request.nextUrl.searchParams.get('organizationId'));
  if (!parsed.ok) return invalidOrganizationIdResponse();
  const { organizationId } = parsed;
  console.error('Error initiating GitLab OAuth:', error);

  const denialCode = organizationAccessDenialErrorCode(error);
  if (!denialCode) {
    captureException(error, {
      tags: {
        endpoint: 'gitlab/connect',
        source: 'gitlab_oauth',
      },
    });
  }

  const errorCode = denialCode ?? 'oauth_init_failed';
  if (request.nextUrl.pathname.startsWith(APP_SHELL_PREFIX)) {
    return appShellRedirect(
      appendIntegrationOAuthRedirectQuery(
        buildAppShellIntegrationPath(PLATFORM.GITLAB, organizationId ?? undefined),
        `error=${encodeURIComponent(errorCode)}`
      )
    );
  }

  return NextResponse.redirect(
    new URL(
      buildIntegrationOAuthConnectErrorPath(PLATFORM.GITLAB, organizationId, errorCode),
      APP_URL
    )
  );
}

export async function handleGitLabOAuthConnectPost(request: NextRequest): Promise<Response> {
  try {
    const auth = await getUserFromAuth({ adminOnly: false });
    if (auth.authFailedResponse) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    return await startGitLabOAuthConnectPost(request, {
      user: auth.user,
      credential: auth,
      ssoContext: buildInteractiveOrganizationSsoContext(auth),
    });
  } catch (error) {
    return gitLabConnectPostFailure(error, { organizationId: null, hasCustomCredentials: false });
  }
}

/**
 * The self-hosted GitLab connect the shell can call: same body, but the caller
 * is the shell session and the state it mints stays inside the shell.
 */
export async function startGitLabOAuthConnectPost(
  request: NextRequest,
  { user, credential, shellSession, ssoContext }: GitLabConnectCaller
): Promise<Response> {
  let organizationId: string | null = null;
  let hasCustomCredentials = false;

  try {
    const rawBody = await request.json().catch(() => null);
    const parsedBody = GitLabOAuthConnectPostBodySchema.safeParse(rawBody);

    if (!parsedBody.success) {
      if (parsedBody.error.issues.some(issue => issue.path[0] === 'organizationId')) {
        return invalidOrganizationIdResponse();
      }
      return NextResponse.json({ error: 'Invalid GitLab OAuth request' }, { status: 400 });
    }

    const { instanceUrl, clientId, clientSecret, returnTo: rawReturnTo } = parsedBody.data;
    organizationId = parsedBody.data.organizationId ?? null;
    hasCustomCredentials = Boolean(clientId && clientSecret);
    if (credential) {
      const scopeMismatch = signedOrganizationScopeMismatchResponse(credential, organizationId);
      if (scopeMismatch) return scopeMismatch;
    }
    const returnTo = shellSession
      ? buildAppShellIntegrationPath(PLATFORM.GITLAB, organizationId ?? undefined)
      : rawReturnTo
        ? validateReturnPath(rawReturnTo)
        : null;

    const { url, state } = await buildGitLabConnectOAuthUrl(user, {
      organizationId,
      instanceUrl,
      clientId,
      clientSecret,
      returnTo,
      appShell: shellSession !== undefined,
      ssoContext,
    });

    const response = NextResponse.json({ url });
    if (shellSession) {
      response.cookies.set(
        APP_SHELL_FLOW_COOKIE,
        await createAppShellFlowToken({
          session: shellSession,
          state,
        }),
        appShellFlowCookieOptions()
      );
    }
    return response;
  } catch (error) {
    return gitLabConnectPostFailure(error, {
      organizationId,
      hasCustomCredentials,
    });
  }
}

function gitLabConnectPostFailure(
  error: unknown,
  context: { organizationId: string | null; hasCustomCredentials: boolean }
): Response {
  console.error('Error initiating GitLab OAuth:', error);

  const denialCode = organizationAccessDenialErrorCode(error);
  if (!denialCode) {
    captureException(error, {
      tags: {
        endpoint: 'gitlab/connect',
        source: 'gitlab_oauth',
      },
      extra: context,
    });
  }

  if (denialCode) {
    return NextResponse.json({ error: denialCode }, { status: 403 });
  }

  return NextResponse.json({ error: 'oauth_init_failed' }, { status: 500 });
}

function buildGitLabDetailCallbackPath(organizationId: string | null): string {
  if (organizationId && OrganizationIdSchema.safeParse(organizationId).success) {
    return `/organizations/${organizationId}/integrations/gitlab`;
  }

  return '/integrations/gitlab';
}

async function buildGitLabConnectOAuthUrl(
  user: AuthenticatedOAuthUser,
  {
    organizationId,
    instanceUrl,
    clientId,
    clientSecret,
    returnTo,
    appShell,
    ssoContext,
  }: GitLabOAuthConnectOptions
): Promise<{ url: string; state: string }> {
  const owner = await resolveGitLabOAuthOwner(user, organizationId, ssoContext);
  const customCredentials = clientId && clientSecret ? { clientId, clientSecret } : undefined;
  const normalizedInstanceUrl = instanceUrl ? normalizeGitLabInstanceUrl(instanceUrl) : undefined;
  const usesCustomInstance =
    !!normalizedInstanceUrl && !isDefaultGitLabInstanceUrl(normalizedInstanceUrl);

  if (usesCustomInstance && !customCredentials) {
    throw new Error('Custom GitLab OAuth credentials are required for self-hosted instances');
  }

  const customCredentialsRef = customCredentials
    ? await storeGitLabOAuthCredentials(customCredentials)
    : undefined;

  if (customCredentials && !customCredentialsRef) {
    throw new Error('GitLab OAuth credentials cache is unavailable');
  }

  const statePayload = {
    owner,
    ...(usesCustomInstance ? { instanceUrl: normalizedInstanceUrl } : {}),
    ...(customCredentialsRef ? { customCredentialsRef } : {}),
    ...(returnTo ? { returnTo } : {}),
  };
  // The web entry point has no shell to pin; passing the option only for a shell
  // start keeps the signed payload of a plain web connect identical.
  const state = appShell
    ? await createGitLabOAuthState(statePayload, user.id, { appShell: true })
    : await createGitLabOAuthState(statePayload, user.id);

  return {
    url: buildGitLabOAuthUrl(state, normalizedInstanceUrl, customCredentials),
    state,
  };
}

async function resolveGitLabOAuthOwner(
  user: AuthenticatedOAuthUser,
  organizationId: string | null,
  ssoContext: InteractiveOrganizationSsoContext
): Promise<Owner> {
  if (!organizationId) {
    return { type: 'user', id: user.id };
  }

  // The stored credential is the organization's shared GitLab authorisation, so
  // binding it is a billing-scoped action whether or not a connection already
  // exists. Asking for the same role set on every start keeps the decision
  // independent of the current row state. Binding a credential is
  // membership-only: a staff or support grant never stands in.
  const [membership, sso] = await Promise.allSettled([
    ensureMemberOrganizationAccess(user, organizationId, ORGANIZATION_BILLING_ROLES),
    assertOAuthOrganizationSso(ssoContext, organizationId),
  ]);
  if (membership.status === 'rejected') throw membership.reason;
  if (sso.status === 'rejected') throw sso.reason;
  return { type: 'org', id: organizationId };
}
