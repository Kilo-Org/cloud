import { db } from '@kilocode/web-shared/lib/drizzle';
import { buildManualRequestLabelUsageHours } from '@/lib/manual-request-label-usage-hourly-rollup';

const RUN_BUDGET_MS = 200_000;

export async function run(start?: string, end?: string): Promise<void> {
  if (!start || !end) {
    throw new Error(
      'Pass the start and exclusive end of the manual label usage backfill as UTC timestamps'
    );
  }
  const summary = await buildManualRequestLabelUsageHours({
    db,
    now: new Date(),
    deadline: Date.now() + RUN_BUDGET_MS,
    window: { start, end },
  });
  console.log({
    built: summary.built.length,
    failed: summary.failed,
    remaining: summary.remaining.length,
    resumeEnd: summary.resumeEnd,
  });
  if (summary.failed.length > 0) {
    throw new Error('Some manual label usage backfill hours failed');
  }
}
