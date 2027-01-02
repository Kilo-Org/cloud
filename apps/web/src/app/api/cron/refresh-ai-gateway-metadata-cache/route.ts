import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { refreshMetadataCache } from '@/lib/providers/metadata-cache/refresh-metadata-cache';

export const maxDuration = 240;

export async function GET(request: NextRequest) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  const run = createScheduledJobRun({
    jobName: 'web.refresh_ai_gateway_metadata_cache',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const summary = await refreshMetadataCache({ skipFresh: true });
    emitScheduledJobEvent(buildScheduledJobSuccessEvent(run, summary));
    return NextResponse.json(summary);
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
