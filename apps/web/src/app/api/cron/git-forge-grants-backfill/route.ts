import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { drainBitbucketAutoEnrollOrphans } from '@/lib/integrations/platforms/bitbucket/auto-enroll-orphans';

export const maxDuration = 300;

export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  // Orphan cleanup from the page-load enrollment runs here: a minted grant whose bind or
  // retirement failed must never wait for another page load.
  try {
    const summary = await drainBitbucketAutoEnrollOrphans(Date.now() + 30_000);
    return NextResponse.json(summary, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json(
      { error: 'Bitbucket auto-enroll orphan drain failed' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
