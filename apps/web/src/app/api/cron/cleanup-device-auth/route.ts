import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { cleanupExpiredDesktopProvenance } from '@/lib/device-auth/desktop-poll-token-provenance';
import { cleanupExpiredDeviceAuthRequests } from '@/lib/device-auth/device-auth';
import { flushPendingBotGrantRevocations } from '@/lib/bot-grants';
import { cleanupExpiredAdmissionChallenges } from '@/lib/auth/native-admission';
import { cleanupExpiredPendingAuthLinks } from '@/lib/auth/pending-link';
import { cleanupExpiredDeviceRefreshTokens } from '@/lib/auth/device-sessions';
import { cleanupExpiredPasskeyRows } from '@/lib/auth/passkey';
import { cleanupExpiredAccessCodes } from '@/lib/kiloclaw/access-codes';
import { cleanupExpiredSessionStepUpRows } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  cleanupExpiredWebSessionRevocations,
  cleanupExpiredWebSessionSignOutAttempts,
} from '@kilocode/web-shared/lib/web-session-revocation';
import { cleanupExpiredInstallStates } from '@/lib/integrations/github/install-state';
import { cleanupExpiredAppShellHandoffTokens } from '@/lib/app-shell/handoff-token';
import { cleanupExpiredBrowserAuthorityRows } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { retireGitHubForgeGrants } from '@/lib/integrations/platforms/github/forge-grant';
import { pruneProviderOAuthAttempts } from '@/lib/integrations/provider-oauth-attempts';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export const maxDuration = 300;

/** Maximum independent cleanup stages allowed to run at once. */
const CLEANUP_CONCURRENCY = 4;

/** Bounds how many independent cleanup stages run at once. */
function createConcurrencyLimiter(concurrency: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async function limit<T>(task: () => Promise<T>): Promise<T> {
    if (active >= concurrency) {
      await new Promise<void>(resolve => waiters.push(resolve));
    }
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiters.shift()?.();
    }
  };
}

/**
 * Cron job endpoint to cleanup expired device authorization requests
 */
