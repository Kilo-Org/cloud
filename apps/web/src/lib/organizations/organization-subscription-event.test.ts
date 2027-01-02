import { describe, test, expect, beforeEach } from '@jest/globals';
import {
  assertInviteSeatCapacity,
  getOrganizationSeatUsage,
  handleSubscriptionEvent,
  lockOrganizationInvites,
} from '@/lib/organizations/organization-seats';
import type { User, Organization } from '@kilocode/db/schema';
import {
  organization_seats_purchases,
  organization_memberships,
  organization_membership_removals,
  organization_invitations,
  external_side_effect_outbox,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, and, sql } from 'drizzle-orm';
import type Stripe from 'stripe';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { removeUserFromOrganization } from '@/lib/organizations/organization-member-removal';
import {
  createOrganization,
  inviteUserToOrganization,
  acceptOrganizationInvite,
  addUserToOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID } from '@kilocode/web-shared/lib/config.server';
import { ORGANIZATION_INVITE_SEAT_LIMIT_REACHED } from '@kilocode/app-shared/organizations';
import { getMostRecentSeatPurchase } from '@kilocode/web-shared/lib/organizations/organization-seat-purchases';
import {
  billingOrganization,
  billingOrganizationJoin,
  latestBillingOrganizationSeatPurchaseStatus,
} from '@kilocode/db/organization-entitlement';

if (STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID?.trim() === '') {
  throw new Error(
    'STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID must be set in test environment (.env.test)'
  );
}

// Mock the low-level Stripe client so the duplicate-subscription guard (H1) in
// organization-seats.ts can verify the existing subscription without hitting
// the real Stripe API. Return ended_at: null so the guard treats the existing
// subscription as still active and rejects the duplicate.
jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const client = {
    subscriptions: {
      retrieve: jest.fn().mockResolvedValue({ ended_at: null }),
    },
  };
  return { getStripeClient: async () => client };
});

function createMockSubscription(overrides: Partial<Stripe.Subscription> = {}): Stripe.Subscription {
  const baseSubscription = {
    id: `sub_test_${Math.random().toString(36).substring(7)}`,
    object: 'subscription',
    application: null,
    application_fee_percent: null,
    automatic_tax: {
      enabled: false,
      liability: null,
      disabled_reason: null,
    },
    billing_cycle_anchor: 1234567890,
    billing_thresholds: null,
    cancel_at: null,
    cancel_at_period_end: false,
    canceled_at: null,
    cancellation_details: null,
    collection_method: 'charge_automatically',
    created: 1234567890,
    currency: 'usd',
    customer: 'cus_test_customer',
    days_until_due: null,
    default_payment_method: null,
    default_source: null,
    default_tax_rates: [],
    description: null,
    discounts: [],
    ended_at: null,
    invoice_settings: {
      issuer: { type: 'self' },
      account_tax_ids: null,
    },
    items: {
      object: 'list',
      data: [
        {
          id: 'si_test_item',
          object: 'subscription_item',
          billing_thresholds: null,
          created: 1234567890,
          metadata: {},
          discounts: [],
          plan: {
            id: 'plan_test',
            object: 'plan',
            active: true,
            amount: 1000,
            amount_decimal: '1000',
            billing_scheme: 'per_unit',
            created: 1234567890,
            currency: 'usd',
            interval: 'month',
            interval_count: 1,
            livemode: false,
            metadata: {},
            meter: null,
            nickname: null,
            product: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
            tiers_mode: null,
            transform_usage: null,
            trial_period_days: null,
            usage_type: 'licensed',
          },
          price: {
            id: 'price_test',
            object: 'price',
            active: true,
            billing_scheme: 'per_unit',
            created: 1234567890,
            currency: 'usd',
            custom_unit_amount: null,
            livemode: false,
            lookup_key: null,
            metadata: {},
            nickname: null,
            product: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
            recurring: {
              interval: 'month',
              interval_count: 1,
              trial_period_days: null,
              usage_type: 'licensed',
              meter: null,
            },
            tax_behavior: 'unspecified',
            tiers_mode: null,
            transform_quantity: null,
            type: 'recurring',
            unit_amount: 1000, // $10.00 in cents
            unit_amount_decimal: '1000',
          },
          quantity: 5,
          subscription: 'sub_test',
          tax_rates: [],
          current_period_end: 1234567890 + 2592000,
          current_period_start: 1234567890,
        },
      ],
      has_more: false,
      url: '/v1/subscription_items',
    },
    latest_invoice: null,
    livemode: false,
    metadata: {
      type: 'organization_seats',
      kiloUserId: 'test-user-123',
      organizationId: 'org-test-123',
      seats: '5',
    },
    next_pending_invoice_item_invoice: null,
    on_behalf_of: null,
    pause_collection: null,
    payment_settings: {
      payment_method_options: null,
      payment_method_types: null,
      save_default_payment_method: 'off',
    },
    pending_invoice_item_interval: null,
    pending_setup_intent: null,
    pending_update: null,
    schedule: null,
    start_date: 1234567890,
    status: 'active',
    test_clock: null,
    transfer_data: null,
    trial_end: null,
    trial_settings: { end_behavior: { missing_payment_method: 'create_invoice' } },
    trial_start: null,
    ...overrides,
  } as Stripe.Subscription;

  return { ...baseSubscription, ...overrides };
}

