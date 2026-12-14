/**
 * Cleanup script for stale `organization_membership_removals` rows where an
 * active `organization_memberships` row already exists for the same
 * `(organization_id, kilo_user_id)`.
 *
 * Explicit admin re-adds previously inserted `organization_memberships` without
 * deleting the old removal tombstone, leaving active SSO members blocked by
 * `reconcileWorkosSignIn`.
 *
 * Usage, dry run first then --execute:
 *   pnpm --filter web script src/scripts/cleanup-stale-membership-removals.ts --removed-before=2026-12-14T12:00:00Z
 *   pnpm --filter web script src/scripts/cleanup-stale-membership-removals.ts --removed-before=2026-12-14T12:00:00Z --execute --yes
 *
 * Prints counts, the cutoff, and the database host only: no user ids, emails,
 * or organization names.
 *
 * Requires POSTGRES_SCRIPT_URL.
 */

import '../lib/load-env';

import {
  closeAllDrizzleConnections,
  db,
  primaryDatabaseHost,
  type DrizzleConnection,
} from '@kilocode/web-shared/lib/drizzle';
import { organization_membership_removals, organization_memberships } from '@kilocode/db/schema';
import { sql } from 'drizzle-orm';
import { cliConfirm } from './lib/cli-confirm';

type Args = {
  execute: boolean;
  yes: boolean;
  removedBefore: Date;
};

function parseArgs(): Args {
  let execute = false;
  let yes = false;
  let removedBefore: Date | null = null;

  for (const arg of process.argv.slice(2)) {
    if (arg === '--execute') {
      execute = true;
    } else if (arg === '--yes') {
      yes = true;
    } else if (arg.startsWith('--removed-before=')) {
      const value = arg.slice('--removed-before='.length);
      const parsed = new Date(value);
      if (!value || Number.isNaN(parsed.getTime())) {
        throw new Error(`Invalid --removed-before, expected an ISO timestamp: ${value}`);
      }
      removedBefore = parsed;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (removedBefore === null) {
    throw new Error('Missing required --removed-before=<ISO timestamp>');
  }
  if (removedBefore.getTime() > Date.now()) {
    throw new Error('--removed-before must not be in the future');
  }

  return { execute, yes, removedBefore };
}

async function countStaleRemovals(
  executor: DrizzleConnection,
  removedBeforeIso: string
): Promise<{ rows: number; organizations: number }> {
  const result = await executor.execute<{ rows: number; organizations: number }>(sql`
    SELECT
      count(*)::int AS rows,
      count(DISTINCT r.organization_id)::int AS organizations
    FROM ${organization_membership_removals} r
    INNER JOIN ${organization_memberships} m
      ON m.organization_id = r.organization_id
      AND m.kilo_user_id = r.kilo_user_id
    WHERE r.removed_at < ${removedBeforeIso}::timestamptz
  `);
  const row = result.rows[0];
  return {
    rows: Number(row?.rows ?? 0),
    organizations: Number(row?.organizations ?? 0),
  };
}

async function main() {
  const args = parseArgs();
  const removedBeforeIso = args.removedBefore.toISOString();

  console.log(`Database host: ${primaryDatabaseHost()}`);
  console.log(`Removed before: ${removedBeforeIso}`);
  console.log(`Mode: ${args.execute ? 'execute' : 'dry run'}`);

  if (!args.execute) {
    const before = await countStaleRemovals(db, removedBeforeIso);
    console.log(
      `Stale removal tombstones before: ${before.rows} (organizations: ${before.organizations})`
    );
    return;
  }

  if (!args.yes) {
    const preview = await countStaleRemovals(db, removedBeforeIso);
    console.log(
      `Stale removal tombstones before: ${preview.rows} (organizations: ${preview.organizations})`
    );
    const confirmed = await cliConfirm(
      `Delete ${preview.rows} stale removal tombstones across ${preview.organizations} organizations?`
    );
    if (!confirmed) {
      console.log('Aborted.');
      process.exitCode = 1;
      return;
    }
  }

  const outcome = await db.transaction(async tx => {
    const before = await countStaleRemovals(tx, removedBeforeIso);
    const deleted = await tx.execute(sql`
      DELETE FROM ${organization_membership_removals} r
      USING ${organization_memberships} m
      WHERE m.organization_id = r.organization_id
        AND m.kilo_user_id = r.kilo_user_id
        AND r.removed_at < ${removedBeforeIso}::timestamptz
    `);
    const remaining = await countStaleRemovals(tx, removedBeforeIso);
    return {
      before,
      deletedCount: deleted.rowCount ?? 0,
      remainingCount: remaining.rows,
    };
  });

  if (args.yes) {
    console.log(
      `Stale removal tombstones before: ${outcome.before.rows} (organizations: ${outcome.before.organizations})`
    );
  }
  console.log(`Deleted: ${outcome.deletedCount}`);
  console.log(`Stale removal tombstones remaining before cutoff: ${outcome.remainingCount}`);
  if (outcome.remainingCount > 0) {
    throw new Error(`Cleanup incomplete: ${outcome.remainingCount} stale tombstones remain`);
  }
}

main()
  .catch(error => {
    console.error('Cleanup failed:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeAllDrizzleConnections();
  });
