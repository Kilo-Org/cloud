import 'server-only';
import type Stripe from 'stripe';
import { sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organization_paid_seat_coverage } from '@kilocode/db/schema';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { reconcilePaidSeatCoverageForBackfill } from '@/lib/organizations/paid-seat-coverage';

export type PaidSeatCoverageBackfillSummary = {
  organizations: number;
  reconciled: number;
  skipped: number;
  failed: number;
  removedRows: number;
};

type LatestSeatPurchase = {
  organization_id: string;
  subscription_stripe_id: string;
  subscription_status: string;
};

export async function runPaidSeatCoverageBackfill(params: {
  execute: boolean;
  stripe?: Stripe;
  now?: Date;
  log?: (line: string) => void;
}): Promise<PaidSeatCoverageBackfillSummary> {
  const log = params.log ?? (() => undefined);
  const now = params.now ?? new Date();

  const { rows: latestPurchases } = await db.execute<LatestSeatPurchase>(sql`
    SELECT DISTINCT ON (organization_id)
      organization_id,
      subscription_stripe_id,
      subscription_status
    FROM organization_seats_purchases
    ORDER BY organization_id, created_at DESC, id DESC
  `);
  const purchaseByOrganization = new Map(
    latestPurchases.map(row => [row.organization_id, row] as const)
  );
  const coverageOrganizations = await db
    .selectDistinct({ organizationId: organization_paid_seat_coverage.organization_id })
    .from(organization_paid_seat_coverage);
  const organizationIds = new Set<string>([
    ...purchaseByOrganization.keys(),
    ...coverageOrganizations.map(row => row.organizationId),
  ]);

  const summary: PaidSeatCoverageBackfillSummary = {
    organizations: organizationIds.size,
    reconciled: 0,
    skipped: 0,
    failed: 0,
    removedRows: 0,
  };

  let stripe = params.stripe;
  if (params.execute && !stripe) {
    stripe = await getStripeClient();
  }

  for (const organizationId of [...organizationIds].sort()) {
    if (!params.execute) {
      const latestPurchase = purchaseByOrganization.get(organizationId);
      log(
        latestPurchase?.subscription_status === 'active'
          ? `would reconcile organization ${organizationId} subscription ${latestPurchase.subscription_stripe_id}`
          : `would reconcile and clean up organization ${organizationId}`
      );
      continue;
    }

    if (!stripe) {
      throw new Error('Stripe client is required for an executed backfill');
    }

    let result: Awaited<ReturnType<typeof reconcilePaidSeatCoverageForBackfill>>;
    try {
      result = await reconcilePaidSeatCoverageForBackfill({
        organizationId,
        stripe,
        now,
      });
    } catch (error) {
      summary.failed++;
      log(
        `failed organization ${organizationId}: ${error instanceof Error ? error.message : String(error)}`
      );
      continue;
    }
    summary.removedRows += result.removedRows;
    if (result.currentInvoiceId) {
      summary.reconciled++;
      log(
        `reconciled organization ${organizationId} invoice ${result.currentInvoiceId} status ${result.row?.status ?? 'ignored'}`
      );
    } else {
      summary.skipped++;
      log(
        `no current paid seat invoice for organization ${organizationId}; removed ${result.removedRows} stale coverage rows`
      );
    }
  }

  return summary;
}
