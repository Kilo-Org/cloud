/**
 * Backfills the paid-seat coverage projection for existing active paid seat
 * subscriptions and removes stale coverage rows.
 *
 * Without `--execute` the script only reports the organizations it would process.
 *
 * Usage:
 *   pnpm --filter web script:run orgs backfill-paid-seat-coverage
 *   pnpm --filter web script:run orgs backfill-paid-seat-coverage --execute
 */

import '../../lib/load-env';

import { runPaidSeatCoverageBackfill } from '@/lib/organizations/paid-seat-coverage-backfill';
import type { ScriptOutcome } from '@/scripts/lib/script-outcome';

export async function run(...args: string[]): Promise<ScriptOutcome | void> {
  const unknownArgs = args.filter(arg => arg !== '--execute');
  if (unknownArgs.length > 0) {
    console.error(`Unknown argument(s): ${unknownArgs.join(', ')}`);
    return { exitCode: 1 };
  }

  const execute = args.includes('--execute');
  const summary = await runPaidSeatCoverageBackfill({
    execute,
    log: line => console.log(line),
  });
  console.log(
    `Paid-seat coverage backfill: organizations=${summary.organizations} reconciled=${summary.reconciled} skipped=${summary.skipped} failed=${summary.failed} removedRows=${summary.removedRows}`
  );
  if (summary.failed > 0) {
    return { exitCode: 1 };
  }
  if (!execute) {
    console.log('Dry run only. Re-run with --execute to write changes.');
  }
}
