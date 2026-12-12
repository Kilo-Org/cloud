import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runGitForgeGrantsBackfill } from '@/lib/backfills/git-forge-grants';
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
  // Orphan cleanup from the page-load enrollment runs here, independently of the backfill flag:
  // a minted grant whose bind or retirement failed must never wait for another page load.
  try {
    await drainBitbucketAutoEnrollOrphans(Date.now() + 30_000);
  } catch {
    // Best effort: the backfill below still runs.
  }
  if (process.env.UTS_FORGE_GRANT_BACKFILL !== 'on') {
    return NextResponse.json({ skipped: true, reason: 'disabled' }, { status: 200 });
  }
  try {
    const summary = await runGitForgeGrantsBackfill();
    return NextResponse.json(
      { skipped: false, summary },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch {
    return NextResponse.json(
      { error: 'Git forge grant backfill failed' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
