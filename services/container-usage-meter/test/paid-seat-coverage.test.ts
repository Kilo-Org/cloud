import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  organization_paid_seat_coverage,
  organization_seats_purchases,
  organizations,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { getActivePaidSeatCoverage } from '../src/postgres';

const connectionString = process.env.POSTGRES_URL;
if (!connectionString) throw new Error('Set POSTGRES_URL to the isolated local test database');
const suffix = randomUUID();
let client: ReturnType<typeof createDrizzleClient>;
const organizationIds: string[] = [];

async function createOrganization(name: string): Promise<string> {
  const id = randomUUID();
  organizationIds.push(id);
  await client.db.insert(organizations).values({ id, name: `${name} ${suffix}` });
  return id;
}

async function insertPurchase(params: {
  organizationId: string;
  subscriptionStripeId: string;
  status: string;
  createdAt: string;
}) {
  await client.db.insert(organization_seats_purchases).values({
    organization_id: params.organizationId,
    subscription_stripe_id: params.subscriptionStripeId,
    seat_count: 5,
    amount_usd: 49,
    starts_at: '2026-01-01T00:00:00.000Z',
    expires_at: '2026-02-01T00:00:00.000Z',
    subscription_status: params.status,
    created_at: params.createdAt,
  });
}

async function insertCoverage(params: {
  organizationId: string;
  subscriptionStripeId: string;
  invoiceStripeId: string;
  status?: string;
  subscriptionStatus?: string;
  paidSeatQuantity?: number;
  netPaidAmountCents?: number;
  periodStart?: string;
  periodEnd?: string;
}) {
  await client.db.insert(organization_paid_seat_coverage).values({
    organization_id: params.organizationId,
    subscription_stripe_id: params.subscriptionStripeId,
    invoice_stripe_id: params.invoiceStripeId,
    period_start: params.periodStart ?? '2026-01-01T00:00:00.000Z',
    period_end: params.periodEnd ?? '2026-02-01T00:00:00.000Z',
    paid_seat_quantity: params.paidSeatQuantity ?? 5,
    net_paid_amount_cents: params.netPaidAmountCents ?? 4_900,
    subscription_status: params.subscriptionStatus ?? 'active',
    status: params.status ?? 'active',
    stripe_event_version: 1,
  });
}