describe('handleSubscriptionEvent', () => {
  let testUser: User;
  let testOrganization: Organization;
  let mockSubscription: Stripe.Subscription;

  beforeEach(async () => {
    testUser = await insertTestUser();
    testOrganization = await createOrganization('Test Organization', testUser.id);

    mockSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
    });
  });

  test('should generate auto idempotency key when not provided', async () => {
    await handleSubscriptionEvent(mockSubscription, undefined);

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.organization_id, testOrganization.id));

    expect(purchases).toHaveLength(1);
    expect(purchases[0].idempotency_key).toBeDefined();
    expect(purchases[0].subscription_status).toBe('active');
  });

  test('changes the plan only once the subscription is active', async () => {
    const planNow = async () => {
      const [row] = await db
        .select({ plan: organizations.plan })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));
      return row?.plan;
    };
    await db
      .update(organizations)
      .set({ plan: 'teams' })
      .where(eq(organizations.id, testOrganization.id));
    const metadata = { ...mockSubscription.metadata, planType: 'enterprise' };

    for (const status of ['incomplete', 'past_due'] as const) {
      await handleSubscriptionEvent(
        { ...mockSubscription, metadata, status },
        `test-plan-${status}-${testOrganization.id}`
      );
      expect(await planNow()).toBe('teams');
    }

    await handleSubscriptionEvent(
      { ...mockSubscription, metadata },
      `test-plan-active-${testOrganization.id}`
    );
    expect(await planNow()).toBe('enterprise');
  });

  test('should always add user as owner regardless of event type', async () => {
    const newUser = await insertTestUser();
    const newOrganization = await createOrganization('New Organization');

    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: newUser.id,
        organizationId: newOrganization.id,
        seats: '3',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-always-owner');

    const membership = await db
      .select()
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, newOrganization.id),
          eq(organization_memberships.kilo_user_id, newUser.id)
        )
      );

    expect(membership).toHaveLength(1);
    expect(membership[0].role).toBe('owner');
  });

  test('does not create a new same-domain membership for an SSO organization', async () => {
    const newUser = await insertTestUser({ google_user_email: 'buyer@example.com' });
    const newOrganization = await createOrganization('SSO Organization');
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: newOrganization.id, domain: 'example.com' });
    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: newUser.id,
        organizationId: newOrganization.id,
        seats: '3',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-sso-membership-skip');

    const membership = await db.query.organization_memberships.findFirst({
      where: and(
        eq(organization_memberships.organization_id, newOrganization.id),
        eq(organization_memberships.kilo_user_id, newUser.id)
      ),
    });
    const purchase = await db.query.organization_seats_purchases.findFirst({
      where: eq(organization_seats_purchases.idempotency_key, 'test-sso-membership-skip'),
    });
    expect(membership).toBeUndefined();
    expect(purchase).toBeDefined();
  });

  test('should handle different seat counts and pricing correctly', async () => {
    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '10',
      },
      items: {
        object: 'list',
        data: [
          {
            ...mockSubscription.items.data[0],
            quantity: 10,
            price: {
              ...mockSubscription.items.data[0].price,
              unit_amount: 1500, // $15.00 in cents
            },
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-pricing');

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, 'test-pricing'));

    expect(purchases).toHaveLength(1);
    expect(purchases[0].seat_count).toBe(10);
    expect(purchases[0].amount_usd).toBe(150); // 10 seats * $15.00
    expect(purchases[0].subscription_status).toBe('active');
  });

  test('should handle zero quantity gracefully', async () => {
    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '1', // Use 1 instead of 0 since schema requires positive number
      },
      items: {
        object: 'list',
        data: [
          {
            ...mockSubscription.items.data[0],
            quantity: 0, // But quantity can be 0
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-zero-quantity');

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, 'test-zero-quantity'));

    expect(purchases).toHaveLength(1);
    expect(purchases[0].seat_count).toBe(0);
    expect(purchases[0].amount_usd).toBe(0);
  });

  test('should handle missing unit_amount gracefully', async () => {
    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        object: 'list',
        data: [
          {
            ...mockSubscription.items.data[0],
            price: {
              ...mockSubscription.items.data[0].price,
              unit_amount: null,
            },
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-no-amount');

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, 'test-no-amount'));

    expect(purchases).toHaveLength(1);
    expect(purchases[0].amount_usd).toBe(0);
  });

  test('should throw error when no line items exist', async () => {
    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        object: 'list',
        data: [],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await expect(handleSubscriptionEvent(subscription, 'test-no-items')).rejects.toThrow(
      'No seat line items with period end found'
    );
  });

  test('should throw error when line item has no current_period_end', async () => {
    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        object: 'list',
        data: [
          {
            ...mockSubscription.items.data[0],
            current_period_end: null as unknown as number,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await expect(handleSubscriptionEvent(subscription, 'test-no-period-end')).rejects.toThrow(
      'No seat line items with period end found'
    );
  });

  test('should correctly parse expires_at from current_period_end', async () => {
    const periodEnd = Math.floor(Date.now() / 1000) + 2592000; // 30 days from now
    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        object: 'list',
        data: [
          {
            ...mockSubscription.items.data[0],
            current_period_end: periodEnd,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-expires-at');

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, 'test-expires-at'));

    expect(purchases).toHaveLength(1);
    const expectedDate = new Date(periodEnd * 1000);
    const actualDate = new Date(purchases[0].expires_at);
    expect(actualDate.getTime()).toBe(expectedDate.getTime());
  });

  test('should handle concurrent calls with same idempotency key', async () => {
    const idempotencyKey = 'test-concurrent-calls';

    const promises = [
      handleSubscriptionEvent(mockSubscription, idempotencyKey),
      handleSubscriptionEvent(mockSubscription, idempotencyKey),
      handleSubscriptionEvent(mockSubscription, idempotencyKey),
    ];

    await Promise.all(promises);

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, idempotencyKey));

    expect(purchases).toHaveLength(1);
  });

  test('should validate subscription metadata schema', async () => {
    const invalidSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: 'invalid-number', // Invalid seats value
      },
    });

    await expect(
      handleSubscriptionEvent(invalidSubscription, 'test-invalid-metadata')
    ).rejects.toThrow();
  });

  test('should handle missing metadata gracefully', async () => {
    const subscriptionWithoutMetadata = createMockSubscription({
      metadata: {},
    });

    await expect(
      handleSubscriptionEvent(subscriptionWithoutMetadata, 'test-no-metadata')
    ).rejects.toThrow();
  });

  test('should zero out seat count and amount when subscription has ended_at value', async () => {
    const endedSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      ended_at: Math.floor(Date.now() / 1000), // Set ended_at to current timestamp
      status: 'canceled',
    });

    const idempotencyKey = 'test-ended-subscription';
    await handleSubscriptionEvent(endedSubscription, idempotencyKey);

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, idempotencyKey));

    expect(purchases).toHaveLength(1);
    expect(purchases[0].subscription_stripe_id).toBe(endedSubscription.id);
    expect(purchases[0].organization_id).toBe(testOrganization.id);
    expect(purchases[0].seat_count).toBe(0); // Should be zeroed out
    expect(purchases[0].amount_usd).toBe(0); // Should be zeroed out
    expect(purchases[0].idempotency_key).toBe(idempotencyKey);
    expect(purchases[0].subscription_status).toBe('ended');
  });

  test('should handle ended subscription with high seat count and amount', async () => {
    const endedSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '100', // High seat count
      },
      ended_at: Math.floor(Date.now() / 1000) - 3600, // Ended 1 hour ago
      status: 'canceled',
      items: {
        object: 'list',
        data: [
          {
            ...mockSubscription.items.data[0],
            quantity: 100, // High quantity
            price: {
              ...mockSubscription.items.data[0].price,
              unit_amount: 5000, // $50.00 per seat
            },
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    const idempotencyKey = 'test-ended-high-value';
    await handleSubscriptionEvent(endedSubscription, idempotencyKey);

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, idempotencyKey));

    expect(purchases).toHaveLength(1);
    expect(purchases[0].seat_count).toBe(0);
    expect(purchases[0].amount_usd).toBe(0);
    expect(purchases[0].subscription_status).toBe('ended');
  });
});

