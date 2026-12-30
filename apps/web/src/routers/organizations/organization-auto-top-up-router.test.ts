import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  auto_top_up_configs,
  bouncer_credit_event_outbox,
  organization_memberships,
  organization_service_fee_exemptions,
  organizations,
  stripe_dispute_cases,
  stripe_service_fee_assessments,
} from '@kilocode/db/schema';
import type { User, Organization } from '@kilocode/db/schema';
import {
  StripeDisputeCaseStatus,
  StripeDisputeOwnerClassification,
} from '@kilocode/db/schema-types';
import { eq, inArray } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createOrganization,
  addUserToOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import {
  AUTO_TOP_UP_ATTEMPT_LOCK_TIMEOUT_SECONDS,
  DEFAULT_ORG_AUTO_TOP_UP_AMOUNT_CENTS,
  DEFAULT_ORG_AUTO_TOP_UP_THRESHOLD_CENTS,
} from '@kilocode/web-shared/lib/autoTopUpConstants';
import type Stripe from 'stripe';
import { invalidatePaymentMethodInfoCache } from '@/lib/stripePaymentMethodInfo';
import {
  getOrganizationAutoTopUpConfigRow,
  organizationAutoTopUpRouter,
} from '@/routers/organizations/organization-auto-top-up-router';
import { TRPCError } from '@trpc/server';
import { assertChargeAllowed } from '@kilocode/web-shared/lib/bouncer/charge-gate';
import { findOrganizationPayerFamily } from '@kilocode/worker-utils/account-access';

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({ autoTopUp: organizationAutoTopUpRouter }),
});
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

// Mock Stripe client to avoid API calls in tests
jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const client = {
    paymentMethods: {
      retrieve: jest.fn(),
    },
    checkout: {
      sessions: {
        create: jest.fn().mockResolvedValue({
          id: 'cs_test_org_auto_topup',
          created: 1_700_000_000,
          url: 'https://checkout.stripe.com/test-session',
        }),
        listLineItems: jest.fn().mockResolvedValue({ data: [], has_more: false }),
        expire: jest.fn().mockResolvedValue({}),
      },
    },
  };
  return {
    client,
    getStripeClient: async () => client,
    createStripeCustomer: jest.fn(async (params: { metadata: { organizationId: string } }) => ({
      id: `cus_test_${params.metadata.organizationId}`,
    })),
  };
});

jest.mock('@kilocode/worker-utils/account-access', () => {
  const actual = jest.requireActual('@kilocode/worker-utils/account-access');
  return {
    ...actual,
    findOrganizationPayerFamily: jest.fn(
      (...args: Parameters<typeof actual.findOrganizationPayerFamily>) =>
        actual.findOrganizationPayerFamily(...args)
    ),
  };
});

jest.mock('@kilocode/web-shared/lib/bouncer/charge-gate', () => ({
  CHARGE_GATE_BLOCKED_MESSAGE: 'We could not start this payment. Contact support.',
  assertChargeAllowed: jest.fn().mockResolvedValue(undefined),
  decideCheckoutCharge: jest.fn().mockResolvedValue(null),
}));

const { client } = jest.requireMock<{ client: Stripe }>('@kilocode/web-shared/lib/stripe-client');
const mockedAssertChargeAllowed = jest.mocked(assertChargeAllowed);
const mockedFindOrganizationPayerFamily = jest.mocked(findOrganizationPayerFamily);

