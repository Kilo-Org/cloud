import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Organization, User } from '@kilocode/db/schema';
import {
  kilo_pass_org_agreements,
  kilo_pass_org_term_versions,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { KiloPassOrgBonusMode } from '@kilocode/db/schema-types';
import { eq, inArray } from 'drizzle-orm';
import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import type { OrganizationKiloPassService } from '@/lib/kilo-pass-org/service';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  createOrganization,
  addUserToOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import type { createCallerForUser as TestCallerFactory } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

// `beforeAll` seeds several users and organizations; raise the default budget
// because those inserts can exceed 5s once CI is under contention.
jest.setTimeout(30_000);

const getSummary = jest.fn<OrganizationKiloPassService['getSummary']>();
const getSetup = jest.fn<OrganizationKiloPassService['getSetup']>();
const getDetail = jest.fn<OrganizationKiloPassService['getDetail']>();
const getUsage = jest.fn<OrganizationKiloPassService['getUsage']>();
const createCheckout = jest.fn<OrganizationKiloPassService['createCheckout']>();
const updateAllocation = jest.fn<OrganizationKiloPassService['updateAllocation']>();
const cancel = jest.fn<OrganizationKiloPassService['cancel']>();

jest.mock('@/lib/kilo-pass-org/stripe-adapter', () => ({
  createOrganizationKiloPassCheckout: jest.fn(),
  resumeOrganizationKiloPassCancellation: jest.fn(),
  scheduleOrganizationKiloPassCancellation: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/bouncer/charge-gate', () => ({
  assertChargeAllowed: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  getStripeClient: jest.fn(async () => ({
    invoices: { list: jest.fn(async () => ({ data: [], has_more: false })) },
  })),
}));

jest.mock('@/lib/kilo-pass-org/service', () => ({
  organizationKiloPassService: {
    getSummary,
    getSetup,
    getDetail,
    getUsage,
    createCheckout,
    updateAllocation,
    cancel,
  },
}));

const NOW = '2026-07-23T12:00:00.000Z';

function queryText(call: unknown[]): string {
  const first = call[0];
  if (typeof first === 'string') return first;
  if (first && typeof first === 'object' && 'text' in first) {
    return String((first as { text?: unknown }).text ?? '');
  }
  return '';
}

async function measureOrganizationLookups<T>(
  action: () => Promise<T>
): Promise<{ result: T; statements: string[] }> {
  const querySpy = jest.spyOn(Client.prototype, 'query');
  try {
    querySpy.mockClear();
    const result = await action();
    const statements = (querySpy.mock.calls as unknown as unknown[][])
      .map(queryText)
      .filter(text => /\bfrom\s+(?:"?public"?\.)?"?organizations"?\b/i.test(text));
    return { result, statements };
  } finally {
    querySpy.mockRestore();
  }
}

describe('organization Kilo Pass router', () => {
  let createCallerForUser: typeof TestCallerFactory;
  let owner: User;
  let billingManager: User;
  let member: User;
  let childOwner: User;
  let unrelated: User;
  let parent: Organization;
  let child: Organization;
  let unrelatedOrganization: Organization;
  const agreementIds: string[] = [];
  const termVersionIds: string[] = [];

  beforeAll(async () => {
    ({ createCallerForUser } = await import('@/routers/test-utils'));
    owner = await insertTestUser({
      google_user_email: `kp-owner-${crypto.randomUUID()}@example.com`,
    });
    billingManager = await insertTestUser({
      google_user_email: `kp-billing-${crypto.randomUUID()}@example.com`,
    });
    member = await insertTestUser({
      google_user_email: `kp-member-${crypto.randomUUID()}@example.com`,
    });
    childOwner = await insertTestUser({
      google_user_email: `kp-child-owner-${crypto.randomUUID()}@example.com`,
    });
    unrelated = await insertTestUser({
      google_user_email: `kp-unrelated-${crypto.randomUUID()}@example.com`,
    });
    parent = await createOrganization('Kilo Pass parent', owner.id);
    child = await createOrganization('Kilo Pass child', childOwner.id);
    unrelatedOrganization = await createOrganization('Kilo Pass unrelated', unrelated.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    await addUserToOrganization(parent.id, billingManager.id, 'billing_manager');
    await addUserToOrganization(parent.id, member.id, 'member');
    // The first dynamic import of the app router compiles its whole module graph, which
    // exceeds the default hook budget beside other suites in a full run.
  }, 20_000);

  afterAll(async () => {
    const organizationIds = [parent.id, child.id, unrelatedOrganization.id];
    if (agreementIds.length > 0) {
      await db
        .delete(kilo_pass_org_agreements)
        .where(inArray(kilo_pass_org_agreements.id, agreementIds));
    }
    if (termVersionIds.length > 0) {
      await db
        .delete(kilo_pass_org_term_versions)
        .where(inArray(kilo_pass_org_term_versions.id, termVersionIds));
    }
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, organizationIds));
    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(eq(organizations.id, child.id));
    await db.delete(organizations).where(inArray(organizations.id, organizationIds));
  });

  beforeEach(() => {
    for (const mock of [
      getSummary,
      getSetup,
      getDetail,
      getUsage,
      createCheckout,
      updateAllocation,
      cancel,
    ]) {
      mock.mockReset();
    }
    getSummary.mockResolvedValue({
      state: 'unavailable',
      commercialState: null,
      processingCondition: null,
      agreement: null,
    });
    getSetup.mockResolvedValue({
      paidSeatCount: 2,
      cadence: 'monthly',
      renewalAt: NOW,
      planVersion: 0,
      children: [{ id: child.id, name: child.name }],
      terms: [
        {
          tier: 'tier_19',
          tierName: 'Starter',
          pricePerPassUsd: 19,
          baseCreditsPerPassUsd: 19,
          bonusCreditsPerPassUsd: 4,
          unlockSpendPerPassUsd: 19,
          bonusMode: 'after_base',
        },
      ],
    });
    getDetail.mockResolvedValue({
      state: 'active',
      commercialState: 'active',
      processingCondition: 'ready',
      tier: 'tier_19',
      cadence: 'monthly',
      terms: {
        tier: 'tier_19',
        tierName: 'Starter',
        pricePerPassUsd: 19,
        baseCreditsPerPassUsd: 19,
        bonusCreditsPerPassUsd: 4,
        unlockSpendPerPassUsd: 19,
        bonusMode: 'after_base',
      },
      paidSeatCount: 2,
      nextPaidSeatCount: 2,
      planVersion: 1,
      paidThrough: NOW,
      currentWindow: { startsAt: NOW, endsAt: '2026-08-23T12:00:00.000Z' },
      nextWindowStartsAt: '2026-08-23T12:00:00.000Z',
      latestRun: null,
      currentAllocations: [
        {
          organizationId: parent.id,
          organizationName: parent.name,
          passCount: 1,
          kind: 'parent',
          hasProratedCredits: false,
          baseCreditsMicrodollars: 19_000_000,
          qualifyingSpendMicrodollars: 0,
          unlockTargetMicrodollars: 19_000_000,
          bonusCreditsMicrodollars: 4_000_000,
          bonusState: 'locked',
        },
      ],
      nextAllocations: [
        { organizationId: parent.id, organizationName: parent.name, passCount: 1, kind: 'parent' },
        { organizationId: child.id, organizationName: child.name, passCount: 1, kind: 'child' },
      ],
    });
    getUsage.mockResolvedValue(null);
    createCheckout.mockResolvedValue({ kind: 'payment_action', clientSecret: 'pi_secret_1' });
    updateAllocation.mockResolvedValue({ planVersion: 2, nextWindowStartsAt: NOW });
    cancel.mockResolvedValue({ state: 'cancel_at_period_end', effectiveAt: NOW });
  });

  it('validates cadence output fields using canonical KILO_PASS_CADENCES', async () => {
    const detail = await getDetail({ organizationId: parent.id });
    const setup = await getSetup({ organizationId: parent.id });
    const mockCadence = (cadence: string) => {
      getDetail.mockResolvedValue({ ...detail, cadence: cadence as never });
      getSetup.mockResolvedValue({ ...setup, cadence: cadence as never });
      getSummary.mockResolvedValue({
        state: 'active',
        commercialState: 'active',
        processingCondition: 'ready',
        agreement: {
          tier: detail.tier,
          cadence: cadence as never,
          paidSeatCount: detail.paidSeatCount,
          planVersion: detail.planVersion,
          paidThrough: detail.paidThrough,
          terms: detail.terms,
        },
      });
    };
    const caller = await createCallerForUser(owner.id);

    for (const cadence of ['monthly', 'yearly'] as const) {
      mockCadence(cadence);
      await expect(
        caller.organizations.kiloPass.summary({ organizationId: parent.id })
      ).resolves.toMatchObject({ agreement: { cadence } });
      await expect(
        caller.organizations.kiloPass.setup({ organizationId: parent.id })
      ).resolves.toMatchObject({ cadence });
      await expect(
        caller.organizations.kiloPass.detail({ organizationId: parent.id })
      ).resolves.toMatchObject({ cadence });
    }

    mockCadence('quarterly');
    await expect(
      caller.organizations.kiloPass.summary({ organizationId: parent.id })
    ).rejects.toThrow();
    await expect(
      caller.organizations.kiloPass.setup({ organizationId: parent.id })
    ).rejects.toThrow();
    await expect(
      caller.organizations.kiloPass.detail({ organizationId: parent.id })
    ).rejects.toThrow();

    mockCadence('weekly');
    await expect(
      caller.organizations.kiloPass.summary({ organizationId: parent.id })
    ).rejects.toThrow();
    await expect(
      caller.organizations.kiloPass.setup({ organizationId: parent.id })
    ).rejects.toThrow();
    await expect(
      caller.organizations.kiloPass.detail({ organizationId: parent.id })
    ).rejects.toThrow();
  });

  it('allows an owner and billing manager to read parent agreement data', async () => {
    const ownerCaller = await createCallerForUser(owner.id);
    const billingCaller = await createCallerForUser(billingManager.id);

    await expect(
      ownerCaller.organizations.kiloPass.summary({ organizationId: parent.id })
    ).resolves.toEqual({
      state: 'unavailable',
      commercialState: null,
      processingCondition: null,
      agreement: null,
    });
    await expect(
      billingCaller.organizations.kiloPass.eligibleSeatPurchase({ organizationId: parent.id })
    ).resolves.toBeNull();
    await expect(
      billingCaller.organizations.kiloPass.detail({ organizationId: parent.id })
    ).resolves.toMatchObject({
      state: 'active',
      commercialState: 'active',
      processingCondition: 'ready',
    });
  });

  it('reads the organization row once for summary and checkout', async () => {
    const caller = await createCallerForUser(owner.id);

    const summary = await measureOrganizationLookups(() =>
      caller.organizations.kiloPass.summary({ organizationId: parent.id })
    );
    expect(summary.statements).toHaveLength(1);
    expect(summary.result).toEqual({
      state: 'unavailable',
      commercialState: null,
      processingCondition: null,
      agreement: null,
    });

    const checkout = await measureOrganizationLookups(() =>
      caller.organizations.kiloPass.createCheckout({
        organizationId: parent.id,
        tier: 'tier_49',
        allocations: [{ childOrganizationId: child.id, passCount: 2 }],
      })
    );
    expect(checkout.statements).toHaveLength(1);
    expect(checkout.result).toEqual({ kind: 'payment_action', clientSecret: 'pi_secret_1' });
  });

  it('reads the organization row once for billing history with billed agreements', async () => {
    await db
      .update(organizations)
      .set({ stripe_customer_id: `cus_kilo_pass_${crypto.randomUUID()}` })
      .where(eq(organizations.id, parent.id));
    const [termVersion] = await db
      .insert(kilo_pass_org_term_versions)
      .values({
        version_key: `kp-test-${crypto.randomUUID()}`,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        billing_price_microdollars_per_pass: 1,
        base_credit_microdollars_per_pass: 1,
        bonus_credit_microdollars_per_pass: 0,
        unlock_spend_microdollars_per_pass: 0,
        bonus_mode: KiloPassOrgBonusMode.AfterBase,
      })
      .returning({ id: kilo_pass_org_term_versions.id });
    termVersionIds.push(termVersion.id);
    const [agreement] = await db
      .insert(kilo_pass_org_agreements)
      .values({
        parent_organization_id: parent.id,
        term_version_id: termVersion.id,
        state: 'active',
        purchase_channel: 'manual',
        cadence: KiloPassCadence.Monthly,
        purchased_pass_capacity: 1,
        issuance_anchor_at: NOW,
        provider_seat_add_on_item_id: `si_${crypto.randomUUID()}`,
        provider_subscription_id: `sub_${crypto.randomUUID()}`,
      })
      .returning({ id: kilo_pass_org_agreements.id });
    agreementIds.push(agreement.id);

    const caller = await createCallerForUser(owner.id);
    const history = await measureOrganizationLookups(() =>
      caller.organizations.kiloPass.billingHistory({ organizationId: parent.id })
    );

    expect(history.statements).toHaveLength(1);
    expect(history.result).toEqual({ entries: [], hasMore: false, cursor: null });
  });

  it('allows billing roles to read Kilo Pass usage and denies regular members', async () => {
    const detail = await getDetail({ organizationId: parent.id });
    getUsage.mockResolvedValue({
      tier: detail.tier,
      terms: detail.terms,
      currentWindow: detail.currentWindow!,
      currentAllocations: detail.currentAllocations,
    });
    const billingCaller = await createCallerForUser(billingManager.id);
    const memberCaller = await createCallerForUser(member.id);

    await expect(
      billingCaller.organizations.kiloPass.usage({ organizationId: parent.id })
    ).resolves.toMatchObject({ tier: 'tier_19' });
    await expect(
      memberCaller.organizations.kiloPass.usage({ organizationId: parent.id })
    ).rejects.toThrow('required organizational role');
  });

  it.each([
    ['member', () => member.id, () => parent.id, 'required organizational role'],
    ['child owner', () => childOwner.id, () => child.id, 'parent organization'],
    ['unrelated user', () => unrelated.id, () => parent.id, 'do not have access'],
  ])('denies a %s', async (_label, userId, organizationId, message) => {
    const caller = await createCallerForUser(userId());
    await expect(
      caller.organizations.kiloPass.summary({ organizationId: organizationId() })
    ).rejects.toThrow(message);
    await expect(
      caller.organizations.kiloPass.eligibleSeatPurchase({ organizationId: organizationId() })
    ).rejects.toThrow(message);
  });

  it('denies a child owner checkout on the membership-only parent procedure', async () => {
    const caller = await createCallerForUser(childOwner.id);
    await expect(
      caller.organizations.kiloPass.createCheckout({
        organizationId: child.id,
        tier: 'tier_19',
        allocations: [],
      })
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Kilo Pass for Organizations can only be managed from the parent organization',
    });
  });

  it('passes a payment-action result through the Stripe-free checkout boundary', async () => {
    const caller = await createCallerForUser(owner.id);
    await expect(
      caller.organizations.kiloPass.createCheckout({
        organizationId: parent.id,
        tier: 'tier_49',
        allocations: [{ childOrganizationId: child.id, passCount: 2 }],
      })
    ).resolves.toEqual({ kind: 'payment_action', clientSecret: 'pi_secret_1' });
    expect(createCheckout).toHaveBeenCalledWith(
      {
        organizationId: parent.id,
        actorUserId: owner.id,
        tier: 'tier_49',
        allocations: [{ childOrganizationId: child.id, passCount: 2 }],
      },
      expect.any(Function)
    );
  });

  it('rejects duplicate allocations before calling the service', async () => {
    const caller = await createCallerForUser(owner.id);
    await expect(
      caller.organizations.kiloPass.createCheckout({
        organizationId: parent.id,
        tier: 'tier_19',
        allocations: [
          { childOrganizationId: child.id, passCount: 1 },
          { childOrganizationId: child.id, passCount: 1 },
        ],
      })
    ).rejects.toThrow('Each child organization can appear at most once');
    expect(createCheckout).not.toHaveBeenCalled();
  });

  it.each([
    ['schedule_conflict', 'PRECONDITION_FAILED', 'another scheduled change'],
    ['schedule_unavailable', 'CONFLICT', 'could not prepare'],
  ] as const)(
    'maps a checkout %s to tRPC %s with a specific message',
    async (reason, code, message) => {
      const { OrganizationKiloPassCheckoutScheduleError } =
        await import('@/lib/kilo-pass-org/cancellation-schedule');
      createCheckout.mockRejectedValue(new OrganizationKiloPassCheckoutScheduleError(reason));
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.kiloPass.createCheckout({
          organizationId: parent.id,
          tier: 'tier_19',
          allocations: [],
        })
      ).rejects.toMatchObject({ code, message: expect.stringContaining(message) });
    }
  );

  it('maps a stale plan service conflict to tRPC CONFLICT', async () => {
    updateAllocation.mockRejectedValue(new Error('STALE_PLAN_VERSION'));
    const caller = await createCallerForUser(owner.id);
    await expect(
      caller.organizations.kiloPass.updateAllocation({
        organizationId: parent.id,
        expectedPlanVersion: 1,
        allocations: [{ childOrganizationId: child.id, passCount: 1 }],
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});
