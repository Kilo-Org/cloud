import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runGitForgeGrantsBackfill } from '@/lib/backfills/git-forge-grants';

export const maxDuration = 300;

export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    );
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
