import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { processGitHubSigningKeyCleanups } from '@/lib/integrations/platforms/github/signing-key-cleanup';

export const maxDuration = 60;

export async function GET(request: Request) {
  // Leave 30 seconds for an in-flight STS and KMS call and its database update.
  const deadlineMs = Date.now() + 30_000;
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  const authHeader = request.headers.get('authorization');
  if (!isCronAuthorizationValid(authHeader, cronSecret)) {
    sentryLogger(
      'cron',
      'warning'
    )(
      'SECURITY: Invalid CRON job authorization attempt: ' +
        (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
    );
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const summary = await processGitHubSigningKeyCleanups({ deadlineMs });
  return NextResponse.json(
    {
      success: true,
      summary,
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
