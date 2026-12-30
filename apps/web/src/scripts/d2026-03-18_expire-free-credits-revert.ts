/**
 * Reverts changes made by the expire-free-credits script using its mutations log.
 *
 * For each credit_transaction mutation, restores expiry_date and
 * expiration_baseline_microdollars_used to their previous values.
 *
 * For each kilocode_user mutation, recomputes next_credit_expiration_at from
 * the user's remaining expiring credits (since other expirations may have been
 * added independently).
 *
 * Usage:
 *   pnpm script src/scripts/d2026-03-18_expire-free-credits-revert.ts <mutations-file>
 *   pnpm script src/scripts/d2026-03-18_expire-free-credits-revert.ts <mutations-file> --execute
 */

import '../lib/load-env';

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import pLimit from 'p-limit';
import {
  db,
  closeAllDrizzleConnections,
  primaryDatabaseHost,
} from '@kilocode/web-shared/lib/drizzle';
import { credit_transactions } from '@kilocode/db/schema';
import { refreshExpirationPointer } from '@kilocode/web-shared/lib/creditAdjustments';
import { eq } from 'drizzle-orm';
import {
  confirmProceed,
  parseExpireFreeCreditsMutationLine,
  type CreditMutation,
  type ExpireFreeCreditsMutation,
} from './lib/expire-credits-script-utils';

async function main() {
  const args = process.argv.slice(2);
  const mutationsFile = args.find(a => !a.startsWith('--'));
  const execute = args.includes('--execute');
  const yes = args.includes('--yes') || args.includes('-y');

  if (!mutationsFile) {
    console.error(
      'Usage: pnpm script src/scripts/d2026-03-18_expire-free-credits-revert.ts <mutations-file> [--execute] [--yes]'
    );
    process.exit(1);
  }

  console.log(`Mode: ${execute ? 'EXECUTE' : 'DRY RUN'}`);
  console.log(`Mutations file: ${mutationsFile}`);

  console.log(`Database: ${primaryDatabaseHost()}\n`);

  // Parse mutations
  const creditMutations: CreditMutation[] = [];
  const userIds = new Set<string>();

  const rl = createInterface({ input: createReadStream(mutationsFile) });
  let lineNumber = 0;
  for await (const line of rl) {
    lineNumber++;
    if (line.trim() === '') continue;
    let mutation: ExpireFreeCreditsMutation;
    try {
      mutation = parseExpireFreeCreditsMutationLine(line);
    } catch (err) {
      throw new Error(
        `Invalid mutation on line ${lineNumber}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (mutation.type === 'credit_transaction') {
      creditMutations.push(mutation);
    } else if (mutation.type === 'kilocode_user') {
      userIds.add(mutation.id);
    }
  }

  console.log(`Credit transactions to revert: ${creditMutations.length}`);
  console.log(`Users to recompute next_credit_expiration_at: ${userIds.size}\n`);

  if (!execute) {
    console.log('Run with --execute to apply changes.');
    return;
  }

  if (!yes) {
    if (!(await confirmProceed(false, 'Proceed? (y/N) '))) {
      return;
    }
    console.log();
  }

  // Revert credit transactions using their logged old values
  let reverted = 0;
  for (const mutation of creditMutations) {
    await db
      .update(credit_transactions)
      .set({
        expiry_date: mutation.old.expiry_date,
        expiration_baseline_microdollars_used: mutation.old.expiration_baseline_microdollars_used,
      })
      .where(eq(credit_transactions.id, mutation.id));

    reverted++;
    if (reverted % 500 === 0 || reverted === creditMutations.length) {
      console.log(`  Reverted ${reverted}/${creditMutations.length} credit transactions`);
    }
  }

  // Recompute next_credit_expiration_at for each affected user
  const limit = pLimit(50);
  const userIdArray = [...userIds];
  let usersProcessed = 0;

  const results = await Promise.allSettled(
    userIdArray.map(userId =>
      limit(async () => {
        await db.transaction(tx => refreshExpirationPointer(tx, { type: 'user', id: userId }));
      })
    )
  );

  for (const r of results) {
    if (r.status === 'fulfilled') usersProcessed++;
    else console.error(`  Error: ${r.reason}`);
  }

  console.log(`\nUsers updated: ${usersProcessed}/${userIds.size}`);
  console.log('Done.');
}

void main()
  .catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
  })
  .finally(() => closeAllDrizzleConnections());
