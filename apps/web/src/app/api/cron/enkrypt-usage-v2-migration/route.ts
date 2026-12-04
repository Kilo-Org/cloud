import { NextResponse } from 'next/server';

import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { migrateEnkryptUsage } from '@/lib/enkrypt-usage-v2-migration';
import { logExceptInTest, sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export const maxDuration = 300;

// Leaves room for the batch in progress to finish inside `maxDuration`.
const WORK_BUDGET_MS = 240_000;

// The TTL stays above `maxDuration`, so a run killed without releasing the lock still frees it.
const RUN_LOCK_NAME = 'enkrypt-usage-v2-migration';
const RUN_LOCK_TTL_MS = 330_000;

/**
 * Moves the legacy `enkrypt_usage` ledger into `enkrypt_usage_v2` until a run reports nothing
 * remaining and nothing skipped. Remove this job and drop `enkrypt_usage` after that.
 */
export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  const authHeader = request.headers.get('authorization');
  if (!isCronAuthorizationValid(authHeader, cronSecret)) {
    sentryLogger(
      'cron',
      'warning'
    )(
      'SECURITY: Invalid enkrypt-usage-v2-migration CRON authorization attempt: ' +
        (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
    );
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const startedAt = Date.now();
  const run = await withCronRunLock(RUN_LOCK_NAME, RUN_LOCK_TTL_MS, () =>
    migrateEnkryptUsage({ db, readDb, deadline: startedAt + WORK_BUDGET_MS })
  );
  const summary = run.locked
    ? { skipped: 'locked' as const }
    : { ...run.value, durationMs: Date.now() - startedAt };
  logExceptInTest(JSON.stringify({ type: 'enkrypt_usage_v2_migration', ...summary }));
  return NextResponse.json({ success: true, summary });
}