describe('Organization seat count tracking', () => {
  let testUser: User;
  let testOrganization: Organization;

  beforeEach(async () => {
    testUser = await insertTestUser();
    testOrganization = await createOrganization('Test Organization', testUser.id);
  });

  test('should update organization seat_count when handling first subscription event', async () => {
    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '10',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 10,
            current_period_start: Math.floor(Date.now() / 1000),
            current_period_end: Math.floor(Date.now() / 1000) + 2592000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-first-subscription');

    const updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);

    expect(updatedOrg.seat_count).toBe(10);
  });

  test('should immediately grant seats when upgrading (higher seat count)', async () => {
    const baseTime = Math.floor(Date.now() / 1000);

    const firstSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 5,
            current_period_start: baseTime,
            current_period_end: baseTime + 2592000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(firstSubscription, 'test-first-5-seats');

    let updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(5);

    const upgradeSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '15',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 15,
            current_period_start: baseTime + 1000, // More recent starts_at
            current_period_end: baseTime + 2592000 + 1000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(upgradeSubscription, 'test-upgrade-15-seats');

    updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(15);
  });

  test('should immediately downgrade seats within the same billing period', async () => {
    const baseTime = Math.floor(Date.now() / 1000);

    const firstSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '20',
        planType: 'teams',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 20,
            current_period_start: baseTime,
            current_period_end: baseTime + 2592000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(firstSubscription, 'test-first-20-seats');

    let updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(20);

    const downgradeSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '8',
        planType: 'teams',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 8,
            current_period_start: baseTime, // Same billing period
            current_period_end: baseTime + 2592000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(downgradeSubscription, 'test-downgrade-8-seats');

    updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(8);

    const nextBillingCycleSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '8',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 8,
            current_period_start: baseTime + 2592000, // Next billing period
            current_period_end: baseTime + 5184000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(nextBillingCycleSubscription, 'test-next-billing-8-seats');

    updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(8);
  });

  test('should enforce invite seat capacity immediately after a same-period downgrade', async () => {
    const baseTime = Math.floor(Date.now() / 1000);
    const periodEnd = baseTime + 2592000;

    const subscriptionAt = (seats: number, idempotencyKey: string) =>
      handleSubscriptionEvent(
        createMockSubscription({
          metadata: {
            type: 'organization_seats',
            kiloUserId: testUser.id,
            organizationId: testOrganization.id,
            seats: seats.toString(),
            planType: 'teams',
          },
          items: {
            object: 'list',
            data: [
              {
                ...createMockSubscription().items.data[0],
                quantity: seats,
                current_period_start: baseTime,
                current_period_end: periodEnd,
              },
            ],
            has_more: false,
            url: '/v1/subscription_items',
          },
        }),
        idempotencyKey
      );

    await subscriptionAt(5, 'test-capacity-5-seats');
    await subscriptionAt(1, 'test-capacity-downgrade-1-seat');

    const usageAfterDowngrade = await getOrganizationSeatUsage(testOrganization.id);
    expect(usageAfterDowngrade).toEqual({ used: 1, total: 1 });

    await expect(
      db.transaction(async tx => {
        await lockOrganizationInvites(tx, testOrganization.id);
        await assertInviteSeatCapacity(tx, testOrganization.id, 'member');
      })
    ).rejects.toThrow(ORGANIZATION_INVITE_SEAT_LIMIT_REACHED);

    await subscriptionAt(2, 'test-capacity-upgrade-2-seats');

    const usageAfterUpgrade = await getOrganizationSeatUsage(testOrganization.id);
    expect(usageAfterUpgrade).toEqual({ used: 1, total: 2 });

    await expect(
      db.transaction(async tx => {
        await lockOrganizationInvites(tx, testOrganization.id);
        await assertInviteSeatCapacity(tx, testOrganization.id, 'member');
      })
    ).resolves.toBeUndefined();
  });

  test('should handle multiple subscription events and use most recent starts_at', async () => {
    const baseTime = Math.floor(Date.now() / 1000);

    const subscriptions = [
      {
        seats: 10,
        starts_at: baseTime,
        idempotency: 'test-multi-1',
      },
      {
        seats: 15,
        starts_at: baseTime + 1000, // 1000 seconds later
        idempotency: 'test-multi-2',
      },
      {
        seats: 5,
        starts_at: baseTime + 500, // Between the other two
        idempotency: 'test-multi-3',
      },
      {
        seats: 25,
        starts_at: baseTime + 2000, // Most recent
        idempotency: 'test-multi-4',
      },
    ];

    for (const sub of subscriptions) {
      const subscription = createMockSubscription({
        metadata: {
          type: 'organization_seats',
          kiloUserId: testUser.id,
          organizationId: testOrganization.id,
          seats: sub.seats.toString(),
        },
        items: {
          object: 'list',
          data: [
            {
              ...createMockSubscription().items.data[0],
              quantity: sub.seats,
              current_period_start: sub.starts_at,
              current_period_end: sub.starts_at + 2592000,
            },
          ],
          has_more: false,
          url: '/v1/subscription_items',
        },
      });

      await handleSubscriptionEvent(subscription, sub.idempotency);
    }

    const updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(25);
  });

  test('should handle zero seats correctly', async () => {
    const baseTime = Math.floor(Date.now() / 1000);

    const firstSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '10',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 10,
            current_period_start: baseTime,
            current_period_end: baseTime + 2592000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(firstSubscription, 'test-zero-first');

    const canceledSubscription = createMockSubscription({
      id: firstSubscription.id,
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '1', // Metadata still needs positive number
      },
      ended_at: baseTime + 2592000 + 1000, // Subscription ended
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 0, // But quantity can be 0
            current_period_start: baseTime + 2592000,
            current_period_end: baseTime + 5184000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(canceledSubscription, 'test-zero-canceled');

    const updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(0);
  });

  test('should preserve replacement subscription seats when a delayed cancellation arrives', async () => {
    const baseTime = Math.floor(Date.now() / 1000);

    const oldSubscription = createMockSubscription({
      id: 'sub_replaced_old',
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '10',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 10,
            current_period_start: baseTime + 2000,
            current_period_end: baseTime + 2592000 + 2000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });
    await handleSubscriptionEvent(oldSubscription, 'test-replaced-old-active');

    const replacementSubscription = createMockSubscription({
      id: 'sub_replacement_active',
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '12',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 12,
            current_period_start: baseTime + 1000,
            current_period_end: baseTime + 2592000 + 1000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });
    await handleSubscriptionEvent(replacementSubscription, 'test-replacement-active');

    const delayedCancellation = createMockSubscription({
      id: 'sub_replaced_old',
      metadata: oldSubscription.metadata,
      ended_at: baseTime + 2592000 + 4000,
      status: 'canceled',
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 0,
            current_period_start: baseTime + 3000, // Later than the replacement period
            current_period_end: baseTime + 2592000 + 3000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });
    await handleSubscriptionEvent(delayedCancellation, 'test-delayed-old-cancellation');

    const updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(12);
  });

  test('should handle same starts_at with different seat counts (use latest processed)', async () => {
    const baseTime = Math.floor(Date.now() / 1000);

    const firstSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '10',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 10,
            current_period_start: baseTime,
            current_period_end: baseTime + 2592000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    const secondSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '15',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 15,
            current_period_start: baseTime, // Same starts_at
            current_period_end: baseTime + 2592000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(firstSubscription, 'test-same-starts-1');
    await handleSubscriptionEvent(secondSubscription, 'test-same-starts-2');

    // With same starts_at, the query will return one of them (database dependent)
    // The important thing is that it uses the seat count from the most recent starts_at
    const updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);

    // Should be either 10 or 15, depending on which record the database returns first
    // when multiple records have the same starts_at
    expect([10, 15]).toContain(updatedOrg.seat_count);
  });

  test('should maintain seat count consistency across transaction', async () => {
    const baseTime = Math.floor(Date.now() / 1000);

    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '12',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 12,
            current_period_start: baseTime,
            current_period_end: baseTime + 2592000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-transaction-consistency');

    const [purchase, organization] = await Promise.all([
      db
        .select()
        .from(organization_seats_purchases)
        .where(eq(organization_seats_purchases.idempotency_key, 'test-transaction-consistency'))
        .then(rows => rows[0]),
      db
        .select()
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id))
        .then(rows => rows[0]),
    ]);

    expect(purchase.seat_count).toBe(12);
    expect(organization.seat_count).toBe(12);
  });

  test('should handle complex scenario: upgrade, downgrade, then upgrade again', async () => {
    const baseTime = Math.floor(Date.now() / 1000);

    const initialSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 5,
            current_period_start: baseTime,
            current_period_end: baseTime + 2592000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(initialSubscription, 'test-complex-1');

    const upgradeSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '20',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 20,
            current_period_start: baseTime + 1000,
            current_period_end: baseTime + 2592000 + 1000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(upgradeSubscription, 'test-complex-2');

    let updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(20);

    const downgradeSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '3',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 3,
            current_period_start: baseTime + 2000,
            current_period_end: baseTime + 2592000 + 2000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(downgradeSubscription, 'test-complex-3');

    updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(3);

    const finalUpgradeSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '25',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 25,
            current_period_start: baseTime + 3000,
            current_period_end: baseTime + 2592000 + 3000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(finalUpgradeSubscription, 'test-complex-4');

    updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(25);
  });

  test('should handle out-of-order subscription events correctly', async () => {
    const baseTime = Math.floor(Date.now() / 1000);

    const futureSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '30',
        planType: 'teams',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 30,
            current_period_start: baseTime + 5000, // Most recent
            current_period_end: baseTime + 2592000 + 5000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    const oldSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '10',
        planType: 'teams',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 10,
            current_period_start: baseTime, // Oldest
            current_period_end: baseTime + 2592000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    const middleSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '20',
        planType: 'teams',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 20,
            current_period_start: baseTime + 2500, // Middle
            current_period_end: baseTime + 2592000 + 2500,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(futureSubscription, 'test-order-1');
    await handleSubscriptionEvent(oldSubscription, 'test-order-2');
    await handleSubscriptionEvent(middleSubscription, 'test-order-3');

    const updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(30);
  });

  test('should handle subscription with very old starts_at after newer ones', async () => {
    const baseTime = Math.floor(Date.now() / 1000);

    const recentSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '15',
        planType: 'teams',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 15,
            current_period_start: baseTime + 1000,
            current_period_end: baseTime + 2592000 + 1000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(recentSubscription, 'test-old-starts-1');

    let updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(15);

    const oldSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '50',
        planType: 'teams',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            quantity: 50,
            current_period_start: baseTime - 10000, // Much older
            current_period_end: baseTime - 10000 + 2592000,
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(oldSubscription, 'test-old-starts-2');

    updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(updatedOrg.seat_count).toBe(15);
  });
});

