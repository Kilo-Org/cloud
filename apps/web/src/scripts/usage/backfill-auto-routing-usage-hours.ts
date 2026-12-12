import { db } from '@kilocode/web-shared/lib/drizzle';
import { buildAutoRoutingUsageHours } from '@/lib/auto-routing-usage-hourly-rollup';

const RUN_BUDGET_MS = 200_000;

export async function run(start?: string, end?: string, option?: string): Promise<void> {
  if (!start || !end) {
    throw new Error(
      'Pass the start and exclusive end of the routing usage backfill as UTC timestamps'
    );
  }
  if (option !== undefined && option !== '--retry-unmatched') {
    throw new Error('The only optional routing backfill argument is --retry-unmatched');
  }
  const summary = await buildAutoRoutingUsageHours({
    db,
    now: new Date(),
    deadline: Date.now() + RUN_BUDGET_MS,
    window: { start, end, retryUnmatched: option === '--retry-unmatched' },
  });
  console.log({
    built: summary.built.length,
    failed: summary.failed,
    overBudget: summary.overBudget,
    remaining: summary.remaining.length,
    resumeEnd: summary.resumeEnd,
    withoutTaskCoverage: summary.withoutTaskCoverage,
  });
  if (summary.failed.length > 0 || summary.overBudget.length > 0) {
    throw new Error(
      'Some routing usage backfill hours failed or exceeded the per-hour time budget'
    );
  }
}
