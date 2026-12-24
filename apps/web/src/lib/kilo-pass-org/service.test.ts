import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import Stripe from 'stripe';
import {
  credit_transactions,
  kilo_pass_org_agreements,
  kilo_pass_org_allocation_plans,
  kilo_pass_org_audit_records,
  kilo_pass_org_issuance_snapshots,
  kilo_pass_org_processing_runs,
  kilo_pass_org_supplements,
  organization_seats_purchases,
  organizations,
} from '@kilocode/db/schema';
import {
  KiloPassOrgAgreementState,
  KiloPassOrgProcessingCondition,
} from '@kilocode/db/schema-types';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { SEAT_PRODUCT_IDS } from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { handleOrganizationKiloPassSubscriptionEvent } from './stripe-adapter';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { monthlyWindowFromOriginalAnchor } from './calculations';
import {
  assertOrganizationHierarchyChangeAllowed,
  KILO_PASS_ORG_HIERARCHY_ALLOCATION_ERROR,
} from './hierarchy-guard';
import {
  activatePaidAgreement,
  createParentSupplement,
  createPendingAgreement,
  endAgreementAfterPassItemRemoved,
  nextIssuanceBoundary,
  organizationKiloPassService,
  runOrganizationPassIssuanceCron,
  scheduleOrganizationPassCapacity,
  standardOrgPassTerms,
} from './service';

const window = {
  start: new Date('2026-07-01T00:00:00.000Z'),
  end: new Date('2026-08-01T00:00:00.000Z'),
};

const SEAT_PRODUCT_ID = [...SEAT_PRODUCT_IDS][0] ?? 'prod_seat';

function activeSeatSubscription(input: {
  id: string;
  quantity: number;
  cadence: 'monthly' | 'yearly';
  periodStart: string;
  periodEnd: string;
}) {
  return {
    id: input.id,
    status: 'active',
    ended_at: null,
    items: {
      data: [
        {
          id: 'si_seat',
          quantity: input.quantity,
          price: {
            id: 'price_seat',
            product: SEAT_PRODUCT_ID,
            recurring: { interval: input.cadence === 'yearly' ? 'year' : 'month' },
          },
          current_period_start: Math.floor(Date.parse(input.periodStart) / 1000),
          current_period_end: Math.floor(Date.parse(input.periodEnd) / 1000),
        },
      ],
    },
  } as unknown as Stripe.Response<Stripe.Subscription>;
}

let stripeClient: Stripe;
beforeAll(async () => {
  stripeClient = await getStripeClient();
});