describe('Non-seat product filtering', () => {
  let testUser: User;
  let testOrganization: Organization;

  beforeEach(async () => {
    testUser = await insertTestUser();
    testOrganization = await createOrganization('Test Organization', testUser.id);
  });

  test('should only count seat product line items, ignoring non-seat products', async () => {
    const base = createMockSubscription();
    const baseItem = base.items.data[0];

    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        object: 'list',
        data: [
          {
            ...baseItem,
            id: 'si_seat_item',
            quantity: 5,
            current_period_start: Math.floor(Date.now() / 1000),
            current_period_end: Math.floor(Date.now() / 1000) + 2592000,
            price: {
              ...baseItem.price,
              product: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
              unit_amount: 1000, // $10/seat
            },
          },
          {
            ...baseItem,
            id: 'si_non_seat_item',
            quantity: 1,
            current_period_start: Math.floor(Date.now() / 1000),
            current_period_end: Math.floor(Date.now() / 1000) + 2592000,
            price: {
              ...baseItem.price,
              id: 'price_kilopass',
              product: 'prod_kilopass_not_seats',
              unit_amount: 4900, // $49/month non-seat product
            },
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-non-seat-filter');

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, 'test-non-seat-filter'));

    expect(purchases).toHaveLength(1);
    // Should only count the 5 seats from the seat product, not the 1 from KiloPass
    expect(purchases[0].seat_count).toBe(5);
    // Amount should only include seat product: 5 * $10 = $50, not $50 + $49
    expect(purchases[0].amount_usd).toBe(50);

    const org = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);
    expect(org.seat_count).toBe(5);
  });

  test('should derive billing period from seat line item when non-seat product appears first', async () => {
    const base = createMockSubscription();
    const baseItem = base.items.data[0];
    const nonSeatStart = 1_800_000_000;
    const nonSeatEnd = nonSeatStart + 2_592_000;
    const seatStart = 1_700_000_000;
    const seatEnd = seatStart + 2_592_000;

    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        object: 'list',
        data: [
          {
            ...baseItem,
            id: 'si_non_seat_first',
            quantity: 27,
            current_period_start: nonSeatStart,
            current_period_end: nonSeatEnd,
            price: {
              ...baseItem.price,
              id: 'price_kilopass_first',
              product: 'prod_kilopass_not_seats',
              unit_amount: 1900,
            },
          },
          {
            ...baseItem,
            id: 'si_seat_second',
            quantity: 5,
            current_period_start: seatStart,
            current_period_end: seatEnd,
            price: {
              ...baseItem.price,
              product: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
              unit_amount: 1000,
            },
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-seat-period-from-filtered-item');

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(
        eq(organization_seats_purchases.idempotency_key, 'test-seat-period-from-filtered-item')
      );

    expect(purchases).toHaveLength(1);
    expect(new Date(purchases[0].starts_at).getTime()).toBe(seatStart * 1000);
    expect(new Date(purchases[0].expires_at).getTime()).toBe(seatEnd * 1000);
  });

  test('should sum quantities across multiple seat product line items at different prices', async () => {
    const base = createMockSubscription();
    const baseItem = base.items.data[0];

    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '8',
      },
      items: {
        object: 'list',
        data: [
          {
            ...baseItem,
            id: 'si_paid_seats',
            quantity: 5,
            current_period_start: Math.floor(Date.now() / 1000),
            current_period_end: Math.floor(Date.now() / 1000) + 2592000,
            price: {
              ...baseItem.price,
              id: 'price_paid_seats',
              product: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
              unit_amount: 1000, // $10/seat
            },
          },
          {
            ...baseItem,
            id: 'si_free_seats',
            quantity: 3,
            current_period_start: Math.floor(Date.now() / 1000),
            current_period_end: Math.floor(Date.now() / 1000) + 2592000,
            price: {
              ...baseItem.price,
              id: 'price_free_seats',
              product: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
              unit_amount: 0, // free seats
            },
          },
          {
            ...baseItem,
            id: 'si_addon_product',
            quantity: 2,
            current_period_start: Math.floor(Date.now() / 1000),
            current_period_end: Math.floor(Date.now() / 1000) + 2592000,
            price: {
              ...baseItem.price,
              id: 'price_addon',
              product: 'prod_addon_not_seats',
              unit_amount: 2000, // $20/unit non-seat add-on
            },
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-multi-price-seats');

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, 'test-multi-price-seats'));

    expect(purchases).toHaveLength(1);
    // Should sum 5 + 3 = 8 seats (both seat products), excluding the 2 add-on units
    expect(purchases[0].seat_count).toBe(8);
    // Amount: (5 * $10) + (3 * $0) = $50, not including (2 * $20) = $40 from add-on
    expect(purchases[0].amount_usd).toBe(50);
  });
});

describe('billing cycle tracking', () => {
  let testUser: User;
  let testOrganization: Organization;

  beforeEach(async () => {
    testUser = await insertTestUser();
    testOrganization = await createOrganization('Test Organization', testUser.id);
  });

  test("sets billing_cycle to 'monthly' when price.recurring.interval is 'month'", async () => {
    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            price: {
              ...createMockSubscription().items.data[0].price,
              recurring: {
                interval: 'month',
                interval_count: 1,
                trial_period_days: null,
                usage_type: 'licensed',
                meter: null,
              },
            },
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-billing-cycle-monthly');

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, 'test-billing-cycle-monthly'));

    expect(purchases).toHaveLength(1);
    expect(purchases[0].billing_cycle).toBe('monthly');
  });

  test("sets billing_cycle to 'yearly' when price.recurring.interval is 'year'", async () => {
    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            price: {
              ...createMockSubscription().items.data[0].price,
              recurring: {
                interval: 'year',
                interval_count: 1,
                trial_period_days: null,
                usage_type: 'licensed',
                meter: null,
              },
            },
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-billing-cycle-yearly');

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, 'test-billing-cycle-yearly'));

    expect(purchases).toHaveLength(1);
    expect(purchases[0].billing_cycle).toBe('yearly');
  });

  test("defaults billing_cycle to 'monthly' when price.recurring is null", async () => {
    const subscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        object: 'list',
        data: [
          {
            ...createMockSubscription().items.data[0],
            price: {
              ...createMockSubscription().items.data[0].price,
              recurring: null,
            },
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });

    await handleSubscriptionEvent(subscription, 'test-billing-cycle-null-recurring');

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, 'test-billing-cycle-null-recurring'));

    expect(purchases).toHaveLength(1);
    expect(purchases[0].billing_cycle).toBe('monthly');
  });
});

