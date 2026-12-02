/**
 * Adds the payer-family metadata to existing organization Stripe customers.
 *
 * Every organization customer keeps its `organizationId` metadata; this backfill adds the family
 * root id, the same field new customers get at creation. A customer whose metadata already matches
 * is skipped, so the run is idempotent. Without `--execute` the script only reports the customers
 * it would change.
 *
 * Usage:
 *   pnpm --filter web script src/scripts/d2026-12-02_backfill-organization-stripe-trust-metadata.ts
 *   pnpm --filter web script src/scripts/d2026-12-02_backfill-organization-stripe-trust-metadata.ts --execute
 */

import '../lib/load-env';

import { and, asc, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { db, closeAllDrizzleConnections } from '@kilocode/web-shared/lib/drizzle';
import { organizations } from '@kilocode/db/schema';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';

const DEFAULT_BATCH_SIZE = 50;
const NO_SUCH_CUSTOMER = 'No such customer';

type Options = { execute: boolean; batchSize: number };

function parseArgs(): Options {
  let execute = false;
  let batchSize = DEFAULT_BATCH_SIZE;

  for (const arg of process.argv.slice(2)) {
    if (arg === '--execute') {
      execute = true;
    } else if (arg.startsWith('--batch-size=')) {
      const parsed = Number(arg.slice('--batch-size='.length));
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --batch-size: ${arg}`);
      }
      batchSize = parsed;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { execute, batchSize };
}

type OrganizationCustomer = {
  organizationId: string;
  stripeCustomerId: string;
  rootOrganizationId: string;
};

async function loadPage(
  afterOrganizationId: string | null,
  batchSize: number
): Promise<OrganizationCustomer[]> {
  const rows = await db
    .select({
      organizationId: organizations.id,
      stripeCustomerId: organizations.stripe_customer_id,
      rootOrganizationId: sql<string>`coalesce(${organizations.parent_organization_id}, ${organizations.id})`,
    })
    .from(organizations)
    .where(
      and(
        isNotNull(organizations.stripe_customer_id),
        isNull(organizations.deleted_at),
        afterOrganizationId ? gt(organizations.id, afterOrganizationId) : undefined
      )
    )
    .orderBy(asc(organizations.id))
    .limit(batchSize);

  return rows.flatMap(row =>
    row.stripeCustomerId
      ? [
          {
            organizationId: row.organizationId,
            stripeCustomerId: row.stripeCustomerId,
            rootOrganizationId: row.rootOrganizationId,
          },
        ]
      : []
  );
}

async function backfill(options: Options): Promise<void> {
  const client = await getStripeClient();
  let afterOrganizationId: string | null = null;
  let examined = 0;
  let updated = 0;
  let unchanged = 0;
  let missing = 0;
  const failures: Array<{ stripeCustomerId: string; error: string }> = [];

  while (true) {
    const page = await loadPage(afterOrganizationId, options.batchSize);
    if (page.length === 0) break;

    for (const customer of page) {
      examined++;
      try {
        const stripeCustomer = await client.customers.retrieve(customer.stripeCustomerId);
        if ('deleted' in stripeCustomer) {
          missing++;
          continue;
        }
        if (stripeCustomer.metadata?.rootOrganizationId === customer.rootOrganizationId) {
          unchanged++;
          continue;
        }
        console.log(
          `${options.execute ? 'Updating' : 'Would update'} ${customer.stripeCustomerId}: ` +
            `rootOrganizationId=${customer.rootOrganizationId}`
        );
        if (options.execute) {
          await client.customers.update(customer.stripeCustomerId, {
            metadata: { rootOrganizationId: customer.rootOrganizationId },
          });
        }
        updated++;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes(NO_SUCH_CUSTOMER)) {
          missing++;
          continue;
        }
        failures.push({ stripeCustomerId: customer.stripeCustomerId, error: message });
        console.error(`✗ Failed ${customer.stripeCustomerId}: ${message}`);
      }
    }

    const last = page.at(-1);
    if (!last) break;
    afterOrganizationId = last.organizationId;
    if (page.length < options.batchSize) break;
  }

  console.log('\n=== Backfill summary ===');
  console.log(`Organization customers examined: ${examined}`);
  console.log(`${options.execute ? 'Updated' : 'Would update'}: ${updated}`);
  console.log(`Already current: ${unchanged}`);
  console.log(`Customer missing in Stripe: ${missing}`);
  console.log(`Failed: ${failures.length}`);
  if (failures.length > 0) {
    for (const failure of failures) {
      console.log(`  ${failure.stripeCustomerId}: ${failure.error}`);
    }
    process.exitCode = 1;
  }
  if (!options.execute && updated > 0) {
    console.log('\nDry run only. Re-run with --execute to write the changes.');
  }
}

async function main(): Promise<void> {
  const options = parseArgs();
  try {
    await backfill(options);
  } finally {
    await closeAllDrizzleConnections();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
