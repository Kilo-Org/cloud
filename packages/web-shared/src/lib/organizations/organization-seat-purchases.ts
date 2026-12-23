import type { Organization, OrganizationSeatsPurchase } from '@kilocode/db/schema';
import { organization_seats_purchases, organizations } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';

/** Purchase statuses that terminate a subscription's seat entitlement. */
export const TERMINAL_SEAT_PURCHASE_STATUSES = ['ended', 'canceled', 'incomplete_expired'] as const;

/** Orders rows by the Stripe event time when recorded, otherwise local insert time. */
function seatPurchaseOrder() {
  return desc(
    sql`coalesce(${organization_seats_purchases.stripe_event_created_at}, ${organization_seats_purchases.created_at})`
  );
}

/** The append-only seat purchase table's latest row is the current subscription state. */
export async function getMostRecentSeatPurchase(
  organizationId: Organization['id'],
  fromDb: typeof db = db
): Promise<OrganizationSeatsPurchase | null> {
  const [purchase] = await fromDb
    .select()
    .from(organization_seats_purchases)
    .where(eq(organization_seats_purchases.organization_id, organizationId))
    .orderBy(
      seatPurchaseOrder(),
      desc(organization_seats_purchases.created_at),
      desc(organization_seats_purchases.id)
    )
    .limit(1);

  return purchase || null;
}

/**
 * Returns the most recently ended seat purchase by period end. Used for resubscribe flow.
 * Like its sibling, it reads through the client the caller passes.
 */
export async function getMostRecentEndedSeatPurchase(
  organizationId: Organization['id'],
  fromDb: typeof db = db
): Promise<OrganizationSeatsPurchase | null> {
  const [purchase] = await fromDb
    .select()
    .from(organization_seats_purchases)
    .where(
      and(
        eq(organization_seats_purchases.organization_id, organizationId),
        eq(organization_seats_purchases.subscription_status, 'ended')
      )
    )
    .orderBy(desc(organization_seats_purchases.expires_at))
    .limit(1);

  return purchase || null;
}

type OrganizationSeatDerivation = {
  seatCount: number;
  latestPeriodPurchaseCount: number;
};

async function deriveOrganizationSeatCount(
  tx: DrizzleTransaction,
  organizationId: Organization['id']
): Promise<OrganizationSeatDerivation> {
  const terminalSubscriptions = await tx
    .selectDistinct({ subscriptionStripeId: organization_seats_purchases.subscription_stripe_id })
    .from(organization_seats_purchases)
    .where(
      and(
        eq(organization_seats_purchases.organization_id, organizationId),
        inArray(organization_seats_purchases.subscription_status, [
          ...TERMINAL_SEAT_PURCHASE_STATUSES,
        ])
      )
    );

  const activeConditions = [
    eq(organization_seats_purchases.organization_id, organizationId),
    notInArray(organization_seats_purchases.subscription_status, [
      ...TERMINAL_SEAT_PURCHASE_STATUSES,
    ]),
  ];
  if (terminalSubscriptions.length > 0) {
    activeConditions.push(
      notInArray(
        organization_seats_purchases.subscription_stripe_id,
        terminalSubscriptions.map(row => row.subscriptionStripeId)
      )
    );
  }

  const maxStartsAt = tx
    .select({ maxDate: sql`max(${organization_seats_purchases.starts_at})` })
    .from(organization_seats_purchases)
    .where(and(...activeConditions));

  const latestPeriodPurchases = await tx
    .select({ seatCount: organization_seats_purchases.seat_count })
    .from(organization_seats_purchases)
    .where(
      and(...activeConditions, sql`${organization_seats_purchases.starts_at} = (${maxStartsAt})`)
    )
    .orderBy(
      seatPurchaseOrder(),
      desc(organization_seats_purchases.created_at),
      asc(organization_seats_purchases.seat_count),
      desc(organization_seats_purchases.id)
    );

  if (latestPeriodPurchases.length === 0) {
    return { seatCount: 0, latestPeriodPurchaseCount: 0 };
  }

  return {
    seatCount: latestPeriodPurchases[0].seatCount,
    latestPeriodPurchaseCount: latestPeriodPurchases.length,
  };
}

/**
 * Locks the organization row, derives the seat count from the active seat
 * purchases, and persists it to organizations.seat_count. Callers must pass
 * their transaction so the lock and write commit atomically with their event.
 */
export async function syncOrganizationSeatCount(
  tx: DrizzleTransaction,
  organizationId: Organization['id']
): Promise<OrganizationSeatDerivation> {
  await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    // FOR NO KEY UPDATE avoids deadlocking with concurrent child-table inserts
    // that hold FOR KEY SHARE on the same organization row.
    .for('no key update');

  const derivation = await deriveOrganizationSeatCount(tx, organizationId);
  await tx
    .update(organizations)
    .set({ seat_count: derivation.seatCount })
    .where(eq(organizations.id, organizationId));

  return derivation;
}