describe('Organization plan type updates from subscription', () => {
  let testUser: User;
  let testOrganization: Organization;

  beforeEach(async () => {
    testUser = await insertTestUser();
    testOrganization = await createOrganization('Test Organization', testUser.id);
  });

  test('should update organization plan from enterprise to teams when teams subscription is purchased', async () => {
    await db
      .update(organizations)
      .set({ plan: 'enterprise' })
      .where(eq(organizations.id, testOrganization.id));

    const base = createMockSubscription();
    const baseItem = base.items.data[0];
    const teamsSubscription = createMockSubscription({
      metadata: {
        type: 'stripe-checkout-seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
        planType: 'teams',
      },
      items: {
        ...base.items,
        data: [
          {
            ...baseItem,
            quantity: 5,
            current_period_start: Math.floor(Date.now() / 1000),
            current_period_end: Math.floor(Date.now() / 1000) + 2592000,
            price: {
              ...baseItem.price,
              product: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
            },
            plan: {
              ...baseItem.plan,
              product: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
            },
          },
        ],
      },
    });

    await handleSubscriptionEvent(teamsSubscription, 'test-teams-subscription', true);

    const updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);

    expect(updatedOrg.plan).toBe('teams');
    expect(updatedOrg.seat_count).toBe(5);
  });
});

describe('L3: Enterprise-to-Teams plan transition preserves access lists', () => {
  let testUser: User;
  let testOrganization: Organization;

  beforeEach(async () => {
    testUser = await insertTestUser();
    testOrganization = await createOrganization('Test Organization', testUser.id);
  });

  test('should preserve provider allow and model deny lists when transitioning enterprise → teams → enterprise', async () => {
    const baseTime = Math.floor(Date.now() / 1000);

    await db
      .update(organizations)
      .set({
        plan: 'enterprise',
        settings: {
          model_deny_list: ['gpt-4', 'claude-3-opus'],
          provider_allow_list: ['openai'],
        },
      })
      .where(eq(organizations.id, testOrganization.id));

    const base = createMockSubscription();
    const baseItem = base.items.data[0];

    const teamsSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
        planType: 'teams',
      },
      items: {
        ...base.items,
        data: [
          {
            ...baseItem,
            quantity: 5,
            current_period_start: baseTime,
            current_period_end: baseTime + 2592000,
            price: {
              ...baseItem.price,
              product: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
            },
            plan: {
              ...baseItem.plan,
              product: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
            },
          },
        ],
      },
    });

    await handleSubscriptionEvent(teamsSubscription, 'test-l3-to-teams');

    let updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);

    expect(updatedOrg.plan).toBe('teams');
    expect(updatedOrg.settings.model_deny_list).toEqual(['gpt-4', 'claude-3-opus']);
    expect(updatedOrg.settings.provider_allow_list).toEqual(['openai']);

    const enterpriseSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '10',
        planType: 'enterprise',
      },
      items: {
        ...base.items,
        data: [
          {
            ...baseItem,
            quantity: 10,
            current_period_start: baseTime + 1000,
            current_period_end: baseTime + 2592000 + 1000,
          },
        ],
      },
    });

    await handleSubscriptionEvent(enterpriseSubscription, 'test-l3-back-to-enterprise');

    updatedOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id))
      .then(rows => rows[0]);

    expect(updatedOrg.plan).toBe('enterprise');
    expect(updatedOrg.settings.model_deny_list).toEqual(['gpt-4', 'claude-3-opus']);
    expect(updatedOrg.settings.provider_allow_list).toEqual(['openai']);
  });
});

describe('C1: Webhook event replay deduplication', () => {
  let testUser: User;
  let testOrganization: Organization;

  beforeEach(async () => {
    testUser = await insertTestUser();
    testOrganization = await createOrganization('Test Organization', testUser.id);
  });

  test('should produce exactly one purchase record when same event ID is replayed', async () => {
    const mockSubscription = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
    });

    const idempotencyKey = 'evt_test_replay';

    await handleSubscriptionEvent(mockSubscription, idempotencyKey);
    await handleSubscriptionEvent(mockSubscription, idempotencyKey);

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, idempotencyKey));

    expect(purchases).toHaveLength(1);
  });
});

