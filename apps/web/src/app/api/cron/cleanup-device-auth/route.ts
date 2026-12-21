import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import pLimit from 'p-limit';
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
import { cleanupExpiredAccessCodes } from '@/lib/auth/access-code-cleanup';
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
const CLEANUP_CONCURRENCY = 4;

function settledValue<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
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
    const limit = pLimit(CLEANUP_CONCURRENCY);
    const stage = <T>(task: () => Promise<T>): Promise<T> => limit(task);

    const results = await Promise.allSettled([
      stage(async () => {
        const deletedCount = await cleanupExpiredDeviceAuthRequests();
        sentryLogger('cron', 'info')(`Cleaned up ${deletedCount} expired device auth requests`);
        return deletedCount;
      }),
      stage(async () => {
        const refreshTokensDeleted = await cleanupExpiredDeviceRefreshTokens();
        sentryLogger('cron', 'info')(`Cleaned up ${refreshTokensDeleted} expired refresh tokens`);
        return refreshTokensDeleted;
      }),
      stage(async () => {
        const challengesDeleted = await cleanupExpiredAdmissionChallenges();
        sentryLogger(
          'cron',
          'info'
        )(`Cleaned up ${challengesDeleted} expired admission challenges`);
        return challengesDeleted;
      }),
      stage(async () => {
        const pendingAuthLinksDeleted = await cleanupExpiredPendingAuthLinks();
        sentryLogger(
          'cron',
          'info'
        )(`Cleaned up ${pendingAuthLinksDeleted} expired pending auth links`);
        return pendingAuthLinksDeleted;
      }),
      stage(async () => {
        await cleanupExpiredBrowserAuthorityRows(new Date());
        return undefined;
      }),
      stage(async () => {
        await retireGitHubForgeGrants();
        return undefined;
      }),
      stage(async () => {
        await pruneProviderOAuthAttempts();
        return undefined;
      }),
      stage(async () => {
        const passkeyRowsDeleted = await cleanupExpiredPasskeyRows();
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
        return passkeyRowsDeleted;
      }),
      stage(async () => {
        const accessCodesDeleted = await cleanupExpiredAccessCodes();
        sentryLogger('cron', 'info')(`Cleaned up ${accessCodesDeleted} expired access codes`);
        return accessCodesDeleted;
      }),
      stage(async () => {
        const installStatesDeleted = await cleanupExpiredInstallStates();
        sentryLogger('cron', 'info')(`Cleaned up ${installStatesDeleted} expired install states`);
        return installStatesDeleted;
      }),
      stage(async () => {
        const handoffTokensDeleted = await cleanupExpiredAppShellHandoffTokens();
        sentryLogger(
          'cron',
          'info'
        )(`Cleaned up ${handoffTokensDeleted} expired or consumed app-shell hand-off tokens`);
        return handoffTokensDeleted;
      }),
      stage(async () => {
        const stepUpDeleted = await cleanupExpiredSessionStepUpRows();
        sentryLogger(
          'cron',
          'info'
        )(
          `Cleaned up ${stepUpDeleted.challenges} expired step-up challenges and ${stepUpDeleted.proofs} proofs`
        );
        return stepUpDeleted;
      }),
      stage(async () => {
        const revokedSessionsDeleted = await cleanupExpiredWebSessionRevocations();
        sentryLogger(
          'cron',
          'info'
        )(`Cleaned up ${revokedSessionsDeleted} expired revoked web sessions`);
        return revokedSessionsDeleted;
      }),
      stage(async () => {
        const signoutAttemptsDeleted = await cleanupExpiredWebSessionSignOutAttempts();
        sentryLogger(
          'cron',
          'info'
        )(`Cleaned up ${signoutAttemptsDeleted} expired web session sign-out attempts`);
        return signoutAttemptsDeleted;
      }),
      stage(async () => {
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
        return undefined;
      }),
      stage(async () => {
        await flushPendingBotGrantRevocations();
        return undefined;
      }),
    ] as const);

    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    if (failure) throw failure.reason;

    const deletedCount = settledValue(results[0]);
    const refreshTokensDeleted = settledValue(results[1]);
    const challengesDeleted = settledValue(results[2]);
    const pendingAuthLinksDeleted = settledValue(results[3]);
    const passkeyRowsDeleted = settledValue(results[7]);
    const accessCodesDeleted = settledValue(results[8]);
    const installStatesDeleted = settledValue(results[9]);
    const handoffTokensDeleted = settledValue(results[10]);
    const stepUpDeleted = settledValue(results[11]);
    const revokedSessionsDeleted = settledValue(results[12]);
    const signoutAttemptsDeleted = settledValue(results[13]);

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
