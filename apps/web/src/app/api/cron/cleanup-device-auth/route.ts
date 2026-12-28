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
import { runBoundedStages } from '@/lib/run-bounded-stages';

export const maxDuration = 300;

const CLEANUP_STAGE_CONCURRENCY = 4;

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

    const outcomes = await runBoundedStages(
      [
        async () => {
          deletedCount = await cleanupExpiredDeviceAuthRequests();
        },
        async () => {
          refreshTokensDeleted = await cleanupExpiredDeviceRefreshTokens();
        },
        async () => {
          challengesDeleted = await cleanupExpiredAdmissionChallenges();
        },
        async () => {
          pendingAuthLinksDeleted = await cleanupExpiredPendingAuthLinks();
        },
        async () => {
          await cleanupExpiredBrowserAuthorityRows(new Date());
        },
        async () => {
          await retireGitHubForgeGrants();
        },
        async () => {
          await pruneProviderOAuthAttempts();
        },
        async () => {
          passkeyRowsDeleted = await cleanupExpiredPasskeyRows();
        },
        async () => {
          accessCodesDeleted = await cleanupExpiredAccessCodes();
        },
        async () => {
          installStatesDeleted = await cleanupExpiredInstallStates();
        },
        async () => {
          handoffTokensDeleted = await cleanupExpiredAppShellHandoffTokens();
        },
        async () => {
          stepUpDeleted = await cleanupExpiredSessionStepUpRows();
        },
        async () => {
          revokedSessionsDeleted = await cleanupExpiredWebSessionRevocations();
        },
        async () => {
          signoutAttemptsDeleted = await cleanupExpiredWebSessionSignOutAttempts();
        },
        async () => {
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
        },
        async () => {
          await flushPendingBotGrantRevocations();
        },
      ],
      CLEANUP_STAGE_CONCURRENCY
    );

    const firstFailure = outcomes.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected'
    );
    if (firstFailure) throw firstFailure.reason;

    sentryLogger('cron', 'info')(`Cleaned up ${deletedCount} expired device auth requests`);
    sentryLogger('cron', 'info')(`Cleaned up ${refreshTokensDeleted} expired refresh tokens`);
    sentryLogger('cron', 'info')(`Cleaned up ${challengesDeleted} expired admission challenges`);
    sentryLogger(
      'cron',
      'info'
    )(`Cleaned up ${pendingAuthLinksDeleted} expired pending auth links`);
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
    sentryLogger('cron', 'info')(`Cleaned up ${accessCodesDeleted} expired access codes`);
    sentryLogger('cron', 'info')(`Cleaned up ${installStatesDeleted} expired install states`);
    sentryLogger(
      'cron',
      'info'
    )(`Cleaned up ${handoffTokensDeleted} expired or consumed app-shell hand-off tokens`);
    sentryLogger(
      'cron',
      'info'
    )(
      `Cleaned up ${stepUpDeleted.challenges} expired step-up challenges and ${stepUpDeleted.proofs} proofs`
    );
    sentryLogger(
      'cron',
      'info'
    )(`Cleaned up ${revokedSessionsDeleted} expired revoked web sessions`);
    sentryLogger(
      'cron',
      'info'
    )(`Cleaned up ${signoutAttemptsDeleted} expired web session sign-out attempts`);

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
