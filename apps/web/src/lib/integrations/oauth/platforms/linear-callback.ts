import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { TRPCError } from '@trpc/server';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  assertSignedOrganizationScope,
  ensureMemberOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { captureException, captureMessage } from '@sentry/nextjs';
import { safeCallbackContext } from '@/lib/integrations/oauth/callback-safety';
import {
  exchangeLinearOAuthCode,
  fetchLinearOAuthIdentity,
  getConflictingLinearInstallation,
  LinearWorkspaceAlreadyConnectedError,
  type LinearOAuthIdentity,
  type PreviousLinearWorkspace,
  retirePreviousLinearWorkspace,
  revokeLinearToken,
  upsertLinearInstallation,
} from '@/lib/integrations/linear-service';
import { verifyOAuthState } from '@/lib/integrations/oauth-state';
import {
  assertOAuthOrganizationSso,
  buildInteractiveOrganizationSsoContext,
  oauthCallbackActorSsoContext,
  oauthCallbackRedirectPath,
  resolveOAuthCallbackActor,
} from '@/lib/integrations/oauth/common';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getBot } from '@/lib/bot';
import { linearLinkPepperDigest, linkKiloUser, unlinkTeamKiloUsers } from '@/lib/bot-identity';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  type VerifiedLinearBotLinkState,
  verifyLinearBotLinkState,
} from '@/lib/bot/linear-link-state';
import {
  canKiloUserAccessPlatformIntegration,
  getPlatformIntegrationById,
  isBotUserAccountAvailable,
} from '@/lib/bot/platform-helpers';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isWebSessionCurrent } from '@kilocode/web-shared/lib/web-session-revocation';
import { getBotPlatform } from '@/lib/bot/platforms';
import {
  appendIntegrationOAuthRedirectQuery,
  buildIntegrationOAuthRedirectPath,
  buildIntegrationOAuthRedirectPathFromOwner,
  parseOAuthStateOwner,
  cancelMissingCodeProviderOAuthAttempt,
  organizationAccessDenialErrorCode,
} from '@/lib/integrations/oauth/common';
import { consumeProviderOAuthAttempt } from '@/lib/integrations/provider-oauth-attempts';
import { withWorkspaceInstallationLock } from '@/lib/integrations/oauth/workspace-installation-lock';
import { restoreProviderInstallation } from '@/lib/integrations/oauth/provider-installation-restore';
import { getDefaultAllowedModel } from '@/lib/slack-bot/model-allow-list';
import { DEFAULT_BOT_MODEL } from '@/lib/bot/constants';

