import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import Stripe from 'stripe';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  organizations,
  organization_memberships,
  organization_seats_purchases,
  type OrganizationSeatsPurchase,
  type User,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  getStripeSeatsCheckoutUrl,
  getSubscriptionsForStripeCustomerId,
  handleUpdateSeatCount,
  retrieveSubscription,
} from '@/lib/stripe';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  MAX_ORGANIZATION_SEATS,
  MAX_ORGANIZATION_SEATS_MESSAGE,
} from '@kilocode/web-shared/lib/organizations/constants';
import { getOrCreateStripeCustomerIdForOrganization } from '@/lib/organizations/organization-billing';
import { scheduleOrganizationPassCapacity } from '@/lib/kilo-pass-org/service';
import { assertChargeAllowed } from '@kilocode/web-shared/lib/bouncer/charge-gate';
import { STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID } from '@kilocode/web-shared/lib/config.server';
import { getOrganizationSeatUsage } from '@/lib/organizations/organization-seats';
import { getMostRecentSeatPurchase } from '@kilocode/web-shared/lib/organizations/organization-seat-purchases';
import { organizationsSubscriptionRouter } from './organization-subscription-router';

jest.mock('@/lib/stripe', () => ({
  retrieveSubscription: jest.fn(),
  handleUpdateSeatCount: jest.fn(),
  getSubscriptionsForStripeCustomerId: jest.fn(async () => []),
  getStripeSeatsCheckoutUrl: jest.fn(async () => 'https://checkout.stripe.test/session'),
  KNOWN_SEAT_PRICE_IDS: new Set(['price_teams_monthly']),
  getPlanForPriceId: jest.fn(() => 'teams'),
  getPriceIdForPlanAndCycle: jest.fn(() => 'price_teams_annual'),
}));

jest.mock('@/lib/kilo-pass-org/service', () => ({
  scheduleOrganizationPassCapacity: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/bouncer/charge-gate', () => ({
  assertChargeAllowed: jest.fn(),
}));

jest.mock('@/lib/organizations/organization-seats', () => {
  const actual = jest.requireActual('@/lib/organizations/organization-seats');
  return { ...actual, getOrganizationSeatUsage: jest.fn(actual.getOrganizationSeatUsage) };
});

jest.mock('@/lib/organizations/organization-billing', () => ({
  getOrCreateStripeCustomerIdForOrganization: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-seat-purchases', () => {
  const actual = jest.requireActual(
    '@kilocode/web-shared/lib/organizations/organization-seat-purchases'
  );
  return { ...actual, getMostRecentSeatPurchase: jest.fn(actual.getMostRecentSeatPurchase) };
});

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const client = {
    checkout: {
      sessions: {
        retrieve: jest.fn(),
      },
    },
    subscriptionSchedules: {
      create: jest.fn(),
      retrieve: jest.fn(),
      update: jest.fn(),
      release: jest.fn(),
    },
  };
  return { client, getStripeClient: async () => client };
});

const { client } = jest.requireMock<{ client: Stripe }>('@kilocode/web-shared/lib/stripe-client');

const organizationId = randomUUID();
const subscriptionId = `sub_cycle_race_${randomUUID()}`;
const subscription: Stripe.Subscription = {
  id: subscriptionId,
  object: 'subscription',
  application: null,
  application_fee_percent: null,
  automatic_tax: { disabled_reason: null, enabled: false, liability: null },
  billing_cycle_anchor: 1_793_059_200,
  billing_cycle_anchor_config: null,
  billing_mode: { type: 'classic', flexible: null },
  billing_schedules: [],
  billing_thresholds: null,
  cancel_at: null,
  cancel_at_period_end: false,
  canceled_at: null,
  cancellation_details: null,
  collection_method: 'charge_automatically',
  created: 1_793_059_200,
  currency: 'usd',
  customer: 'cus_cycle_race',
  customer_account: null,
  days_until_due: null,
  default_payment_method: null,
  default_source: null,
  description: null,
  discounts: [],
  ended_at: null,
  invoice_settings: {
    account_tax_ids: null,
    custom_fields: null,
    description: null,
    footer: null,
    issuer: { type: 'self' },
  },
  status: 'active',
  schedule: null,
  managed_payments: null,
  metadata: { type: 'seats' },
  items: {
    object: 'list',
    has_more: false,
    url: `/v1/subscription_items?subscription=${subscriptionId}`,
    data: [
      {
        id: 'si_paid',
        object: 'subscription_item',
        billing_thresholds: null,
        created: 1_793_059_200,
        current_period_start: 1_793_059_200,
        current_period_end: 1_795_737_600,
        current_trial: null,
        discounts: [],
        metadata: {},
        quantity: 2,
        subscription: subscriptionId,
        tax_rates: [],
        plan: {
          id: 'price_teams_monthly',
          object: 'plan',
          active: true,
          amount: 1800,
          amount_decimal: Stripe.Decimal.from(1800),
          billing_scheme: 'per_unit',
          created: 1_793_059_200,
          currency: 'usd',
          interval: 'month',
          interval_count: 1,
          livemode: false,
          metadata: {},
          meter: null,
          nickname: null,
          product: 'prod_teams',
          tiers_mode: null,
          transform_usage: null,
          trial_period_days: null,
          usage_type: 'licensed',
        },
        price: {
          id: 'price_teams_monthly',
          object: 'price',
          active: true,
          billing_scheme: 'per_unit',
          created: 1_793_059_200,
          currency: 'usd',
          custom_unit_amount: null,
          livemode: false,
          lookup_key: null,
          metadata: {},
          nickname: null,
          product: 'prod_teams',
          recurring: {
            interval: 'month',
            interval_count: 1,
            meter: null,
            trial_period_days: null,
            usage_type: 'licensed',
          },
          tax_behavior: 'exclusive',
          tiers_mode: null,
          transform_quantity: null,
          type: 'recurring',
          unit_amount: 1800,
          unit_amount_decimal: Stripe.Decimal.from(1800),
        },
      },
    ],
  },
  latest_invoice: null,
  livemode: false,
  next_pending_invoice_item_invoice: null,
  on_behalf_of: null,
  pause_collection: null,
  payment_settings: null,
  pending_invoice_item_interval: null,
  pending_setup_intent: null,
  pending_update: null,
  start_date: 1_793_059_200,
  test_clock: null,
  transfer_data: null,
  trial_end: null,
  trial_settings: null,
  trial_start: null,
};