describe('organization auto-top-up router', () => {
  let ownerUser: User;
  let memberUser: User;
  let nonMemberUser: User;
  let testOrg: Organization;

  beforeAll(async () => {
    // Create test users
    ownerUser = await insertTestUser({
      google_user_email: `org-atu-owner-${Date.now()}@example.com`,
      google_user_name: 'Org ATU Owner',
      stripe_customer_id: `cus_owner_${Date.now()}`,
    });

    memberUser = await insertTestUser({
      google_user_email: `org-atu-member-${Date.now()}@example.com`,
      google_user_name: 'Org ATU Member',
    });

    nonMemberUser = await insertTestUser({
      google_user_email: `org-atu-nonmember-${Date.now()}@example.com`,
      google_user_name: 'Org ATU Non-Member',
    });

    // Create test organization
    testOrg = await createOrganization('Auto TopUp Router Test Org', ownerUser.id);
    await db
      .update(organizations)
      .set({
        stripe_customer_id: `cus_org_router_${Date.now()}`,
        auto_top_up_enabled: false,
      })
      .where(eq(organizations.id, testOrg.id));

    // Add member to org
    await addUserToOrganization(testOrg.id, memberUser.id, 'member');
  });

  afterAll(async () => {
    await db
      .delete(auto_top_up_configs)
      .where(eq(auto_top_up_configs.owned_by_organization_id, testOrg.id));
    await db
      .delete(stripe_dispute_cases)
      .where(eq(stripe_dispute_cases.organization_id, testOrg.id));
    await db
      .delete(stripe_service_fee_assessments)
      .where(eq(stripe_service_fee_assessments.organization_id, testOrg.id));
    await db
      .delete(organization_service_fee_exemptions)
      .where(eq(organization_service_fee_exemptions.organization_id, testOrg.id));
    await db.delete(organizations).where(eq(organizations.id, testOrg.id));
  });

  beforeEach(async () => {
    invalidatePaymentMethodInfoCache();
    mockedAssertChargeAllowed.mockReset();
    mockedAssertChargeAllowed.mockResolvedValue(undefined);
    mockedFindOrganizationPayerFamily.mockClear();
    jest.mocked(client.checkout.sessions.create).mockClear();
    // Reset org state
    await db
      .update(organizations)
      .set({ auto_top_up_enabled: false })
      .where(eq(organizations.id, testOrg.id));
    await db
      .delete(auto_top_up_configs)
      .where(eq(auto_top_up_configs.owned_by_organization_id, testOrg.id));
    await db
      .delete(stripe_dispute_cases)
      .where(eq(stripe_dispute_cases.organization_id, testOrg.id));
    // The durable bouncer outbox persists charge attempts across tests; clear only this suite's
    // fixture owners so concurrent suites' rows are untouched.
    await db
      .delete(bouncer_credit_event_outbox)
      .where(
        inArray(bouncer_credit_event_outbox.user_id, [
          ownerUser.id,
          memberUser.id,
          nonMemberUser.id,
        ])
      );
  });

  describe('getConfig', () => {
    it('returns default config when no auto-top-up is configured', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.autoTopUp.getConfig({
        organizationId: testOrg.id,
      });

      expect(result).toEqual({
        enabled: false,
        amountCents: DEFAULT_ORG_AUTO_TOP_UP_AMOUNT_CENTS,
        thresholdCents: DEFAULT_ORG_AUTO_TOP_UP_THRESHOLD_CENTS,
        paymentMethod: null,
      });
    });

    it('returns config with payment method when configured', async () => {
      // Create config with payment method
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        owned_by_user_id: null,
        stripe_payment_method_id: 'pm_test_config_123',
        amount_cents: 10000,
        threshold_cents: 10000,
      });
      jest.mocked(client.paymentMethods.retrieve).mockResolvedValueOnce({
        id: 'pm_test_config_123',
        type: 'card',
        card: { last4: '4242', brand: 'visa' },
        link: null,
      } as unknown as Stripe.Response<Stripe.PaymentMethod>);

      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.autoTopUp.getConfig({
        organizationId: testOrg.id,
      });

      expect(result.amountCents).toBe(10000);
      expect(result.thresholdCents).toBe(10000);
      expect(result.paymentMethod).toEqual({
        type: 'card',
        last4: '4242',
        brand: 'visa',
        linkEmail: null,
        stripePaymentMethodId: 'pm_test_config_123',
      });
    });

    it('caches the payment method lookup across repeat config reads', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        owned_by_user_id: null,
        stripe_payment_method_id: 'pm_test_cached_config',
        amount_cents: 10000,
        threshold_cents: 10000,
      });
      const retrieveMock = jest.mocked(client.paymentMethods.retrieve);
      retrieveMock.mockClear();
      retrieveMock.mockResolvedValue({
        id: 'pm_test_cached_config',
        type: 'card',
        card: { last4: '4242', brand: 'visa' },
        link: null,
      } as unknown as Stripe.Response<Stripe.PaymentMethod>);

      const caller = await createCallerForUser(ownerUser.id);
      const first = await caller.organizations.autoTopUp.getConfig({ organizationId: testOrg.id });
      const second = await caller.organizations.autoTopUp.getConfig({ organizationId: testOrg.id });

      expect(retrieveMock).toHaveBeenCalledTimes(1);
      expect(second).toEqual(first);
    });

    it('throws NOT_FOUND for a soft-deleted organization and excludes it from the direct query', async () => {
      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, testOrg.id));
      try {
        // organizationBillingProcedure rejects the deleted organization before getConfig runs,
        // so assert the query's `deleted_at IS NULL` predicate directly as well.
        await expect(getOrganizationAutoTopUpConfigRow(testOrg.id)).resolves.toBeUndefined();

        const caller = await createCallerForUser(ownerUser.id);
        await expect(
          caller.organizations.autoTopUp.getConfig({ organizationId: testOrg.id })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      } finally {
        await db
          .update(organizations)
          .set({ deleted_at: null })
          .where(eq(organizations.id, testOrg.id));
      }
    });

    it('throws UNAUTHORIZED for non-owner members', async () => {
      const caller = await createCallerForUser(memberUser.id);

      await expect(
        caller.organizations.autoTopUp.getConfig({ organizationId: testOrg.id })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('throws UNAUTHORIZED for non-members', async () => {
      const caller = await createCallerForUser(nonMemberUser.id);

      await expect(
        caller.organizations.autoTopUp.getConfig({ organizationId: testOrg.id })
      ).rejects.toThrow('You do not have access to this organization');
    });
  });

  describe('toggle', () => {
    it('disables auto-top-up when currentEnabled is true', async () => {
      await db
        .update(organizations)
        .set({ auto_top_up_enabled: true })
        .where(eq(organizations.id, testOrg.id));

      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.autoTopUp.toggle({
        organizationId: testOrg.id,
        currentEnabled: true,
      });

      expect(result).toEqual({ enabled: false });

      // Verify DB was updated
      const org = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(org?.auto_top_up_enabled).toBe(false);
    });

    it('refuses to enable a saved payment method when Bouncer blocks the charge', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        owned_by_user_id: null,
        stripe_payment_method_id: 'pm_test_bouncer_blocked',
        amount_cents: 10000,
        disabled_reason: 'card_declined',
      });
      mockedAssertChargeAllowed.mockRejectedValueOnce(
        new TRPCError({
          code: 'FORBIDDEN',
          message: 'We could not start this payment. Contact support.',
        })
      );

      const caller = await createCallerForUser(ownerUser.id);
      await expect(
        caller.organizations.autoTopUp.toggle({
          organizationId: testOrg.id,
          currentEnabled: false,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      expect(mockedAssertChargeAllowed).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: ownerUser.id,
          organizationId: testOrg.id,
          flow: 'auto_topup',
        })
      );
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.disabled_reason).toBe('card_declined');
      const org = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(org?.auto_top_up_enabled).toBe(false);
    });

    it('refuses a no-payment-method checkout before creating a Stripe customer when Bouncer blocks', async () => {
      const orgBefore = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      const originalCustomerId = orgBefore?.stripe_customer_id ?? null;
      await db
        .update(organizations)
        .set({ stripe_customer_id: null })
        .where(eq(organizations.id, testOrg.id));
      mockedAssertChargeAllowed.mockRejectedValueOnce(
        new TRPCError({
          code: 'FORBIDDEN',
          message: 'We could not start this payment. Contact support.',
        })
      );

      try {
        const caller = await createCallerForUser(ownerUser.id);
        await expect(
          caller.organizations.autoTopUp.toggle({
            organizationId: testOrg.id,
            currentEnabled: false,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });

        expect(client.checkout.sessions.create).not.toHaveBeenCalled();
        const rows = await db
          .select()
          .from(bouncer_credit_event_outbox)
          .where(eq(bouncer_credit_event_outbox.user_id, ownerUser.id));
        expect(rows).toHaveLength(0);
        const org = await db.query.organizations.findFirst({
          where: eq(organizations.id, testOrg.id),
        });
        expect(org?.stripe_customer_id).toBeNull();
      } finally {
        await db
          .update(organizations)
          .set({ stripe_customer_id: originalCustomerId })
          .where(eq(organizations.id, testOrg.id));
      }
    });

    it.each(['stripe_dispute_accepted', 'stripe_dispute_accepted:dp_toggle_test'])(
      'rejects enabling when the config is dispute-disabled with "%s"',
      async reason => {
        await db.insert(auto_top_up_configs).values({
          owned_by_organization_id: testOrg.id,
          owned_by_user_id: null,
          stripe_payment_method_id: 'pm_test_dispute_locked',
          amount_cents: 10000,
          disabled_reason: reason,
        });

        const caller = await createCallerForUser(ownerUser.id);
        await expect(
          caller.organizations.autoTopUp.toggle({
            organizationId: testOrg.id,
            currentEnabled: false,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });

        expect(mockedAssertChargeAllowed).not.toHaveBeenCalled();
        expect(mockedFindOrganizationPayerFamily).not.toHaveBeenCalled();
        const config = await db.query.auto_top_up_configs.findFirst({
          where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
        });
        expect(config?.disabled_reason).toBe(reason);
        const org = await db.query.organizations.findFirst({
          where: eq(organizations.id, testOrg.id),
        });
        expect(org?.auto_top_up_enabled).toBe(false);
      }
    );

    it('rejects enabling when a concurrent dispute acceptance lands under the lock', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        owned_by_user_id: null,
        stripe_payment_method_id: 'pm_test_dispute_race',
        amount_cents: 10000,
        disabled_reason: 'card_declined',
      });
      mockedAssertChargeAllowed.mockImplementationOnce(async () => {
        await db
          .update(auto_top_up_configs)
          .set({ disabled_reason: 'stripe_dispute_accepted:dp_race' })
          .where(eq(auto_top_up_configs.owned_by_organization_id, testOrg.id));
      });

      const caller = await createCallerForUser(ownerUser.id);
      await expect(
        caller.organizations.autoTopUp.toggle({
          organizationId: testOrg.id,
          currentEnabled: false,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.disabled_reason).toBe('stripe_dispute_accepted:dp_race');
      const org = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(org?.auto_top_up_enabled).toBe(false);
    });

    it('rejects enabling when an accepted dispute case exists without a config row', async () => {
      await db.insert(stripe_dispute_cases).values({
        stripe_dispute_id: `dp_toggle_case_${crypto.randomUUID()}`,
        stripe_event_id: `evt_toggle_case_${crypto.randomUUID()}`,
        owner_classification: StripeDisputeOwnerClassification.Organization,
        organization_id: testOrg.id,
        status: StripeDisputeCaseStatus.Accepted,
      });

      const caller = await createCallerForUser(ownerUser.id);
      await expect(
        caller.organizations.autoTopUp.toggle({
          organizationId: testOrg.id,
          currentEnabled: false,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      expect(mockedAssertChargeAllowed).not.toHaveBeenCalled();
      expect(client.checkout.sessions.create).not.toHaveBeenCalled();
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config).toBeUndefined();
      const org = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(org?.auto_top_up_enabled).toBe(false);
    });

    it('rejects invalid settings before asking Bouncer', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        owned_by_user_id: null,
        stripe_payment_method_id: 'pm_test_invalid_before_bouncer',
        amount_cents: 10000,
      });

      const caller = await createCallerForUser(ownerUser.id);
      await expect(
        caller.organizations.autoTopUp.toggle({
          organizationId: testOrg.id,
          currentEnabled: false,
          thresholdCents: 50000,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      expect(mockedAssertChargeAllowed).not.toHaveBeenCalled();
      expect(mockedFindOrganizationPayerFamily).not.toHaveBeenCalled();
    });

    it('resolves the payer family once when enabling without a saved payment method', async () => {
      const orgBefore = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      const originalCustomerId = orgBefore?.stripe_customer_id ?? null;
      await db
        .update(organizations)
        .set({ stripe_customer_id: null })
        .where(eq(organizations.id, testOrg.id));

      try {
        const caller = await createCallerForUser(ownerUser.id);
        const result = await caller.organizations.autoTopUp.toggle({
          organizationId: testOrg.id,
          currentEnabled: false,
          amountCents: 50000,
        });

        expect(result.enabled).toBe(false);
        expect(mockedFindOrganizationPayerFamily).toHaveBeenCalledTimes(1);
        expect(mockedFindOrganizationPayerFamily).toHaveBeenCalledWith(
          expect.anything(),
          testOrg.id
        );
        const rows = await db
          .select()
          .from(bouncer_credit_event_outbox)
          .where(eq(bouncer_credit_event_outbox.user_id, ownerUser.id));
        expect(rows).toHaveLength(1);
        expect(rows[0].payload).toEqual(
          expect.objectContaining({
            orgId: testOrg.id,
            accountCreatedAt: new Date(testOrg.created_at).toISOString(),
            accountUsedMicrodollars: testOrg.microdollars_used,
          })
        );
      } finally {
        await db
          .delete(bouncer_credit_event_outbox)
          .where(eq(bouncer_credit_event_outbox.user_id, ownerUser.id));
        await db
          .update(organizations)
          .set({ stripe_customer_id: originalCustomerId })
          .where(eq(organizations.id, testOrg.id));
      }
    });

    it('resolves the payer family once for a child organization setup checkout', async () => {
      const child = await createOrganization('Payer Family Child', ownerUser.id);
      const parentBefore = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      const originalParentUsed = parentBefore?.microdollars_used ?? 0;
      await db
        .update(organizations)
        .set({
          parent_organization_id: testOrg.id,
          microdollars_used: 7890,
          stripe_customer_id: null,
        })
        .where(eq(organizations.id, child.id));
      await db
        .update(organizations)
        .set({ microdollars_used: 123456 })
        .where(eq(organizations.id, testOrg.id));

      try {
        const caller = await createCallerForUser(ownerUser.id);
        const result = await caller.organizations.autoTopUp.toggle({
          organizationId: child.id,
          currentEnabled: false,
        });

        expect(result.enabled).toBe(false);
        expect(mockedFindOrganizationPayerFamily).toHaveBeenCalledTimes(1);
        expect(mockedFindOrganizationPayerFamily).toHaveBeenCalledWith(expect.anything(), child.id);
        const [params] = jest.mocked(client.checkout.sessions.create).mock.calls.at(-1) as [
          Stripe.Checkout.SessionCreateParams,
        ];
        expect(params.metadata).toEqual(
          expect.objectContaining({ organizationId: child.id, rootOrganizationId: testOrg.id })
        );
        expect(params.payment_intent_data?.metadata).toEqual(
          expect.objectContaining({ organizationId: child.id, rootOrganizationId: testOrg.id })
        );
        const rows = await db
          .select()
          .from(bouncer_credit_event_outbox)
          .where(eq(bouncer_credit_event_outbox.user_id, ownerUser.id));
        expect(rows).toHaveLength(1);
        expect(rows[0].payload).toEqual(
          expect.objectContaining({
            orgId: testOrg.id,
            accountCreatedAt: new Date(testOrg.created_at).toISOString(),
            accountUsedMicrodollars: 131346,
          })
        );
      } finally {
        await db
          .delete(bouncer_credit_event_outbox)
          .where(eq(bouncer_credit_event_outbox.user_id, ownerUser.id));
        await db
          .update(organizations)
          .set({ microdollars_used: originalParentUsed })
          .where(eq(organizations.id, testOrg.id));
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, child.id));
        await db
          .delete(stripe_service_fee_assessments)
          .where(eq(stripe_service_fee_assessments.organization_id, child.id));
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, child.id));
        await db.delete(organizations).where(eq(organizations.id, child.id));
      }
    });

    it('enables auto-top-up directly when payment method exists', async () => {
      // Create config with payment method
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        owned_by_user_id: null,
        stripe_payment_method_id: 'pm_test_enable',
        amount_cents: 5000,
        disabled_reason: 'card_declined', // Should be cleared
      });

      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.autoTopUp.toggle({
        organizationId: testOrg.id,
        currentEnabled: false,
      });

      expect(result).toEqual({ enabled: true });

      // Verify DB was updated
      const org = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(org?.auto_top_up_enabled).toBe(true);

      // Verify disabled_reason was cleared
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.disabled_reason).toBeNull();
      expect(mockedAssertChargeAllowed).toHaveBeenCalledTimes(1);
    });

    it('preserves an active in-flight attempt_started_at lock when re-enabling auto-top-up', async () => {
      const inFlightStartedAt = new Date().toISOString();
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        owned_by_user_id: null,
        stripe_payment_method_id: 'pm_test_in_flight_lock',
        amount_cents: 5000,
        disabled_reason: 'card_declined',
        attempt_started_at: inFlightStartedAt,
      });

      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.autoTopUp.toggle({
        organizationId: testOrg.id,
        currentEnabled: false,
      });

      expect(result).toEqual({ enabled: true });

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.disabled_reason).toBeNull();
      expect(config?.attempt_started_at).not.toBeNull();
      expect(new Date(config!.attempt_started_at!).getTime()).toBe(
        new Date(inFlightStartedAt).getTime()
      );
    });

    it('clears an expired attempt_started_at lock when re-enabling auto-top-up', async () => {
      const expiredStartedAt = new Date(
        Date.now() - (AUTO_TOP_UP_ATTEMPT_LOCK_TIMEOUT_SECONDS + 60) * 1000
      ).toISOString();
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        owned_by_user_id: null,
        stripe_payment_method_id: 'pm_test_expired_lock',
        amount_cents: 5000,
        attempt_started_at: expiredStartedAt,
      });

      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.autoTopUp.toggle({
        organizationId: testOrg.id,
        currentEnabled: false,
      });

      expect(result).toEqual({ enabled: true });

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.attempt_started_at).toBeNull();
    });

    it('returns redirectUrl when no payment method exists', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.autoTopUp.toggle({
        organizationId: testOrg.id,
        currentEnabled: false,
        amountCents: 50000,
      });

      expect(result.enabled).toBe(false);
      expect(result.redirectUrl).toBeDefined();
      expect(typeof result.redirectUrl).toBe('string');

      // `reportChargeAttempted` is awaited by the mutation, so the durable outbox row is
      // already committed when the mutation resolves.
      const rows = await db
        .select()
        .from(bouncer_credit_event_outbox)
        .where(eq(bouncer_credit_event_outbox.user_id, ownerUser.id));
      expect(rows).toHaveLength(1);
      expect(rows[0].event_type).toBe('charge.attempted');
      expect(rows[0].user_id).toBe(ownerUser.id);
      expect(rows[0].payload).toEqual(
        expect.objectContaining({
          type: 'charge.attempted',
          flow: 'auto_topup',
          userId: ownerUser.id,
          orgId: testOrg.id,
          amountCents: 50000,
          accountCreatedAt: new Date(testOrg.created_at).toISOString(),
          accountUsedMicrodollars: testOrg.microdollars_used,
        })
      );
    });

    it('saves the threshold when enabling with an existing payment method', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        stripe_payment_method_id: 'pm_test_enable_threshold',
        amount_cents: 100000,
      });

      const caller = await createCallerForUser(ownerUser.id);
      await caller.organizations.autoTopUp.toggle({
        organizationId: testOrg.id,
        currentEnabled: false,
        thresholdCents: 50000,
      });

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.threshold_cents).toBe(50000);
      expect(config?.amount_cents).toBe(100000);
    });

    it('rejects enabling when the saved amount is below the requested threshold', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        stripe_payment_method_id: 'pm_test_enable_invalid',
        amount_cents: 10000,
      });

      const caller = await createCallerForUser(ownerUser.id);
      await expect(
        caller.organizations.autoTopUp.toggle({
          organizationId: testOrg.id,
          currentEnabled: false,
          thresholdCents: 50000,
        })
      ).rejects.toThrow(/at least the balance threshold/);

      const org = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(org?.auto_top_up_enabled).toBe(false);
    });

    it('sends the threshold to the setup checkout when no payment method exists', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      await caller.organizations.autoTopUp.toggle({
        organizationId: testOrg.id,
        currentEnabled: false,
        amountCents: 100000,
        thresholdCents: 50000,
      });

      const [params] = jest.mocked(client.checkout.sessions.create).mock.calls.at(-1) as [
        Stripe.Checkout.SessionCreateParams,
      ];
      expect(params.payment_intent_data?.metadata).toEqual(
        expect.objectContaining({ amountCents: '100000', thresholdCents: '50000' })
      );
    });

    it('enables auto-top-up on a child organization for a parent owner without a child membership', async () => {
      const childOwner = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@inherited-child-owner.example.com`,
        is_admin: false,
      });
      const child = await createOrganization('Inherited Auto TopUp Child', childOwner.id);
      await db
        .update(organizations)
        .set({ parent_organization_id: testOrg.id, require_seats: false })
        .where(eq(organizations.id, child.id));
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: child.id,
        stripe_payment_method_id: 'pm_inherited_child',
        amount_cents: 5000,
      });

      try {
        const caller = await createCallerForUser(ownerUser.id);
        const result = await caller.organizations.autoTopUp.toggle({
          organizationId: child.id,
          currentEnabled: false,
        });

        expect(result).toEqual({ enabled: true });
        const childRow = await db.query.organizations.findFirst({
          where: eq(organizations.id, child.id),
        });
        expect(childRow?.auto_top_up_enabled).toBe(true);
      } finally {
        await db
          .delete(auto_top_up_configs)
          .where(eq(auto_top_up_configs.owned_by_organization_id, child.id));
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, child.id));
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, child.id));
        await db.delete(organizations).where(eq(organizations.id, child.id));
      }
    });

    it('throws UNAUTHORIZED for non-owner members', async () => {
      const caller = await createCallerForUser(memberUser.id);

      await expect(
        caller.organizations.autoTopUp.toggle({
          organizationId: testOrg.id,
          currentEnabled: false,
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });
  });

  describe('updateAmount', () => {
    it('updates amount_cents in config', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        owned_by_user_id: null,
        stripe_payment_method_id: 'pm_test_amount',
        amount_cents: 5000,
      });

      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.autoTopUp.updateAmount({
        organizationId: testOrg.id,
        amountCents: 10000,
      });

      expect(result.success).toBe(true);

      // Verify DB was updated
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.amount_cents).toBe(10000);
    });

    it('accepts the $5,000 amount', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        stripe_payment_method_id: 'pm_test_amount',
        amount_cents: 50000,
      });

      const caller = await createCallerForUser(ownerUser.id);
      await caller.organizations.autoTopUp.updateAmount({
        organizationId: testOrg.id,
        amountCents: 500000,
      });

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.amount_cents).toBe(500000);
    });

    it('rejects an amount below the configured threshold', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        stripe_payment_method_id: 'pm_test_amount',
        amount_cents: 50000,
        threshold_cents: 50000,
      });

      const caller = await createCallerForUser(ownerUser.id);
      await expect(
        caller.organizations.autoTopUp.updateAmount({
          organizationId: testOrg.id,
          amountCents: 10000,
        })
      ).rejects.toThrow(/at least the balance threshold/);
    });
  });

  describe('updateThreshold', () => {
    it('updates the threshold', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        stripe_payment_method_id: 'pm_test_threshold',
        amount_cents: 50000,
      });

      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.autoTopUp.updateThreshold({
        organizationId: testOrg.id,
        thresholdCents: 50000,
      });

      expect(result.success).toBe(true);
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.threshold_cents).toBe(50000);
    });

    it('rejects a threshold above the top up amount', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        stripe_payment_method_id: 'pm_test_threshold',
        amount_cents: 10000,
      });

      const caller = await createCallerForUser(ownerUser.id);
      await expect(
        caller.organizations.autoTopUp.updateThreshold({
          organizationId: testOrg.id,
          thresholdCents: 50000,
        })
      ).rejects.toThrow(/at least the balance threshold/);
    });

    it('rejects unsupported thresholds', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      await expect(
        caller.organizations.autoTopUp.updateThreshold({
          organizationId: testOrg.id,
          // @ts-expect-error testing runtime validation with an unsupported threshold
          thresholdCents: 2500,
        })
      ).rejects.toThrow(/thresholdCents/i);
    });
  });

  describe('removePaymentMethod', () => {
    it.each(['stripe_dispute_accepted', 'stripe_dispute_accepted:dp_remove_test'])(
      'refuses to remove the payment method while dispute-disabled with "%s"',
      async reason => {
        await db.insert(auto_top_up_configs).values({
          owned_by_organization_id: testOrg.id,
          owned_by_user_id: null,
          stripe_payment_method_id: 'pm_test_remove_disputed',
          amount_cents: 5000,
          disabled_reason: reason,
        });

        const caller = await createCallerForUser(ownerUser.id);
        await expect(
          caller.organizations.autoTopUp.removePaymentMethod({ organizationId: testOrg.id })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });

        const config = await db.query.auto_top_up_configs.findFirst({
          where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
        });
        expect(config?.disabled_reason).toBe(reason);
        const org = await db.query.organizations.findFirst({
          where: eq(organizations.id, testOrg.id),
        });
        expect(org?.auto_top_up_enabled).toBe(false);
      }
    );

    it('refuses to remove the payment method when an accepted dispute case exists', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        owned_by_user_id: null,
        stripe_payment_method_id: 'pm_test_remove_dispute_case',
        amount_cents: 5000,
      });
      await db.insert(stripe_dispute_cases).values({
        stripe_dispute_id: `dp_remove_case_${crypto.randomUUID()}`,
        stripe_event_id: `evt_remove_case_${crypto.randomUUID()}`,
        owner_classification: StripeDisputeOwnerClassification.Organization,
        organization_id: testOrg.id,
        status: StripeDisputeCaseStatus.Accepted,
      });

      const caller = await createCallerForUser(ownerUser.id);
      await expect(
        caller.organizations.autoTopUp.removePaymentMethod({ organizationId: testOrg.id })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config).toBeTruthy();
      const org = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(org?.auto_top_up_enabled).toBe(false);
    });

    it('deletes config and disables auto-top-up', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        owned_by_user_id: null,
        stripe_payment_method_id: 'pm_test_remove',
        amount_cents: 5000,
      });

      await db
        .update(organizations)
        .set({ auto_top_up_enabled: true })
        .where(eq(organizations.id, testOrg.id));

      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.autoTopUp.removePaymentMethod({
        organizationId: testOrg.id,
      });

      expect(result.success).toBe(true);

      // Verify config was deleted
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config).toBeUndefined();

      // Verify auto_top_up_enabled was set to false
      const org = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(org?.auto_top_up_enabled).toBe(false);
    });

    it('invalidates the cached payment method info when removing', async () => {
      const retrieveMock = jest.mocked(client.paymentMethods.retrieve);
      retrieveMock.mockClear();
      retrieveMock.mockResolvedValue({
        id: 'pm_test_remove_cached',
        type: 'card',
        card: { last4: '4242', brand: 'visa' },
        link: null,
      } as unknown as Stripe.Response<Stripe.PaymentMethod>);

      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        owned_by_user_id: null,
        stripe_payment_method_id: 'pm_test_remove_cached',
        amount_cents: 5000,
      });

      const caller = await createCallerForUser(ownerUser.id);
      await caller.organizations.autoTopUp.getConfig({ organizationId: testOrg.id });
      retrieveMock.mockClear();
      await caller.organizations.autoTopUp.getConfig({ organizationId: testOrg.id });
      expect(retrieveMock).not.toHaveBeenCalled();

      await caller.organizations.autoTopUp.removePaymentMethod({ organizationId: testOrg.id });

      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        owned_by_user_id: null,
        stripe_payment_method_id: 'pm_test_remove_cached',
        amount_cents: 5000,
      });
      await caller.organizations.autoTopUp.getConfig({ organizationId: testOrg.id });
      expect(retrieveMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('changePaymentMethod', () => {
    it.each(['stripe_dispute_accepted', 'stripe_dispute_accepted:dp_change_test'])(
      'rejects changing the payment method while dispute-disabled with "%s"',
      async reason => {
        await db.insert(auto_top_up_configs).values({
          owned_by_organization_id: testOrg.id,
          owned_by_user_id: null,
          stripe_payment_method_id: 'pm_test_change_disputed',
          amount_cents: 10000,
          disabled_reason: reason,
        });

        const caller = await createCallerForUser(ownerUser.id);
        await expect(
          caller.organizations.autoTopUp.changePaymentMethod({ organizationId: testOrg.id })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });

        expect(mockedAssertChargeAllowed).not.toHaveBeenCalled();
        expect(mockedFindOrganizationPayerFamily).not.toHaveBeenCalled();
        expect(client.checkout.sessions.create).not.toHaveBeenCalled();
        const rows = await db
          .select()
          .from(bouncer_credit_event_outbox)
          .where(eq(bouncer_credit_event_outbox.user_id, ownerUser.id));
        expect(rows).toHaveLength(0);
      }
    );

    it('rejects changing the payment method when an accepted dispute case exists', async () => {
      await db.insert(stripe_dispute_cases).values({
        stripe_dispute_id: `dp_change_case_${crypto.randomUUID()}`,
        stripe_event_id: `evt_change_case_${crypto.randomUUID()}`,
        owner_classification: StripeDisputeOwnerClassification.Organization,
        organization_id: testOrg.id,
        status: StripeDisputeCaseStatus.Accepted,
      });

      const caller = await createCallerForUser(ownerUser.id);
      await expect(
        caller.organizations.autoTopUp.changePaymentMethod({ organizationId: testOrg.id })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      expect(mockedAssertChargeAllowed).not.toHaveBeenCalled();
      expect(client.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('returns redirectUrl for Stripe checkout', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.autoTopUp.changePaymentMethod({
        organizationId: testOrg.id,
        amountCents: 50000,
      });

      expect(result.redirectUrl).toBeDefined();
      expect(typeof result.redirectUrl).toBe('string');
      expect(mockedFindOrganizationPayerFamily).toHaveBeenCalledTimes(1);
    });

    it('resolves the payer family once when changing the payment method without a Stripe customer', async () => {
      const orgBefore = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      const originalCustomerId = orgBefore?.stripe_customer_id ?? null;
      await db
        .update(organizations)
        .set({ stripe_customer_id: null })
        .where(eq(organizations.id, testOrg.id));

      try {
        const caller = await createCallerForUser(ownerUser.id);
        const result = await caller.organizations.autoTopUp.changePaymentMethod({
          organizationId: testOrg.id,
          amountCents: 50000,
        });

        expect(result.redirectUrl).toBeDefined();
        expect(mockedFindOrganizationPayerFamily).toHaveBeenCalledTimes(1);
        expect(mockedFindOrganizationPayerFamily).toHaveBeenCalledWith(
          expect.anything(),
          testOrg.id
        );
      } finally {
        await db
          .update(organizations)
          .set({ stripe_customer_id: originalCustomerId })
          .where(eq(organizations.id, testOrg.id));
      }
    });

    it('rejects invalid amountCents', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const promise = caller.organizations.autoTopUp.changePaymentMethod({
        organizationId: testOrg.id,
        // @ts-expect-error testing runtime validation with an invalid amountCents value
        amountCents: 1234,
      });
      await expect(promise).rejects.toThrow(/amountCents/i);
      expect(mockedFindOrganizationPayerFamily).not.toHaveBeenCalled();
    });

    it('keeps the saved amount and threshold in the new setup checkout', async () => {
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        stripe_payment_method_id: 'pm_test_change',
        amount_cents: 100000,
        threshold_cents: 50000,
      });

      const caller = await createCallerForUser(ownerUser.id);
      await caller.organizations.autoTopUp.changePaymentMethod({ organizationId: testOrg.id });

      const [params] = jest.mocked(client.checkout.sessions.create).mock.calls.at(-1) as [
        Stripe.Checkout.SessionCreateParams,
      ];
      expect(params.payment_intent_data?.metadata).toEqual(
        expect.objectContaining({ amountCents: '100000', thresholdCents: '50000' })
      );
    });
  });
});