describe('H2: Membership removal tombstone', () => {
  let testUser: User;
  let removedUser: User;
  let testOrganization: Organization;

  beforeEach(async () => {
    testUser = await insertTestUser();
    removedUser = await insertTestUser();
    testOrganization = await createOrganization('Test Organization', testUser.id);
  });

  test('should not re-add a removed user on subscription event, but re-add after invite acceptance clears tombstone', async () => {
    const baseTime = Math.floor(Date.now() / 1000);
    const base = createMockSubscription();
    const baseItem = base.items.data[0];

    await addUserToOrganization(testOrganization.id, removedUser.id, 'member');

    await removeUserFromOrganization(testOrganization.id, removedUser.id, testUser.id);

    const removals = await db
      .select()
      .from(organization_membership_removals)
      .where(
        and(
          eq(organization_membership_removals.organization_id, testOrganization.id),
          eq(organization_membership_removals.kilo_user_id, removedUser.id)
        )
      );
    expect(removals).toHaveLength(1);

    const subscriptionForRemovedUser = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: removedUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        ...base.items,
        data: [
          {
            ...baseItem,
            quantity: 5,
            current_period_start: baseTime,
            current_period_end: baseTime + 2592000,
          },
        ],
      },
    });

    await handleSubscriptionEvent(subscriptionForRemovedUser, 'test-h2-after-removal');

    const membershipsAfterEvent = await db
      .select()
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, testOrganization.id),
          eq(organization_memberships.kilo_user_id, removedUser.id)
        )
      );
    expect(membershipsAfterEvent).toHaveLength(0);

    const invitation = await inviteUserToOrganization(
      testOrganization.id,
      testUser.id,
      removedUser.google_user_email,
      'member'
    );
    await acceptOrganizationInvite(removedUser.id, invitation.token);

    const removalsAfterAccept = await db
      .select()
      .from(organization_membership_removals)
      .where(
        and(
          eq(organization_membership_removals.organization_id, testOrganization.id),
          eq(organization_membership_removals.kilo_user_id, removedUser.id)
        )
      );
    expect(removalsAfterAccept).toHaveLength(0);

    const subscriptionAfterRejoin = createMockSubscription({
      metadata: {
        type: 'organization_seats',
        kiloUserId: removedUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        ...base.items,
        data: [
          {
            ...baseItem,
            quantity: 5,
            current_period_start: baseTime + 1000,
            current_period_end: baseTime + 2592000 + 1000,
          },
        ],
      },
    });

    await handleSubscriptionEvent(subscriptionAfterRejoin, 'test-h2-after-rejoin');

    // Verify user IS now a member (addUserToOrganization is a no-op if already member,
    // which is fine — the point is the tombstone no longer blocks it)
    const membershipsAfterRejoin = await db
      .select()
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, testOrganization.id),
          eq(organization_memberships.kilo_user_id, removedUser.id)
        )
      );
    expect(membershipsAfterRejoin.length).toBeGreaterThanOrEqual(1);
  });

  test('should reject an invitation older than the removal record', async () => {
    // Fixtures: the stored record, then an invitation with an earlier
    // creation timestamp.
    await addUserToOrganization(testOrganization.id, removedUser.id, 'member');
    await removeUserFromOrganization(testOrganization.id, removedUser.id, testUser.id);
    await db
      .update(organization_membership_removals)
      .set({ removed_at: sql`NOW()` })
      .where(
        and(
          eq(organization_membership_removals.organization_id, testOrganization.id),
          eq(organization_membership_removals.kilo_user_id, removedUser.id)
        )
      );
    const [removalRow] = await db
      .select({ removedAt: organization_membership_removals.removed_at })
      .from(organization_membership_removals)
      .where(
        and(
          eq(organization_membership_removals.organization_id, testOrganization.id),
          eq(organization_membership_removals.kilo_user_id, removedUser.id)
        )
      );

    const invitation = await inviteUserToOrganization(
      testOrganization.id,
      testUser.id,
      removedUser.google_user_email,
      'member'
    );
    await db
      .update(organization_invitations)
      .set({ created_at: new Date(new Date(removalRow.removedAt).getTime() - 1000).toISOString() })
      .where(eq(organization_invitations.id, invitation.id));

    await db.insert(external_side_effect_outbox).values({
      operation: 'send_org_invite_email',
      invitation_id: invitation.id,
      payload: {
        invitationId: invitation.id,
        to: removedUser.google_user_email,
        organizationName: testOrganization.name,
        inviterName: 'Test User',
        acceptInviteUrl: `https://app.kilo.ai/invite/${invitation.token}`,
      },
    });

    const result = await acceptOrganizationInvite(removedUser.id, invitation.token);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBe('Invitation is no longer valid');
    }

    const memberships = await db
      .select()
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, testOrganization.id),
          eq(organization_memberships.kilo_user_id, removedUser.id)
        )
      );
    expect(memberships).toHaveLength(0);

    const removals = await db
      .select()
      .from(organization_membership_removals)
      .where(
        and(
          eq(organization_membership_removals.organization_id, testOrganization.id),
          eq(organization_membership_removals.kilo_user_id, removedUser.id)
        )
      );
    expect(removals).toHaveLength(1);

    // The refused invitation is expired so it cannot linger as live.
    const [refusedInvitation] = await db
      .select({ expiresAt: organization_invitations.expires_at })
      .from(organization_invitations)
      .where(eq(organization_invitations.id, invitation.id));
    expect(new Date(refusedInvitation.expiresAt).getTime()).toBeLessThanOrEqual(Date.now());

    // Its invite email row is terminal, so the sender never mails it later.
    const [outboxRow] = await db
      .select()
      .from(external_side_effect_outbox)
      .where(eq(external_side_effect_outbox.invitation_id, invitation.id));
    expect(outboxRow.status).toBe('failed');
    expect(outboxRow.last_error).toBe('revoked');
    expect(outboxRow.claimed_at).toBeNull();
    expect(outboxRow.next_attempt_at).toBeNull();
    expect(outboxRow.payload).toEqual({ invitationId: invitation.id, redacted: true });
  });

  test('should reject an invitation created at the same instant as the removal record', async () => {
    await addUserToOrganization(testOrganization.id, removedUser.id, 'member');
    await removeUserFromOrganization(testOrganization.id, removedUser.id, testUser.id);

    const invitation = await inviteUserToOrganization(
      testOrganization.id,
      testUser.id,
      removedUser.google_user_email,
      'member'
    );
    await db
      .update(organization_membership_removals)
      .set({ removed_at: sql`date_trunc('milliseconds', NOW())` })
      .where(
        and(
          eq(organization_membership_removals.organization_id, testOrganization.id),
          eq(organization_membership_removals.kilo_user_id, removedUser.id)
        )
      );
    const [removalRow] = await db
      .select({ removedAt: organization_membership_removals.removed_at })
      .from(organization_membership_removals)
      .where(
        and(
          eq(organization_membership_removals.organization_id, testOrganization.id),
          eq(organization_membership_removals.kilo_user_id, removedUser.id)
        )
      );
    await db
      .update(organization_invitations)
      .set({ created_at: new Date(removalRow.removedAt).toISOString() })
      .where(eq(organization_invitations.id, invitation.id));

    const result = await acceptOrganizationInvite(removedUser.id, invitation.token);
    expect(result.success).toBe(false);

    const memberships = await db
      .select()
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, testOrganization.id),
          eq(organization_memberships.kilo_user_id, removedUser.id)
        )
      );
    expect(memberships).toHaveLength(0);

    const removals = await db
      .select()
      .from(organization_membership_removals)
      .where(
        and(
          eq(organization_membership_removals.organization_id, testOrganization.id),
          eq(organization_membership_removals.kilo_user_id, removedUser.id)
        )
      );
    expect(removals).toHaveLength(1);
  });

  test('should accept a newer invitation and clear the stored membership record', async () => {
    await addUserToOrganization(testOrganization.id, removedUser.id, 'member');
    await removeUserFromOrganization(testOrganization.id, removedUser.id, testUser.id);

    const reinvitation = await inviteUserToOrganization(
      testOrganization.id,
      testUser.id,
      removedUser.google_user_email,
      'member'
    );

    const result = await acceptOrganizationInvite(removedUser.id, reinvitation.token);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.organizationId).toBe(testOrganization.id);
    }

    const removals = await db
      .select()
      .from(organization_membership_removals)
      .where(
        and(
          eq(organization_membership_removals.organization_id, testOrganization.id),
          eq(organization_membership_removals.kilo_user_id, removedUser.id)
        )
      );
    expect(removals).toHaveLength(0);
  });
});