function attachedSchedule(
  status: Stripe.SubscriptionSchedule.Status = 'active',
  owner = subscriptionId
): Stripe.SubscriptionSchedule {
  return {
    id: 'sub_sched_concurrent_cycle',
    object: 'subscription_schedule',
    application: null,
    billing_mode: { type: 'classic', flexible: null },
    canceled_at: null,
    completed_at: null,
    created: 1_793_059_200,
    current_phase: null,
    customer: 'cus_cycle_race',
    customer_account: null,
    default_settings: {
      application_fee_percent: null,
      billing_cycle_anchor: 'automatic',
      billing_thresholds: null,
      collection_method: 'charge_automatically',
      default_payment_method: null,
      description: null,
      invoice_settings: {
        account_tax_ids: null,
        custom_fields: null,
        days_until_due: null,
        description: null,
        footer: null,
        issuer: { type: 'self' },
      },
      on_behalf_of: null,
      transfer_data: null,
    },
    end_behavior: 'release',
    livemode: false,
    phases: [],
    released_at: null,
    released_subscription: null,
    status,
    subscription: owner,
    metadata: { origin: 'billing-cycle-change' },
    test_clock: null,
  };
}

function duplicateAttachmentError() {
  return Object.assign(
    new Error('You cannot migrate a subscription that is already attached to a schedule.'),
    {
      type: 'StripeInvalidRequestError',
    }
  );
}

let user: User;
let outsider: User;

const organizationCustomerId = `cus_${randomUUID()}`;
const organizationWithoutCustomerId = randomUUID();

async function changeBillingCycle() {
  const caller = organizationsSubscriptionRouter.createCaller({ user, headersList: new Headers() });
  return caller.changeBillingCycle({ organizationId, targetCycle: 'annual' });
}

async function getSessionStatus(
  input: { organizationId: string; sessionId: string },
  callerUser: User = user
) {
  const caller = organizationsSubscriptionRouter.createCaller({
    user: callerUser,
    headersList: new Headers(),
  });
  return caller.getByStripeSessionId(input);
}

/**
 * A test fixture, not provider input: `retrieve` answers `Stripe.Response`, and the
 * router reads only these fields, so the cast fills the response envelope.
 */
function checkoutSession(params: {
  customer: string | null;
  paymentStatus?: Stripe.Checkout.Session['payment_status'];
  subscription?: string | null;
}): Stripe.Response<Stripe.Checkout.Session> {
  return {
    id: `cs_${randomUUID()}`,
    object: 'checkout.session',
    customer: params.customer,
    payment_status: params.paymentStatus ?? 'paid',
    subscription: params.subscription ?? null,
    lastResponse: { headers: {}, requestId: `req_${randomUUID()}`, statusCode: 200 },
  } as Stripe.Response<Stripe.Checkout.Session>;
}

async function expectOriginalFailure(error: Error) {
  try {
    await changeBillingCycle();
    throw new Error('Expected schedule creation to fail');
  } catch (caught) {
    expect(caught).toBeInstanceOf(TRPCError);
    expect(caught).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', cause: error });
  }
}

