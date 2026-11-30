/**
 * Initializes `settings.model_allow_list` for every enterprise organization that is not deleted,
 * from the current `models_by_provider` snapshot and the organization's `model_deny_list`. See
 * `apps/web/src/lib/organizations/model-allow-list.ts`. Idempotent: organizations whose list
 * already matches are not written, so it can be re-run at any time.
 *
 * Usage, dry run first then --execute:
 *   pnpm --filter web script src/scripts/d2026-11-30_backfill-organization-model-allow-list.ts
 *   pnpm --filter web script src/scripts/d2026-11-30_backfill-organization-model-allow-list.ts --execute
 *
 * The script connection uses POSTGRES_SCRIPT_URL. Verify its target before running.
 */

import '../lib/load-env';

import { closeAllDrizzleConnections } from '@kilocode/web-shared/lib/drizzle';
import { backfillModelAllowLists } from '@/lib/organizations/model-allow-list';

async function main() {
  const execute = process.argv.slice(2).includes('--execute');
  try {
    const result = await backfillModelAllowLists({
      execute,
      onProgress: (organizationId, outcome, error) => {
        if (outcome === 'changed') console.log(JSON.stringify({ organizationId, outcome }));
        if (outcome === 'failed') console.error(JSON.stringify({ organizationId, outcome }), error);
      },
    });
    if (result.snapshotId === null) {
      console.error('No models_by_provider snapshot found; nothing was changed.');
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify({ execute, ...result }));
    if (result.failedCount > 0) process.exitCode = 1;
    if (!execute) console.log('Dry run. Re-run with --execute to write the changes.');
  } finally {
    await closeAllDrizzleConnections();
  }
}

void main();
