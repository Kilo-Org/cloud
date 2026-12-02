import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { runModelStatsSync } from '@/lib/model-stats/sync-model-stats';

export function GET(request: NextRequest) {
  return runWebCron(
    request,
    'sync-model-stats',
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
  try {
    return NextResponse.json(await runModelStatsSync());
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: 'Failed to sync model stats',
        message: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