beforeAll(async () => {
  user = await insertTestUser();
  outsider = await insertTestUser();
  await db.insert(organizations).values({
    id: organizationId,
    name: 'Billing cycle race regression',
    created_by_kilo_user_id: user.id,
    stripe_customer_id: organizationCustomerId,
  });
  await db
    .insert(organization_memberships)
    .values({ organization_id: organizationId, kilo_user_id: user.id, role: 'owner' });
  await db.insert(organizations).values({
    id: organizationWithoutCustomerId,
    name: 'Organization without a Stripe customer',
    created_by_kilo_user_id: user.id,
  });
  await db.insert(organization_memberships).values({
    organization_id: organizationWithoutCustomerId,
    kilo_user_id: user.id,
    role: 'owner',
  });
  await db.insert(organization_seats_purchases).values({
    organization_id: organizationId,
    subscription_stripe_id: subscriptionId,
    subscription_status: 'active',
    seat_count: 2,
    amount_usd: 36,
    starts_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getOrCreateStripeCustomerIdForOrganization).mockResolvedValue(organizationCustomerId);
  jest.mocked(retrieveSubscription).mockReset();
  jest.mocked(retrieveSubscription).mockResolvedValueOnce(subscription);
  jest.mocked(client.subscriptionSchedules.create).mockReset();
  jest.mocked(client.subscriptionSchedules.retrieve).mockReset();
  jest.mocked(client.checkout.sessions.retrieve).mockReset();
});

describe('concurrent organization billing cycle changes', () => {
  it('returns BAD_REQUEST for an observed code-less provider refusal with a newly attached active schedule', async () => {
    jest.mocked(client.subscriptionSchedules.create).mockRejectedValue(duplicateAttachmentError());
    jest
      .mocked(retrieveSubscription)
      .mockResolvedValueOnce({ ...subscription, schedule: attachedSchedule() });

    await expect(changeBillingCycle()).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(retrieveSubscription).toHaveBeenNthCalledWith(2, subscriptionId);
    expect(client.subscriptionSchedules.update).not.toHaveBeenCalled();
    expect(client.subscriptionSchedules.release).not.toHaveBeenCalled();
  });

  it('resolves an attached schedule reference and rejects a not-started schedule without changing it', async () => {
    const schedule = attachedSchedule('not_started');
    jest.mocked(client.subscriptionSchedules.create).mockRejectedValue(duplicateAttachmentError());
    jest
      .mocked(retrieveSubscription)
      .mockResolvedValueOnce({ ...subscription, schedule: schedule.id });
    jest.mocked(client.subscriptionSchedules.retrieve).mockResolvedValue({
      ...schedule,
      lastResponse: { headers: {}, requestId: 'req_concurrent_schedule', statusCode: 200 },
    });

    await expect(changeBillingCycle()).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(client.subscriptionSchedules.retrieve).toHaveBeenCalledWith(schedule.id);
    expect(client.subscriptionSchedules.release).not.toHaveBeenCalled();
  });

  it.each(['released', 'completed', 'canceled'] as const)(
    'preserves the provider refusal when the schedule is %s',
    async status => {
      const error = duplicateAttachmentError();
      jest.mocked(client.subscriptionSchedules.create).mockRejectedValue(error);
      jest
        .mocked(retrieveSubscription)
        .mockResolvedValueOnce({ ...subscription, schedule: attachedSchedule(status) });

      await expectOriginalFailure(error);
    }
  );

  it('does not classify a schedule belonging to another subscription as this race', async () => {
    const error = duplicateAttachmentError();
    jest.mocked(client.subscriptionSchedules.create).mockRejectedValue(error);
    jest.mocked(retrieveSubscription).mockResolvedValueOnce({
      ...subscription,
      schedule: attachedSchedule('active', 'sub_other'),
    });

    await expectOriginalFailure(error);
  });

  it('preserves an unrelated invalid request when no schedule is attached', async () => {
    const error = Object.assign(new Error('Invalid request'), {
      type: 'StripeInvalidRequestError',
    });
    jest.mocked(client.subscriptionSchedules.create).mockRejectedValue(error);
    jest.mocked(retrieveSubscription).mockResolvedValueOnce(subscription);

    await expectOriginalFailure(error);
  });

  it('preserves an unrelated connection error without another provider read', async () => {
    const error = Object.assign(new Error('Connection failed'), { type: 'StripeConnectionError' });
    jest.mocked(client.subscriptionSchedules.create).mockRejectedValue(error);

    await expectOriginalFailure(error);

    expect(retrieveSubscription).toHaveBeenCalledTimes(1);
  });

  it('preserves the original provider refusal when the confirming read fails', async () => {
    const error = duplicateAttachmentError();
    jest.mocked(client.subscriptionSchedules.create).mockRejectedValue(error);
    jest.mocked(retrieveSubscription).mockRejectedValueOnce(new Error('Read failed'));

    await expectOriginalFailure(error);
  });
});

describe('seat checkout cancel URL', () => {
  it.each([
    ['https://phishing.example/billing?step=1', `${APP_URL}/billing?step=1`],
    [`${APP_URL}/organizations/org?tab=seats`, `${APP_URL}/organizations/org?tab=seats`],
    ['javascript:alert(1)', `${APP_URL}/`],
  ])('returns %s to the app at %s', async (cancelUrl, expected) => {
    const caller = organizationsSubscriptionRouter.createCaller({
      user,
      headersList: new Headers(),
    });
    await caller.getSubscriptionStripeUrl({
      organizationId,
      seats: 1,
      cancelUrl,
      billingCycle: 'monthly',
    });
    expect(getStripeSeatsCheckoutUrl).toHaveBeenCalledWith(
      expect.objectContaining({ cancelUrl: expected })
    );
  });
});

describe('checkout session status of an organization', () => {
  const notFound = {
    code: 'NOT_FOUND',
    message: 'Checkout session not found or payment not completed',
  };

  it('returns the status of a paid checkout of the caller organization', async () => {
    jest
      .mocked(client.checkout.sessions.retrieve)
      .mockResolvedValue(
        checkoutSession({ customer: organizationCustomerId, subscription: subscriptionId })
      );

    await expect(
      getSessionStatus({ organizationId, sessionId: 'cs_paid_own_org' })
    ).resolves.toEqual({ status: 'paid' });

    expect(client.checkout.sessions.retrieve).toHaveBeenCalledWith('cs_paid_own_org');
    expect(retrieveSubscription).toHaveBeenCalledWith(subscriptionId);
  });

  it('answers not found for an unpaid checkout of the caller organization', async () => {
    jest
      .mocked(client.checkout.sessions.retrieve)
      .mockResolvedValue(
        checkoutSession({ customer: organizationCustomerId, paymentStatus: 'unpaid' })
      );

    await expect(
      getSessionStatus({ organizationId, sessionId: 'cs_unpaid_own_org' })
    ).rejects.toMatchObject(notFound);
    expect(retrieveSubscription).not.toHaveBeenCalled();
  });

  it('answers the same not found for a paid checkout of another organization', async () => {
    jest
      .mocked(client.checkout.sessions.retrieve)
      .mockResolvedValue(
        checkoutSession({ customer: `cus_${randomUUID()}`, subscription: subscriptionId })
      );

    await expect(
      getSessionStatus({ organizationId, sessionId: 'cs_paid_other_org' })
    ).rejects.toMatchObject(notFound);
    expect(retrieveSubscription).not.toHaveBeenCalled();
  });

  it('refuses a caller outside the organization before reading the checkout', async () => {
    await expect(
      getSessionStatus({ organizationId, sessionId: 'cs_outsider' }, outsider)
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(client.checkout.sessions.retrieve).not.toHaveBeenCalled();
  });

  it('answers not found when the provider has no such checkout session', async () => {
    jest.mocked(client.checkout.sessions.retrieve).mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'resource_missing',
        message: 'No such checkout.session',
      })
    );

    await expect(
      getSessionStatus({ organizationId, sessionId: 'cs_unknown' })
    ).rejects.toMatchObject(notFound);
  });

  it('keeps a provider transport failure as an internal error', async () => {
    jest.mocked(client.checkout.sessions.retrieve).mockRejectedValue(
      new Stripe.errors.StripeConnectionError({
        message: 'An error occurred with our connection',
      })
    );

    await expect(
      getSessionStatus({ organizationId, sessionId: 'cs_transport' })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  });

  it('answers not found for an organization without a Stripe customer', async () => {
    await expect(
      getSessionStatus({
        organizationId: organizationWithoutCustomerId,
        sessionId: 'cs_no_customer',
      })
    ).rejects.toMatchObject(notFound);

    expect(client.checkout.sessions.retrieve).not.toHaveBeenCalled();
  });
});