export async function GET(request: Request) {
  const authHeader = request.headers.get('authorization');
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    if (refusal.status === 401) {
      sentryLogger(
        'cron',
        'warning'
      )(`SECURITY: ${authHeader ? 'Invalid' : 'Missing'} CRON job authorization`);
    }
    return refusal;
  }

  const run = createScheduledJobRun({
    jobName: 'web.cleanup_device_auth',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const limit = createConcurrencyLimiter(CLEANUP_CONCURRENCY);

    let deletedCount = 0;
    let refreshTokensDeleted = 0;
    let challengesDeleted = 0;
    let pendingAuthLinksDeleted = 0;
    let passkeyRowsDeleted = { challenges: 0, tickets: 0, managementAuthorizations: 0 };
    let accessCodesDeleted = 0;
    let installStatesDeleted = 0;
    let handoffTokensDeleted = 0;
    let stepUpDeleted = { challenges: 0, proofs: 0 };
    let revokedSessionsDeleted = 0;
    let signoutAttemptsDeleted = 0;

    const settled = await Promise.allSettled([
      limit(async () => {
        deletedCount = await cleanupExpiredDeviceAuthRequests();
        sentryLogger('cron', 'info')(`Cleaned up ${deletedCount} expired device auth requests`);
      }),
      limit(async () => {
        refreshTokensDeleted = await cleanupExpiredDeviceRefreshTokens();
        sentryLogger('cron', 'info')(`Cleaned up ${refreshTokensDeleted} expired refresh tokens`);
      }),
      limit(async () => {
        challengesDeleted = await cleanupExpiredAdmissionChallenges();
        sentryLogger(
          'cron',
          'info'
        )(`Cleaned up ${challengesDeleted} expired admission challenges`);
      }),
      limit(async () => {
        pendingAuthLinksDeleted = await cleanupExpiredPendingAuthLinks();
        sentryLogger(
          'cron',
          'info'
        )(`Cleaned up ${pendingAuthLinksDeleted} expired pending auth links`);
      }),
      limit(async () => {
        await cleanupExpiredBrowserAuthorityRows(new Date());
      }),
      limit(async () => {
        await retireGitHubForgeGrants();
      }),
      limit(async () => {
        await pruneProviderOAuthAttempts();
      }),
      limit(async () => {
        passkeyRowsDeleted = await cleanupExpiredPasskeyRows();
        sentryLogger(
          'cron',
          'info'
        )(`Cleaned up ${passkeyRowsDeleted.challenges} expired passkey challenges`);

        sentryLogger(
          'cron',
          'info'
        )(`Cleaned up ${passkeyRowsDeleted.tickets} expired passkey sign-in tickets`);

        sentryLogger(
          'cron',
          'info'
        )(
          `Cleaned up ${passkeyRowsDeleted.managementAuthorizations} expired passkey management authorizations`
        );
      }),
      limit(async () => {
        accessCodesDeleted = await cleanupExpiredAccessCodes();
        sentryLogger('cron', 'info')(`Cleaned up ${accessCodesDeleted} expired access codes`);
      }),
      limit(async () => {
        installStatesDeleted = await cleanupExpiredInstallStates();
        sentryLogger('cron', 'info')(`Cleaned up ${installStatesDeleted} expired install states`);
      }),
      limit(async () => {
        handoffTokensDeleted = await cleanupExpiredAppShellHandoffTokens();
        sentryLogger(
          'cron',
          'info'
        )(`Cleaned up ${handoffTokensDeleted} expired or consumed app-shell hand-off tokens`);
      }),
      limit(async () => {
        stepUpDeleted = await cleanupExpiredSessionStepUpRows();
        sentryLogger(
          'cron',
          'info'
        )(
          `Cleaned up ${stepUpDeleted.challenges} expired step-up challenges and ${stepUpDeleted.proofs} proofs`
        );
      }),
      limit(async () => {
        revokedSessionsDeleted = await cleanupExpiredWebSessionRevocations();
        sentryLogger(
          'cron',
          'info'
        )(`Cleaned up ${revokedSessionsDeleted} expired revoked web sessions`);
      }),
      limit(async () => {
        signoutAttemptsDeleted = await cleanupExpiredWebSessionSignOutAttempts();
        sentryLogger(
          'cron',
          'info'
        )(`Cleaned up ${signoutAttemptsDeleted} expired web session sign-out attempts`);
      }),
      limit(async () => {
        try {
          await cleanupExpiredDesktopProvenance();
        } catch {
          console.warn(
            JSON.stringify({
              event: 'desktop_poll_token_provenance_failed',
              operation: 'sweep',
              count: 1,
            })
          );
        }
      }),
      limit(async () => {
        await flushPendingBotGrantRevocations();
      }),
    ]);

    for (const result of settled) {
      if (result.status === 'rejected') throw result.reason;
    }

    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        deleted_device_auth_request_count: deletedCount,
        deleted_refresh_token_count: refreshTokensDeleted,
        deleted_admission_challenge_count: challengesDeleted,
        deleted_pending_auth_link_count: pendingAuthLinksDeleted,
        deleted_passkey_challenge_count: passkeyRowsDeleted.challenges,
        deleted_passkey_sign_in_ticket_count: passkeyRowsDeleted.tickets,
        deleted_passkey_management_authorization_count: passkeyRowsDeleted.managementAuthorizations,
        deleted_access_code_count: accessCodesDeleted,
        deleted_install_state_count: installStatesDeleted,
        deleted_app_shell_handoff_token_count: handoffTokensDeleted,
        deleted_step_up_challenge_count: stepUpDeleted.challenges,
        deleted_step_up_proof_count: stepUpDeleted.proofs,
        deleted_revoked_web_session_count: revokedSessionsDeleted,
        deleted_web_session_signout_attempt_count: signoutAttemptsDeleted,
      })
    );

    return NextResponse.json({
      success: true,
      deletedCount,
      refreshTokensDeleted,
      challengesDeleted,
      pendingAuthLinksDeleted,
      passkeyChallengesDeleted: passkeyRowsDeleted.challenges,
      passkeySignInTicketsDeleted: passkeyRowsDeleted.tickets,
      passkeyManagementAuthorizationsDeleted: passkeyRowsDeleted.managementAuthorizations,
      accessCodesDeleted,
      installStatesDeleted,
      handoffTokensDeleted,
      stepUpChallengesDeleted: stepUpDeleted.challenges,
      stepUpProofsDeleted: stepUpDeleted.proofs,
      revokedWebSessionsDeleted: revokedSessionsDeleted,
      webSessionSignoutAttemptsDeleted: signoutAttemptsDeleted,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
