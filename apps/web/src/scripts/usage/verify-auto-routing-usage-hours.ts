/**
 * Read-only check of the hourly Auto routing summary against raw usage for settled UTC hours.
 * Compares hour totals of requests, billed cost and applicable savings measures, and checks each
 * marker's row count against the summary rows present. Rows that arrive after the settlement
 * delay show as real mismatches.
 * It writes nothing; running it against production needs separate approval.
 */
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  AUTO_ROUTING_USAGE_CAPTURE_START,
  MAX_BACKFILL_DAYS,
} from '@/lib/auto-routing-usage-hourly-rollup';
import {
  verifyAutoRoutingUsageHours,
  type HourVerification,
  type VerificationStopReason,
} from '@/lib/usage-analytics/auto-routing-usage-verification';
import type { ScriptOutcome } from '@/scripts/lib/script-outcome';

const RUN_BUDGET_MS = 200_000;
/** Every checked hour passed, but the run stopped early with hours left to check. */
export const INCOMPLETE_EXIT_CODE = 3;
const STOP_REASONS: Record<VerificationStopReason, string> = {
  run_budget: 'the run budget was spent before the next hour could start',
  hour_timeout: 'an hour ran out of its time budget or hit the statement timeout',
};
const HELP = `Usage: verify-auto-routing-usage-hours <start> <end> [--json]

Checks settled UTC hours in [start, end), at most ${MAX_BACKFILL_DAYS} days
from ${AUTO_ROUTING_USAGE_CAPTURE_START}, without writing. Each hour is match, mismatch, missing
(no marker), stale (below the minimum build version from the savings cutoff), or empty_verified.
Differences are the summary value minus the raw usage value. Late rows show as real mismatches.
An hour that runs out of time stops the run. When hours remain, rerun with the same start and
the printed resumeEnd. Production runs need separate approval.

Exit codes:
  0  every hour in the range was checked and each is match or empty_verified
  1  a checked hour is mismatch, missing or stale, or the run failed
  ${INCOMPLETE_EXIT_CODE}  the run stopped early (resumeEnd is set) and every checked hour passed`;

function tableRow({ hour, status, taskCoverage, measures }: HourVerification) {
  const values = measures.map(check => {
    const { measure, expected, actual, difference } = check;
    const value =
      'status' in check
        ? check.status
        : difference === '0'
          ? expected
          : `${actual ?? 'none'} (expected ${expected})`;
    return [measure, value];
  });
  return { hour, status, ...Object.fromEntries(values), taskCoverage };
}

export async function run(...args: string[]): Promise<ScriptOutcome | void> {
  if (args.includes('--help')) {
    console.log(HELP);
    return;
  }
  const json = args.includes('--json');
  const [start, end, ...extra] = args.filter(arg => arg !== '--json');
  if (!start || !end || extra.length > 0) throw new Error(HELP);
  const result = await verifyAutoRoutingUsageHours({
    db,
    now: new Date(),
    deadline: Date.now() + RUN_BUDGET_MS,
    start,
    end,
  });
  const counts: Record<string, number> = {};
  for (const { status } of result.hours) counts[status] = (counts[status] ?? 0) + 1;
  const summary = { counts, remaining: result.remaining.length, resumeEnd: result.resumeEnd };
  if (json) {
    console.log(JSON.stringify({ hours: result.hours, ...summary }, null, 2));
  } else {
    console.table(result.hours.map(tableRow));
    console.log(summary);
  }
  const failing = result.hours.filter(h => h.status !== 'match' && h.status !== 'empty_verified');
  if (failing.length > 0) {
    throw new Error(`Routing usage verification failed for ${failing.length} hour(s)`);
  }
  if (result.stopReason !== null) {
    console.error(
      `Stopped early because ${STOP_REASONS[result.stopReason]}, with ${result.remaining.length} hour(s) left.`,
      `Rerun with the same start and end ${result.resumeEnd}.`
    );
    return { exitCode: INCOMPLETE_EXIT_CODE };
  }
}