const purchaseRecord: OrganizationSeatsPurchase = {
  id: randomUUID(),
  organization_id: organizationId,
  subscription_stripe_id: subscriptionId,
  subscription_status: 'active',
  seat_count: 2,
  amount_usd: 36,
  starts_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  idempotency_key: randomUUID(),
  billing_cycle: 'monthly',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe('subscription overview of an organization', () => {
  function caller() {
    return organizationsSubscriptionRouter.createCaller({ user, headersList: new Headers() });
  }

  it('starts the purchase lookup and Stripe fetch while seat usage is pending', async () => {
    const seatUsage = deferred<{ used: number; total: number }>();
    const purchaseLookupStarted = deferred<void>();
    const stripeFetchStarted = deferred<void>();
    jest.mocked(getOrganizationSeatUsage).mockImplementationOnce(() => seatUsage.promise);
    jest.mocked(getMostRecentSeatPurchase).mockImplementationOnce(async () => {
      purchaseLookupStarted.resolve();
      return purchaseRecord;
    });
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockImplementationOnce(async () => {
      stripeFetchStarted.resolve();
      return subscription;
    });

    const responsePromise = caller().get({ organizationId });
    await within(
      purchaseLookupStarted.promise,
      1000,
      'purchase lookup waited for seat usage instead of running concurrently'
    );
    await within(
      stripeFetchStarted.promise,
      1000,
      'Stripe fetch waited for seat usage instead of running concurrently'
    );

    expect(retrieveSubscription).toHaveBeenCalledWith(subscriptionId);
    seatUsage.resolve({ used: 2, total: 3 });

    await expect(responsePromise).resolves.toMatchObject({
      seatsUsed: 2,
      totalSeats: 3,
      paidSeatItemId: 'si_paid',
      latestSeatPurchaseStatus: 'active',
    });
  });

  it('returns null subscription fields when no seat purchase exists', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 1, total: 4 });
    jest.mocked(getMostRecentSeatPurchase).mockResolvedValueOnce(null);

    await expect(caller().get({ organizationId })).resolves.toEqual({
      subscription: null,
      seatsUsed: 1,
      totalSeats: 4,
      nextSeatCount: null,
      nextSeatCountEffectiveAt: null,
      paidSeatItemId: null,
      latestSeatPurchaseStatus: null,
    });
    expect(retrieveSubscription).not.toHaveBeenCalled();
  });

  it('keeps purchase and usage fields when Stripe subscription retrieval fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 2, total: 3 });
    jest.mocked(getMostRecentSeatPurchase).mockResolvedValueOnce(purchaseRecord);
    jest
      .mocked(retrieveSubscription)
      .mockReset()
      .mockRejectedValueOnce(new Error('stripe unavailable'));

    await expect(caller().get({ organizationId })).resolves.toMatchObject({
      subscription: null,
      seatsUsed: 2,
      totalSeats: 3,
      paidSeatItemId: null,
      latestSeatPurchaseStatus: 'active',
    });
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe('subscription checkout of an organization', () => {
  function caller() {
    return organizationsSubscriptionRouter.createCaller({ user, headersList: new Headers() });
  }

  function checkoutInput(seats: number) {
    return {
      organizationId,
      seats,
      cancelUrl: 'https://example.com/cancel',
      billingCycle: 'monthly' as const,
    };
  }

  it('rejects subscribing for fewer seats than currently used before touching Stripe', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 5, total: 10 });

    await expect(caller().getSubscriptionStripeUrl(checkoutInput(3))).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });

    expect(getOrCreateStripeCustomerIdForOrganization).not.toHaveBeenCalled();
    expect(getSubscriptionsForStripeCustomerId).not.toHaveBeenCalled();
    expect(assertChargeAllowed).not.toHaveBeenCalled();
    expect(getStripeSeatsCheckoutUrl).not.toHaveBeenCalled();
  });

  it.each([0, 101])('rejects checkout for %s seats outside the shared bounds', async seats => {
    await expect(caller().getSubscriptionStripeUrl(checkoutInput(seats))).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });

    expect(getOrganizationSeatUsage).not.toHaveBeenCalled();
    expect(getOrCreateStripeCustomerIdForOrganization).not.toHaveBeenCalled();
    expect(getStripeSeatsCheckoutUrl).not.toHaveBeenCalled();
  });

  it('rejects checkout above the shared maximum with the shared message', async () => {
    await expect(caller().getSubscriptionStripeUrl(checkoutInput(101))).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      cause: {
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: ['seats'],
            message: MAX_ORGANIZATION_SEATS_MESSAGE,
          }),
        ]),
      },
    });
  });

  it('allows checkout at the shared maximum seat count', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 5, total: 10 });
    jest.mocked(getSubscriptionsForStripeCustomerId).mockResolvedValueOnce([]);
    jest.mocked(assertChargeAllowed).mockResolvedValueOnce(undefined);
    jest
      .mocked(getStripeSeatsCheckoutUrl)
      .mockResolvedValueOnce('https://checkout.stripe.com/session');

    await expect(caller().getSubscriptionStripeUrl(checkoutInput(100))).resolves.toEqual({
      url: 'https://checkout.stripe.com/session',
    });

    expect(getStripeSeatsCheckoutUrl).toHaveBeenCalledWith(
      expect.objectContaining({ quantity: 100, organizationId })
    );
  });

  it('allows checkout when requested seats meet current usage', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 5, total: 10 });
    jest.mocked(getSubscriptionsForStripeCustomerId).mockResolvedValueOnce([]);
    jest.mocked(assertChargeAllowed).mockResolvedValueOnce(undefined);
    jest
      .mocked(getStripeSeatsCheckoutUrl)
      .mockResolvedValueOnce('https://checkout.stripe.com/session');

    await expect(caller().getSubscriptionStripeUrl(checkoutInput(5))).resolves.toEqual({
      url: 'https://checkout.stripe.com/session',
    });

    expect(getStripeSeatsCheckoutUrl).toHaveBeenCalledWith(
      expect.objectContaining({ quantity: 5, organizationId })
    );
  });
});

