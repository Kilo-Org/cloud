import { NextResponse } from 'next/server';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { drainBitbucketAutoEnrollOrphans } from '@/lib/integrations/platforms/bitbucket/auto-enroll-orphans';

export const maxDuration = 300;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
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
