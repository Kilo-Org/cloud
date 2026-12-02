/**
 * Adds the payer-family metadata to existing organization Stripe customers.
 *
 * Every organization customer keeps its `organizationId` metadata; this backfill adds the family
 * root id and the root's SSO domain, the same fields new customers get at creation. A customer
 * whose metadata already matches is skipped, so the run is idempotent. Without `--execute` the
 * script only reports the customers it would change.
 *
 * Usage:
 *   pnpm --filter web script src/scripts/d2026-12-02_backfill-organization-stripe-trust-metadata.ts
 *   pnpm --filter web script src/scripts/d2026-12-02_backfill-organization-stripe-trust-metadata.ts --execute
 */

import '../lib/load-env';

import { and, asc, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type Stripe from 'stripe';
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

type TrustMetadata = { rootOrganizationId: string; ssoDomain: string | null };

async function loadPage(
  afterOrganizationId: string | null,
  batchSize: number
): Promise<OrganizationCustomer[]> {
  const rows = await db
    .select({
      organizationId: organizations.id,
      stripeCustomerId: organizations.stripe_customer_id,
      rootOrganizationId:
        sql<string>`coalesce(${organizations.parent_organization_id}, ${organizations.id})`,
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

async function loadSsoDomains(rootOrganizationIds: string[]): Promise<Map<string, string | null>> {
  if (rootOrganizationIds.length === 0) return new Map();
  const roots = await db
    .select({ id: organizations.id, ssoDomain: organizations.sso_domain })
    .from(organizations)
    .where(inArray(organizations.id, rootOrganizationIds));
  return new Map(roots.map(root => [root.id, root.ssoDomain]));
}

function desiredMetadata(
  customer: OrganizationCustomer,
  ssoDomains: Map<string, string | null>
): TrustMetadata {
  return {
    rootOrganizationId: customer.rootOrganizationId,
    ssoDomain: ssoDomains.get(customer.rootOrganizationId) ?? null,
  };
}

function currentMatches(
  customer: Stripe.Customer,
  desired: TrustMetadata
): boolean {
  return (
    customer.metadata?.rootOrganizationId === desired.rootOrganizationId &&
    (customer.metadata?.ssoDomain ?? null) === desired.ssoDomain
  );
}

function metadataParams(desired: TrustMetadata): Stripe.MetadataParam {
  return {
    rootOrganizationId: desired.rootOrganizationId,
    // Stripe removes a key whose value is the empty string.
    ssoDomain: desired.ssoDomain ?? '',
  };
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

    const ssoDomains = await loadSsoDomains([
      ...new Set(page.map(customer => customer.rootOrganizationId)),
    ]);

    for (const customer of page) {
      examined++;
      const desired = desiredMetadata(customer, ssoDomains);
      try {
        const stripeCustomer = await client.customers.retrieve(customer.stripeCustomerId);
        if ('deleted' in stripeCustomer) {
          missing++;
          continue;
        }
        if (currentMatches(stripeCustomer, desired)) {
          unchanged++;
          continue;
        }
        console.log(
          `${options.execute ? 'Updating' : 'Would update'} ${customer.stripeCustomerId}: ` +
            `rootOrganizationId=${desired.rootOrganizationId}` +
            (desired.ssoDomain ? ` ssoDomain=${desired.ssoDomain}` : '')
        );
        if (options.execute) {
          await client.customers.update(customer.stripeCustomerId, {
            metadata: metadataParams(desired),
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

    afterOrganizationId = page[page.length - 1]!.organizationId;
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