describe('Kilo Pass organization agreement service', () => {
  const organizationIds: string[] = [];

  afterEach(async () => {
    jest.restoreAllMocks();
    if (!organizationIds.length) return;
    const ids = organizationIds.splice(0);
    await db
      .delete(kilo_pass_org_issuance_snapshots)
      .where(inArray(kilo_pass_org_issuance_snapshots.allocation_container_organization_id, ids));
    await db
      .delete(kilo_pass_org_agreements)
      .where(inArray(kilo_pass_org_agreements.parent_organization_id, ids));
    await db
      .delete(organization_seats_purchases)
      .where(inArray(organization_seats_purchases.organization_id, ids));
    await db.delete(credit_transactions).where(inArray(credit_transactions.organization_id, ids));
    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(inArray(organizations.id, ids));
    await db.delete(organizations).where(inArray(organizations.id, ids));
  });

  it.each(['legacy', 'one_year'] as const)(
    'classifies direct free-flagged base grants as paid %s principal',
    async terms => {
      const owner = await insertTestUser();
      const parent = await createOrganization(`kpo-policy-${crypto.randomUUID()}`, owner.id);
      organizationIds.push(parent.id);
      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: 0,
          microdollars_used: 5_000_000,
        })
        .where(eq(organizations.id, parent.id));
      const pending = await createPendingAgreement({
        parentOrganizationId: parent.id,
        actorUserId: owner.id,
        tier: 'tier_19',
        cadence: 'yearly',
        paidSeatCount: 1,
        issuanceAnchorAt: window.start,
        providerSubscriptionId: `sub_${crypto.randomUUID()}`,
        providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
        initialAllocations: [],
      });
      await activatePaidAgreement({
        agreementId: pending.agreementId,
        recipientUserId: owner.id,
        paidFrom: window.start,
        paidUntil: new Date('2027-07-01T00:00:00.000Z'),
        paidSeatCount: 1,
        firstWindow: window,
        isBridge: false,
        paidCreditTerms: terms,
      });
      const [base] = await db
        .select()
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.organization_id, parent.id),
            eq(credit_transactions.description, 'Kilo Pass organization base issuance')
          )
        );
      expect(base).toMatchObject({
        is_free: true,
        credit_source: 'pass',
        paid_credit_policy: terms,
        expiration_baseline_microdollars_used: terms === 'one_year' ? 0 : null,
      });
      expect(base?.expiry_date && new Date(base.expiry_date).toISOString()).toBe(
        terms === 'one_year' ? '2027-07-01T00:00:00.000Z' : null
      );
      await runOrganizationPassIssuanceCron(db, new Date('2026-08-01T00:00:00.000Z'));
      const credits = await db
        .select()
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.organization_id, parent.id),
            eq(credit_transactions.description, 'Kilo Pass organization base issuance')
          )
        );
      expect(credits.every(credit => credit.paid_credit_policy === terms)).toBe(true);
    }
  );

  it('issues no gap months when an older paid invoice arrives after a newer one', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-gap-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    const newer = {
      start: new Date('2026-10-01T00:00:00.000Z'),
      end: new Date('2026-11-01T00:00:00.000Z'),
    };
    for (const paid of [newer, window]) {
      await activatePaidAgreement({
        agreementId: pending.agreementId,
        recipientUserId: owner.id,
        paidFrom: paid.start,
        paidUntil: paid.end,
        paidSeatCount: 1,
        firstWindow: paid,
        isBridge: false,
      });
    }

    await runOrganizationPassIssuanceCron(db, new Date('2026-10-15T00:00:00.000Z'));

    const snapshots = await db
      .select({ start: kilo_pass_org_issuance_snapshots.window_start })
      .from(kilo_pass_org_issuance_snapshots)
      .where(eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId));
    expect(snapshots.map(({ start }) => new Date(start).toISOString()).sort()).toEqual([
      window.start.toISOString(),
      newer.start.toISOString(),
    ]);
  });

  it('refuses to give a parent to an organization that owns a live agreement', async () => {
    const owner = await insertTestUser();
    const root = await createOrganization(`kpo-root-${crypto.randomUUID()}`, owner.id);
    const nextParent = await createOrganization(`kpo-next-parent-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(root.id, nextParent.id);
    const pending = await createPendingAgreement({
      parentOrganizationId: root.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    const attach = () =>
      db.transaction(tx =>
        assertOrganizationHierarchyChangeAllowed(tx, root.id, null, nextParent.id)
      );

    await expect(attach()).rejects.toThrow(KILO_PASS_ORG_HIERARCHY_ALLOCATION_ERROR);

    await db
      .update(kilo_pass_org_agreements)
      .set({ state: KiloPassOrgAgreementState.Ended })
      .where(eq(kilo_pass_org_agreements.id, pending.agreementId));
    await expect(attach()).resolves.toBeUndefined();
  });

  it('keeps captured paid terms through a snapshotless manual activation and recovery', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-manual-policy-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'yearly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    await db
      .update(kilo_pass_org_agreements)
      .set({
        processing_condition: KiloPassOrgProcessingCondition.Manual,
      })
      .where(eq(kilo_pass_org_agreements.id, pending.agreementId));
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: window.start,
      paidUntil: new Date('2027-07-01T00:00:00.000Z'),
      paidSeatCount: 1,
      firstWindow: window,
      isBridge: false,
      paidCreditTerms: 'one_year',
    });
    await db
      .update(kilo_pass_org_agreements)
      .set({
        processing_condition: KiloPassOrgProcessingCondition.Ready,
      })
      .where(eq(kilo_pass_org_agreements.id, pending.agreementId));
    await runOrganizationPassIssuanceCron(db, window.start);
    const [base] = await db
      .select()
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.organization_id, parent.id),
          eq(credit_transactions.description, 'Kilo Pass organization base issuance')
        )
      );
    expect(base?.paid_credit_policy).toBe('one_year');
    expect(new Date(base?.expiry_date ?? '').toISOString()).toBe('2027-07-01T00:00:00.000Z');
  });

  it('seeds concrete immutable standard terms and activates exactly once with parent remainder', async () => {
    expect(standardOrgPassTerms).toHaveLength(6);
    expect(
      standardOrgPassTerms
        .map(term => term.billingPriceMicrodollarsPerPass)
        .sort((left, right) => left - right)
    ).toEqual([19_000_000, 19_000_000, 49_000_000, 49_000_000, 199_000_000, 199_000_000]);
    expect(
      standardOrgPassTerms.map(term => ({
        tier: term.tier,
        billing: term.billingPriceMicrodollarsPerPass,
        base: term.baseCreditMicrodollarsPerPass,
        bonus: term.bonusCreditMicrodollarsPerPass,
        threshold: term.unlockSpendMicrodollarsPerPass,
      }))
    ).toEqual([
      {
        tier: 'tier_19',
        billing: 19_000_000,
        base: 19_000_000,
        bonus: 4_000_000,
        threshold: 19_000_000,
      },
      {
        tier: 'tier_19',
        billing: 19_000_000,
        base: 19_000_000,
        bonus: 4_000_000,
        threshold: 19_000_000,
      },
      {
        tier: 'tier_49',
        billing: 49_000_000,
        base: 49_000_000,
        bonus: 12_000_000,
        threshold: 49_000_000,
      },
      {
        tier: 'tier_49',
        billing: 49_000_000,
        base: 49_000_000,
        bonus: 12_000_000,
        threshold: 49_000_000,
      },
      {
        tier: 'tier_199',
        billing: 199_000_000,
        base: 199_000_000,
        bonus: 50_000_000,
        threshold: 199_000_000,
      },
      {
        tier: 'tier_199',
        billing: 199_000_000,
        base: 199_000_000,
        bonus: 50_000_000,
        threshold: 199_000_000,
      },
    ]);

    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization(`kpo-parent-${crypto.randomUUID()}`, owner.id);
    const child = await createOrganization(`kpo-child-${crypto.randomUUID()}`, childOwner.id);
    organizationIds.push(parent.id, child.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));

    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 3,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: child.id, passCapacity: 1 }],
    });
    const providerEventId = `evt_${crypto.randomUUID()}`;
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: window.start,
      paidUntil: window.end,
      paidSeatCount: 3,
      firstWindow: window,
      isBridge: false,
      providerEventId,
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: window.start,
      paidUntil: window.end,
      paidSeatCount: 3,
      firstWindow: window,
      isBridge: false,
      providerEventId,
    });

    const snapshots = await db
      .select()
      .from(kilo_pass_org_issuance_snapshots)
      .where(eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId));
    expect(snapshots).toHaveLength(2);
    expect(
      snapshots
        .map(snapshot => [
          snapshot.allocation_container_organization_id,
          snapshot.allocated_pass_capacity,
        ])
        .sort()
    ).toEqual(
      [
        [child.id, 1],
        [parent.id, 2],
      ].sort()
    );
    const credits = await db
      .select()
      .from(credit_transactions)
      .where(inArray(credit_transactions.organization_id, [parent.id, child.id]));
    expect(credits).toHaveLength(2);
  });

  it('returns the latest immutable issuance separately from the next allocation plan', async () => {
    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization(`kpo-detail-parent-${crypto.randomUUID()}`, owner.id);
    const child = await createOrganization(
      `kpo-detail-child-${crypto.randomUUID()}`,
      childOwner.id
    );
    const unassignedChild = await createOrganization(
      `kpo-detail-unassigned-child-${crypto.randomUUID()}`,
      childOwner.id
    );
    organizationIds.push(parent.id, child.id, unassignedChild.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(inArray(organizations.id, [child.id, unassignedChild.id]));
    const now = new Date();
    const anchor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const nextWindowStart = nextIssuanceBoundary(anchor, now);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 3,
      issuanceAnchorAt: anchor,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: child.id, passCapacity: 1 }],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: anchor,
      paidUntil: new Date(nextWindowStart.getTime() + 31 * 24 * 60 * 60 * 1000),
      paidSeatCount: 3,
      firstWindow: { start: anchor, end: nextWindowStart },
      isBridge: false,
    });
    await organizationKiloPassService.updateAllocation({
      organizationId: parent.id,
      actorUserId: owner.id,
      expectedPlanVersion: 1,
      allocations: [{ childOrganizationId: child.id, passCount: 2 }],
    });

    const detail = await organizationKiloPassService.getDetail({ organizationId: parent.id });

    expect(detail.currentAllocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          organizationId: parent.id,
          organizationName: parent.name,
          kind: 'parent',
          passCount: 2,
          hasProratedCredits: false,
          baseCreditsMicrodollars: 38_000_000,
          qualifyingSpendMicrodollars: 0,
          unlockTargetMicrodollars: 38_000_000,
          bonusCreditsMicrodollars: 8_000_000,
          bonusState: 'locked',
        }),
        expect.objectContaining({ organizationId: child.id, kind: 'child', passCount: 1 }),
        expect.objectContaining({
          organizationId: unassignedChild.id,
          organizationName: unassignedChild.name,
          kind: 'child',
          passCount: 0,
          baseCreditsMicrodollars: 0,
          qualifyingSpendMicrodollars: 0,
          unlockTargetMicrodollars: 0,
          bonusCreditsMicrodollars: 0,
          bonusState: 'locked',
        }),
      ])
    );
    expect(detail.nextAllocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ organizationId: parent.id, passCount: 1 }),
        expect.objectContaining({ organizationId: child.id, passCount: 2 }),
      ])
    );
  });

  it('projects issued capacity and leaves newly added passes with the parent next period', async () => {
    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization(
      `kpo-capacity-projection-${crypto.randomUUID()}`,
      owner.id
    );
    const child = await createOrganization(
      `kpo-capacity-projection-child-${crypto.randomUUID()}`,
      childOwner.id
    );
    organizationIds.push(parent.id, child.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const now = new Date();
    const anchor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const nextWindowStart = nextIssuanceBoundary(anchor, now);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 20,
      issuanceAnchorAt: anchor,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: child.id, passCapacity: 20 }],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: anchor,
      paidUntil: nextWindowStart,
      paidSeatCount: 20,
      firstWindow: { start: anchor, end: nextWindowStart },
      isBridge: false,
    });
    await createParentSupplement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      window: { start: anchor, end: nextWindowStart },
      paidSeatCount: 22,
      providerInvoiceLineId: `line_${crypto.randomUUID()}`,
      now,
    });
    await db
      .update(kilo_pass_org_agreements)
      .set({ purchased_pass_capacity: 20 })
      .where(eq(kilo_pass_org_agreements.id, pending.agreementId));

    const [summary, detail] = await Promise.all([
      organizationKiloPassService.getSummary({ organizationId: parent.id }),
      organizationKiloPassService.getDetail({ organizationId: parent.id }),
    ]);

    expect(summary.agreement?.paidSeatCount).toBe(22);
    expect(detail.paidSeatCount).toBe(22);
    expect(detail.nextAllocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ organizationId: child.id, passCount: 20 }),
        expect.objectContaining({ organizationId: parent.id, passCount: 2 }),
      ])
    );
  });

  it('keeps current capacity while validating upcoming assignments against a scheduled decrease', async () => {
    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization(`kpo-decrease-parent-${crypto.randomUUID()}`, owner.id);
    const child = await createOrganization(
      `kpo-decrease-child-${crypto.randomUUID()}`,
      childOwner.id
    );
    organizationIds.push(parent.id, child.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const now = new Date();
    const anchor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const paidUntil = nextIssuanceBoundary(anchor, now);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 25,
      issuanceAnchorAt: anchor,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: child.id, passCapacity: 20 }],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: anchor,
      paidUntil,
      paidSeatCount: 25,
      firstWindow: { start: anchor, end: paidUntil },
      isBridge: false,
    });

    await expect(
      scheduleOrganizationPassCapacity({ organizationId: parent.id, paidSeatCount: 10 })
    ).resolves.toEqual({ scheduled: true, overallocated: true });
    const detail = await organizationKiloPassService.getDetail({ organizationId: parent.id });

    expect(detail.paidSeatCount).toBe(25);
    expect(detail.nextPaidSeatCount).toBe(10);
    expect(detail.processingCondition).toBe('overallocated');
    expect(detail.nextAllocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ organizationId: child.id, passCount: 20 }),
        expect.objectContaining({ organizationId: parent.id, passCount: 0 }),
      ])
    );
  });

  it('replaces a scheduled decrease when a later paid increase supersedes its provider quantity', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-reincrease-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    const anchor = new Date('2026-07-01T00:00:00.000Z');
    const paidUntil = new Date('2026-08-01T00:00:00.000Z');
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 25,
      issuanceAnchorAt: anchor,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: anchor,
      paidUntil,
      paidSeatCount: 25,
      firstWindow: { start: anchor, end: paidUntil },
      isBridge: false,
    });
    await scheduleOrganizationPassCapacity({ organizationId: parent.id, paidSeatCount: 10 });

    const increaseStart = new Date('2026-07-15T00:00:00.000Z');
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: increaseStart,
      paidUntil,
      paidSeatCount: 30,
      firstWindow: { start: anchor, end: paidUntil },
      isBridge: true,
      paidBridgeInterval: { start: increaseStart, end: paidUntil },
    });

    const [agreement] = await db
      .select()
      .from(kilo_pass_org_agreements)
      .where(eq(kilo_pass_org_agreements.id, pending.agreementId));
    expect(agreement).toMatchObject({
      purchased_pass_capacity: 30,
      next_purchased_pass_capacity: null,
      next_capacity_effective_at: null,
    });
  });

  it('clears a scheduled decrease when a partial paid increase supersedes it', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(
      `kpo-partial-reincrease-${crypto.randomUUID()}`,
      owner.id
    );
    organizationIds.push(parent.id);
    const anchor = new Date('2026-07-01T00:00:00.000Z');
    const paidUntil = new Date('2026-08-01T00:00:00.000Z');
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 25,
      issuanceAnchorAt: anchor,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: anchor,
      paidUntil,
      paidSeatCount: 25,
      firstWindow: { start: anchor, end: paidUntil },
      isBridge: false,
    });
    await scheduleOrganizationPassCapacity({ organizationId: parent.id, paidSeatCount: 10 });
    const increaseStart = new Date('2026-07-15T00:00:00.000Z');
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: increaseStart,
      paidUntil,
      paidSeatCount: 12,
      firstWindow: { start: anchor, end: paidUntil },
      isBridge: true,
      paidBridgeInterval: { start: increaseStart, end: paidUntil },
    });

    const [agreement] = await db
      .select()
      .from(kilo_pass_org_agreements)
      .where(eq(kilo_pass_org_agreements.id, pending.agreementId));
    expect(agreement).toMatchObject({
      purchased_pass_capacity: 12,
      next_purchased_pass_capacity: null,
      next_capacity_effective_at: null,
    });
    await expect(
      organizationKiloPassService.updateAllocation({
        organizationId: parent.id,
        actorUserId: owner.id,
        expectedPlanVersion: 1,
        allocations: [],
      })
    ).resolves.toMatchObject({ planVersion: 2 });
  });

  it('allows paid pass capacity to decrease for a later renewal period', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(
      `kpo-capacity-renewal-${crypto.randomUUID()}`,
      owner.id
    );
    organizationIds.push(parent.id);
    const anchor = new Date('2026-07-01T00:00:00.000Z');
    const firstPaidUntil = new Date('2026-08-01T00:00:00.000Z');
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 22,
      issuanceAnchorAt: anchor,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: anchor,
      paidUntil: firstPaidUntil,
      paidSeatCount: 22,
      firstWindow: { start: anchor, end: firstPaidUntil },
      isBridge: false,
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: firstPaidUntil,
      paidUntil: new Date('2026-09-01T00:00:00.000Z'),
      paidSeatCount: 20,
      firstWindow: {
        start: firstPaidUntil,
        end: new Date('2026-09-01T00:00:00.000Z'),
      },
      isBridge: false,
    });

    const [agreement] = await db
      .select()
      .from(kilo_pass_org_agreements)
      .where(eq(kilo_pass_org_agreements.id, pending.agreementId));
    expect(agreement?.purchased_pass_capacity).toBe(20);
  });

  it('includes unassigned direct children in editable next allocations', async () => {
    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization(
      `kpo-unassigned-parent-${crypto.randomUUID()}`,
      owner.id
    );
    const assignedChild = await createOrganization(
      `kpo-assigned-child-${crypto.randomUUID()}`,
      childOwner.id
    );
    const unassignedChild = await createOrganization(
      `kpo-unassigned-child-${crypto.randomUUID()}`,
      childOwner.id
    );
    organizationIds.push(parent.id, assignedChild.id, unassignedChild.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(inArray(organizations.id, [assignedChild.id, unassignedChild.id]));
    await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 3,
      issuanceAnchorAt: new Date(),
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: assignedChild.id, passCapacity: 1 }],
    });

    const detail = await organizationKiloPassService.getDetail({ organizationId: parent.id });

    expect(detail.nextAllocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ organizationId: assignedChild.id, passCount: 1, kind: 'child' }),
        expect.objectContaining({
          organizationId: unassignedChild.id,
          passCount: 0,
          kind: 'child',
        }),
        expect.objectContaining({ organizationId: parent.id, passCount: 2, kind: 'parent' }),
      ])
    );
  });

  it('keeps the latest ended agreement visible but uses current organization defaults for restart', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-ended-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_49',
      cadence: 'yearly',
      paidSeatCount: 7,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    await db
      .update(kilo_pass_org_agreements)
      .set({ state: KiloPassOrgAgreementState.Ended })
      .where(eq(kilo_pass_org_agreements.id, pending.agreementId));

    await expect(
      organizationKiloPassService.getSummary({ organizationId: parent.id })
    ).resolves.toEqual(
      expect.objectContaining({
        state: 'ended',
        commercialState: 'ended',
        agreement: expect.objectContaining({ tier: 'tier_49', paidSeatCount: 7 }),
      })
    );
    const subscriptionId = `sub_${crypto.randomUUID()}`;
    jest.spyOn(stripeClient.subscriptions, 'retrieve').mockResolvedValue(
      activeSeatSubscription({
        id: subscriptionId,
        quantity: parent.seat_count,
        cadence: 'yearly',
        periodStart: '2025-09-01T00:00:00.000Z',
        periodEnd: '2026-09-01T00:00:00.000Z',
      })
    );
    await db.insert(organization_seats_purchases).values({
      organization_id: parent.id,
      subscription_stripe_id: subscriptionId,
      seat_count: parent.seat_count,
      amount_usd: parent.seat_count * 18,
      expires_at: '2026-09-01T00:00:00.000Z',
      starts_at: '2026-08-01T00:00:00.000Z',
      subscription_status: 'active',
      billing_cycle: 'yearly',
    });
    await expect(
      organizationKiloPassService.getSetup({ organizationId: parent.id })
    ).resolves.toEqual(
      expect.objectContaining({
        paidSeatCount: parent.seat_count,
        cadence: 'yearly',
        renewalAt: '2026-09-01T00:00:00.000Z',
        planVersion: 0,
      })
    );
  });

  it('requires an active seat subscription before setup', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-no-seats-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);

    await expect(
      organizationKiloPassService.getSetup({ organizationId: parent.id })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('paid seat subscription'),
    });
  });

  it('rejects setup when the latest seat purchase ended after an earlier active one', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-canceled-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    const subscriptionId = `sub_${crypto.randomUUID()}`;
    await db.insert(organization_seats_purchases).values([
      {
        organization_id: parent.id,
        subscription_stripe_id: subscriptionId,
        seat_count: 3,
        amount_usd: 54,
        expires_at: '2026-09-01T00:00:00.000Z',
        starts_at: '2026-08-01T00:00:00.000Z',
        subscription_status: 'active',
        billing_cycle: 'monthly',
        created_at: '2026-08-01T00:00:00.000Z',
      },
      {
        organization_id: parent.id,
        subscription_stripe_id: subscriptionId,
        seat_count: 0,
        amount_usd: 0,
        expires_at: '2026-09-01T00:00:00.000Z',
        starts_at: '2026-08-01T00:00:00.000Z',
        subscription_status: 'ended',
        billing_cycle: 'monthly',
        created_at: '2026-08-15T00:00:00.000Z',
      },
    ]);

    jest.spyOn(stripeClient.subscriptions, 'retrieve').mockResolvedValue({
      id: subscriptionId,
      status: 'canceled',
      ended_at: 1786752000,
    } as Stripe.Response<Stripe.Subscription>);
    await expect(
      organizationKiloPassService.getSetup({ organizationId: parent.id })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it.each(['ended', 'active'] as const)(
    'uses the active replacement after a late %s snapshot for the old subscription',
    async status => {
      const owner = await insertTestUser();
      const parent = await createOrganization(`kpo-replacement-${crypto.randomUUID()}`, owner.id);
      organizationIds.push(parent.id);
      const oldSubscriptionId = `sub_${crypto.randomUUID()}`;
      const replacementId = `sub_${crypto.randomUUID()}`;
      const oldSeatPurchase = {
        organization_id: parent.id,
        subscription_stripe_id: oldSubscriptionId,
        seat_count: 2,
        amount_usd: 36,
        starts_at: '2026-07-01T00:00:00.000Z',
        expires_at: '2026-08-01T00:00:00.000Z',
        billing_cycle: 'monthly' as const,
      };
      await db.insert(organization_seats_purchases).values([
        {
          ...oldSeatPurchase,
          subscription_status: 'active',
          created_at: '2026-07-01T00:00:00.000Z',
        },
        {
          ...oldSeatPurchase,
          subscription_stripe_id: replacementId,
          subscription_status: 'active',
          seat_count: 8,
          amount_usd: 1728,
          starts_at: '2026-08-01T00:00:00.000Z',
          expires_at: '2027-08-01T00:00:00.000Z',
          created_at: '2026-08-01T00:00:00.000Z',
          billing_cycle: 'yearly',
        },
        {
          ...oldSeatPurchase,
          subscription_status: status,
          seat_count: status === 'ended' ? 0 : oldSeatPurchase.seat_count,
          amount_usd: status === 'ended' ? 0 : oldSeatPurchase.amount_usd,
          created_at: '2026-08-02T00:00:00.000Z',
        },
      ]);
      jest.spyOn(stripeClient.subscriptions, 'retrieve').mockImplementation(async id => {
        if (id === replacementId) {
          return activeSeatSubscription({
            id,
            quantity: 8,
            cadence: 'yearly',
            periodStart: '2026-08-01T00:00:00.000Z',
            periodEnd: '2027-08-01T00:00:00.000Z',
          });
        }
        return {
          id,
          status: 'canceled',
          ended_at: 1785542400,
        } as Stripe.Response<Stripe.Subscription>;
      });

      await expect(
        organizationKiloPassService.getSetup({ organizationId: parent.id })
      ).resolves.toMatchObject({
        paidSeatCount: 8,
        cadence: 'yearly',
        renewalAt: '2027-08-01T00:00:00.000Z',
      });
    }
  );

  it('distinguishes a missing seat subscription from a Stripe failure during setup', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-seat-lookup-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    await db.insert(organization_seats_purchases).values({
      organization_id: parent.id,
      subscription_stripe_id: `sub_${crypto.randomUUID()}`,
      seat_count: 3,
      amount_usd: 54,
      starts_at: '2026-08-01T00:00:00.000Z',
      expires_at: '2026-09-01T00:00:00.000Z',
      subscription_status: 'active',
    });
    const retrieve = jest.spyOn(stripeClient.subscriptions, 'retrieve');
    retrieve.mockRejectedValueOnce(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'resource_missing',
      })
    );
    await expect(
      organizationKiloPassService.getSetup({ organizationId: parent.id })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    const unavailable = new Stripe.errors.StripeAPIError({
      type: 'api_error',
      message: 'Stripe is unavailable',
    });
    retrieve.mockRejectedValueOnce(unavailable);
    await expect(organizationKiloPassService.getSetup({ organizationId: parent.id })).rejects.toBe(
      unavailable
    );
  });

  it('creates a new agreement on the same provider subscription after the earlier one ends', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-repurchase-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    const providerSubscriptionId = `sub_${crypto.randomUUID()}`;
    const first = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    await db
      .update(kilo_pass_org_agreements)
      .set({ state: KiloPassOrgAgreementState.Ended })
      .where(eq(kilo_pass_org_agreements.id, first.agreementId));

    const second = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_49',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });

    expect(second).toEqual({ agreementId: expect.any(String), created: true });
    expect(second.agreementId).not.toBe(first.agreementId);
  });

  it('recovers the release audit for the original agreement after a partial webhook failure', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-recovery-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    const providerSubscriptionId = `sub_${crypto.randomUUID()}`;
    const scheduleId = `sub_sched_${crypto.randomUUID()}`;
    const original = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId,
      providerSeatAddOnItemId: 'si_pass_original',
      initialAllocations: [],
    });
    await db
      .update(kilo_pass_org_agreements)
      .set({ state: KiloPassOrgAgreementState.CancelAtPeriodEnd })
      .where(eq(kilo_pass_org_agreements.id, original.agreementId));
    const seatItem = {
      id: 'si_seat',
      quantity: 1,
      price: { id: 'price_seat', product: SEAT_PRODUCT_ID },
    };
    const seatOnlyEvent = (schedule: string | null) =>
      ({
        id: providerSubscriptionId,
        status: 'active',
        schedule,
        metadata: {
          type: 'kilo-pass-org',
          organizationId: parent.id,
          kiloUserId: owner.id,
          tier: 'tier_19',
          cadence: 'monthly',
        },
        items: { data: [seatItem] },
      }) as unknown as Stripe.Subscription;
    const ownedSchedule = (status: Stripe.SubscriptionSchedule.Status) =>
      ({
        id: scheduleId,
        status,
        metadata: { origin: 'kilo-pass-org-cancellation', agreementId: original.agreementId },
        current_phase: { start_date: 1, end_date: 2 },
        phases: [{ start_date: 1, end_date: 2, items: [{ price: 'price_seat', quantity: 1 }] }],
      }) as unknown as Stripe.SubscriptionSchedule;
    let scheduleStatus: Stripe.SubscriptionSchedule.Status = 'active';
    let freshSubscription = seatOnlyEvent(null);
    const auditRows = () =>
      db
        .select()
        .from(kilo_pass_org_audit_records)
        .where(
          eq(
            kilo_pass_org_audit_records.idempotency_key,
            `provider-schedule-released:${scheduleId}`
          )
        );
    const agreementState = async (agreementId: string) =>
      (
        await db
          .select({ state: kilo_pass_org_agreements.state })
          .from(kilo_pass_org_agreements)
          .where(eq(kilo_pass_org_agreements.id, agreementId))
      )[0]?.state;
    jest
      .spyOn(stripeClient.subscriptionSchedules, 'retrieve')
      .mockImplementation(async () => ownedSchedule(scheduleStatus) as never);
    const release = jest
      .spyOn(stripeClient.subscriptionSchedules, 'release')
      .mockImplementation(async () => {
        scheduleStatus = 'released';
        return ownedSchedule('released') as never;
      });
    jest
      .spyOn(stripeClient.subscriptions, 'retrieve')
      .mockImplementation(async () => freshSubscription as never);

    try {
      jest.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('database unavailable'));
      await expect(
        handleOrganizationKiloPassSubscriptionEvent(seatOnlyEvent(scheduleId))
      ).rejects.toThrow('database unavailable');
      expect(release).toHaveBeenCalledTimes(1);
      expect(await agreementState(original.agreementId)).toBe(
        KiloPassOrgAgreementState.CancelAtPeriodEnd
      );

      await handleOrganizationKiloPassSubscriptionEvent(seatOnlyEvent(null));
      expect(await agreementState(original.agreementId)).toBe(KiloPassOrgAgreementState.Ended);
      expect(await auditRows()).toEqual([]);

      await expect(
        handleOrganizationKiloPassSubscriptionEvent(seatOnlyEvent(scheduleId))
      ).resolves.toBe(true);
      expect(release).toHaveBeenCalledTimes(1);
      expect(await auditRows()).toEqual([
        expect.objectContaining({
          agreement_id: original.agreementId,
          after_json: expect.objectContaining({ scheduleId, alreadyTerminal: true }),
        }),
      ]);

      const repurchase = await createPendingAgreement({
        parentOrganizationId: parent.id,
        actorUserId: owner.id,
        tier: 'tier_19',
        cadence: 'monthly',
        paidSeatCount: 1,
        issuanceAnchorAt: window.start,
        providerSubscriptionId,
        providerSeatAddOnItemId: 'si_pass_repurchase',
        initialAllocations: [],
      });
      await db
        .update(kilo_pass_org_agreements)
        .set({ state: KiloPassOrgAgreementState.Active })
        .where(eq(kilo_pass_org_agreements.id, repurchase.agreementId));
      freshSubscription = {
        ...seatOnlyEvent(null),
        items: {
          data: [
            seatItem,
            {
              id: 'si_pass_repurchase',
              quantity: 1,
              price: { id: 'price_repurchased_pass', product: 'prod_kilo_pass' },
            },
          ],
        },
      } as unknown as Stripe.Subscription;

      await handleOrganizationKiloPassSubscriptionEvent(seatOnlyEvent(null));
      await handleOrganizationKiloPassSubscriptionEvent(seatOnlyEvent(scheduleId));
      expect(await agreementState(repurchase.agreementId)).toBe(KiloPassOrgAgreementState.Active);
      expect(await auditRows()).toHaveLength(1);
    } finally {
      jest.restoreAllMocks();
      await db
        .delete(kilo_pass_org_audit_records)
        .where(
          eq(
            kilo_pass_org_audit_records.idempotency_key,
            `provider-schedule-released:${scheduleId}`
          )
        );
    }
  });

  it('ends an agreement after pass removal and audits its schedule release once', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-removed-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    const scheduleId = `sub_sched_${crypto.randomUUID()}`;

    await endAgreementAfterPassItemRemoved({
      agreementId: pending.agreementId,
      scheduleRelease: { scheduleId, status: 'released', alreadyTerminal: false },
    });
    await endAgreementAfterPassItemRemoved({
      agreementId: pending.agreementId,
      scheduleRelease: { scheduleId, status: 'released', alreadyTerminal: true },
    });

    const [agreement] = await db
      .select({ state: kilo_pass_org_agreements.state })
      .from(kilo_pass_org_agreements)
      .where(eq(kilo_pass_org_agreements.id, pending.agreementId));
    expect(agreement?.state).toBe(KiloPassOrgAgreementState.Ended);
    const audits = await db
      .select()
      .from(kilo_pass_org_audit_records)
      .where(
        and(
          eq(kilo_pass_org_audit_records.agreement_id, pending.agreementId),
          eq(kilo_pass_org_audit_records.action, 'provider_schedule_released')
        )
      );
    expect(audits).toEqual([
      expect.objectContaining({
        reason: 'pass_item_removed',
        idempotency_key: `provider-schedule-released:${scheduleId}`,
        after_json: expect.objectContaining({ scheduleId, alreadyTerminal: false }),
      }),
    ]);
    await db
      .delete(kilo_pass_org_audit_records)
      .where(eq(kilo_pass_org_audit_records.agreement_id, pending.agreementId));
  });

  it('rejects non-child allocation and stale plan writes', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-parent-${crypto.randomUUID()}`, owner.id);
    const unrelated = await createOrganization(`kpo-unrelated-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id, unrelated.id);
    await expect(
      createPendingAgreement({
        parentOrganizationId: parent.id,
        actorUserId: owner.id,
        tier: 'tier_49',
        cadence: 'yearly',
        paidSeatCount: 1,
        issuanceAnchorAt: window.start,
        providerSubscriptionId: `sub_${crypto.randomUUID()}`,
        providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
        initialAllocations: [{ organizationId: unrelated.id, passCapacity: 1 }],
      })
    ).rejects.toThrow('direct child');

    await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_49',
      cadence: 'yearly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    await expect(
      organizationKiloPassService.updateAllocation({
        organizationId: parent.id,
        actorUserId: owner.id,
        expectedPlanVersion: 0,
        allocations: [],
      })
    ).rejects.toThrow('STALE_PLAN_VERSION');
  });

  it('keeps an active agreement commercially active while an overallocated next plan is reconciled', async () => {
    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization(`kpo-parent-${crypto.randomUUID()}`, owner.id);
    const child = await createOrganization(`kpo-child-${crypto.randomUUID()}`, childOwner.id);
    organizationIds.push(parent.id, child.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 2,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: child.id, passCapacity: 1 }],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: window.start,
      paidUntil: window.end,
      paidSeatCount: 2,
      firstWindow: window,
      isBridge: false,
    });
    await scheduleOrganizationPassCapacity({ organizationId: parent.id, paidSeatCount: 0 });

    const [summary, detail] = await Promise.all([
      organizationKiloPassService.getSummary({ organizationId: parent.id }),
      organizationKiloPassService.getDetail({ organizationId: parent.id }),
    ]);

    for (const projection of [summary, detail]) {
      expect(projection.state).toBe('active');
      expect(projection.commercialState).toBe('active');
      expect(projection.processingCondition).toBe('overallocated');
    }
    expect(detail.currentAllocations).toEqual(
      expect.arrayContaining([expect.objectContaining({ organizationId: parent.id, passCount: 1 })])
    );
    expect(detail.nextAllocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ organizationId: parent.id, passCount: 0 }),
        expect.objectContaining({ organizationId: child.id, passCount: 1 }),
      ])
    );
  });

  it('reclaims a blocked original window after seat capacity reconciliation and issues it once', async () => {
    const now = new Date();
    const anchor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const retryWindowStart = nextIssuanceBoundary(anchor, now);
    const retryWindow = {
      start: retryWindowStart,
      end: monthlyWindowFromOriginalAnchor(anchor, 2).start,
    };
    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization(`kpo-retry-parent-${crypto.randomUUID()}`, owner.id);
    const child = await createOrganization(`kpo-retry-child-${crypto.randomUUID()}`, childOwner.id);
    organizationIds.push(parent.id, child.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 2,
      issuanceAnchorAt: retryWindow.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: child.id, passCapacity: 1 }],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: retryWindow.start,
      paidUntil: monthlyWindowFromOriginalAnchor(anchor, 3).start,
      paidSeatCount: 2,
      firstWindow: retryWindow,
      isBridge: false,
    });
    await organizationKiloPassService.updateAllocation({
      organizationId: parent.id,
      actorUserId: owner.id,
      expectedPlanVersion: 1,
      allocations: [{ childOrganizationId: child.id, passCount: 2 }],
    });
    const augustWindow = {
      start: retryWindow.end,
      end: monthlyWindowFromOriginalAnchor(anchor, 3).start,
    };
    const blocked = await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: augustWindow.start,
      paidUntil: augustWindow.end,
      paidSeatCount: 1,
      firstWindow: augustWindow,
      isBridge: false,
    });
    expect(blocked).toEqual({ issued: false, blocked: true });
    const [blockedRun] = await db
      .select()
      .from(kilo_pass_org_processing_runs)
      .where(
        and(
          eq(kilo_pass_org_processing_runs.agreement_id, pending.agreementId),
          eq(kilo_pass_org_processing_runs.window_start, augustWindow.start.toISOString())
        )
      );
    expect(blockedRun?.state).toBe('blocked');
    expect(new Date(blockedRun?.window_start ?? 0).toISOString()).toBe(
      augustWindow.start.toISOString()
    );
    expect(blockedRun?.attempt_count).toBe(0);
    if (!blockedRun) throw new Error('blocked processing run was not created');

    await organizationKiloPassService.updateAllocation({
      organizationId: parent.id,
      actorUserId: owner.id,
      expectedPlanVersion: 2,
      allocations: [{ childOrganizationId: child.id, passCount: 1 }],
    });
    const cronNow = new Date(augustWindow.start.getTime() + 24 * 60 * 60 * 1000);
    const recovered = await runOrganizationPassIssuanceCron(db, cronNow);
    const replay = await runOrganizationPassIssuanceCron(db, cronNow);
    expect(recovered).toMatchObject({ issued: 1, blocked: 0 });
    expect(replay).toMatchObject({ issued: 0, blocked: 0 });
    const [recoveredRun] = await db
      .select()
      .from(kilo_pass_org_processing_runs)
      .where(eq(kilo_pass_org_processing_runs.id, blockedRun.id));
    expect(recoveredRun).toMatchObject({
      state: 'succeeded',
      window_start: blockedRun.window_start,
      window_end: blockedRun.window_end,
      attempt_count: 1,
    });
    const augustSnapshots = await db
      .select()
      .from(kilo_pass_org_issuance_snapshots)
      .where(
        and(
          eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId),
          eq(kilo_pass_org_issuance_snapshots.window_start, blockedRun.window_start)
        )
      );
    expect(augustSnapshots).toHaveLength(1);
  });

  it('retries a pending processing run after allocation reconciliation', async () => {
    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization(`kpo-pending-retry-${crypto.randomUUID()}`, owner.id);
    const child = await createOrganization(
      `kpo-pending-retry-child-${crypto.randomUUID()}`,
      childOwner.id
    );
    organizationIds.push(parent.id, child.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 2,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: child.id, passCapacity: 2 }],
    });
    const blocked = await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: window.start,
      paidUntil: window.end,
      paidSeatCount: 1,
      firstWindow: window,
      isBridge: false,
    });
    expect(blocked).toEqual({ issued: false, blocked: true });
    const [blockedRun] = await db
      .select()
      .from(kilo_pass_org_processing_runs)
      .where(
        and(
          eq(kilo_pass_org_processing_runs.agreement_id, pending.agreementId),
          eq(kilo_pass_org_processing_runs.window_start, window.start.toISOString())
        )
      );
    if (!blockedRun) throw new Error('blocked processing run was not created');
    expect(blockedRun.state).toBe('blocked');

    await organizationKiloPassService.updateAllocation({
      organizationId: parent.id,
      actorUserId: owner.id,
      expectedPlanVersion: 1,
      allocations: [{ childOrganizationId: child.id, passCount: 1 }],
    });
    const [pendingRun] = await db
      .select()
      .from(kilo_pass_org_processing_runs)
      .where(eq(kilo_pass_org_processing_runs.id, blockedRun.id));
    expect(pendingRun?.state).toBe('pending');
    const activeLease = new Date(Date.now() + 60_000).toISOString();
    await db
      .update(kilo_pass_org_processing_runs)
      .set({ lease_expires_at: activeLease })
      .where(eq(kilo_pass_org_processing_runs.id, blockedRun.id));
    await expect(
      organizationKiloPassService.retryRun({
        organizationId: parent.id,
        runId: blockedRun.id,
        actorUserId: owner.id,
      })
    ).rejects.toThrow('processing run is not recoverable');
    const [leasedRun] = await db
      .select()
      .from(kilo_pass_org_processing_runs)
      .where(eq(kilo_pass_org_processing_runs.id, blockedRun.id));
    expect(leasedRun?.state).toBe('pending');
    expect(new Date(leasedRun?.lease_expires_at ?? 0).toISOString()).toBe(activeLease);
    await db
      .update(kilo_pass_org_processing_runs)
      .set({ lease_expires_at: null })
      .where(eq(kilo_pass_org_processing_runs.id, blockedRun.id));

    await expect(
      organizationKiloPassService.retryRun({
        organizationId: parent.id,
        runId: blockedRun.id,
        actorUserId: owner.id,
      })
    ).resolves.toEqual({
      runId: blockedRun.id,
      window: {
        startsAt: window.start.toISOString(),
        endsAt: window.end.toISOString(),
      },
    });
    const [succeededRun] = await db
      .select()
      .from(kilo_pass_org_processing_runs)
      .where(eq(kilo_pass_org_processing_runs.id, blockedRun.id));
    expect(succeededRun?.state).toBe('succeeded');
    await expect(
      db
        .select({ id: kilo_pass_org_issuance_snapshots.id })
        .from(kilo_pass_org_issuance_snapshots)
        .where(
          and(
            eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId),
            eq(kilo_pass_org_issuance_snapshots.window_start, window.start.toISOString())
          )
        )
    ).resolves.toHaveLength(1);
    await expect(
      organizationKiloPassService.retryRun({
        organizationId: parent.id,
        runId: blockedRun.id,
        actorUserId: owner.id,
      })
    ).rejects.toThrow('processing run is not recoverable');
    const [stillSucceeded] = await db
      .select()
      .from(kilo_pass_org_processing_runs)
      .where(eq(kilo_pass_org_processing_runs.id, blockedRun.id));
    expect(stillSucceeded?.state).toBe('succeeded');
  });

  it('reconciles a snapshotless blocked allocation window at its original boundary', async () => {
    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization(
      `kpo-public-retry-parent-${crypto.randomUUID()}`,
      owner.id
    );
    const child = await createOrganization(
      `kpo-public-retry-child-${crypto.randomUUID()}`,
      childOwner.id
    );
    organizationIds.push(parent.id, child.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const now = new Date();
    const anchor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const blockedWindowStart = nextIssuanceBoundary(anchor, now);
    const blockedWindow = {
      start: blockedWindowStart,
      end: nextIssuanceBoundary(anchor, blockedWindowStart),
    };
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 2,
      issuanceAnchorAt: anchor,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: child.id, passCapacity: 1 }],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: anchor,
      paidUntil: new Date(blockedWindow.end.getTime() + 31 * 24 * 60 * 60 * 1000),
      paidSeatCount: 2,
      firstWindow: { start: anchor, end: blockedWindowStart },
      isBridge: false,
    });
    await organizationKiloPassService.updateAllocation({
      organizationId: parent.id,
      actorUserId: owner.id,
      expectedPlanVersion: 1,
      allocations: [{ childOrganizationId: child.id, passCount: 2 }],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: blockedWindow.start,
      paidUntil: blockedWindow.end,
      paidSeatCount: 1,
      firstWindow: blockedWindow,
      isBridge: false,
    });

    const [blockedRun] = await db
      .select()
      .from(kilo_pass_org_processing_runs)
      .where(
        and(
          eq(kilo_pass_org_processing_runs.agreement_id, pending.agreementId),
          eq(kilo_pass_org_processing_runs.window_start, blockedWindowStart.toISOString())
        )
      );
    if (!blockedRun) throw new Error('blocked processing run was not created');
    const blockedSnapshots = await db
      .select({ id: kilo_pass_org_issuance_snapshots.id })
      .from(kilo_pass_org_issuance_snapshots)
      .where(
        and(
          eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId),
          eq(kilo_pass_org_issuance_snapshots.window_start, blockedWindowStart.toISOString())
        )
      );
    expect(blockedSnapshots).toHaveLength(0);

    const reconciled = await organizationKiloPassService.updateAllocation({
      organizationId: parent.id,
      actorUserId: owner.id,
      expectedPlanVersion: 2,
      allocations: [{ childOrganizationId: child.id, passCount: 1 }],
    });
    expect(reconciled).toEqual({
      planVersion: 3,
      nextWindowStartsAt: blockedWindowStart.toISOString(),
    });

    const recovered = await runOrganizationPassIssuanceCron(
      db,
      new Date(blockedWindowStart.getTime() + 24 * 60 * 60 * 1000)
    );
    const replay = await runOrganizationPassIssuanceCron(
      db,
      new Date(blockedWindowStart.getTime() + 24 * 60 * 60 * 1000)
    );
    expect(recovered).toMatchObject({ issued: 1, blocked: 0 });
    expect(replay).toMatchObject({ issued: 0, blocked: 0 });
    const [recoveredRun] = await db
      .select()
      .from(kilo_pass_org_processing_runs)
      .where(eq(kilo_pass_org_processing_runs.id, blockedRun.id));
    expect(recoveredRun).toMatchObject({ state: 'succeeded', attempt_count: 1 });

    const ordinaryEdit = await organizationKiloPassService.updateAllocation({
      organizationId: parent.id,
      actorUserId: owner.id,
      expectedPlanVersion: 3,
      allocations: [],
    });
    expect(ordinaryEdit.nextWindowStartsAt).toBe(
      nextIssuanceBoundary(anchor, new Date()).toISOString()
    );
  });

  it('persists one parent-only supplement per provider invoice line and leaves cancellation to paid-through', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-parent-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_199',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: window.start,
      paidUntil: window.end,
      paidSeatCount: 1,
      firstWindow: window,
      isBridge: false,
      providerEventId: `evt_${crypto.randomUUID()}`,
    });
    const input = {
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      window,
      paidSeatCount: 2,
      providerInvoiceLineId: `il_${crypto.randomUUID()}`,
      now: new Date('2026-07-16T00:00:00.000Z'),
    };
    await createParentSupplement(input);
    await expect(createParentSupplement(input)).resolves.toEqual({ created: false });
    await expect(
      createParentSupplement({
        ...input,
        paidSeatCount: 1,
        providerInvoiceLineId: `il_${crypto.randomUUID()}`,
      })
    ).resolves.toEqual({ created: false });
    await expect(
      createParentSupplement({
        ...input,
        providerInvoiceLineId: `il_${crypto.randomUUID()}`,
      })
    ).resolves.toEqual({ created: false });
    const supplements = await db.select().from(kilo_pass_org_supplements);
    expect(supplements).toHaveLength(1);
    await expect(
      organizationKiloPassService.getDetail({ organizationId: parent.id })
    ).resolves.toMatchObject({
      currentAllocations: [expect.objectContaining({ hasProratedCredits: true })],
    });
    const plans = await db
      .select()
      .from(kilo_pass_org_allocation_plans)
      .where(eq(kilo_pass_org_allocation_plans.agreement_id, pending.agreementId));
    expect(plans).toHaveLength(1);
  });

  it('calculates supplement delta from every current-window allocation before granting parent-only', async () => {
    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization(`kpo-parent-${crypto.randomUUID()}`, owner.id);
    const child = await createOrganization(`kpo-child-${crypto.randomUUID()}`, childOwner.id);
    organizationIds.push(parent.id, child.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 2,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: child.id, passCapacity: 1 }],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: window.start,
      paidUntil: window.end,
      paidSeatCount: 2,
      firstWindow: window,
      isBridge: false,
    });
    await expect(
      createParentSupplement({
        agreementId: pending.agreementId,
        recipientUserId: owner.id,
        window,
        paidSeatCount: 3,
        providerInvoiceLineId: `il_${crypto.randomUUID()}`,
        now: new Date('2026-07-16T00:00:00.000Z'),
      })
    ).resolves.toEqual({ created: true });
    await expect(
      createParentSupplement({
        agreementId: pending.agreementId,
        recipientUserId: owner.id,
        window,
        paidSeatCount: 2,
        providerInvoiceLineId: `il_${crypto.randomUUID()}`,
        now: new Date('2026-07-17T00:00:00.000Z'),
      })
    ).resolves.toEqual({ created: false });
    await expect(
      createParentSupplement({
        agreementId: pending.agreementId,
        recipientUserId: owner.id,
        window,
        paidSeatCount: 3,
        providerInvoiceLineId: `il_${crypto.randomUUID()}`,
        now: new Date('2026-07-18T00:00:00.000Z'),
      })
    ).resolves.toEqual({ created: false });
  });

  it('creates a parent supplement when the initial parent allocation is zero', async () => {
    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization(`kpo-parent-${crypto.randomUUID()}`, owner.id);
    const child = await createOrganization(`kpo-child-${crypto.randomUUID()}`, childOwner.id);
    organizationIds.push(parent.id, child.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: child.id, passCapacity: 1 }],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: window.start,
      paidUntil: window.end,
      paidSeatCount: 1,
      firstWindow: window,
      isBridge: false,
    });

    await expect(
      createParentSupplement({
        agreementId: pending.agreementId,
        recipientUserId: owner.id,
        window,
        paidSeatCount: 2,
        providerInvoiceLineId: `il_${crypto.randomUUID()}`,
        now: new Date('2026-07-16T00:00:00.000Z'),
      })
    ).resolves.toEqual({ created: true });
    const supplements = await db
      .select()
      .from(kilo_pass_org_issuance_snapshots)
      .where(eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId));
    expect(
      supplements.some(
        snapshot =>
          snapshot.allocation_container_organization_id === parent.id &&
          snapshot.tranche_key.startsWith('supplement:') &&
          snapshot.allocated_pass_capacity === 1
      )
    ).toBe(true);
  });

  it('does not persist a supplement when no service remains', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-zero-supplement-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: window.start,
      paidUntil: window.end,
      paidSeatCount: 1,
      firstWindow: window,
      isBridge: false,
    });
    const providerInvoiceLineId = `il_${crypto.randomUUID()}`;
    await expect(
      createParentSupplement({
        agreementId: pending.agreementId,
        recipientUserId: owner.id,
        window,
        paidSeatCount: 2,
        providerInvoiceLineId,
        now: window.end,
      })
    ).resolves.toEqual({ created: false });
    const supplements = await db
      .select()
      .from(kilo_pass_org_supplements)
      .where(eq(kilo_pass_org_supplements.provider_invoice_line_id, providerInvoiceLineId));
    expect(supplements).toHaveLength(0);
  });

  it('derives future boundaries from the original month-end anchor', () => {
    expect(
      nextIssuanceBoundary(
        new Date('2026-01-31T12:00:00.000Z'),
        new Date('2026-02-28T12:00:00.000Z')
      ).toISOString()
    ).toBe('2026-03-31T12:00:00.000Z');
  });

  it('replays monthly windows for an annual paid term, stops at twelve, and is replay-safe', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-annual-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'yearly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: window.start,
      paidUntil: new Date('2027-07-01T00:00:00.000Z'),
      paidSeatCount: 1,
      firstWindow: { start: window.start, end: new Date('2027-07-01T00:00:00.000Z') },
      isBridge: false,
    });

    const first = await runOrganizationPassIssuanceCron(db, new Date('2027-08-01T00:00:00.000Z'));
    const replay = await runOrganizationPassIssuanceCron(db, new Date('2027-08-01T00:00:00.000Z'));
    expect(first.issued).toBe(11);
    expect(replay.issued).toBe(0);
    const snapshots = await db
      .select()
      .from(kilo_pass_org_issuance_snapshots)
      .where(eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId));
    expect(snapshots).toHaveLength(12);
  });

  it('schedules the next monthly window once paid-through covers it', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-monthly-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: window.start,
      paidUntil: new Date('2026-09-01T00:00:00.000Z'),
      paidSeatCount: 1,
      firstWindow: window,
      isBridge: false,
    });
    await expect(
      runOrganizationPassIssuanceCron(db, new Date('2026-08-02T00:00:00.000Z'))
    ).resolves.toMatchObject({ issued: 1 });
  });

  it('does not overlap a bridged partial month with the following full issuance window', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization(`kpo-bridge-${crypto.randomUUID()}`, owner.id);
    organizationIds.push(parent.id);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    const containingMonth = window;
    const paidBridgeInterval = {
      start: new Date('2026-07-15T00:00:00.000Z'),
      end: window.end,
    };
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: paidBridgeInterval.start,
      paidUntil: new Date('2026-09-01T00:00:00.000Z'),
      paidSeatCount: 1,
      firstWindow: containingMonth,
      paidBridgeInterval,
      isBridge: true,
    });
    await expect(
      organizationKiloPassService.getDetail({ organizationId: parent.id })
    ).resolves.toMatchObject({
      currentAllocations: [expect.objectContaining({ hasProratedCredits: true })],
    });
    await runOrganizationPassIssuanceCron(db, new Date('2026-08-02T00:00:00.000Z'));
    const snapshots = await db
      .select({
        start: kilo_pass_org_issuance_snapshots.window_start,
        end: kilo_pass_org_issuance_snapshots.window_end,
      })
      .from(kilo_pass_org_issuance_snapshots)
      .where(eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId))
      .orderBy(kilo_pass_org_issuance_snapshots.window_start);
    expect(
      snapshots.map(snapshot => [
        new Date(snapshot.start).toISOString(),
        new Date(snapshot.end).toISOString(),
      ])
    ).toEqual([
      ['2026-07-15T00:00:00.000Z', '2026-08-01T00:00:00.000Z'],
      ['2026-08-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z'],
    ]);
  });

  it('recovers a partially paid window at its prorated amounts', async () => {
    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization(`kpo-bridge-retry-${crypto.randomUUID()}`, owner.id);
    const child = await createOrganization(
      `kpo-bridge-retry-child-${crypto.randomUUID()}`,
      childOwner.id
    );
    organizationIds.push(parent.id, child.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const anchor = window.start;
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 2,
      issuanceAnchorAt: anchor,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: child.id, passCapacity: 2 }],
    });
    const bridgeWindow = { start: new Date('2026-07-15T00:00:00.000Z'), end: window.end };
    const blocked = await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: bridgeWindow.start,
      paidUntil: new Date('2026-09-01T00:00:00.000Z'),
      paidSeatCount: 1,
      firstWindow: window,
      paidBridgeInterval: bridgeWindow,
      isBridge: true,
    });
    expect(blocked).toEqual({ issued: false, blocked: true });
    const [blockedRun] = await db
      .select()
      .from(kilo_pass_org_processing_runs)
      .where(
        and(
          eq(kilo_pass_org_processing_runs.agreement_id, pending.agreementId),
          eq(kilo_pass_org_processing_runs.window_start, bridgeWindow.start.toISOString())
        )
      );
    if (!blockedRun) throw new Error('blocked processing run was not created');
    expect(blockedRun).toMatchObject({ state: 'blocked' });
    expect(new Date(blockedRun.window_start).toISOString()).toBe(bridgeWindow.start.toISOString());
    expect(new Date(blockedRun.window_end).toISOString()).toBe(bridgeWindow.end.toISOString());
    await expect(
      db
        .select({ id: kilo_pass_org_issuance_snapshots.id })
        .from(kilo_pass_org_issuance_snapshots)
        .where(
          and(
            eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId),
            eq(kilo_pass_org_issuance_snapshots.window_start, bridgeWindow.start.toISOString())
          )
        )
    ).resolves.toHaveLength(0);

    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: window.end,
      paidUntil: new Date('2026-10-01T00:00:00.000Z'),
      paidSeatCount: 3,
      firstWindow: monthlyWindowFromOriginalAnchor(anchor, 1),
      isBridge: false,
    });
    await organizationKiloPassService.retryRun({
      organizationId: parent.id,
      runId: blockedRun.id,
      actorUserId: owner.id,
    });

    const recoveredSnapshots = await db
      .select({
        container: kilo_pass_org_issuance_snapshots.allocation_container_organization_id,
        kind: kilo_pass_org_issuance_snapshots.kind,
        start: kilo_pass_org_issuance_snapshots.window_start,
        end: kilo_pass_org_issuance_snapshots.window_end,
        base: kilo_pass_org_issuance_snapshots.base_credit_microdollars,
        bonus: kilo_pass_org_issuance_snapshots.bonus_credit_microdollars,
        unlock: kilo_pass_org_issuance_snapshots.unlock_spend_microdollars,
      })
      .from(kilo_pass_org_issuance_snapshots)
      .where(
        and(
          eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId),
          eq(kilo_pass_org_issuance_snapshots.window_start, bridgeWindow.start.toISOString())
        )
      );
    const byContainer = Object.fromEntries(
      recoveredSnapshots.map(snapshot => [
        snapshot.container === child.id ? 'child' : 'parent',
        {
          kind: snapshot.kind,
          start: new Date(snapshot.start).toISOString(),
          end: new Date(snapshot.end).toISOString(),
          base: snapshot.base,
          bonus: snapshot.bonus,
          unlock: snapshot.unlock,
        },
      ])
    );
    expect(byContainer).toEqual({
      child: {
        kind: 'bridge',
        start: '2026-07-15T00:00:00.000Z',
        end: '2026-08-01T00:00:00.000Z',
        base: 20_838_710,
        bonus: 4_387_097,
        unlock: 20_838_710,
      },
      parent: {
        kind: 'bridge',
        start: '2026-07-15T00:00:00.000Z',
        end: '2026-08-01T00:00:00.000Z',
        base: 10_419_355,
        bonus: 2_193_548,
        unlock: 10_419_355,
      },
    });

    const grants = await db
      .select({
        organizationId: credit_transactions.organization_id,
        category: credit_transactions.credit_category,
        amount: credit_transactions.amount_microdollars,
      })
      .from(credit_transactions)
      .where(inArray(credit_transactions.organization_id, [child.id, parent.id]));
    const recoveredGrants = new Map(
      grants
        .filter(grant => grant.category?.includes(bridgeWindow.start.toISOString()))
        .map(grant => [grant.organizationId, grant.amount])
    );
    expect(recoveredGrants).toEqual(
      new Map([
        [child.id, 20_838_710],
        [parent.id, 10_419_355],
      ])
    );
  });
});
