import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import type { NextRequest } from 'next/server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { syncAndStoreDirectByokProviders } from '@/lib/providers/direct-byok/sync-direct-byok';

// The cron job runs every 5 minutes; keep this below the schedule interval in vercel.json.
export const maxDuration = 120;

export function GET(request: NextRequest) {
  return runWebCron(
    request,
    'sync-direct-byok-providers',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      const authHeader = request.headers.get('authorization');
      if (!isCronAuthorizationValid(authHeader, cronSecret)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return null;
    },
    executeScheduledJob
  );
}

async function executeScheduledJob() {
  const run = createScheduledJobRun({
    jobName: 'web.sync_direct_byok_providers',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const summary = await syncAndStoreDirectByokProviders();
    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        total_provider_count: summary.total_providers,
        total_model_count: summary.total_models,
      })
    );

    return NextResponse.json(summary);
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