describe('H1: Duplicate subscription guard', () => {
  let testUser: User;
  let testOrganization: Organization;

  beforeEach(async () => {
    testUser = await insertTestUser();
    testOrganization = await createOrganization('Test Organization', testUser.id);
  });

  test('should reject a second subscription creation for an org that already has a non-ended subscription', async () => {
    const baseTime = Math.floor(Date.now() / 1000);
    const base = createMockSubscription();
    const baseItem = base.items.data[0];

    const firstSubscription = createMockSubscription({
      id: 'sub_first_active',
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        ...base.items,
        data: [
          {
            ...baseItem,
            quantity: 5,
            current_period_start: baseTime,
            current_period_end: baseTime + 2592000,
          },
        ],
      },
    });

    await handleSubscriptionEvent(firstSubscription, 'test-h1-first-sub', true);

    const secondSubscription = createMockSubscription({
      id: 'sub_second_attempt',
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '3',
      },
      items: {
        ...base.items,
        data: [
          {
            ...baseItem,
            quantity: 3,
            current_period_start: baseTime,
            current_period_end: baseTime + 2592000,
          },
        ],
      },
    });

    await expect(
      handleSubscriptionEvent(secondSubscription, 'test-h1-second-sub', true)
    ).rejects.toThrow('already has a non-ended seat subscription');
  });

  test('should allow creation when Stripe verification fails with a duplicate-like message', async () => {
    const baseTime = Math.floor(Date.now() / 1000);
    const base = createMockSubscription();
    const baseItem = base.items.data[0];

    const firstSubscription = createMockSubscription({
      id: 'sub_first_active_for_error',
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '5',
      },
      items: {
        ...base.items,
        data: [
          {
            ...baseItem,
            quantity: 5,
            current_period_start: baseTime,
            current_period_end: baseTime + 2592000,
          },
        ],
      },
    });

    await handleSubscriptionEvent(firstSubscription, 'test-h1-error-first-sub', true);

    const retrieveMock = (await getStripeClient()).subscriptions.retrieve as unknown as jest.Mock;
    retrieveMock.mockRejectedValueOnce(
      new Error('Organization test already has a non-ended seat subscription')
    );

    const secondSubscription = createMockSubscription({
      id: 'sub_second_attempt_after_error',
      metadata: {
        type: 'organization_seats',
        kiloUserId: testUser.id,
        organizationId: testOrganization.id,
        seats: '3',
      },
      items: {
        ...base.items,
        data: [
          {
            ...baseItem,
            quantity: 3,
            current_period_start: baseTime,
            current_period_end: baseTime + 2592000,
          },
        ],
      },
    });

    try {
      await handleSubscriptionEvent(secondSubscription, 'test-h1-error-second-sub', true);
    } finally {
      retrieveMock.mockReset();
      retrieveMock.mockResolvedValue({ ended_at: null });
    }

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.organization_id, testOrganization.id));
    expect(purchases.some(p => p.subscription_stripe_id === secondSubscription.id)).toBe(true);
  });
});