describe('seat count updates', () => {
  function caller() {
    return organizationsSubscriptionRouter.createCaller({ user, headersList: new Headers() });
  }

  function subscriptionWithItems(items: Stripe.SubscriptionItem[]) {
    return { ...subscription, items: { ...subscription.items, data: items } };
  }

  function seatItem(overrides: {
    id: string;
    priceId: string;
    productId: string;
    quantity: number;
  }): Stripe.SubscriptionItem {
    return {
      ...subscription.items.data[0],
      id: overrides.id,
      quantity: overrides.quantity,
      price: {
        ...subscription.items.data[0].price,
        id: overrides.priceId,
        product: overrides.productId,
      },
    };
  }

  it('requires the charge gate when stale seat_count exceeds the live Stripe quantity', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 1, total: 10 });
    jest.mocked(getMostRecentSeatPurchase).mockResolvedValueOnce(purchaseRecord);
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockResolvedValueOnce(
      subscriptionWithItems([
        seatItem({
          id: 'si_paid',
          priceId: 'price_teams_monthly',
          productId: 'prod_teams',
          quantity: 2,
        }),
      ])
    );
    jest
      .mocked(assertChargeAllowed)
      .mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN', message: 'blocked' }));

    await expect(
      caller().updateSeatCount({ organizationId, newSeatCount: 4 })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(assertChargeAllowed).toHaveBeenCalledTimes(1);
    expect(assertChargeAllowed).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: user.id,
        organizationId,
        flow: 'seats',
      })
    );
    expect(handleUpdateSeatCount).not.toHaveBeenCalled();
  });

  it('counts free seat items and excludes non-seat add-ons when gating increases', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 1, total: 5 });
    jest.mocked(getMostRecentSeatPurchase).mockResolvedValueOnce(purchaseRecord);
    jest.mocked(handleUpdateSeatCount).mockResolvedValueOnce({ success: true, message: 'ok' });
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockResolvedValueOnce(
      subscriptionWithItems([
        seatItem({
          id: 'si_paid',
          priceId: 'price_teams_monthly',
          productId: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
          quantity: 3,
        }),
        seatItem({
          id: 'si_free',
          priceId: 'price_free_seats',
          productId: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
          quantity: 2,
        }),
        seatItem({
          id: 'si_kilo_pass',
          priceId: 'price_kilo_pass',
          productId: 'prod_kilo_pass_not_seats',
          quantity: 50,
        }),
      ])
    );

    await expect(caller().updateSeatCount({ organizationId, newSeatCount: 5 })).resolves.toEqual({
      success: true,
      message: 'ok',
    });

    expect(assertChargeAllowed).not.toHaveBeenCalled();
    expect(handleUpdateSeatCount).toHaveBeenCalledWith(
      subscriptionId,
      5,
      5,
      {},
      expect.objectContaining({ userId: user.id }),
      expect.objectContaining({ id: subscriptionId })
    );
    expect(scheduleOrganizationPassCapacity).not.toHaveBeenCalled();
  });

  it('rejects seat updates below the shared minimum', async () => {
    await expect(
      caller().updateSeatCount({ organizationId, newSeatCount: 0 })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(getOrganizationSeatUsage).not.toHaveBeenCalled();
    expect(handleUpdateSeatCount).not.toHaveBeenCalled();
  });

  it('allows seat updates above the self-serve maximum', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 1, total: 150 });
    jest.mocked(getMostRecentSeatPurchase).mockResolvedValueOnce(purchaseRecord);
    jest.mocked(handleUpdateSeatCount).mockResolvedValueOnce({ success: true, message: 'ok' });
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockResolvedValueOnce(
      subscriptionWithItems([
        seatItem({
          id: 'si_paid',
          priceId: 'price_teams_monthly',
          productId: 'prod_teams',
          quantity: 150,
        }),
      ])
    );

    await expect(caller().updateSeatCount({ organizationId, newSeatCount: 140 })).resolves.toEqual({
      success: true,
      message: 'ok',
    });

    expect(assertChargeAllowed).not.toHaveBeenCalled();
    expect(handleUpdateSeatCount).toHaveBeenCalledWith(
      subscriptionId,
      140,
      150,
      {},
      expect.objectContaining({ userId: user.id }),
      expect.objectContaining({ id: subscriptionId })
    );
  });

  it('passes live Stripe seats to updates and skips the charge gate on a decrease', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 1, total: 1 });
    jest.mocked(getMostRecentSeatPurchase).mockResolvedValueOnce(purchaseRecord);
    jest.mocked(handleUpdateSeatCount).mockResolvedValueOnce({ success: true, message: 'ok' });
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockResolvedValueOnce(
      subscriptionWithItems([
        seatItem({
          id: 'si_paid',
          priceId: 'price_teams_monthly',
          productId: 'prod_teams',
          quantity: 5,
        }),
      ])
    );

    await caller().updateSeatCount({ organizationId, newSeatCount: 4 });

    expect(assertChargeAllowed).not.toHaveBeenCalled();
    expect(handleUpdateSeatCount).toHaveBeenCalledWith(
      subscriptionId,
      4,
      5,
      {},
      expect.objectContaining({ userId: user.id }),
      expect.objectContaining({ id: subscriptionId })
    );
    expect(scheduleOrganizationPassCapacity).toHaveBeenCalledWith({
      organizationId,
      paidSeatCount: 4,
    });
  });

  it('schedules paid seats excluding free seats on a mixed decrease', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 1, total: 5 });
    jest.mocked(getMostRecentSeatPurchase).mockResolvedValueOnce(purchaseRecord);
    jest.mocked(handleUpdateSeatCount).mockResolvedValueOnce({ success: true, message: 'ok' });
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockResolvedValueOnce(
      subscriptionWithItems([
        seatItem({
          id: 'si_paid',
          priceId: 'price_teams_monthly',
          productId: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
          quantity: 5,
        }),
        seatItem({
          id: 'si_free',
          priceId: 'price_free_seats',
          productId: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
          quantity: 2,
        }),
      ])
    );

    await caller().updateSeatCount({ organizationId, newSeatCount: 6 });

    expect(assertChargeAllowed).not.toHaveBeenCalled();
    expect(handleUpdateSeatCount).toHaveBeenCalledWith(
      subscriptionId,
      6,
      7,
      {},
      expect.objectContaining({ userId: user.id }),
      expect.objectContaining({ id: subscriptionId })
    );
    expect(scheduleOrganizationPassCapacity).toHaveBeenCalledWith({
      organizationId,
      paidSeatCount: 4,
    });
  });

  it('gates an increase using the live paid and free seat items without scheduling capacity', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 1, total: 10 });
    jest.mocked(getMostRecentSeatPurchase).mockResolvedValueOnce(purchaseRecord);
    jest.mocked(handleUpdateSeatCount).mockResolvedValueOnce({ success: true, message: 'ok' });
    jest.mocked(assertChargeAllowed).mockResolvedValueOnce(undefined);
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockResolvedValueOnce(
      subscriptionWithItems([
        seatItem({
          id: 'si_free',
          priceId: 'price_free_seats',
          productId: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
          quantity: 2,
        }),
        seatItem({
          id: 'si_paid',
          priceId: 'price_teams_monthly',
          productId: 'prod_teams',
          quantity: 3,
        }),
        seatItem({
          id: 'si_kilo_pass',
          priceId: 'price_kilo_pass',
          productId: 'prod_kilo_pass_not_seats',
          quantity: 50,
        }),
      ])
    );

    await expect(caller().updateSeatCount({ organizationId, newSeatCount: 6 })).resolves.toEqual({
      success: true,
      message: 'ok',
    });

    expect(assertChargeAllowed).toHaveBeenCalledTimes(1);
    expect(assertChargeAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ userId: user.id, organizationId, flow: 'seats' })
    );
    expect(handleUpdateSeatCount).toHaveBeenCalledWith(
      subscriptionId,
      6,
      5,
      {},
      expect.objectContaining({ userId: user.id }),
      expect.objectContaining({ id: subscriptionId })
    );
    expect(scheduleOrganizationPassCapacity).not.toHaveBeenCalled();
  });

  it('does not schedule capacity when the seat decrease is refused', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 1, total: 5 });
    jest.mocked(getMostRecentSeatPurchase).mockResolvedValueOnce(purchaseRecord);
    jest
      .mocked(handleUpdateSeatCount)
      .mockResolvedValueOnce({ success: false, message: 'refused' });
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockResolvedValueOnce(
      subscriptionWithItems([
        seatItem({
          id: 'si_paid',
          priceId: 'price_teams_monthly',
          productId: 'prod_teams',
          quantity: 5,
        }),
      ])
    );

    await expect(caller().updateSeatCount({ organizationId, newSeatCount: 4 })).resolves.toEqual({
      success: false,
      message: 'refused',
    });

    expect(assertChargeAllowed).not.toHaveBeenCalled();
    expect(scheduleOrganizationPassCapacity).not.toHaveBeenCalled();
  });

  it('rejects seat updates when the live subscription has no recognized paid seat item', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 1, total: 10 });
    jest.mocked(getMostRecentSeatPurchase).mockResolvedValueOnce(purchaseRecord);
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockResolvedValueOnce(
      subscriptionWithItems([
        seatItem({
          id: 'si_free',
          priceId: 'price_free_seats',
          productId: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
          quantity: 2,
        }),
      ])
    );

    await expect(
      caller().updateSeatCount({ organizationId, newSeatCount: 3 })
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: expect.stringContaining(
        `No recognized paid seat item found in subscription ${subscriptionId}`
      ),
    });

    expect(assertChargeAllowed).not.toHaveBeenCalled();
    expect(handleUpdateSeatCount).not.toHaveBeenCalled();
  });

  it('rejects seat updates when the live paid seat item quantity is invalid', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 1, total: 10 });
    jest.mocked(getMostRecentSeatPurchase).mockResolvedValueOnce(purchaseRecord);
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockResolvedValueOnce(
      subscriptionWithItems([
        seatItem({
          id: 'si_paid',
          priceId: 'price_teams_monthly',
          productId: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
          quantity: -1,
        }),
      ])
    );

    await expect(
      caller().updateSeatCount({ organizationId, newSeatCount: 3 })
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: expect.stringContaining(
        `Invalid paid seat quantity in subscription ${subscriptionId}`
      ),
    });

    expect(assertChargeAllowed).not.toHaveBeenCalled();
    expect(handleUpdateSeatCount).not.toHaveBeenCalled();
  });

  it('allows seat updates when the paid seat item has zero quantity and free seats exist', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 1, total: 10 });
    jest.mocked(getMostRecentSeatPurchase).mockResolvedValueOnce(purchaseRecord);
    jest.mocked(handleUpdateSeatCount).mockResolvedValueOnce({ success: true, message: 'ok' });
    jest.mocked(assertChargeAllowed).mockResolvedValueOnce(undefined);
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockResolvedValueOnce(
      subscriptionWithItems([
        seatItem({
          id: 'si_paid',
          priceId: 'price_teams_monthly',
          productId: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
          quantity: 0,
        }),
        seatItem({
          id: 'si_free',
          priceId: 'price_free_seats',
          productId: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
          quantity: 2,
        }),
      ])
    );

    await expect(caller().updateSeatCount({ organizationId, newSeatCount: 3 })).resolves.toEqual({
      success: true,
      message: 'ok',
    });

    expect(assertChargeAllowed).toHaveBeenCalledTimes(1);
    expect(handleUpdateSeatCount).toHaveBeenCalledWith(
      subscriptionId,
      3,
      2,
      {},
      expect.objectContaining({ userId: user.id }),
      expect.objectContaining({ id: subscriptionId })
    );
  });

  it('runs seat usage and purchase preconditions before reading Stripe', async () => {
    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 5, total: 10 });

    await expect(
      caller().updateSeatCount({ organizationId, newSeatCount: 3 })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(retrieveSubscription).not.toHaveBeenCalled();

    jest.mocked(getOrganizationSeatUsage).mockResolvedValueOnce({ used: 1, total: 10 });
    jest.mocked(getMostRecentSeatPurchase).mockResolvedValueOnce(null);

    await expect(
      caller().updateSeatCount({ organizationId, newSeatCount: 3 })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(retrieveSubscription).not.toHaveBeenCalled();
  });
});

