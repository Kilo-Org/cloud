import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import {
  appReportedMessageRetentionDays,
  cleanupAppReportedMessages,
} from '@/lib/app-reported-messages/retention';

export const maxDuration = 300;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  const run = createScheduledJobRun({
    jobName: 'web.cleanup_app_reported_messages',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const result = await cleanupAppReportedMessages();

    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        deleted_app_reported_message_count: result.deletedCount,
        retention_days: appReportedMessageRetentionDays,
        cutoff: result.cutoff,
      })
    );

    return NextResponse.json({
      ...result,
      retentionDays: appReportedMessageRetentionDays,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