describe('Out-of-order subscription events', () => {
  let testUser: User;
  let testOrganization: Organization;

  beforeEach(async () => {
    testUser = await insertTestUser();
    testOrganization = await createOrganization('Out-of-order Organization', testUser.id);
  });

  function subscriptionWithSeats(options: {
    id?: string;
    quantity: number;
    periodStart: number;
    planType?: string;
    status?: Stripe.Subscription.Status;
    endedAt?: number | null;
  }): Stripe.Subscription {
    const base = createMockSubscription();
    const metadata = {
      type: 'organization_seats',
      kiloUserId: testUser.id,
      organizationId: testOrganization.id,
      seats: String(Math.max(1, options.quantity)),
      ...(options.planType ? { planType: options.planType } : {}),
    };
    return createMockSubscription({
      ...(options.id ? { id: options.id } : {}),
      status: options.status ?? 'active',
      ended_at: options.endedAt ?? null,
      metadata,
      items: {
        ...base.items,
        data: [
          {
            ...base.items.data[0],
            quantity: options.quantity,
            current_period_start: options.periodStart,
            current_period_end: options.periodStart + 2592000,
          },
        ],
      },
    });
  }

  test('ignores a delayed event with an older timestamp for the same subscription', async () => {
    // Future timestamps make the check independent of the database clock.
    const eventTime = Math.floor(Date.now() / 1000) + 60;
    const subscriptionId = 'sub_delayed_older_seats';

    await handleSubscriptionEvent(
      subscriptionWithSeats({ id: subscriptionId, quantity: 10, periodStart: eventTime }),
      'delayed-seats-newer',
      false,
      eventTime
    );
    await new Promise(resolve => setTimeout(resolve, 5));
    await handleSubscriptionEvent(
      subscriptionWithSeats({ id: subscriptionId, quantity: 25, periodStart: eventTime }),
      'delayed-seats-older',
      false,
      eventTime - 10
    );

    const [organization] = await db
      .select({ seat_count: organizations.seat_count })
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id));
    expect(organization.seat_count).toBe(10);

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(
        and(
          eq(organization_seats_purchases.organization_id, testOrganization.id),
          eq(organization_seats_purchases.subscription_stripe_id, subscriptionId)
        )
      );
    expect(purchases).toHaveLength(1);
    expect(purchases[0].seat_count).toBe(10);
  });

  test('ignores an active event delivered after the same subscription was canceled', async () => {
    const eventTime = Math.floor(Date.now() / 1000) + 60;
    const subscriptionId = 'sub_canceled_then_active';

    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: subscriptionId,
        quantity: 15,
        periodStart: eventTime,
        planType: 'enterprise',
      }),
      'cancel-active-first',
      false,
      eventTime
    );

    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: subscriptionId,
        quantity: 15,
        periodStart: eventTime,
        planType: 'enterprise',
        status: 'canceled',
        endedAt: eventTime + 120,
      }),
      'cancel-active-terminal',
      false,
      eventTime + 10
    );

    await new Promise(resolve => setTimeout(resolve, 5));
    // Newer timestamp than the cancellation: only the terminal-state guard rejects this.
    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: subscriptionId,
        quantity: 15,
        periodStart: eventTime,
        planType: 'teams',
      }),
      'cancel-active-delayed',
      false,
      eventTime + 20
    );

    const [organization] = await db
      .select({ plan: organizations.plan, seat_count: organizations.seat_count })
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id));
    expect(organization.plan).toBe('enterprise');
    expect(organization.seat_count).toBe(0);

    const purchase = await getMostRecentSeatPurchase(testOrganization.id);
    expect(purchase?.subscription_status).toBe('ended');

    const [billingStatus] = await db
      .select({ status: latestBillingOrganizationSeatPurchaseStatus() })
      .from(organizations)
      .leftJoin(billingOrganization, billingOrganizationJoin())
      .where(eq(organizations.id, testOrganization.id));
    expect(billingStatus.status).toBe('ended');

    const delayedRows = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.idempotency_key, 'cancel-active-delayed'));
    expect(delayedRows).toHaveLength(0);
  });

  test('syncs seat count when a subscription terminates without ended_at', async () => {
    const eventTime = Math.floor(Date.now() / 1000) + 60;
    const subscriptionId = 'sub_canceled_without_ended_at';

    await handleSubscriptionEvent(
      subscriptionWithSeats({ id: subscriptionId, quantity: 10, periodStart: eventTime }),
      'cancel-no-ended-active',
      false,
      eventTime
    );
    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: subscriptionId,
        quantity: 10,
        periodStart: eventTime,
        status: 'canceled',
      }),
      'cancel-no-ended-terminal',
      false,
      eventTime + 10
    );

    const [organization] = await db
      .select({ seat_count: organizations.seat_count })
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id));
    expect(organization.seat_count).toBe(0);

    const purchase = await getMostRecentSeatPurchase(testOrganization.id);
    expect(purchase?.subscription_status).toBe('canceled');
  });

  test('does not update the plan from an older non-terminal subscription', async () => {
    const eventTime = Math.floor(Date.now() / 1000) + 60;

    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: 'sub_newer_replacement',
        quantity: 10,
        periodStart: eventTime + 1000,
        planType: 'enterprise',
      }),
      'newer-replacement-plan',
      false,
      eventTime + 1000
    );
    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: 'sub_older_replaced',
        quantity: 5,
        periodStart: eventTime,
        planType: 'teams',
      }),
      'older-replaced-plan',
      false,
      eventTime
    );

    const [organization] = await db
      .select({ plan: organizations.plan, seat_count: organizations.seat_count })
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id));
    expect(organization.plan).toBe('enterprise');
    expect(organization.seat_count).toBe(10);
  });

  test('orders purchases from different subscriptions processed in the same second', async () => {
    const eventTime = Math.floor(Date.now() / 1000) + 60;

    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: 'sub_same_second_terminal',
        quantity: 10,
        periodStart: eventTime,
        status: 'canceled',
        endedAt: eventTime,
      }),
      'same-second-terminal',
      false,
      eventTime
    );
    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: 'sub_same_second_active',
        quantity: 20,
        periodStart: eventTime,
      }),
      'same-second-active',
      false,
      eventTime
    );

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.organization_id, testOrganization.id));
    const terminalRow = purchases.find(
      row => row.subscription_stripe_id === 'sub_same_second_terminal'
    );
    const activeRow = purchases.find(
      row => row.subscription_stripe_id === 'sub_same_second_active'
    );
    if (!terminalRow || !activeRow) {
      throw new Error('expected both seat purchase rows');
    }
    expect(Date.parse(activeRow.created_at)).toBeGreaterThan(Date.parse(terminalRow.created_at));

    const purchase = await getMostRecentSeatPurchase(testOrganization.id);
    expect(purchase?.subscription_stripe_id).toBe('sub_same_second_active');
  });

  test('separates same-second purchases even when a later-second row already exists', async () => {
    const eventTime = Math.floor(Date.now() / 1000) + 60;

    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: 'sub_later_second',
        quantity: 30,
        periodStart: eventTime + 5,
      }),
      'later-second-row',
      false,
      eventTime + 5
    );
    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: 'sub_same_second_first',
        quantity: 10,
        periodStart: eventTime,
      }),
      'same-second-first',
      false,
      eventTime
    );
    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: 'sub_same_second_second',
        quantity: 20,
        periodStart: eventTime,
      }),
      'same-second-second',
      false,
      eventTime
    );

    const purchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.organization_id, testOrganization.id));
    const firstRow = purchases.find(row => row.subscription_stripe_id === 'sub_same_second_first');
    const secondRow = purchases.find(
      row => row.subscription_stripe_id === 'sub_same_second_second'
    );
    if (!firstRow || !secondRow) {
      throw new Error('expected both same-second seat purchase rows');
    }
    expect(Date.parse(secondRow.created_at)).toBeGreaterThan(Date.parse(firstRow.created_at));
  });

  test('updates the plan for a replacement after a newer subscription terminates', async () => {
    const eventTime = Math.floor(Date.now() / 1000) + 60;

    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: 'sub_terminated_newer',
        quantity: 10,
        periodStart: eventTime + 1000,
        planType: 'enterprise',
      }),
      'terminated-newer-active',
      false,
      eventTime + 1000
    );
    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: 'sub_terminated_newer',
        quantity: 10,
        periodStart: eventTime + 1000,
        planType: 'enterprise',
        status: 'canceled',
        endedAt: eventTime + 1010,
      }),
      'terminated-newer-canceled',
      false,
      eventTime + 1010
    );
    await handleSubscriptionEvent(
      subscriptionWithSeats({
        id: 'sub_replacement_older',
        quantity: 5,
        periodStart: eventTime,
        planType: 'teams',
      }),
      'replacement-older-plan',
      false,
      eventTime
    );

    const [organization] = await db
      .select({ plan: organizations.plan, seat_count: organizations.seat_count })
      .from(organizations)
      .where(eq(organizations.id, testOrganization.id));
    expect(organization.plan).toBe('teams');
    expect(organization.seat_count).toBe(5);
  });
});