describe('resubscribe defaults of an organization', () => {
  it('ignores non-ended seat purchases from another organization sharing the Stripe subscription', async () => {
    const resubscribeOrgId = randomUUID();
    const otherOrgId = randomUUID();
    const sharedSubscriptionId = `sub_resubscribe_${randomUUID()}`;
    const now = Date.now();

    await db.insert(organizations).values([
      {
        id: resubscribeOrgId,
        name: 'Resubscribe defaults organization',
        created_by_kilo_user_id: user.id,
      },
      {
        id: otherOrgId,
        name: 'Other resubscribe defaults organization',
        created_by_kilo_user_id: user.id,
      },
    ]);
    await db.insert(organization_memberships).values({
      organization_id: resubscribeOrgId,
      kilo_user_id: user.id,
      role: 'owner',
    });
    await db.insert(organization_seats_purchases).values([
      {
        organization_id: resubscribeOrgId,
        subscription_stripe_id: sharedSubscriptionId,
        subscription_status: 'ended',
        seat_count: 0,
        amount_usd: 0,
        billing_cycle: 'yearly',
        starts_at: new Date(now - 90 * 86_400_000).toISOString(),
        expires_at: new Date(now - 86_400_000).toISOString(),
      },
      {
        organization_id: resubscribeOrgId,
        subscription_stripe_id: sharedSubscriptionId,
        subscription_status: 'active',
        seat_count: 5,
        amount_usd: 90,
        billing_cycle: 'monthly',
        created_at: new Date(now - 60 * 86_400_000).toISOString(),
        starts_at: new Date(now - 60 * 86_400_000).toISOString(),
        expires_at: new Date(now + 30 * 86_400_000).toISOString(),
      },
      {
        organization_id: otherOrgId,
        subscription_stripe_id: sharedSubscriptionId,
        subscription_status: 'active',
        seat_count: 50,
        amount_usd: 900,
        billing_cycle: 'yearly',
        created_at: new Date(now - 1000).toISOString(),
        starts_at: new Date(now - 1000).toISOString(),
        expires_at: new Date(now + 365 * 86_400_000).toISOString(),
      },
    ]);
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockRejectedValueOnce(new Error('Stripe unavailable'));
    const caller = organizationsSubscriptionRouter.createCaller({
      user,
      headersList: new Headers(),
    });

    await expect(
      caller.getResubscribeDefaults({ organizationId: resubscribeOrgId })
    ).resolves.toEqual({ defaultSeatCount: 5, billingCycle: 'monthly' });
  });

  async function insertResubscribePurchases(activeSeatCount: number) {
    const resubscribeOrgId = randomUUID();
    const sharedSubscriptionId = `sub_resubscribe_${randomUUID()}`;
    const now = Date.now();

    await db.insert(organizations).values({
      id: resubscribeOrgId,
      name: 'Resubscribe bounds organization',
      created_by_kilo_user_id: user.id,
    });
    await db.insert(organization_memberships).values({
      organization_id: resubscribeOrgId,
      kilo_user_id: user.id,
      role: 'owner',
    });
    await db.insert(organization_seats_purchases).values([
      {
        organization_id: resubscribeOrgId,
        subscription_stripe_id: sharedSubscriptionId,
        subscription_status: 'ended',
        seat_count: 0,
        amount_usd: 0,
        billing_cycle: 'yearly',
        starts_at: new Date(now - 90 * 86_400_000).toISOString(),
        expires_at: new Date(now - 86_400_000).toISOString(),
      },
      {
        organization_id: resubscribeOrgId,
        subscription_stripe_id: sharedSubscriptionId,
        subscription_status: 'active',
        seat_count: activeSeatCount,
        amount_usd: 90,
        billing_cycle: 'yearly',
        created_at: new Date(now - 60 * 86_400_000).toISOString(),
        starts_at: new Date(now - 60 * 86_400_000).toISOString(),
        expires_at: new Date(now + 30 * 86_400_000).toISOString(),
      },
    ]);

    return { resubscribeOrgId, sharedSubscriptionId };
  }

  it('clamps Stripe paid-only seat counts above the shared maximum', async () => {
    const { resubscribeOrgId, sharedSubscriptionId } = await insertResubscribePurchases(5);
    const paidItem = subscription.items.data[0]!;
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockResolvedValueOnce({
      ...subscription,
      id: sharedSubscriptionId,
      items: {
        ...subscription.items,
        data: [{ ...paidItem, quantity: 150 }],
      },
    });
    const caller = organizationsSubscriptionRouter.createCaller({
      user,
      headersList: new Headers(),
    });

    await expect(
      caller.getResubscribeDefaults({ organizationId: resubscribeOrgId })
    ).resolves.toEqual({ defaultSeatCount: MAX_ORGANIZATION_SEATS, billingCycle: 'annual' });
  });

  it('clamps DB fallback seat counts above the shared maximum', async () => {
    const { resubscribeOrgId } = await insertResubscribePurchases(150);
    jest.mocked(retrieveSubscription).mockReset();
    jest.mocked(retrieveSubscription).mockRejectedValueOnce(new Error('Stripe unavailable'));
    const caller = organizationsSubscriptionRouter.createCaller({
      user,
      headersList: new Headers(),
    });

    await expect(
      caller.getResubscribeDefaults({ organizationId: resubscribeOrgId })
    ).resolves.toEqual({ defaultSeatCount: MAX_ORGANIZATION_SEATS, billingCycle: 'annual' });
  });
});

describe('billing history of an organization', () => {
  it('reads an empty history without creating a Stripe customer', async () => {
    await db.insert(organization_seats_purchases).values({
      organization_id: organizationWithoutCustomerId,
      subscription_stripe_id: `sub_history_${randomUUID()}`,
      subscription_status: 'active',
      seat_count: 1,
      amount_usd: 18,
      starts_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    const caller = organizationsSubscriptionRouter.createCaller({
      user,
      headersList: new Headers(),
    });

    await expect(
      caller.getBillingHistory({ organizationId: organizationWithoutCustomerId })
    ).resolves.toEqual({ entries: [], hasMore: false, cursor: null });

    const organization = await db.query.organizations.findFirst({
      where: (table, { eq }) => eq(table.id, organizationWithoutCustomerId),
    });
    expect(organization?.stripe_customer_id).toBeNull();
  });
});
