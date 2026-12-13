import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { drainPendingReadProxyRevocations } from '@/lib/internal-read-proxy/revocation-outbox';

const DRAIN_LIMIT = 50;

export const maxDuration = 60;

// This drain reads and writes the Frankfurt primary DB and calls the EU internal-read-proxy
// Worker, so it must run in `fra1` beside both.
export const preferredRegion = 'fra1';

/**
 * Recurring drain for `internal_read_proxy_revocations` so revocations enqueued during
 * admin demotions, permission removals, account blocks, or deletions are retried even
 * when `internal-read-proxy` was transiently unreachable during the original request.
 */
export async function GET(request: Request) {
  const routeStartedAt = Date.now();
  const secretStartedAt = Date.now();
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  const secretMs = Date.now() - secretStartedAt;
  const authHeader = request.headers.get('authorization');
  if (!isCronAuthorizationValid(authHeader, cronSecret)) {
    sentryLogger(
      'cron',
      'warning'
    )(
      'SECURITY: Invalid drain-read-proxy-revocations CRON authorization attempt: ' +
        (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
    );
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  // Stop claiming new outbox rows at route start + 45s, leaving 15s of this route's 60s
  // `maxDuration` for persisting outcomes and teardown so it always finishes and reports cleanly.
  const deadlineMs = routeStartedAt + 45_000;
  const drainStartedAt = Date.now();
  const summary = await drainPendingReadProxyRevocations(DRAIN_LIMIT, { deadlineMs });
  const drainMs = Date.now() - drainStartedAt;
  const hasFailures = summary.failed > 0;
  if (summary.failed > 0) {
    sentryLogger('cron', 'error')('Read proxy revocation drain completed with failures', {
      attempted: summary.attempted,
      delivered: summary.delivered,
      failed: summary.failed,
      stalled: summary.stalled,
      secretMs,
      drainMs,
      selectMs: summary.selectMs,
      deliverMs: summary.deliverMs,
      totalMs: summary.totalMs,
    });
  }
  if (drainMs >= 1_000 && summary.failed === 0 && summary.stalled === 0) {
    sentryLogger('cron', 'warning')('Read proxy revocation drain completed slowly', {
      attempted: summary.attempted,
      delivered: summary.delivered,
      failed: summary.failed,
      stalled: summary.stalled,
      secretMs,
      drainMs,
      selectMs: summary.selectMs,
      deliverMs: summary.deliverMs,
      totalMs: summary.totalMs,
    });
  }
  if (summary.stalled > 0) {
    sentryLogger('cron', 'warning')('Read proxy revocation drain has stalled rows', {
      stalled: summary.stalled,
      secretMs,
      drainMs,
      selectMs: summary.selectMs,
      deliverMs: summary.deliverMs,
      totalMs: summary.totalMs,
    });
  }

  return NextResponse.json(
    {
      success: !hasFailures,
      summary: {
        attempted: summary.attempted,
        delivered: summary.delivered,
        failed: summary.failed,
        stalled: summary.stalled,
        secretMs,
        drainMs,
        selectMs: summary.selectMs,
        deliverMs: summary.deliverMs,
        totalMs: summary.totalMs,
      },
      timestamp: new Date().toISOString(),
    },
    { status: hasFailures ? 500 : 200 }
  );
}
