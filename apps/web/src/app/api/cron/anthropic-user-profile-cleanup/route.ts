import { captureException } from '@sentry/nextjs';
import { NextResponse } from 'next/server';

import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { authorizeWebCron } from '@/lib/web-cron-auth';
import { runAnthropicUserProfileCleanup } from '@/lib/anthropic-user-profiles/cleanup';

export const maxDuration = 300;

export async function GET(request: Request) {
  const unauthorized = await authorizeWebCron(
    request,
    'anthropic-user-profile-cleanup',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return null;
    }
  );
  if (unauthorized) return unauthorized;

  try {
    const counts = await runAnthropicUserProfileCleanup();
    console.info('[cron/anthropic-user-profile-cleanup] completed', counts);

    return NextResponse.json({ success: true, counts, timestamp: new Date().toISOString() });
  } catch (error) {
    console.error('[cron/anthropic-user-profile-cleanup] failed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    captureException(error, {
      tags: { endpoint: 'cron/anthropic-user-profile-cleanup' },
    });

    return NextResponse.json(
      { success: false, error: 'Failed to clean up Anthropic user profiles' },
      { status: 500 }
    );
  }
}
