import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { captureException, captureMessage } from '@sentry/nextjs';
import { safeCallbackContext } from '@/lib/integrations/oauth/callback-safety';
import {
  exchangeSlackOAuthCode,
  getConflictingSlackInstallation,
  invalidateSlackBotTokenCache,
  prepareSlackInstallation,
  reconcileSlackAdapterInstallation,
  type SlackAdapterInstallationStore,
  SLACK_ADAPTER_SYNC_DEADLINE_MESSAGE,
  SlackWorkspaceAlreadyConnectedError,
  upsertSlackInstallation,
} from '@/lib/integrations/slack-service';
import { withTimeout } from '@kilocode/worker-utils/timeout';
import { retryStaleCredentialSeal } from '@/lib/gcp/kms-envelope';
import { verifyOAuthState } from '@/lib/integrations/oauth-state';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getBot } from '@/lib/bot';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  appendIntegrationOAuthRedirectQuery,
  buildIntegrationOAuthRedirectPath,
  buildIntegrationOAuthRedirectPathFromState,
  oauthCallbackRedirectPath,
  parseOAuthStateOwner,
  resolveOAuthCallbackActor,
  cancelMissingCodeProviderOAuthAttempt,
  assertOAuthOrganizationSso,
  oauthCallbackActorSsoContext,
  organizationAccessDenialErrorCode,
  signedOrganizationScopeMismatchResponse,
} from '@/lib/integrations/oauth/common';
import { consumeProviderOAuthAttempt } from '@/lib/integrations/provider-oauth-attempts';
import { withWorkspaceInstallationLock } from '@/lib/integrations/oauth/workspace-installation-lock';
import { getDefaultAllowedModel } from '@/lib/slack-bot/model-allow-list';
import { DEFAULT_BOT_MODEL } from '@/lib/bot/constants';

const SLACK_ADAPTER_SYNC_ATTEMPTS = 3;
const SLACK_ADAPTER_SYNC_DEADLINE_MS = 4_000;

/**
 * Mirror the committed Postgres connection into the Chat SDK installation store.
 * Transient adapter-store failures are retried; a final failure is reported so
 * the next inbound webhook can repair the store from Postgres. The whole sync is
 * bounded by one deadline so a slow adapter or contended lock cannot delay the
 * redirect past the request timeout after the Postgres write already committed.
 */
async function syncSlackAdapterInstallationWithRetry(
  installationId: string,
  adapter: SlackAdapterInstallationStore
): Promise<void> {
  const deadline = Date.now() + SLACK_ADAPTER_SYNC_DEADLINE_MS;
  for (let attempt = 1; attempt <= SLACK_ADAPTER_SYNC_ATTEMPTS; attempt += 1) {
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(SLACK_ADAPTER_SYNC_DEADLINE_MESSAGE);
      await withTimeout(
        reconcileSlackAdapterInstallation(installationId, adapter, { deadline }),
        remaining,
        SLACK_ADAPTER_SYNC_DEADLINE_MESSAGE
      );
      return;
    } catch (error) {
      const retryDelayMs = 100 * attempt;
      const remaining = deadline - Date.now();
      // A delay that would consume the rest of the deadline only postpones the
      // same failure and replaces this error with the deadline message, so
      // report the failure that actually happened instead.
      if (attempt === SLACK_ADAPTER_SYNC_ATTEMPTS || remaining <= retryDelayMs) {
        captureException(error, {
          tags: { endpoint: 'slack/callback', source: 'slack_oauth' },
          extra: { stage: 'sync_adapter_installation', attempts: attempt },
        });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    }
  }
}

/**
 * Slack OAuth Callback
 *
 * Called when user completes the Slack OAuth flow
 */