describe('getActivePaidSeatCoverage', () => {
  beforeAll(() => {
    client = createDrizzleClient({ connectionString, ssl: false });
  });

  afterEach(async () => {
    await client.db
      .delete(organization_paid_seat_coverage)
      .where(eq(organization_paid_seat_coverage.invoice_stripe_id, `in_meter_${suffix}`));
    for (const organizationId of organizationIds.splice(0)) {
      await client.db
        .delete(organization_paid_seat_coverage)
        .where(eq(organization_paid_seat_coverage.organization_id, organizationId));
      await client.db
        .delete(organization_seats_purchases)
        .where(eq(organization_seats_purchases.organization_id, organizationId));
      await client.db.delete(organizations).where(eq(organizations.id, organizationId));
    }
  });

  afterAll(async () => {
    await client.pool.end();
  });

  it('returns active coverage covering now for the current active subscription', async () => {
    const organizationId = await createOrganization('Meter paid seat');
    await insertPurchase({
      organizationId,
      subscriptionStripeId: 'sub_current',
      status: 'active',
      createdAt: '2026-01-10T00:00:00.000Z',
    });
    await insertCoverage({
      organizationId,
      subscriptionStripeId: 'sub_current',
      invoiceStripeId: `in_meter_${suffix}`,
    });

    await expect(
      getActivePaidSeatCoverage(client.db, organizationId, new Date('2026-01-15T00:00:00.000Z'))
    ).resolves.toEqual({
      organizationId,
      subscriptionStripeId: 'sub_current',
      invoiceStripeId: `in_meter_${suffix}`,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
      paidSeatQuantity: 5,
      netPaidAmountCents: 4_900,
    });
  });

  it('requires an active current subscription matching the coverage', async () => {
    const organizationId = await createOrganization('Meter subscription mismatch');
    await insertPurchase({
      organizationId,
      subscriptionStripeId: 'sub_current',
      status: 'active',
      createdAt: '2026-01-10T00:00:00.000Z',
    });
    await insertCoverage({
      organizationId,
      subscriptionStripeId: 'sub_old',
      invoiceStripeId: `in_meter_${suffix}`,
    });

    await expect(
      getActivePaidSeatCoverage(client.db, organizationId, new Date('2026-01-15T00:00:00.000Z'))
    ).resolves.toBeNull();

    await client.db
      .delete(organization_seats_purchases)
      .where(eq(organization_seats_purchases.organization_id, organizationId));
    await insertPurchase({
      organizationId,
      subscriptionStripeId: 'sub_old',
      status: 'past_due',
      createdAt: '2026-01-10T00:00:00.000Z',
    });
    await expect(
      getActivePaidSeatCoverage(client.db, organizationId, new Date('2026-01-15T00:00:00.000Z'))
    ).resolves.toBeNull();
  });

  it('requires coverage within its period with positive seats and payment', async () => {
    const organizationId = await createOrganization('Meter coverage state');
    await insertPurchase({
      organizationId,
      subscriptionStripeId: 'sub_current',
      status: 'active',
      createdAt: '2026-01-10T00:00:00.000Z',
    });
    await insertCoverage({
      organizationId,
      subscriptionStripeId: 'sub_current',
      invoiceStripeId: `in_meter_${suffix}`,
    });

    await expect(
      getActivePaidSeatCoverage(client.db, organizationId, new Date('2026-02-01T00:00:00.000Z'))
    ).resolves.toBeNull();

    await client.db
      .update(organization_paid_seat_coverage)
      .set({ status: 'revoked' })
      .where(eq(organization_paid_seat_coverage.organization_id, organizationId));
    await expect(
      getActivePaidSeatCoverage(client.db, organizationId, new Date('2026-01-15T00:00:00.000Z'))
    ).resolves.toBeNull();

    await client.db
      .update(organization_paid_seat_coverage)
      .set({ status: 'active', net_paid_amount_cents: 0 })
      .where(eq(organization_paid_seat_coverage.organization_id, organizationId));
    await expect(
      getActivePaidSeatCoverage(client.db, organizationId, new Date('2026-01-15T00:00:00.000Z'))
    ).resolves.toBeNull();
  });

  it('combines overlapping active coverage rows deterministically', async () => {
    const organizationId = await createOrganization('Meter overlapping coverage');
    await insertPurchase({
      organizationId,
      subscriptionStripeId: 'sub_current',
      status: 'active',
      createdAt: '2026-01-10T00:00:00.000Z',
    });
    const prorationInvoiceId = `in_meter_proration_${suffix}`;
    await insertCoverage({
      organizationId,
      subscriptionStripeId: 'sub_current',
      invoiceStripeId: `in_meter_full_${suffix}`,
      paidSeatQuantity: 5,
      netPaidAmountCents: 4_900,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });
    await insertCoverage({
      organizationId,
      subscriptionStripeId: 'sub_current',
      invoiceStripeId: prorationInvoiceId,
      paidSeatQuantity: 8,
      netPaidAmountCents: 2_940,
      periodStart: '2026-01-15T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
    });

    await expect(
      getActivePaidSeatCoverage(client.db, organizationId, new Date('2026-01-20T00:00:00.000Z'))
    ).resolves.toEqual({
      organizationId,
      subscriptionStripeId: 'sub_current',
      invoiceStripeId: prorationInvoiceId,
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-02-01T00:00:00.000Z',
      paidSeatQuantity: 8,
      netPaidAmountCents: 7_840,
    });
  });
});
