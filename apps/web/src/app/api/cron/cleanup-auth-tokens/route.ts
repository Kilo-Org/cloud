import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { cleanupExpiredAdmissionChallenges } from '@/lib/auth/native-admission';
import { cleanupExpiredMagicLinkTokens } from '@/lib/auth/purpose-email-code';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export const maxDuration = 300;

/**
 * Cron job endpoint to sweep expired native admission challenges and magic
 * link tokens in bounded, indexed batches.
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
    jobName: 'web.cleanup_auth_tokens',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const admissionChallengesDeleted = await cleanupExpiredAdmissionChallenges();
    sentryLogger(
      'cron',
      'info'
    )(`Cleaned up ${admissionChallengesDeleted} expired admission challenges`);

    const magicLinkTokensDeleted = await cleanupExpiredMagicLinkTokens();
    sentryLogger('cron', 'info')(`Cleaned up ${magicLinkTokensDeleted} expired magic link tokens`);

    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        deleted_admission_challenge_count: admissionChallengesDeleted,
        deleted_magic_link_token_count: magicLinkTokensDeleted,
      })
    );

    return NextResponse.json({
      success: true,
      deletedAdmissionChallenges: admissionChallengesDeleted,
      deletedMagicLinkTokens: magicLinkTokensDeleted,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