export async function handleSlackOAuthCallback(request: NextRequest) {
  try {
    // 1. Extract parameters
    const searchParams = request.nextUrl.searchParams;
    const code = searchParams.get('code');
    const state = searchParams.get('state');
    const error = searchParams.get('error');

    // 2. Identify the caller: a web session, or the app shell's signed state
    // plus the flow cookie its connect route set for this exact attempt.
    const verified = await verifyOAuthState(state);
    const actor = await resolveOAuthCallbackActor({ request, rawState: state, verified });
    if (actor.status === 'unauthenticated') {
      return NextResponse.redirect(
        new URL(oauthCallbackRedirectPath(request, '/users/sign_in'), APP_URL)
      );
    }
    const user = actor.user;
    const ssoContext = oauthCallbackActorSsoContext(actor);

    const verifiedOwner = verified?.owner ? parseOAuthStateOwner(verified.owner) : null;
    if (actor.status === 'web_session') {
      const scopeMismatch = signedOrganizationScopeMismatchResponse(
        actor.auth,
        verifiedOwner?.type === 'org' ? verifiedOwner.id : undefined
      );
      if (scopeMismatch) return scopeMismatch;
    }

    // Handle OAuth errors from Slack
    if (error) {
      await cancelMissingCodeProviderOAuthAttempt({
        state,
        user,
        provider: 'slack',
        ssoContext,
      });
      captureMessage('Slack OAuth error', {
        level: 'warning',
        tags: { endpoint: 'slack/callback', source: 'slack_oauth' },
        extra: { error, ...safeCallbackContext(searchParams) },
      });

      return NextResponse.redirect(
        new URL(
          await buildIntegrationOAuthRedirectPathFromState(
            PLATFORM.SLACK,
            state,
            `error=${encodeURIComponent(error)}`
          ),
          APP_URL
        )
      );
    }

    // Validate code is present
    if (!code) {
      await cancelMissingCodeProviderOAuthAttempt({
        state,
        user,
        provider: 'slack',
        ssoContext,
      });
      captureMessage('Slack callback missing code', {
        level: 'warning',
        tags: { endpoint: 'slack/callback', source: 'slack_oauth' },
        extra: safeCallbackContext(searchParams),
      });

      return NextResponse.redirect(
        new URL(
          await buildIntegrationOAuthRedirectPathFromState(
            PLATFORM.SLACK,
            state,
            'error=missing_code'
          ),
          APP_URL
        )
      );
    }

    // 3. Verify signed state (CSRF protection)
    if (!state || !verified) {
      captureMessage('Slack callback invalid or tampered state signature', {
        level: 'warning',
        tags: { endpoint: 'slack/callback', source: 'slack_oauth' },
        extra: safeCallbackContext(searchParams),
      });
      return NextResponse.redirect(
        new URL(oauthCallbackRedirectPath(request, '/integrations?error=invalid_state'), APP_URL)
      );
    }

    // 4. Verify the user completing the flow is the same user who initiated it
    if (verified.userId !== user.id) {
      captureMessage('Slack callback user mismatch (possible CSRF)', {
        level: 'warning',
        tags: { endpoint: 'slack/callback', source: 'slack_oauth' },
        extra: { stateUserId: verified.userId, sessionUserId: user.id },
      });
      return NextResponse.redirect(
        new URL(oauthCallbackRedirectPath(request, '/integrations?error=unauthorized'), APP_URL)
      );
    }

    // 5. Parse owner from verified state payload
    const ownerStr = verified.owner;
    const owner = parseOAuthStateOwner(ownerStr);
    if (!owner) {
      captureMessage('Slack callback missing or invalid owner in state', {
        level: 'warning',
        tags: { endpoint: 'slack/callback', source: 'slack_oauth' },
        extra: { code: '***', owner: ownerStr },
      });
      return NextResponse.redirect(new URL('/integrations?error=invalid_state', APP_URL));
    }

    // 6. Verify the user may change the owner's Slack connection. An organization
    // connection carries a shared bot token and model policy, so it needs
    // organization management authority, not just membership.
    if (owner.type === 'org') {
      await ensureMemberOrganizationAccess(user, owner.id, ORGANIZATION_MANAGE_ROLES);
      await assertOAuthOrganizationSso(ssoContext, owner.id);
    } else {
      // For user-owned integrations, verify it's the same user
      if (user.id !== owner.id) {
        return NextResponse.redirect(
          new URL(oauthCallbackRedirectPath(request, '/integrations?error=unauthorized'), APP_URL)
        );
      }
    }

    if (verified.provider !== PLATFORM.SLACK || verified.purpose !== 'provider_install') {
      return NextResponse.redirect(new URL('/integrations?error=invalid_state', APP_URL));
    }

    if (
      verified.purpose === 'provider_install' &&
      !(await consumeProviderOAuthAttempt({
        actorUserId: user.id,
        owner,
        provider: 'slack',
        state,
        purpose: 'provider_install',
      }))
    ) {
      throw new Error('Slack OAuth attempt is invalid, expired, or already used');
    }

    const bot = await getBot(PLATFORM.SLACK);
    await bot.initialize();
    const slackAdapter = bot.getAdapter('slack');

    const { installationId, installation } = await exchangeSlackOAuthCode(code);
    // Resolve the owner's model policy before taking the workspace locks, so the
    // transaction only performs the ownership check and the integration write.
    const defaultModel =
      owner.type === 'org'
        ? await getDefaultAllowedModel(owner.id, DEFAULT_BOT_MODEL)
        : DEFAULT_BOT_MODEL;

    const conflictRedirect = NextResponse.redirect(
      new URL(
        await buildIntegrationOAuthRedirectPathFromState(
          PLATFORM.SLACK,
          state,
          'error=workspace_already_connected'
        ),
        APP_URL
      )
    );

    // Seal the bot credential before taking the workspace locks, so the Cloud KMS round
    // trip never holds them. A seal a concurrent install made stale fails the locked
    // write, so the whole attempt repeats.
    return await retryStaleCredentialSeal(async () => {
      const prepared = await prepareSlackInstallation({
        owner,
        teamId: installationId,
        installation,
      });
      const { response, installedIntegrationId } = await withWorkspaceInstallationLock(
        PLATFORM.SLACK,
        owner,
        installationId,
        async tx => {
          const conflicting = await getConflictingSlackInstallation(owner, installationId, tx);
          if (conflicting) {
            return { response: conflictRedirect, installedIntegrationId: null };
          }

          try {
            const installed = await upsertSlackInstallation(
              {
                owner,
                teamId: installationId,
                installation,
                allowWorkspaceRebind: owner.type === 'org',
                defaultModel,
                prepared,
              },
              tx
            );

            const successPath = verified.returnTo
              ? appendIntegrationOAuthRedirectQuery(verified.returnTo, 'success=slack_installed')
              : buildIntegrationOAuthRedirectPath(PLATFORM.SLACK, owner, 'success=installed');

            return {
              response: NextResponse.redirect(new URL(successPath, APP_URL)),
              installedIntegrationId: installed.id,
            };
          } catch (error) {
            if (error instanceof SlackWorkspaceAlreadyConnectedError) {
              return { response: conflictRedirect, installedIntegrationId: null };
            }

            throw error;
          }
        }
      );

      // Sync the adapter installation and invalidate the in-process token cache
      // only after the outer transaction has committed: doing either while it is
      // still open lets a rolled-back write leave a stale token behind, and
      // invalidating early lets a concurrent read cache the pre-write token. The
      // sync itself takes the per-installation lock and reads the committed row,
      // so concurrent installs and disconnects stay ordered with Postgres.
      if (installedIntegrationId !== null) {
        invalidateSlackBotTokenCache(installedIntegrationId);
        await syncSlackAdapterInstallationWithRetry(installationId, slackAdapter);
      }

      return response;
    });
  } catch (error) {
    const searchParams = request.nextUrl.searchParams;
    const state = searchParams.get('state');

    const denialCode = organizationAccessDenialErrorCode(error);
    if (denialCode) {
      return NextResponse.redirect(
        new URL(
          await buildIntegrationOAuthRedirectPathFromState(
            PLATFORM.SLACK,
            state,
            `error=${denialCode}`
          ),
          APP_URL
        )
      );
    }

    captureException(error, {
      tags: {
        endpoint: 'slack/callback',
        source: 'slack_oauth',
      },
      extra: safeCallbackContext(searchParams),
    });

    return NextResponse.redirect(
      new URL(
        await buildIntegrationOAuthRedirectPathFromState(
          PLATFORM.SLACK,
          state,
          'error=installation_failed'
        ),
        APP_URL
      )
    );
  }
}