function htmlPage(title: string, message: string, status = 200): Response {
  return new Response(
    `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${title}</title></head>
<body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<div style="text-align:center">
  <h1>${title}</h1>
  <p>${message}</p>
</div>
</body></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8' } }
  );
}

/**
 * Handle the Linear bot account-link callback. The state was signed by
 * `/linear/link` and carries the Kilo user id, the platform integration
 * id, and the Linear organization id we expect the OAuth viewer to
 * belong to. The clicker's Linear identity comes exclusively from
 * `viewer { id }` queried with the freshly-issued user-actor token —
 * never from the URL — so the original Linear comment author cannot be
 * impersonated by another workspace member.
 */
async function handleLinearBotLinkCallback(
  request: NextRequest,
  user: { id: string },
  auth: Extract<GetAuthResponse, { authFailedResponse: null }>,
  state: VerifiedLinearBotLinkState
): Promise<Response> {
  const searchParams = request.nextUrl.searchParams;
  const error = searchParams.get('error');
  const code = searchParams.get('code');

  if (error) {
    // Don't echo the raw `error` value into the HTML body — it's a third-party-
    // controlled string and `htmlPage` does not escape its message argument.
    // The raw value is logged to Sentry for debugging.
    captureMessage('Linear bot-link OAuth error', {
      level: 'warning',
      tags: { endpoint: 'linear/callback', source: 'linear_bot_link' },
      extra: { error },
    });
    return htmlPage(
      'Link Failed',
      'Linear returned an OAuth error. Please return to Linear and try again.',
      400
    );
  }

  if (!code) {
    return htmlPage(
      'Link Failed',
      'Linear did not return an authorization code. Please try again.',
      400
    );
  }

  if (state.userId !== user.id) {
    return htmlPage(
      'Link Failed',
      'This Linear link request was started by another Kilo user.',
      403
    );
  }

  const integration = await getPlatformIntegrationById(state.platformIntegrationId).catch(
    () => null
  );

  if (!integration) {
    return htmlPage('Link Failed', 'No matching Linear integration was found.', 404);
  }

  if (
    integration.platform !== PLATFORM.LINEAR ||
    integration.platform_installation_id !== state.organizationId
  ) {
    return htmlPage('Link Failed', 'No matching Linear integration was found.', 404);
  }

  try {
    assertSignedOrganizationScope(auth, integration.owned_by_organization_id);
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    if (error.code === 'FORBIDDEN') {
      return htmlPage('Link Failed', error.message, 403);
    }
    throw error;
  }

  if (!(await getBotPlatform(PLATFORM.LINEAR)).isEnabledForBot(integration)) {
    return htmlPage('Link Unavailable', 'Linear linking is not enabled for this integration.', 404);
  }

  if (!(await canKiloUserAccessPlatformIntegration(integration, user.id))) {
    return htmlPage('Link Failed', 'You do not have access to this Linear integration.', 403);
  }

  const liveUser = await findUserById(user.id).catch(() => null);
  if (!liveUser || !isBotUserAccountAvailable(liveUser)) {
    return htmlPage('Link Failed', 'Your Kilo account is unavailable.', 403);
  }
  if (
    auth.webSessionPepper !== undefined &&
    !isWebSessionCurrent(auth.webSessionPepper, liveUser)
  ) {
    return htmlPage(
      'Link Failed',
      'Your sign-in session is no longer current. Please sign in again and retry.',
      403
    );
  }

  const interactiveSsoContext = buildInteractiveOrganizationSsoContext(auth);
  if (integration.owned_by_organization_id) {
    try {
      await assertOrganizationSso(interactiveSsoContext, integration.owned_by_organization_id);
    } catch (error) {
      if (!(error instanceof TRPCError)) throw error;
      if (error.code === 'FORBIDDEN') {
        return htmlPage('SSO Required', error.message, 403);
      }
      if (error.code === 'SERVICE_UNAVAILABLE') {
        return htmlPage('Link Unavailable', error.message, 503);
      }
      throw error;
    }
  }

  const tokenResponse = await exchangeLinearOAuthCode(code);
  const accessToken = tokenResponse.accessToken;
  const refreshToken = tokenResponse.refreshToken;

  try {
    const identity: LinearOAuthIdentity = await fetchLinearOAuthIdentity(accessToken);

    if (identity.organizationId !== state.organizationId) {
      // The clicker authenticated against a different Linear workspace than
      // the one the link token was issued for.
      return htmlPage(
        'Link Failed',
        'You signed into a different Linear workspace than the one this link was issued for.',
        403
      );
    }

    const bot = await getBot(PLATFORM.LINEAR);
    await bot.initialize();
    await linkKiloUser(
      bot.getState(),
      {
        platform: PLATFORM.LINEAR,
        teamId: identity.organizationId,
        userId: identity.viewerId,
      },
      user.id,
      {
        platformIntegrationId: integration.id,
        organizationId: identity.organizationId,
        pepperDigest: linearLinkPepperDigest(
          liveUser.web_session_pepper,
          liveUser.api_token_pepper
        ),
        ssoProof: {
          ...(interactiveSsoContext.browserSso?.ssoOrganizationId !== undefined && {
            kiloSourceOrganizationId: interactiveSsoContext.browserSso.ssoOrganizationId,
          }),
          ...(interactiveSsoContext.browserSso?.workosOrganizationId !== undefined && {
            workosOrganizationId: interactiveSsoContext.browserSso.workosOrganizationId,
          }),
        },
      }
    );

    return htmlPage(
      'Linear account linked',
      'Your Linear account has been linked to your Kilo account.<br>You can return to Linear and mention Kilo again.'
    );
  } finally {
    // Best-effort revoke of every transient token Linear handed back. We
    // only need these tokens as proof-of-workspace-membership; they serve
    // no purpose once we've read `viewer { id, organization { id } }`. Run
    // in `finally` so a failure in `bot.initialize()` / `linkKiloUser()` (or
    // anywhere else after the exchange) still drops the proof tokens.
    // Failures are already logged by `revokeLinearToken`; do not fail the
    // page on them.
    await revokeLinearToken(accessToken, 'access_token');
    if (refreshToken) {
      await revokeLinearToken(refreshToken, 'refresh_token');
    }
  }
}

/**
 * Linear OAuth callback.
 */
export async function handleLinearOAuthCallback(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const state = searchParams.get('state');

    // Verify the state signature once up-front so subsequent redirects can
    // reuse the resulting owner string without re-running HMAC verification
    // on every error branch.
    const verified = state ? await verifyOAuthState(state) : null;

    // The caller is the web session, or — only for a state the app shell
    // minted — the shell's signed state plus its flow cookie.
    const actor = await resolveOAuthCallbackActor({ request, rawState: state, verified });
    if (actor.status === 'unauthenticated') {
      return NextResponse.redirect(
        new URL(oauthCallbackRedirectPath(request, '/users/sign_in'), APP_URL)
      );
    }
    const user = actor.user;
    const ssoContext = oauthCallbackActorSsoContext(actor);

    // Bot-link branch: dispatch on the discriminator-bearing state shape
    // BEFORE running install-flow logic. The two HMACs are over different
    // payload shapes, so verifyOAuthState returns null for bot-link states
    // and verifyLinearBotLinkState returns null for install states. A bot link
    // is always a web flow, so it needs a real web session.
    const botLinkState = await verifyLinearBotLinkState(state);
    if (botLinkState) {
      if (actor.status !== 'web_session') {
        return NextResponse.redirect(
          new URL(oauthCallbackRedirectPath(request, '/integrations?error=unauthorized'), APP_URL)
        );
      }
      return await handleLinearBotLinkCallback(request, user, actor.auth, botLinkState);
    }

    const code = searchParams.get('code');
    const error = searchParams.get('error');
    const verifiedOwner = verified?.owner ?? null;
    const verifiedOwnerParsed = verifiedOwner ? parseOAuthStateOwner(verifiedOwner) : null;

    if (actor.status === 'web_session') {
      try {
        assertSignedOrganizationScope(
          actor.auth,
          verifiedOwnerParsed?.type === 'org' ? verifiedOwnerParsed.id : undefined
        );
      } catch (error) {
        if (!(error instanceof TRPCError)) throw error;
        if (error.code === 'FORBIDDEN') {
          return NextResponse.redirect(
            new URL(oauthCallbackRedirectPath(request, '/integrations?error=unauthorized'), APP_URL)
          );
        }
        throw error;
      }
    }

    if (error) {
      await cancelMissingCodeProviderOAuthAttempt({
        state,
        user,
        provider: 'linear',
        ssoContext,
      });
      captureMessage('Linear OAuth error', {
        level: 'warning',
        tags: { endpoint: 'linear/callback', source: 'linear_oauth' },
        extra: { error, ...safeCallbackContext(searchParams) },
      });
      return NextResponse.redirect(
        new URL(
          buildIntegrationOAuthRedirectPathFromOwner(
            PLATFORM.LINEAR,
            verifiedOwner,
            `error=${encodeURIComponent(error)}`,
            verified?.returnTo
          ),
          APP_URL
        )
      );
    }

    if (!code) {
      await cancelMissingCodeProviderOAuthAttempt({
        state,
        user,
        provider: 'linear',
        ssoContext,
      });
      captureMessage('Linear callback missing code', {
        level: 'warning',
        tags: { endpoint: 'linear/callback', source: 'linear_oauth' },
        extra: safeCallbackContext(searchParams),
      });
      return NextResponse.redirect(
        new URL(
          buildIntegrationOAuthRedirectPathFromOwner(
            PLATFORM.LINEAR,
            verifiedOwner,
            'error=missing_code',
            verified?.returnTo
          ),
          APP_URL
        )
      );
    }

    if (!state || !verified) {
      captureMessage('Linear callback invalid or tampered state signature', {
        level: 'warning',
        tags: { endpoint: 'linear/callback', source: 'linear_oauth' },
        extra: safeCallbackContext(searchParams),
      });
      return NextResponse.redirect(
        new URL(oauthCallbackRedirectPath(request, '/integrations?error=invalid_state'), APP_URL)
      );
    }

    if (verified.userId !== user.id) {
      captureMessage('Linear callback user mismatch (possible CSRF)', {
        level: 'warning',
        tags: { endpoint: 'linear/callback', source: 'linear_oauth' },
        extra: { stateUserId: verified.userId, sessionUserId: user.id },
      });
      return NextResponse.redirect(
        new URL(oauthCallbackRedirectPath(request, '/integrations?error=unauthorized'), APP_URL)
      );
    }

    const ownerStr = verified.owner;
    const owner = parseOAuthStateOwner(ownerStr);
    if (!owner) {
      captureMessage('Linear callback missing or invalid owner in state', {
        level: 'warning',
        tags: { endpoint: 'linear/callback', source: 'linear_oauth' },
        extra: { code: '***', owner: ownerStr },
      });
      return NextResponse.redirect(
        new URL(oauthCallbackRedirectPath(request, '/integrations?error=invalid_state'), APP_URL)
      );
    }

    // An organization connection carries a shared bot token and model policy, and
    // completing an install can move the connection to another workspace, so this
    // completion requires the organization role that governs the integration.
    if (owner.type === 'org') {
      await ensureMemberOrganizationAccess(user, owner.id, ORGANIZATION_MANAGE_ROLES);
      await assertOAuthOrganizationSso(ssoContext, owner.id);
    } else if (user.id !== owner.id) {
      return NextResponse.redirect(
        new URL(oauthCallbackRedirectPath(request, '/integrations?error=unauthorized'), APP_URL)
      );
    }

    if (verified.provider !== PLATFORM.LINEAR || verified.purpose !== 'provider_install') {
      return NextResponse.redirect(
        new URL(oauthCallbackRedirectPath(request, '/integrations?error=invalid_state'), APP_URL)
      );
    }

    if (
      verified.purpose === 'provider_install' &&
      !(await consumeProviderOAuthAttempt({
        actorUserId: user.id,
        owner,
        provider: 'linear',
        state,
        purpose: 'provider_install',
      }))
    ) {
      throw new Error('Linear OAuth attempt is invalid, expired, or already used');
    }

    const bot = await getBot(PLATFORM.LINEAR);
    await bot.initialize();
    const linearAdapter = bot.getAdapter('linear');

    const { accessToken, refreshToken, expiresIn } = await exchangeLinearOAuthCode(code);
    const identity = await fetchLinearOAuthIdentity(accessToken);
    const organizationId = identity.organizationId;
    // Resolve the owner's model policy before taking the workspace locks, so the
    // transaction only performs the ownership check and the integration write.
    const defaultModel =
      owner.type === 'org'
        ? await getDefaultAllowedModel(owner.id, DEFAULT_BOT_MODEL)
        : DEFAULT_BOT_MODEL;

    const conflictRedirect = NextResponse.redirect(
      new URL(
        buildIntegrationOAuthRedirectPathFromOwner(
          PLATFORM.LINEAR,
          verifiedOwner,
          'error=workspace_already_connected',
          verified?.returnTo
        ),
        APP_URL
      )
    );

    const install = await withWorkspaceInstallationLock(
      PLATFORM.LINEAR,
      owner,
      organizationId,
      async tx => {
        const conflicting = await getConflictingLinearInstallation(owner, organizationId, tx);
        if (conflicting) {
          return { response: conflictRedirect, previousWorkspace: null };
        }

        const previousInstallation = await linearAdapter.getInstallation(organizationId);

        await linearAdapter.setInstallation(organizationId, {
          accessToken,
          botUserId: identity.viewerId,
          expiresAt: expiresIn === null ? null : Date.now() + expiresIn * 1000,
          organizationId,
          ...(refreshToken ? { refreshToken } : {}),
        });

        const workspaceName = identity.organizationName ?? organizationId;

        let previousWorkspace: PreviousLinearWorkspace | null = null;
        try {
          const result = await upsertLinearInstallation(
            {
              owner,
              organizationId,
              organizationName: workspaceName,
              botUserId: identity.viewerId,
            },
            {
              getChatSdkAccessToken: async id =>
                (await linearAdapter.getInstallation(id))?.accessToken ?? null,
              defaultModel,
            },
            tx
          );
          previousWorkspace = result.previousWorkspace;
        } catch (error) {
          // The installation store is not part of the database transaction, so a
          // rolled-back write must put back what this install replaced.
          await restoreProviderInstallation({
            provider: 'linear',
            previousInstallation,
            setInstallation: restored => linearAdapter.setInstallation(organizationId, restored),
            deleteInstallation: () => linearAdapter.deleteInstallation(organizationId),
          });

          if (error instanceof LinearWorkspaceAlreadyConnectedError) {
            return { response: conflictRedirect, previousWorkspace: null };
          }
          throw error;
        }

        const successPath = verified.returnTo
          ? appendIntegrationOAuthRedirectQuery(verified.returnTo, 'success=linear_installed')
          : buildIntegrationOAuthRedirectPath(PLATFORM.LINEAR, owner, 'success=installed');

        return {
          response: NextResponse.redirect(new URL(successPath, APP_URL)),
          previousWorkspace,
        };
      }
    );

    // The workspace this install replaces is retired only after the connection
    // write has committed, giving the two writes one outcome.
    if (install.previousWorkspace) {
      await retirePreviousLinearWorkspace(install.previousWorkspace, {
        deleteChatSdkInstallation: id => linearAdapter.deleteInstallation(id),
        deleteChatSdkIdentityCache: async id => {
          await unlinkTeamKiloUsers(bot.getState(), PLATFORM.LINEAR, id);
        },
      });
    }

    return install.response;
  } catch (error) {
    const searchParams = request.nextUrl.searchParams;
    const state = searchParams.get('state');
    const verified = state ? await verifyOAuthState(state) : null;

    const denialCode = organizationAccessDenialErrorCode(error);
    if (denialCode) {
      return NextResponse.redirect(
        new URL(
          buildIntegrationOAuthRedirectPathFromOwner(
            PLATFORM.LINEAR,
            verified?.owner,
            `error=${denialCode}`,
            verified?.returnTo
          ),
          APP_URL
        )
      );
    }

    captureException(error, {
      tags: {
        endpoint: 'linear/callback',
        source: 'linear_oauth',
      },
      extra: safeCallbackContext(searchParams),
    });

    return NextResponse.redirect(
      new URL(
        buildIntegrationOAuthRedirectPathFromOwner(
          PLATFORM.LINEAR,
          verified?.owner,
          'error=installation_failed',
          verified?.returnTo
        ),
        APP_URL
      )
    );
  }
}
