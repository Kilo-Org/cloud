import './stripe-test-env';

import { describe, test, expect, beforeAll, beforeEach, afterEach } from '@jest/globals';
import type * as creditsModule from '@kilocode/web-shared/lib/credits';
import type * as organizationBillingModule from '@/lib/organizations/organization-billing';
import type * as bouncerClientModule from '@kilocode/web-shared/lib/bouncer/client';
import type * as serviceFeeCheckoutModule from '@kilocode/web-shared/lib/service-fees/checkout';
import {
  type StripeTopupMetadata,
  processStripePaymentEventHook,
  handleSuccessfulChargeWithPayment,
} from '@/lib/stripe';

import {
  invalidatePaymentMethodInfoCache,
  retrievePaymentMethodInfo,
} from '@/lib/stripePaymentMethodInfo';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

import {
  payment_methods,
  credit_transactions,
  organizations,
  kilocode_users,
  auto_top_up_configs,
  stripe_dispute_cases,
  stripe_service_fee_assessments,
} from '@kilocode/db/schema';
import {
  StripeDisputeCaseStatus,
  StripeDisputeOwnerClassification,
} from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, and, count, sql } from 'drizzle-orm';
import type Stripe from 'stripe';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import type * as kiloclawStripeHandlersModule from '@/lib/kiloclaw/stripe-handlers';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { processTopUp } from '@kilocode/web-shared/lib/credits';
import { processTopupForOrganization } from '@/lib/organizations/organization-billing';
import { SERVICE_FEE_ACTIVATION_UNIX_SECONDS } from '@kilocode/web-shared/lib/service-fees/constants';
import {
  initStripeTestClient,
  sampleStripePaymentMethod,
  baseStripeEvent,
  sampleInvoicePayments,
  sampleStripeCharge,
  sampleStripeChargeResponse,
  CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID,
} from './stripe-test-helpers';

jest.mock('@/lib/bot/state', () => ({ getBotState: jest.fn(() => ({})) }));

// Allow spying on processTopUp / processTopupForOrganization inside stripe.ts.
// The mock delegates to the real implementation by default so existing tests are unaffected.
// We use global `jest` (not the @jest/globals import) because SWC only hoists bare
// `jest.mock(...)` calls — it does NOT hoist `importedJest.mock(...)`.
jest.mock('@kilocode/web-shared/lib/credits', () => {
  const actual = jest.requireActual<typeof creditsModule>('@kilocode/web-shared/lib/credits');
  return {
    __esModule: true,
    ...actual,
    processTopUp: jest.fn((...args: Parameters<typeof actual.processTopUp>) =>
      actual.processTopUp(...args)
    ),
  };
});
jest.mock('@/lib/organizations/organization-billing', () => {
  const actual = jest.requireActual<typeof organizationBillingModule>(
    '@/lib/organizations/organization-billing'
  );
  return {
    __esModule: true,
    ...actual,
    processTopupForOrganization: jest.fn(
      (...args: Parameters<typeof actual.processTopupForOrganization>) =>
        actual.processTopupForOrganization(...args)
    ),
  };
});
jest.mock('@kilocode/web-shared/lib/utils.server', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/utils.server');
  return { ...actual, logExceptInTest: jest.fn(), warnExceptInTest: jest.fn() };
});
jest.mock(
  'tldts',
  () => ({
    getDomain: jest.fn((host: string) => host),
  }),
  { virtual: true }
);
// The webhook's inline bouncer steps are stubbed at the HTTP boundary: delivery fails by default
// (the row stays queued) and the charge gate answers "unavailable" (fail open). Tests that state an
// outcome override these.
jest.mock('@/lib/organizations/paid-seat-coverage', () => ({
  handlePaidSeatCoverageInvoiceEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageChargeRefundEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageCreditNoteEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageDisputeByIdEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageDisputeEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageSubscriptionEvent: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/lib/bouncer/client', () => {
  const actual = jest.requireActual<typeof bouncerClientModule>(
    '@kilocode/web-shared/lib/bouncer/client'
  );
  return {
    __esModule: true,
    ...actual,
    deliverCreditEventWireBody: jest.fn(async () => ({
      delivered: false,
      permanent: false,
      status: null,
      error: 'TypeError',
    })),
    chargeDecide: jest.fn(async () => null),
  };
});
let client: Stripe;
beforeAll(async () => {
  client = await initStripeTestClient();
});

describe('handleSuccessfulChargeWithPayment (org/user routing & side-effects)', () => {
  const makeCharge = (params: { id: string; amount: number; customer: string }) =>
    ({
      id: params.id,
      amount: params.amount,
      customer: params.customer,
      created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
    }) as unknown as Stripe.Charge;

  const withTopUpPrincipalMetadata = (
    metadata: StripeTopupMetadata,
    principalMinor: number
  ): StripeTopupMetadata => ({
    ...metadata,
    amountCents: String(principalMinor),
    serviceFeePrincipalMinor: String(principalMinor),
  });

  const makePaymentIntent = (params: {
    id: string;
    metadata: StripeTopupMetadata;
    payment_method?: Stripe.PaymentMethod | null;
  }) =>
    ({
      id: params.id,
      object: 'payment_intent',
      metadata: params.metadata ?? {},
      status: 'succeeded',
      payment_method: params.payment_method ?? null,
    }) as unknown as Stripe.PaymentIntent;

  let listCheckoutSessionsSpy: { mockRestore: () => void } | undefined;

  beforeEach(async () => {
    jest.mocked(warnExceptInTest).mockClear();
    listCheckoutSessionsSpy = jest.spyOn(client.checkout.sessions, 'list').mockResolvedValue({
      object: 'list',
      data: [],
      has_more: false,
      url: '/v1/checkout/sessions',
    } as unknown as Stripe.Response<Stripe.ApiList<Stripe.Checkout.Session>>);
  });

  afterEach(() => {
    listCheckoutSessionsSpy?.mockRestore();
  });

  test.each([
    { organization: false, load: 'embedded' },
    { organization: false, load: 'listed' },
    { organization: true, load: 'embedded' },
    { organization: true, load: 'listed' },
  ])(
    'modern $load invoice payments credit organization=$organization exactly once and release the lock',
    async ({ organization, load }) => {
      await cleanupDbForTest();
      const user = await insertTestUser();
      const org = organization ? await createOrganization('Modern invoice top-up', user.id) : null;
      const principal = organization ? 10000 : 2000;
      const chargeId = `ch_modern_${crypto.randomUUID()}`;
      const paymentIntentId = `pi_${chargeId}`;
      const invoiceId = `in_modern_${crypto.randomUUID()}`;
      const startedAt = new Date().toISOString();
      await db.insert(auto_top_up_configs).values({
        ...(org
          ? { owned_by_organization_id: org.id, created_by_user_id: user.id }
          : { owned_by_user_id: user.id }),
        stripe_payment_method_id: `pm_${chargeId}`,
        amount_cents: principal,
        attempt_started_at: startedAt,
      });
      await db.insert(credit_transactions).values({
        kilo_user_id: user.id,
        organization_id: org?.id ?? null,
        amount_microdollars: 0,
        is_free: true,
        credit_category: org ? 'team-topup-bonus-2025' : 'auto-top-up-promo-2025-12-19',
        check_category_uniqueness: true,
      });
      const embedded = sampleInvoicePayments(chargeId);
      const invoicePayments = jest.spyOn(client.invoicePayments, 'list').mockResolvedValue({
        ...embedded,
        data: embedded.data.map(payment => ({
          ...payment,
          invoice: invoiceId,
          payment: { type: 'payment_intent', payment_intent: paymentIntentId },
        })),
        lastResponse: { headers: {}, requestId: 'req_modern_invoice', statusCode: 200 },
      });
      const intent = jest.spyOn(client.paymentIntents, 'retrieve').mockResolvedValue({
        id: paymentIntentId,
        object: 'payment_intent',
        latest_charge: chargeId,
        lastResponse: { headers: {}, requestId: 'req_modern_intent', statusCode: 200 },
      } as unknown as Stripe.Response<Stripe.PaymentIntent>);
      const charge = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
        sampleStripeChargeResponse(
          sampleStripeCharge({
            id: chargeId,
            customer: user.stripe_customer_id,
            payment_intent: paymentIntentId,
          })
        )
      );
      const invoice = {
        id: invoiceId,
        object: 'invoice',
        customer: user.stripe_customer_id,
        amount_paid: principal + 100,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          type: org ? 'org-auto-topup' : 'auto-topup',
          kiloUserId: user.id,
          ...(org ? { organizationId: org.id } : {}),
          serviceFeePrincipalMinor: String(principal),
        },
        ...(load === 'embedded' ? { payments: embedded } : {}),
      } as unknown as Stripe.Invoice;
      const event = {
        ...baseStripeEvent(),
        type: 'invoice.paid',
        data: { object: invoice },
      } as Stripe.InvoicePaidEvent;
      try {
        await processStripePaymentEventHook(event);
        await Promise.all([
          processStripePaymentEventHook(event),
          processStripePaymentEventHook(event),
        ]);
        const transactions = await db
          .select()
          .from(credit_transactions)
          .where(eq(credit_transactions.stripe_payment_id, chargeId));
        expect(transactions).toHaveLength(1);
        expect(transactions[0]).toMatchObject({
          kilo_user_id: user.id,
          organization_id: org?.id ?? null,
          amount_microdollars: principal * 10000,
          is_free: false,
        });
        if (org) {
          const updated = await db.query.organizations.findFirst({
            where: eq(organizations.id, org.id),
          });
          expect(updated?.total_microdollars_acquired).toBe(
            org.total_microdollars_acquired + principal * 10000
          );
          expect(updated?.microdollars_balance).toBe(org.microdollars_balance + principal * 10000);
        } else {
          const updated = await db.query.kilocode_users.findFirst({
            where: eq(kilocode_users.id, user.id),
          });
          expect(updated?.total_microdollars_acquired).toBe(
            user.total_microdollars_acquired + principal * 10000
          );
        }
        const config = await db.query.auto_top_up_configs.findFirst({
          where: org
            ? eq(auto_top_up_configs.owned_by_organization_id, org.id)
            : eq(auto_top_up_configs.owned_by_user_id, user.id),
        });
        expect(config?.attempt_started_at).toBeNull();
        expect(config?.last_auto_top_up_at).not.toBeNull();
      } finally {
        invoicePayments.mockRestore();
        intent.mockRestore();
        charge.mockRestore();
      }
    }
  );

  test.each([
    { organization: false, terms: undefined },
    { organization: false, terms: 'legacy' },
    { organization: false, terms: 'one_year' },
    { organization: true, terms: undefined },
    { organization: true, terms: 'legacy' },
    { organization: true, terms: 'one_year' },
  ])(
    'settles captured $terms paid policy for organization=$organization',
    async ({ organization, terms }) => {
      const user = await insertTestUser();
      const org = organization
        ? await createOrganization(`Org-policy-${crypto.randomUUID()}`, user.id)
        : null;
      const chargeId = `ch_policy_${crypto.randomUUID()}`;
      const paymentIntentId = `pi_policy_${crypto.randomUUID()}`;
      const charge = {
        ...makeCharge({ id: chargeId, amount: 10_500, customer: user.stripe_customer_id }),
        created: new Date('2028-02-29T09:00:00.000Z').getTime() / 1000,
      };
      await handleSuccessfulChargeWithPayment(
        charge,
        makePaymentIntent({
          id: paymentIntentId,
          metadata: withTopUpPrincipalMetadata(
            {
              type: 'stripe-checkout-topup',
              kiloUserId: user.id,
              ...(org ? { organizationId: org.id } : {}),
              ...(terms ? { paid_credit_policy: terms } : {}),
            },
            10_000
          ),
        })
      );
      const credit = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.stripe_payment_id, org ? paymentIntentId : chargeId),
      });
      expect(credit).toMatchObject({
        amount_microdollars: 100_000_000,
        credit_source: 'stripe',
        paid_credit_policy: terms === 'one_year' ? 'one_year' : 'legacy',
      });
      expect(credit?.expiry_date ? new Date(credit.expiry_date).toISOString() : null).toBe(
        terms === 'one_year' ? '2029-02-28T09:00:00.000Z' : null
      );
    }
  );
  test('both organizationId and kiloUserId: processes organization top-up; uses kiloUserId', async () => {
    const user = await insertTestUser();
    const org = await createOrganization('Org-Both', user.id);
    const amountInCents = 2300;
    const piId = `pi_both_${Math.random()}`;
    const chId = `ch_both_${Math.random()}`;

    const charge = makeCharge({ id: chId, amount: amountInCents, customer: 'cus_irrelevant' });
    const paymentIntent = makePaymentIntent({
      id: piId,
      metadata: withTopUpPrincipalMetadata(
        { type: 'stripe-checkout-topup', organizationId: org.id, kiloUserId: user.id },
        amountInCents
      ),
    });

    await handleSuccessfulChargeWithPayment(charge, paymentIntent);

    const updatedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, org.id),
    });
    const expectedIncrease = amountInCents * 10_000;
    const orgComputedBalance = org.total_microdollars_acquired - org.microdollars_used;
    const updatedComputedBalance =
      (updatedOrg?.total_microdollars_acquired ?? 0) - (updatedOrg?.microdollars_used ?? 0);
    expect(updatedComputedBalance).toBe(orgComputedBalance + expectedIncrease);

    const creditTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, piId),
    });

    expect(creditTx).toBeTruthy();
    expect(creditTx?.kilo_user_id).toBe(user.id); // prefers kiloUserId over org-id
    expect(creditTx?.organization_id).toBe(org.id);
    expect(creditTx?.amount_microdollars).toBe(expectedIncrease);
    expect(creditTx?.is_free).toBe(false);
    expect(creditTx?.description).toBe('Organization top-up via stripe');
  });

  test('does not credit an organization auto top-up charge that invoice.paid credits', async () => {
    const user = await insertTestUser();
    const org = await createOrganization('Org Invoice Charge', user.id);

    await handleSuccessfulChargeWithPayment(
      makeCharge({
        id: `ch_org_invoice_${Math.random()}`,
        amount: 2300,
        customer: user.stripe_customer_id,
      }),
      {
        ...makePaymentIntent({ id: `pi_org_invoice_${Math.random()}`, metadata: {} }),
        metadata: { type: 'org-auto-topup', organizationId: org.id, kiloUserId: user.id },
      }
    );

    const credits = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.organization_id, org.id));
    expect(credits).toEqual([]);
  });

  test('org-auto-topup-setup processes initial organization top-up as auto with payment intent receipt id', async () => {
    const user = await insertTestUser();
    const org = await createOrganization('Org Auto Setup Initial Topup', user.id);
    const amountInCents = 1500;
    const paymentIntentId = `pi_org_auto_setup_initial_${Math.random()}`;
    const chargeId = `ch_org_auto_setup_initial_${Math.random()}`;

    const charge = makeCharge({
      id: chargeId,
      amount: amountInCents,
      customer: user.stripe_customer_id,
    });
    const paymentIntent = makePaymentIntent({
      id: paymentIntentId,
      metadata: withTopUpPrincipalMetadata(
        {
          type: 'org-auto-topup-setup',
          kiloUserId: user.id,
          organizationId: org.id,
        },
        amountInCents
      ),
    });

    const processOrgTopUpMock = processTopupForOrganization as jest.MockedFunction<
      typeof processTopupForOrganization
    >;
    processOrgTopUpMock.mockResolvedValueOnce(true);

    await handleSuccessfulChargeWithPayment(charge, paymentIntent);

    expect(processOrgTopUpMock).toHaveBeenCalledWith(
      user.id,
      org.id,
      amountInCents,
      { type: 'stripe', stripe_payment_id: paymentIntentId },
      {
        isAutoTopUp: true,
        serviceFeeCents: 0,
        grossPaidCents: amountInCents,
        paidCredit: {
          source: 'stripe',
          terms: 'legacy',
          purchasedAt: new Date(SERVICE_FEE_ACTIVATION_UNIX_SECONDS * 1000),
        },
        beforeCreditTransaction: expect.any(Function),
        onCreditTransactionInserted: expect.any(Function),
      }
    );
  });

  test('kiloUserId only (no organizationId) and NOT a stripe-checkout-topup: ignored (no DB side-effects)', async () => {
    const user = await insertTestUser();
    const amountInCents = 4200;
    const piId = `pi_unknown_${Math.random()}`;
    const chId = `ch_unknown_${Math.random()}`;

    const charge = {
      ...makeCharge({
        id: chId,
        amount: amountInCents,
        customer: user.stripe_customer_id,
      }),
      billing_details: { email: 'sensitive@example.test' },
      receipt_url: 'https://stripe.example/receipt-sensitive',
    } as unknown as Stripe.Charge;
    const paymentIntent = {
      ...makePaymentIntent({
        id: piId,
        // Unknown charge type - no stripe-checkout-topup
        metadata: {
          kiloUserId: user.id,
          type: 'something-else',
          serviceFeeFlow: 'sensitive-metadata',
        },
        payment_method: null,
      }),
      client_secret: 'pi_unknown_secret_sensitive',
    } as Stripe.PaymentIntent;

    await handleSuccessfulChargeWithPayment(charge, paymentIntent);

    expect(warnExceptInTest).toHaveBeenCalledWith(
      'Unknown charge type (not stripe-checkout-topup, not auto-topup-setup). Ignoring.',
      {
        chargeId: chId,
        paymentIntentId: piId,
        customerId: user.stripe_customer_id,
        paymentIntentType: 'something-else',
      }
    );
    const warningLogs = JSON.stringify(jest.mocked(warnExceptInTest).mock.calls);
    expect(warningLogs).not.toContain('pi_unknown_secret_sensitive');
    expect(warningLogs).not.toContain('sensitive@example.test');
    expect(warningLogs).not.toContain('receipt-sensitive');
    expect(warningLogs).not.toContain('sensitive-metadata');

    // Should NOT create a credit transaction
    const creditTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, chId),
    });

    expect(creditTx).toBeUndefined();
  });
  test('kiloUserId only (no organizationId) with stripe-checkout-topup: processes user top-up', async () => {
    const user = await insertTestUser();
    const amountInCents = 6100; // $61.00
    const chargeId = `ch_user_topup_${Math.random()}`;
    const paymentIntentId = `pi_user_topup_${Math.random()}`;

    const charge = makeCharge({
      id: chargeId,
      amount: amountInCents,
      customer: user.stripe_customer_id, // required to resolve user
    });

    // Mark as stripe-checkout-driven top-up, no card details to avoid free-credits flow side effects
    const paymentIntent = makePaymentIntent({
      id: paymentIntentId,
      metadata: withTopUpPrincipalMetadata(
        { kiloUserId: user.id, type: 'stripe-checkout-topup' },
        amountInCents
      ),
      payment_method: null,
    });

    await handleSuccessfulChargeWithPayment(charge, paymentIntent);

    // For user top-ups, handleSuccessfulChargeWithPayment passes config.stripe_payment_id = charge.id
    const creditTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, chargeId),
    });

    expect(creditTx).toBeTruthy();
    expect(creditTx?.stripe_payment_id).toBe(chargeId);
    expect(creditTx?.kilo_user_id).toBe(user.id);
    expect(creditTx?.organization_id).toBeNull();
    expect(creditTx?.amount_microdollars).toBe(amountInCents * 10_000);
    expect(creditTx?.is_free).toBe(false);
    expect(creditTx?.description).toBe('Top-up via stripe');

    // Verify user aggregate balance fields updated
    const updatedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(updatedUser?.total_microdollars_acquired).toBe(amountInCents * 10_000);
  });

  test('neither organizationId nor kiloUserId (no user found): ignored (no DB side-effects)', async () => {
    const amountInCents = 8000;
    const piId = `pi_neither_${Math.random()}`;
    const chId = `ch_neither_${Math.random()}`;

    const charge = {
      ...makeCharge({ id: chId, amount: amountInCents, customer: 'cus_nonexistent' }),
      billing_details: { email: 'sensitive@example.test' },
    } as unknown as Stripe.Charge;
    const paymentIntent = {
      ...makePaymentIntent({
        id: piId,
        metadata: {}, // no orgId, no kiloUserId, no topup type
        payment_method: null,
      }),
      client_secret: 'pi_no_user_secret_sensitive',
    } as Stripe.PaymentIntent;

    await handleSuccessfulChargeWithPayment(charge, paymentIntent);

    expect(warnExceptInTest).toHaveBeenCalledWith(
      'No user found for Stripe charge; skipping processing.',
      {
        chargeId: chId,
        paymentIntentId: piId,
        customerId: 'cus_nonexistent',
        paymentIntentType: null,
      }
    );
    const warningLogs = JSON.stringify(jest.mocked(warnExceptInTest).mock.calls);
    expect(warningLogs).not.toContain('pi_no_user_secret_sensitive');
    expect(warningLogs).not.toContain('sensitive@example.test');

    const txByPi = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, piId),
    });
    const txByCh = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, chId),
    });

    expect(txByPi).toBeUndefined();
    expect(txByCh).toBeUndefined();
  });

  test('auto-topup-setup: persists auto_top_up_configs via partial-unique-index upsert (requires targetWhere)', async () => {
    await cleanupDbForTest();

    const user = await insertTestUser();

    const charge = makeCharge({
      id: `ch_auto_topup_setup_${Math.random()}`,
      amount: 1500,
      customer: user.stripe_customer_id,
    });

    const firstPaymentIntent: Stripe.PaymentIntent = {
      id: `pi_auto_topup_setup_${Math.random()}`,
      object: 'payment_intent',
      status: 'succeeded',
      payment_method: `pm_first_${Math.random()}`,
      metadata: {
        type: 'auto-topup-setup',
        kiloUserId: user.id,
        amountCents: '2000',
        serviceFeePrincipalMinor: '2000',
      },
    } as unknown as Stripe.PaymentIntent;

    await handleSuccessfulChargeWithPayment(charge, firstPaymentIntent);

    const configAfterFirst = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_user_id, user.id),
    });

    expect(configAfterFirst).toBeTruthy();
    expect(configAfterFirst?.owned_by_user_id).toBe(user.id);
    expect(configAfterFirst?.stripe_payment_method_id).toBe(firstPaymentIntent.payment_method);
    expect(configAfterFirst?.amount_cents).toBe(2000);
    expect(configAfterFirst?.disabled_reason).toBeNull();

    const userAfterFirst = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userAfterFirst?.auto_top_up_enabled).toBe(true);

    const secondPaymentIntent: Stripe.PaymentIntent = {
      id: `pi_auto_topup_setup_${Math.random()}`,
      object: 'payment_intent',
      status: 'succeeded',
      payment_method: `pm_second_${Math.random()}`,
      metadata: {
        type: 'auto-topup-setup',
        kiloUserId: user.id,
        amountCents: '5000',
        serviceFeePrincipalMinor: '5000',
      },
    } as unknown as Stripe.PaymentIntent;

    const secondCharge = makeCharge({
      id: `ch_auto_topup_setup_${Math.random()}`,
      amount: 1500,
      customer: user.stripe_customer_id,
    });
    await handleSuccessfulChargeWithPayment(secondCharge, secondPaymentIntent);

    const configsForUser = await db
      .select({ count: count() })
      .from(auto_top_up_configs)
      .where(eq(auto_top_up_configs.owned_by_user_id, user.id));
    expect(configsForUser[0]?.count).toBe(1);

    const configAfterSecond = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_user_id, user.id),
    });
    expect(configAfterSecond?.stripe_payment_method_id).toBe(secondPaymentIntent.payment_method);
    expect(configAfterSecond?.amount_cents).toBe(5000);
    expect(configAfterSecond?.disabled_reason).toBeNull();
  });

  test('auto-topup-setup: invalidates cached payment method info', async () => {
    await cleanupDbForTest();

    const user = await insertTestUser();
    const paymentMethodId = `pm_auto_topup_cache_${Math.random()}`;
    const retrieveSpy = jest.spyOn(client.paymentMethods, 'retrieve').mockResolvedValue({
      id: paymentMethodId,
      type: 'card',
      card: { last4: '4242', brand: 'visa' },
      link: null,
    } as unknown as Stripe.Response<Stripe.PaymentMethod>);

    const charge = makeCharge({
      id: `ch_auto_topup_cache_${Math.random()}`,
      amount: 1500,
      customer: user.stripe_customer_id,
    });
    const paymentIntent: Stripe.PaymentIntent = {
      id: `pi_auto_topup_cache_${Math.random()}`,
      object: 'payment_intent',
      status: 'succeeded',
      payment_method: paymentMethodId,
      metadata: {
        type: 'auto-topup-setup',
        kiloUserId: user.id,
        amountCents: '2000',
        serviceFeePrincipalMinor: '2000',
      },
    } as unknown as Stripe.PaymentIntent;

    try {
      await retrievePaymentMethodInfo(paymentMethodId);
      retrieveSpy.mockClear();

      await handleSuccessfulChargeWithPayment(charge, paymentIntent);

      await retrievePaymentMethodInfo(paymentMethodId);
      expect(retrieveSpy).toHaveBeenCalledTimes(1);
      expect(retrieveSpy).toHaveBeenCalledWith(paymentMethodId);
    } finally {
      retrieveSpy.mockRestore();
      invalidatePaymentMethodInfoCache(paymentMethodId);
    }
  });

  test('org-auto-topup-setup: persists auto_top_up_configs via partial-unique-index upsert (requires targetWhere)', async () => {
    await cleanupDbForTest();

    const user = await insertTestUser();
    const org = await createOrganization('Org Auto Topup Setup', user.id);

    // This flow stores an org payment method by fetching it from Stripe.
    // Mock it to keep the test hermetic.
    const stripePaymentMethod = sampleStripePaymentMethod();

    const stripePaymentMethodResponse = {
      ...stripePaymentMethod,
      lastResponse: {
        headers: {},
        requestId: 'req_test_stripe_payment_method',
        statusCode: 200,
      },
    } satisfies Stripe.Response<Stripe.PaymentMethod>;

    const retrieveSpy = jest
      .spyOn(client.paymentMethods, 'retrieve')
      .mockResolvedValue(stripePaymentMethodResponse);

    const charge = makeCharge({
      id: `ch_org_auto_topup_setup_${Math.random()}`,
      amount: 1500,
      customer: user.stripe_customer_id,
    });

    const firstPaymentIntent: Stripe.PaymentIntent = {
      id: `pi_org_auto_topup_setup_${Math.random()}`,
      object: 'payment_intent',
      status: 'succeeded',
      payment_method: `pm_org_first_${Math.random()}`,
      metadata: {
        type: 'org-auto-topup-setup',
        kiloUserId: user.id,
        organizationId: org.id,
        amountCents: '2000',
        thresholdCents: '10000',
        serviceFeePrincipalMinor: '2000',
      },
    } as unknown as Stripe.PaymentIntent;

    try {
      await handleSuccessfulChargeWithPayment(charge, firstPaymentIntent);

      const configAfterFirst = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, org.id),
      });

      expect(configAfterFirst).toBeTruthy();
      expect(configAfterFirst?.owned_by_organization_id).toBe(org.id);
      expect(configAfterFirst?.stripe_payment_method_id).toBe(firstPaymentIntent.payment_method);
      expect(configAfterFirst?.amount_cents).toBe(2000);
      expect(configAfterFirst?.threshold_cents).toBe(10000);
      expect(configAfterFirst?.disabled_reason).toBeNull();

      const orgAfterFirst = await db.query.organizations.findFirst({
        where: eq(organizations.id, org.id),
      });
      expect(orgAfterFirst?.auto_top_up_enabled).toBe(true);

      const secondPaymentIntent: Stripe.PaymentIntent = {
        id: `pi_org_auto_topup_setup_${Math.random()}`,
        object: 'payment_intent',
        status: 'succeeded',
        payment_method: `pm_org_second_${Math.random()}`,
        metadata: {
          type: 'org-auto-topup-setup',
          kiloUserId: user.id,
          organizationId: org.id,
          amountCents: '5000',
          serviceFeePrincipalMinor: '5000',
        },
      } as unknown as Stripe.PaymentIntent;

      await handleSuccessfulChargeWithPayment(charge, secondPaymentIntent);

      const configsForOrg = await db
        .select({ count: count() })
        .from(auto_top_up_configs)
        .where(eq(auto_top_up_configs.owned_by_organization_id, org.id));
      expect(configsForOrg[0]?.count).toBe(1);

      const configAfterSecond = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, org.id),
      });
      expect(configAfterSecond?.stripe_payment_method_id).toBe(secondPaymentIntent.payment_method);
      expect(configAfterSecond?.amount_cents).toBe(5000);
      expect(configAfterSecond?.threshold_cents).toBe(5000);
      expect(configAfterSecond?.disabled_reason).toBeNull();
    } finally {
      retrieveSpy.mockRestore();
    }
  });

  test('org-auto-topup-setup: invalidates cached payment method info', async () => {
    await cleanupDbForTest();

    const user = await insertTestUser();
    const org = await createOrganization('Org Auto Topup Cache Invalidation', user.id);
    const paymentMethodId = `pm_org_auto_topup_cache_${Math.random()}`;
    const retrieveSpy = jest.spyOn(client.paymentMethods, 'retrieve').mockResolvedValue({
      id: paymentMethodId,
      type: 'card',
      card: { last4: '4242', brand: 'visa' },
      link: null,
    } as unknown as Stripe.Response<Stripe.PaymentMethod>);

    const charge = makeCharge({
      id: `ch_org_auto_topup_cache_${Math.random()}`,
      amount: 1500,
      customer: user.stripe_customer_id,
    });
    const paymentIntent: Stripe.PaymentIntent = {
      id: `pi_org_auto_topup_cache_${Math.random()}`,
      object: 'payment_intent',
      status: 'succeeded',
      payment_method: paymentMethodId,
      metadata: {
        type: 'org-auto-topup-setup',
        kiloUserId: user.id,
        organizationId: org.id,
        amountCents: '2000',
        thresholdCents: '10000',
        serviceFeePrincipalMinor: '2000',
      },
    } as unknown as Stripe.PaymentIntent;

    try {
      await retrievePaymentMethodInfo(paymentMethodId);
      retrieveSpy.mockClear();

      await handleSuccessfulChargeWithPayment(charge, paymentIntent);
      // The org setup flow also retrieves the payment method directly to store it; that direct
      // call must not satisfy the cache read after the setup invalidation.
      const directRetrieveCalls = retrieveSpy.mock.calls.length;
      await retrievePaymentMethodInfo(paymentMethodId);

      expect(retrieveSpy).toHaveBeenCalledTimes(directRetrieveCalls + 1);
      expect(retrieveSpy).toHaveBeenLastCalledWith(paymentMethodId);
    } finally {
      retrieveSpy.mockRestore();
      invalidatePaymentMethodInfoCache(paymentMethodId);
    }
  });

  test.each([
    { disabledReason: 'user_disabled' },
    { disabledReason: 'stripe_dispute_accepted:dp_setup_replay_fixture' },
  ])(
    'auto-topup-setup replay preserves disabled auto-top-up and newer config ($disabledReason)',
    async ({ disabledReason }) => {
      const user = await insertTestUser();
      const chargeId = `ch_setup_replay_${crypto.randomUUID()}`;
      const paymentIntentId = `pi_setup_replay_${crypto.randomUUID()}`;
      const initialPaymentMethodId = `pm_setup_replay_initial_${crypto.randomUUID()}`;
      const newerPaymentMethodId = `pm_setup_replay_newer_${crypto.randomUUID()}`;
      const charge = makeCharge({
        id: chargeId,
        amount: 2000,
        customer: user.stripe_customer_id,
      });
      const paymentIntent = {
        ...makePaymentIntent({
          id: paymentIntentId,
          metadata: withTopUpPrincipalMetadata(
            { type: 'auto-topup-setup', kiloUserId: user.id },
            2000
          ),
        }),
        payment_method: initialPaymentMethodId,
      } as unknown as Stripe.PaymentIntent;

      await handleSuccessfulChargeWithPayment(charge, paymentIntent);

      await db
        .update(kilocode_users)
        .set({ auto_top_up_enabled: false })
        .where(eq(kilocode_users.id, user.id));
      await db
        .update(auto_top_up_configs)
        .set({
          stripe_payment_method_id: newerPaymentMethodId,
          amount_cents: 5000,
          disabled_reason: disabledReason,
        })
        .where(eq(auto_top_up_configs.owned_by_user_id, user.id));

      const balanceBeforeReplay = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
      });
      await handleSuccessfulChargeWithPayment(charge, paymentIntent);

      const userAfterReplay = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
      });
      expect(userAfterReplay?.auto_top_up_enabled).toBe(false);
      expect(userAfterReplay?.total_microdollars_acquired).toBe(
        balanceBeforeReplay?.total_microdollars_acquired
      );

      const configAfterReplay = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_user_id, user.id),
      });
      expect(configAfterReplay?.stripe_payment_method_id).toBe(newerPaymentMethodId);
      expect(configAfterReplay?.amount_cents).toBe(5000);
      expect(configAfterReplay?.disabled_reason).toBe(disabledReason);

      const transactions = await db
        .select({ count: count() })
        .from(credit_transactions)
        .where(eq(credit_transactions.stripe_payment_id, chargeId));
      expect(transactions[0]?.count).toBe(1);
    }
  );

  test('auto-topup-setup waits on the user row without deadlocking account deletion', async () => {
    await cleanupDbForTest();
    const user = await insertTestUser();
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      stripe_payment_method_id: `pm_setup_delete_order_existing_${crypto.randomUUID()}`,
      amount_cents: 2000,
    });
    const charge = makeCharge({
      id: `ch_setup_delete_order_${crypto.randomUUID()}`,
      amount: 2000,
      customer: user.stripe_customer_id,
    });
    const paymentIntent = {
      ...makePaymentIntent({
        id: `pi_setup_delete_order_${crypto.randomUUID()}`,
        metadata: withTopUpPrincipalMetadata(
          { type: 'auto-topup-setup', kiloUserId: user.id },
          2000
        ),
      }),
      payment_method: `pm_setup_delete_order_${crypto.randomUUID()}`,
    } as unknown as Stripe.PaymentIntent;

    // Account deletion (anonymizeCloudUserData) locks the user row first and
    // later deletes auto_top_up_configs. The setup transaction must take the
    // same order; a config-before-user setup deadlocks here.
    const userLocked = Promise.withResolvers<void>();
    const setupStarted = Promise.withResolvers<void>();
    const deletion = db.transaction(async tx => {
      const { rows: pidRows } = await tx.execute<{ pid: number | string }>(
        sql`SELECT pg_backend_pid() AS pid`
      );
      const deletionPid = Number(pidRows[0]?.pid);
      await tx.execute(sql`SET LOCAL lock_timeout = '3s'`);
      await tx
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, user.id))
        .for('update');
      userLocked.resolve();
      await setupStarted.promise;

      // Poll until setup blocks on our user-row lock. Under the old
      // config-before-user order it also holds the config row here.
      const deadline = Date.now() + 5_000;
      let setupBlocked = false;
      while (!setupBlocked && Date.now() < deadline) {
        const waiters = await tx.execute(
          sql`SELECT 1 FROM pg_stat_activity WHERE ${deletionPid} = ANY(pg_blocking_pids(pid))`
        );
        setupBlocked = waiters.rows.length > 0;
        if (!setupBlocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(setupBlocked).toBe(true);

      await tx.delete(auto_top_up_configs).where(eq(auto_top_up_configs.owned_by_user_id, user.id));
    });
    void deletion.catch(() => undefined);

    await userLocked.promise;
    const setup = handleSuccessfulChargeWithPayment(charge, paymentIntent);
    void setup.catch(() => undefined);
    setupStarted.resolve();

    await expect(Promise.all([deletion, setup])).resolves.toHaveLength(2);

    const configAfter = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_user_id, user.id),
    });
    expect(configAfter?.stripe_payment_method_id).toBe(paymentIntent.payment_method);
    expect(configAfter?.amount_cents).toBe(2000);
  });

  test('concurrent auto-topup-setup first deliveries insert one credit row and persist setup once', async () => {
    const user = await insertTestUser();
    const chargeId = `ch_setup_concurrent_first_${crypto.randomUUID()}`;
    const paymentIntentId = `pi_setup_concurrent_first_${crypto.randomUUID()}`;
    const initialPaymentMethodId = `pm_setup_concurrent_first_${crypto.randomUUID()}`;
    const charge = makeCharge({
      id: chargeId,
      amount: 2000,
      customer: user.stripe_customer_id,
    });
    const paymentIntent = {
      ...makePaymentIntent({
        id: paymentIntentId,
        metadata: withTopUpPrincipalMetadata(
          { type: 'auto-topup-setup', kiloUserId: user.id },
          2000
        ),
      }),
      payment_method: initialPaymentMethodId,
    } as unknown as Stripe.PaymentIntent;

    const processTopUpMock = processTopUp as jest.MockedFunction<typeof processTopUp>;
    const originalProcessTopUp = processTopUpMock.getMockImplementation();
    if (!originalProcessTopUp) throw new Error('processTopUp mock implementation missing');
    let setupPersistenceCalls = 0;
    let transactionsStarted = 0;
    let releaseTransactionsStart: (() => void) | undefined;
    const bothTransactionsStarted = new Promise<void>(resolve => {
      releaseTransactionsStart = resolve;
    });
    processTopUpMock.mockImplementation(async (userArg, amountArg, configArg, optionsArg) => {
      const callback = optionsArg?.onCreditTransactionInserted;
      if (!callback) return originalProcessTopUp(userArg, amountArg, configArg, optionsArg);
      const beforeTransaction = optionsArg?.beforeCreditTransaction;
      return originalProcessTopUp(userArg, amountArg, configArg, {
        ...(optionsArg ?? {}),
        beforeCreditTransaction: async tx => {
          transactionsStarted += 1;
          if (transactionsStarted === 2) releaseTransactionsStart?.();
          await bothTransactionsStarted;
          await beforeTransaction?.(tx);
        },
        onCreditTransactionInserted: async tx => {
          setupPersistenceCalls += 1;
          await callback(tx);
        },
      });
    });

    try {
      await Promise.all([
        handleSuccessfulChargeWithPayment(charge, paymentIntent),
        handleSuccessfulChargeWithPayment(charge, paymentIntent),
      ]);
    } finally {
      processTopUpMock.mockImplementation(originalProcessTopUp);
    }

    expect(setupPersistenceCalls).toBe(1);

    const transactions = await db
      .select({ count: count() })
      .from(credit_transactions)
      .where(eq(credit_transactions.stripe_payment_id, chargeId));
    expect(transactions[0]?.count).toBe(1);

    const configs = await db
      .select({ count: count() })
      .from(auto_top_up_configs)
      .where(eq(auto_top_up_configs.owned_by_user_id, user.id));
    expect(configs[0]?.count).toBe(1);

    const configAfter = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_user_id, user.id),
    });
    expect(configAfter?.stripe_payment_method_id).toBe(initialPaymentMethodId);
    expect(configAfter?.amount_cents).toBe(2000);
    expect(configAfter?.disabled_reason).toBeNull();

    const userAfter = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userAfter?.auto_top_up_enabled).toBe(true);
    expect(userAfter?.total_microdollars_acquired).toBe(2000 * 10_000);
  });

  test('auto-topup-setup rolls back credit when setup persistence fails', async () => {
    const user = await insertTestUser();
    const chargeId = `ch_setup_rollback_${crypto.randomUUID()}`;
    const charge = makeCharge({
      id: chargeId,
      amount: 2000,
      customer: user.stripe_customer_id,
    });
    const paymentIntent = {
      ...makePaymentIntent({
        id: `pi_setup_rollback_${crypto.randomUUID()}`,
        metadata: {
          type: 'auto-topup-setup',
          kiloUserId: user.id,
          amountCents: '99999999999999999999',
          serviceFeePrincipalMinor: '2000',
        },
      }),
      payment_method: `pm_setup_rollback_${crypto.randomUUID()}`,
    } as unknown as Stripe.PaymentIntent;

    await expect(handleSuccessfulChargeWithPayment(charge, paymentIntent)).rejects.toThrow();

    const userAfterFailure = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userAfterFailure?.auto_top_up_enabled).toBe(user.auto_top_up_enabled);
    expect(userAfterFailure?.total_microdollars_acquired).toBe(user.total_microdollars_acquired);
    const creditTransaction = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, chargeId),
    });
    expect(creditTransaction).toBeUndefined();
    const config = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_user_id, user.id),
    });
    expect(config).toBeUndefined();
  });

  test('org-auto-topup-setup replay preserves disabled auto-top-up, newer config, and deleted payment method', async () => {
    const user = await insertTestUser();
    const org = await createOrganization('Org Auto Topup Replay', user.id);
    const chargeId = `ch_org_setup_replay_${crypto.randomUUID()}`;
    const paymentIntentId = `pi_org_setup_replay_${crypto.randomUUID()}`;
    const paymentMethodId = `pm_org_setup_replay_${crypto.randomUUID()}`;
    const newerPaymentMethodId = `pm_org_setup_replay_newer_${crypto.randomUUID()}`;
    const retrieveSpy = jest.spyOn(client.paymentMethods, 'retrieve').mockResolvedValue({
      ...sampleStripePaymentMethod(),
      id: paymentMethodId,
      customer: user.stripe_customer_id,
    } as unknown as Stripe.Response<Stripe.PaymentMethod>);
    const charge = makeCharge({
      id: chargeId,
      amount: 2000,
      customer: user.stripe_customer_id,
    });
    const paymentIntent = {
      ...makePaymentIntent({
        id: paymentIntentId,
        metadata: withTopUpPrincipalMetadata(
          {
            type: 'org-auto-topup-setup',
            kiloUserId: user.id,
            organizationId: org.id,
            thresholdCents: '1000',
          } as StripeTopupMetadata,
          2000
        ),
      }),
      payment_method: paymentMethodId,
    } as unknown as Stripe.PaymentIntent;

    try {
      await handleSuccessfulChargeWithPayment(charge, paymentIntent);

      const storedPaymentMethod = await db.query.payment_methods.findFirst({
        where: and(
          eq(payment_methods.stripe_id, paymentMethodId),
          eq(payment_methods.organization_id, org.id)
        ),
      });
      expect(storedPaymentMethod).toBeTruthy();
      await db
        .update(payment_methods)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(payment_methods.id, storedPaymentMethod!.id));
      await db
        .update(organizations)
        .set({ auto_top_up_enabled: false })
        .where(eq(organizations.id, org.id));
      await db
        .update(auto_top_up_configs)
        .set({
          stripe_payment_method_id: newerPaymentMethodId,
          amount_cents: 8000,
          threshold_cents: 4000,
          disabled_reason: 'stripe_dispute_accepted:dp_org_setup_replay',
        })
        .where(eq(auto_top_up_configs.owned_by_organization_id, org.id));

      const orgBeforeReplay = await db.query.organizations.findFirst({
        where: eq(organizations.id, org.id),
      });
      retrieveSpy.mockClear();
      await handleSuccessfulChargeWithPayment(charge, paymentIntent);

      expect(retrieveSpy).toHaveBeenCalledTimes(1);
      const orgAfterReplay = await db.query.organizations.findFirst({
        where: eq(organizations.id, org.id),
      });
      expect(orgAfterReplay?.auto_top_up_enabled).toBe(false);
      expect(orgAfterReplay?.total_microdollars_acquired).toBe(
        orgBeforeReplay?.total_microdollars_acquired
      );
      const configAfterReplay = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, org.id),
      });
      expect(configAfterReplay?.stripe_payment_method_id).toBe(newerPaymentMethodId);
      expect(configAfterReplay?.amount_cents).toBe(8000);
      expect(configAfterReplay?.threshold_cents).toBe(4000);
      expect(configAfterReplay?.disabled_reason).toBe(
        'stripe_dispute_accepted:dp_org_setup_replay'
      );
      const paymentMethodAfterReplay = await db.query.payment_methods.findFirst({
        where: eq(payment_methods.id, storedPaymentMethod!.id),
      });
      expect(paymentMethodAfterReplay?.deleted_at).not.toBeNull();
      const transactions = await db
        .select({ count: count() })
        .from(credit_transactions)
        .where(eq(credit_transactions.stripe_payment_id, paymentIntentId));
      expect(transactions[0]?.count).toBe(1);
    } finally {
      retrieveSpy.mockRestore();
    }
  });

  test('org-auto-topup-setup replay recovers missing payment method storage without touching setup state', async () => {
    const user = await insertTestUser();
    const org = await createOrganization('Org Auto Topup Recover', user.id);
    const chargeId = `ch_org_setup_recover_${crypto.randomUUID()}`;
    const paymentIntentId = `pi_org_setup_recover_${crypto.randomUUID()}`;
    const paymentMethodId = `pm_org_setup_recover_${crypto.randomUUID()}`;
    const retrieveSpy = jest.spyOn(client.paymentMethods, 'retrieve').mockResolvedValue({
      ...sampleStripePaymentMethod(),
      id: paymentMethodId,
      customer: user.stripe_customer_id,
    } as unknown as Stripe.Response<Stripe.PaymentMethod>);
    const charge = makeCharge({
      id: chargeId,
      amount: 2000,
      customer: user.stripe_customer_id,
    });
    const paymentIntent = {
      ...makePaymentIntent({
        id: paymentIntentId,
        metadata: withTopUpPrincipalMetadata(
          {
            type: 'org-auto-topup-setup',
            kiloUserId: user.id,
            organizationId: org.id,
          } as StripeTopupMetadata,
          2000
        ),
      }),
      payment_method: paymentMethodId,
    } as unknown as Stripe.PaymentIntent;

    try {
      await handleSuccessfulChargeWithPayment(charge, paymentIntent);

      await db
        .delete(payment_methods)
        .where(
          and(
            eq(payment_methods.stripe_id, paymentMethodId),
            eq(payment_methods.organization_id, org.id)
          )
        );
      const configBeforeReplay = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, org.id),
      });
      retrieveSpy.mockClear();
      await handleSuccessfulChargeWithPayment(charge, paymentIntent);

      expect(retrieveSpy).toHaveBeenCalledTimes(1);
      const recoveredPaymentMethod = await db.query.payment_methods.findFirst({
        where: and(
          eq(payment_methods.stripe_id, paymentMethodId),
          eq(payment_methods.organization_id, org.id)
        ),
      });
      expect(recoveredPaymentMethod).toBeTruthy();
      expect(recoveredPaymentMethod?.deleted_at).toBeNull();
      const configAfterReplay = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, org.id),
      });
      expect(configAfterReplay?.id).toBe(configBeforeReplay?.id);
      const transactions = await db
        .select({ count: count() })
        .from(credit_transactions)
        .where(eq(credit_transactions.stripe_payment_id, paymentIntentId));
      expect(transactions[0]?.count).toBe(1);
    } finally {
      retrieveSpy.mockRestore();
    }
  });

  test('org-auto-topup-setup preserves an accepted-dispute lock and keeps auto-top-up disabled', async () => {
    await cleanupDbForTest();
    const user = await insertTestUser();
    const org = await createOrganization('Org Auto Topup Dispute Lock', user.id);
    const paymentMethodId = `pm_org_dispute_preserve_${crypto.randomUUID()}`;
    const retrieveSpy = jest.spyOn(client.paymentMethods, 'retrieve').mockResolvedValue({
      ...sampleStripePaymentMethod(),
      id: paymentMethodId,
      customer: user.stripe_customer_id,
    } as unknown as Stripe.Response<Stripe.PaymentMethod>);
    await db.insert(auto_top_up_configs).values({
      owned_by_organization_id: org.id,
      created_by_user_id: user.id,
      stripe_payment_method_id: 'pm_org_dispute_old',
      amount_cents: 2000,
      disabled_reason: 'stripe_dispute_accepted:dp_org_setup_lock',
    });
    await db
      .update(organizations)
      .set({ auto_top_up_enabled: false })
      .where(eq(organizations.id, org.id));

    const charge = makeCharge({
      id: `ch_org_dispute_lock_${crypto.randomUUID()}`,
      amount: 2000,
      customer: user.stripe_customer_id,
    });
    const paymentIntent = {
      ...makePaymentIntent({
        id: `pi_org_dispute_lock_${crypto.randomUUID()}`,
        metadata: withTopUpPrincipalMetadata(
          {
            type: 'org-auto-topup-setup',
            kiloUserId: user.id,
            organizationId: org.id,
          } as StripeTopupMetadata,
          2000
        ),
      }),
      payment_method: paymentMethodId,
    } as unknown as Stripe.PaymentIntent;

    try {
      await handleSuccessfulChargeWithPayment(charge, paymentIntent);

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, org.id),
      });
      expect(config?.stripe_payment_method_id).toBe(paymentMethodId);
      expect(config?.disabled_reason).toBe('stripe_dispute_accepted:dp_org_setup_lock');
      const orgAfter = await db.query.organizations.findFirst({
        where: eq(organizations.id, org.id),
      });
      expect(orgAfter?.auto_top_up_enabled).toBe(false);
    } finally {
      retrieveSpy.mockRestore();
    }
  });

  test('org-auto-topup-setup keeps auto-top-up disabled when an accepted dispute case has no config row', async () => {
    await cleanupDbForTest();
    const user = await insertTestUser();
    const org = await createOrganization('Org Auto Topup Dispute Case Lock', user.id);
    const paymentMethodId = `pm_org_dispute_case_${crypto.randomUUID()}`;
    const retrieveSpy = jest.spyOn(client.paymentMethods, 'retrieve').mockResolvedValue({
      ...sampleStripePaymentMethod(),
      id: paymentMethodId,
      customer: user.stripe_customer_id,
    } as unknown as Stripe.Response<Stripe.PaymentMethod>);
    await db.insert(stripe_dispute_cases).values({
      stripe_dispute_id: 'dp_org_setup_case_lock',
      stripe_event_id: `evt_org_setup_case_lock_${crypto.randomUUID()}`,
      owner_classification: StripeDisputeOwnerClassification.Organization,
      organization_id: org.id,
      status: StripeDisputeCaseStatus.Accepted,
    });

    const charge = makeCharge({
      id: `ch_org_dispute_case_${crypto.randomUUID()}`,
      amount: 2000,
      customer: user.stripe_customer_id,
    });
    const paymentIntent = {
      ...makePaymentIntent({
        id: `pi_org_dispute_case_${crypto.randomUUID()}`,
        metadata: withTopUpPrincipalMetadata(
          {
            type: 'org-auto-topup-setup',
            kiloUserId: user.id,
            organizationId: org.id,
          } as StripeTopupMetadata,
          2000
        ),
      }),
      payment_method: paymentMethodId,
    } as unknown as Stripe.PaymentIntent;

    try {
      await handleSuccessfulChargeWithPayment(charge, paymentIntent);

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, org.id),
      });
      expect(config?.disabled_reason).toBe('stripe_dispute_accepted:dp_org_setup_case_lock');
      const orgAfter = await db.query.organizations.findFirst({
        where: eq(organizations.id, org.id),
      });
      expect(orgAfter?.auto_top_up_enabled).toBe(false);
    } finally {
      retrieveSpy.mockRestore();
    }
  });

  test('org-auto-topup-setup rolls back credit and balance when setup persistence fails', async () => {
    const user = await insertTestUser();
    const org = await createOrganization('Org Auto Topup Rollback', user.id);
    const paymentIntentId = `pi_org_setup_rollback_${crypto.randomUUID()}`;
    const charge = makeCharge({
      id: `ch_org_setup_rollback_${crypto.randomUUID()}`,
      amount: 2000,
      customer: user.stripe_customer_id,
    });
    const paymentIntent = {
      ...makePaymentIntent({
        id: paymentIntentId,
        metadata: {
          type: 'org-auto-topup-setup',
          kiloUserId: user.id,
          organizationId: org.id,
          amountCents: '99999999999999999999',
          serviceFeePrincipalMinor: '2000',
        },
      }),
      payment_method: `pm_org_setup_rollback_${crypto.randomUUID()}`,
    } as unknown as Stripe.PaymentIntent;

    await expect(handleSuccessfulChargeWithPayment(charge, paymentIntent)).rejects.toThrow();

    const orgAfterFailure = await db.query.organizations.findFirst({
      where: eq(organizations.id, org.id),
    });
    expect(orgAfterFailure?.auto_top_up_enabled).toBe(org.auto_top_up_enabled);
    expect(orgAfterFailure?.total_microdollars_acquired).toBe(org.total_microdollars_acquired);
    expect(orgAfterFailure?.microdollars_balance).toBe(org.microdollars_balance);
    const creditTransaction = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, paymentIntentId),
    });
    expect(creditTransaction).toBeUndefined();
    const config = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_organization_id, org.id),
    });
    expect(config).toBeUndefined();
  });

  test('org-auto-topup-setup: created_by_user_id is persisted', async () => {
    await cleanupDbForTest();

    const user = await insertTestUser();
    const org = await createOrganization('Org CreatedBy Test', user.id);

    const stripePaymentMethod = sampleStripePaymentMethod();

    const stripePaymentMethodResponse = {
      ...stripePaymentMethod,
      lastResponse: {
        headers: {},
        requestId: 'req_test_created_by',
        statusCode: 200,
      },
    } satisfies Stripe.Response<Stripe.PaymentMethod>;

    const retrieveSpy = jest
      .spyOn(client.paymentMethods, 'retrieve')
      .mockResolvedValue(stripePaymentMethodResponse);

    const charge = makeCharge({
      id: `ch_org_created_by_${Math.random()}`,
      amount: 1500,
      customer: user.stripe_customer_id,
    });

    const paymentIntent: Stripe.PaymentIntent = {
      id: `pi_org_created_by_${Math.random()}`,
      object: 'payment_intent',
      status: 'succeeded',
      payment_method: `pm_org_created_by_${Math.random()}`,
      metadata: {
        type: 'org-auto-topup-setup',
        kiloUserId: user.id,
        organizationId: org.id,
        amountCents: '3000',
        serviceFeePrincipalMinor: '3000',
      },
    } as unknown as Stripe.PaymentIntent;

    try {
      await handleSuccessfulChargeWithPayment(charge, paymentIntent);

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, org.id),
      });

      expect(config).toBeTruthy();
      expect(config?.created_by_user_id).toBe(user.id);
    } finally {
      retrieveSpy.mockRestore();
    }
  });

  test('invoice.paid falls back to invoicePayments.list when embedded payments are empty', async () => {
    await cleanupDbForTest();

    const user = await insertTestUser();
    const chargeId = `ch_embedded_empty_fallback_${crypto.randomUUID()}`;
    const invoiceId = `in_embedded_empty_fallback_${crypto.randomUUID()}`;
    const startedAt = new Date().toISOString();
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      stripe_payment_method_id: `pm_${chargeId}`,
      amount_cents: 2000,
      attempt_started_at: startedAt,
    });
    const invoicePayments = jest.spyOn(client.invoicePayments, 'list').mockResolvedValue({
      ...sampleInvoicePayments(chargeId),
      lastResponse: { headers: {}, requestId: 'req_embedded_empty_fallback', statusCode: 200 },
    } as unknown as Stripe.Response<Stripe.ApiList<Stripe.InvoicePayment>>);
    const charge = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: chargeId,
          customer: user.stripe_customer_id,
          payment_intent: `pi_${chargeId}`,
        })
      )
    );
    const processTopUpMock = processTopUp as jest.MockedFunction<typeof processTopUp>;
    processTopUpMock.mockClear();

    try {
      await processStripePaymentEventHook({
        ...baseStripeEvent(),
        type: 'invoice.paid',
        data: {
          object: {
            id: invoiceId,
            object: 'invoice',
            customer: user.stripe_customer_id,
            amount_paid: 2100,
            created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
            payments: { object: 'list', data: [], has_more: false, url: '/v1/invoice_payments' },
            metadata: {
              type: 'auto-topup',
              kiloUserId: user.id,
              amountCents: '2000',
              serviceFeePrincipalMinor: '2000',
            },
          } as unknown as Stripe.Invoice,
          previous_attributes: {},
        },
      });

      expect(invoicePayments).toHaveBeenCalledTimes(1);
      expect(processTopUpMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: user.id }),
        2000,
        { type: 'stripe', stripe_payment_id: chargeId },
        expect.objectContaining({ isAutoTopUp: true })
      );
      const transactions = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.stripe_payment_id, chargeId));
      expect(transactions).toHaveLength(1);
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_user_id, user.id),
      });
      expect(config?.attempt_started_at).toBeNull();
      expect(config?.last_auto_top_up_at).not.toBeNull();
    } finally {
      invoicePayments.mockRestore();
      charge.mockRestore();
      processTopUpMock.mockClear();
    }
  });

  test.each([false, true])(
    'invoice.paid releases the auto top-up lock without crediting when no settled charge exists (organization=$organization)',
    async organization => {
      await cleanupDbForTest();

      const user = await insertTestUser();
      const org = organization ? await createOrganization('No settled charge org', user.id) : null;
      const invoiceId = `in_no_settled_${crypto.randomUUID()}`;
      await db.insert(auto_top_up_configs).values({
        ...(org
          ? { owned_by_organization_id: org.id, created_by_user_id: user.id }
          : { owned_by_user_id: user.id }),
        stripe_payment_method_id: `pm_no_settled_${crypto.randomUUID()}`,
        amount_cents: 2000,
        attempt_started_at: new Date().toISOString(),
      });
      const invoicePayments = jest.spyOn(client.invoicePayments, 'list').mockResolvedValue({
        object: 'list',
        data: [],
        has_more: false,
        url: '/v1/invoice_payments',
        lastResponse: { headers: {}, requestId: 'req_no_settled', statusCode: 200 },
      } as unknown as Stripe.Response<Stripe.ApiList<Stripe.InvoicePayment>>);
      const processTopUpMock = processTopUp as jest.MockedFunction<typeof processTopUp>;
      const processOrgTopUpMock = processTopupForOrganization as jest.MockedFunction<
        typeof processTopupForOrganization
      >;
      processTopUpMock.mockClear();
      processOrgTopUpMock.mockClear();

      try {
        await expect(
          processStripePaymentEventHook({
            ...baseStripeEvent(),
            type: 'invoice.paid',
            data: {
              object: {
                id: invoiceId,
                object: 'invoice',
                customer: user.stripe_customer_id,
                amount_paid: 2000,
                created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
                payments: {
                  object: 'list',
                  data: [],
                  has_more: false,
                  url: '/v1/invoice_payments',
                },
                metadata: {
                  type: organization ? 'org-auto-topup' : 'auto-topup',
                  kiloUserId: user.id,
                  ...(org ? { organizationId: org.id } : {}),
                  amountCents: '2000',
                  serviceFeePrincipalMinor: '2000',
                },
              } as unknown as Stripe.Invoice,
              previous_attributes: {},
            },
          })
        ).rejects.toThrow(`Paid auto-top-up invoice ${invoiceId} has no settled charge`);

        expect(invoicePayments).toHaveBeenCalledTimes(1);
        expect(processTopUpMock).not.toHaveBeenCalled();
        expect(processOrgTopUpMock).not.toHaveBeenCalled();
        const config = await db.query.auto_top_up_configs.findFirst({
          where: org
            ? eq(auto_top_up_configs.owned_by_organization_id, org.id)
            : eq(auto_top_up_configs.owned_by_user_id, user.id),
        });
        expect(config?.attempt_started_at).toBeNull();
        expect(config?.last_auto_top_up_at).toBeNull();
      } finally {
        invoicePayments.mockRestore();
        processTopUpMock.mockClear();
        processOrgTopUpMock.mockClear();
      }
    }
  );

  test('invoice.paid releases attempt_started_at lock when processTopUp throws', async () => {
    await cleanupDbForTest();

    const user = await insertTestUser();
    const userChargeId = `ch_user_lock_release_${Math.random()}`;

    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      stripe_payment_method_id: `pm_lock_user_${Math.random()}`,
      amount_cents: 2000,
      attempt_started_at: new Date().toISOString(),
    });

    const processTopUpMock = processTopUp as jest.MockedFunction<typeof processTopUp>;
    processTopUpMock.mockRejectedValue(new Error('processTopUp test error'));

    const userInvoiceEvent: Stripe.Event = {
      ...baseStripeEvent(),
      type: 'invoice.paid',
      data: {
        object: {
          id: `in_user_lock_${Math.random()}`,
          object: 'invoice',
          payments: sampleInvoicePayments(userChargeId),
          amount_paid: 5000,
          created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS - 1,
          metadata: {
            type: 'auto-topup',
            kiloUserId: user.id,
            amountCents: '5000',
            serviceFeePrincipalMinor: '5000',
          },
        } as unknown as Stripe.Invoice,
        previous_attributes: {},
      },
    };

    try {
      await expect(processStripePaymentEventHook(userInvoiceEvent)).rejects.toThrow(
        'processTopUp test error'
      );

      const userConfig = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_user_id, user.id),
      });
      expect(userConfig?.attempt_started_at).toBeNull();
    } finally {
      processTopUpMock.mockRestore();
    }
  });

  test('invoice.paid releases attempt_started_at lock when processTopupForOrganization throws', async () => {
    await cleanupDbForTest();

    const orgUser = await insertTestUser();
    const org = await createOrganization('Org Lock Release Test', orgUser.id);
    const orgChargeId = `ch_org_lock_release_${Math.random()}`;

    await db.insert(auto_top_up_configs).values({
      owned_by_organization_id: org.id,
      stripe_payment_method_id: `pm_lock_org_${Math.random()}`,
      amount_cents: 2000,
      attempt_started_at: new Date().toISOString(),
      created_by_user_id: orgUser.id,
    });

    const processOrgTopUpMock = processTopupForOrganization as jest.MockedFunction<
      typeof processTopupForOrganization
    >;
    processOrgTopUpMock.mockRejectedValue(new Error('processTopupForOrganization test error'));

    const orgInvoiceEvent: Stripe.Event = {
      ...baseStripeEvent(),
      type: 'invoice.paid',
      data: {
        object: {
          id: `in_org_lock_${Math.random()}`,
          object: 'invoice',
          payments: sampleInvoicePayments(orgChargeId),
          amount_paid: 5000,
          created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS - 1,
          metadata: {
            type: 'org-auto-topup',
            organizationId: org.id,
            amountCents: '5000',
            serviceFeePrincipalMinor: '5000',
          },
        } as unknown as Stripe.Invoice,
        previous_attributes: {},
      },
    };

    try {
      await expect(processStripePaymentEventHook(orgInvoiceEvent)).rejects.toThrow(
        'processTopupForOrganization test error'
      );

      const orgConfig = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, org.id),
      });
      expect(orgConfig?.attempt_started_at).toBeNull();
    } finally {
      processOrgTopUpMock.mockRestore();
    }
  });

  test('invoice.paid passes auto top-up option for organization auto top-ups', async () => {
    await cleanupDbForTest();

    const orgUser = await insertTestUser();
    const org = await createOrganization('Org Auto Email Variant Test', orgUser.id);
    const orgChargeId = `ch_org_auto_variant_${Math.random()}`;

    await db.insert(auto_top_up_configs).values({
      owned_by_organization_id: org.id,
      stripe_payment_method_id: `pm_auto_variant_${Math.random()}`,
      amount_cents: 2000,
      attempt_started_at: new Date().toISOString(),
      created_by_user_id: orgUser.id,
    });

    const processOrgTopUpMock = processTopupForOrganization as jest.MockedFunction<
      typeof processTopupForOrganization
    >;
    processOrgTopUpMock.mockResolvedValueOnce(true);

    const orgInvoiceEvent: Stripe.Event = {
      ...baseStripeEvent(),
      type: 'invoice.paid',
      data: {
        object: {
          id: `in_org_auto_variant_${Math.random()}`,
          object: 'invoice',
          payments: sampleInvoicePayments(orgChargeId),
          amount_paid: 5000,
          created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS - 1,
          metadata: {
            type: 'org-auto-topup',
            organizationId: org.id,
            amountCents: '5000',
            serviceFeePrincipalMinor: '5000',
          },
        } as unknown as Stripe.Invoice,
        previous_attributes: {},
      },
    };

    try {
      await processStripePaymentEventHook(orgInvoiceEvent);

      expect(processOrgTopUpMock).toHaveBeenCalledWith(
        orgUser.id,
        org.id,
        5000,
        { type: 'stripe', stripe_payment_id: orgChargeId },
        {
          isAutoTopUp: true,
          serviceFeeCents: 0,
          grossPaidCents: 5000,
          paidCredit: {
            source: 'stripe',
            terms: 'legacy',
            purchasedAt: new Date((SERVICE_FEE_ACTIVATION_UNIX_SECONDS - 1) * 1000),
          },
        }
      );
    } finally {
      processOrgTopUpMock.mockRestore();
    }
  });

  test('invoice.paid resolves the settled invoice charge once across bouncer and auto top-up', async () => {
    await cleanupDbForTest();

    const user = await insertTestUser();
    const chargeId = `ch_invoice_charge_once_${Math.random()}`;
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      stripe_payment_method_id: `pm_invoice_charge_once_${Math.random()}`,
      amount_cents: 5000,
      attempt_started_at: new Date().toISOString(),
    });

    const invoicePayments = jest.spyOn(client.invoicePayments, 'list').mockResolvedValue({
      ...sampleInvoicePayments(chargeId),
      lastResponse: { headers: {}, requestId: 'req_invoice_charge_once', statusCode: 200 },
    } as unknown as Stripe.Response<Stripe.ApiList<Stripe.InvoicePayment>>);
    const retrieveSpy = jest
      .spyOn(client.charges, 'retrieve')
      .mockResolvedValue(sampleStripeChargeResponse(sampleStripeCharge({ id: chargeId })));
    const processTopUpMock = processTopUp as jest.MockedFunction<typeof processTopUp>;
    processTopUpMock.mockResolvedValueOnce(true);

    try {
      await processStripePaymentEventHook({
        ...baseStripeEvent(),
        type: 'invoice.paid',
        data: {
          object: {
            id: `in_invoice_charge_once_${Math.random()}`,
            object: 'invoice',
            amount_paid: 5000,
            created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS - 1,
            customer: user.stripe_customer_id,
            metadata: {
              type: 'auto-topup',
              kiloUserId: user.id,
              amountCents: '5000',
              serviceFeePrincipalMinor: '5000',
            },
          } as unknown as Stripe.Invoice,
          previous_attributes: {},
        },
      });

      expect(invoicePayments).toHaveBeenCalledTimes(1);
      expect(processTopUpMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: user.id }),
        5000,
        { type: 'stripe', stripe_payment_id: chargeId },
        expect.objectContaining({ isAutoTopUp: true })
      );
    } finally {
      processTopUpMock.mockRestore();
      retrieveSpy.mockRestore();
      invoicePayments.mockRestore();
    }
  });

  test('credits trusted principal, not gross charge or invoice amount', async () => {
    await cleanupDbForTest();

    const user = await insertTestUser();
    const org = await createOrganization('Org Principal Vs Gross', user.id);
    const principalMinor = 10_000;
    const grossPaidMinor = 10_500;
    const paymentIntentId = `pi_principal_${Math.random()}`;
    const chargeId = `ch_principal_${Math.random()}`;

    const processOrgTopUpMock = processTopupForOrganization as jest.MockedFunction<
      typeof processTopupForOrganization
    >;
    processOrgTopUpMock.mockResolvedValueOnce(true);

    try {
      await handleSuccessfulChargeWithPayment(
        makeCharge({ id: chargeId, amount: grossPaidMinor, customer: user.stripe_customer_id }),
        makePaymentIntent({
          id: paymentIntentId,
          metadata: withTopUpPrincipalMetadata(
            {
              type: 'stripe-checkout-topup',
              kiloUserId: user.id,
              organizationId: org.id,
            },
            principalMinor
          ),
        })
      );

      expect(processOrgTopUpMock).toHaveBeenCalledWith(
        user.id,
        org.id,
        principalMinor,
        { type: 'stripe', stripe_payment_id: paymentIntentId },
        {
          isAutoTopUp: false,
          serviceFeeCents: 0,
          grossPaidCents: grossPaidMinor,
          paidCredit: {
            source: 'stripe',
            terms: 'legacy',
            purchasedAt: new Date(SERVICE_FEE_ACTIVATION_UNIX_SECONDS * 1000),
          },
        }
      );
    } finally {
      processOrgTopUpMock.mockRestore();
    }

    const processTopUpMock = processTopUp as jest.MockedFunction<typeof processTopUp>;
    processTopUpMock.mockResolvedValueOnce(true);
    const invoiceChargeId = `ch_invoice_principal_${Math.random()}`;
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      stripe_payment_method_id: `pm_principal_${Math.random()}`,
      amount_cents: principalMinor,
      attempt_started_at: new Date().toISOString(),
    });

    try {
      await processStripePaymentEventHook({
        ...baseStripeEvent(),
        type: 'invoice.paid',
        data: {
          object: {
            id: `in_principal_${Math.random()}`,
            object: 'invoice',
            payments: sampleInvoicePayments(invoiceChargeId),
            amount_paid: grossPaidMinor,
            created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
            metadata: {
              type: 'auto-topup',
              kiloUserId: user.id,
              amountCents: String(principalMinor),
              serviceFeePrincipalMinor: String(principalMinor),
            },
          } as unknown as Stripe.Invoice,
          previous_attributes: {},
        },
      });

      expect(processTopUpMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: user.id }),
        principalMinor,
        { type: 'stripe', stripe_payment_id: invoiceChargeId },
        {
          isAutoTopUp: true,
          serviceFeeCents: 0,
          grossPaidCents: grossPaidMinor,
          paidCredit: {
            source: 'stripe',
            terms: 'legacy',
            purchasedAt: new Date(SERVICE_FEE_ACTIVATION_UNIX_SECONDS * 1000),
          },
        }
      );
    } finally {
      processTopUpMock.mockRestore();
    }
  });

  test('invoice.created skips kilo-owned auto-top-up invoices and leaves seats/KiloClaw fee-free', async () => {
    const createInvoiceItem = jest.spyOn(client.invoiceItems, 'create');

    try {
      await processStripePaymentEventHook({
        ...baseStripeEvent(),
        type: 'invoice.created',
        data: {
          object: {
            id: 'in_auto_skip',
            object: 'invoice',
            created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
            metadata: { type: 'auto-topup', kiloUserId: 'user_skip' },
          } as unknown as Stripe.Invoice,
          previous_attributes: {},
        },
      });
      await processStripePaymentEventHook({
        ...baseStripeEvent(),
        type: 'invoice.created',
        data: {
          object: {
            id: 'in_org_auto_skip',
            object: 'invoice',
            created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
            metadata: { type: 'org-auto-topup', organizationId: 'org_skip' },
          } as unknown as Stripe.Invoice,
          previous_attributes: {},
        },
      });
      await processStripePaymentEventHook({
        ...baseStripeEvent(),
        type: 'invoice.created',
        data: {
          object: {
            id: 'in_seat_created',
            object: 'invoice',
            created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
            metadata: { type: 'seats' },
            lines: {
              data: [
                {
                  pricing: { price_details: { price: process.env.STRIPE_TEAMS_MONTHLY_PRICE_ID } },
                },
              ],
            },
          } as unknown as Stripe.Invoice,
          previous_attributes: {},
        },
      });
      await processStripePaymentEventHook({
        ...baseStripeEvent(),
        type: 'invoice.created',
        data: {
          object: {
            id: 'in_kiloclaw_created',
            object: 'invoice',
            created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
            lines: {
              data: [
                {
                  pricing: {
                    price_details: {
                      price: process.env.STRIPE_KILOCLAW_2026_05_10_STANDARD_PRICE_ID,
                    },
                  },
                },
              ],
            },
          } as unknown as Stripe.Invoice,
          previous_attributes: {},
        },
      });

      expect(createInvoiceItem).not.toHaveBeenCalled();
    } finally {
      createInvoiceItem.mockRestore();
    }
  });

  test('invoice.created assesses an eligible personal Kilo Pass draft without attaching a second auto-top-up fee', async () => {
    await cleanupDbForTest();
    const user = await insertTestUser();
    const createInvoiceItem = jest.spyOn(client.invoiceItems, 'create').mockResolvedValue({
      id: 'ii_kilo_pass_fee',
      amount: 245,
    } as unknown as Stripe.Response<Stripe.InvoiceItem>);
    const retrievePrice = jest.spyOn(client.prices, 'retrieve').mockResolvedValue({
      id: CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID,
      tax_behavior: 'exclusive',
    } as unknown as Stripe.Response<Stripe.Price>);
    const invoiceId = `in_kilo_pass_created_${Math.random().toString(36).slice(2)}`;
    const metadata = {
      type: 'kilo-pass',
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    };

    try {
      await processStripePaymentEventHook({
        ...baseStripeEvent(),
        type: 'invoice.created',
        data: {
          object: {
            id: invoiceId,
            object: 'invoice',
            status: 'draft',
            created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
            currency: 'usd',
            customer: user.stripe_customer_id,
            metadata,
            parent: {
              type: 'subscription_details',
              quote_details: null,
              subscription_details: {
                metadata,
                subscription: {
                  id: 'sub_kilo_pass_created',
                  object: 'subscription',
                  metadata,
                  items: {
                    object: 'list',
                    data: [],
                    has_more: false,
                    url: '/v1/subscription_items',
                  },
                },
              },
            },
            lines: {
              object: 'list',
              has_more: false,
              url: `/v1/invoices/${invoiceId}/lines`,
              data: [
                {
                  id: 'il_kilo_pass_created',
                  object: 'line_item',
                  amount: 4_900,
                  currency: 'usd',
                  description: 'Kilo Pass',
                  discountable: true,
                  discount_amounts: null,
                  discounts: [],
                  invoice: invoiceId,
                  livemode: false,
                  metadata,
                  parent: null,
                  period: { start: 1, end: 2 },
                  pretax_credit_amounts: null,
                  pricing: {
                    type: 'price_details',
                    unit_amount_decimal: '4900',
                    price_details: {
                      price: CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID,
                      product: 'prod_kilo_pass',
                    },
                  },
                  quantity: 1,
                  subscription: null,
                  taxes: null,
                },
              ],
            },
          } as unknown as Stripe.Invoice,
          previous_attributes: {},
        },
      });

      const [assessment] = await db
        .select()
        .from(stripe_service_fee_assessments)
        .where(eq(stripe_service_fee_assessments.stripe_invoice_id, invoiceId))
        .limit(1);
      expect(assessment).toMatchObject({
        flow: 'personal_kilo_pass',
        kilo_user_id: user.id,
        eligible_subtotal_minor: 4_900,
        expected_fee_minor: 245,
      });
      expect(assessment?.outcome === 'charged' || assessment?.outcome === 'missed').toBe(true);
      if (assessment?.outcome === 'missed') {
        expect(createInvoiceItem).not.toHaveBeenCalled();
      } else {
        expect(createInvoiceItem).toHaveBeenCalledTimes(1);
      }
    } finally {
      retrievePrice.mockRestore();
      createInvoiceItem.mockRestore();
    }
  });

  test('invoice.created fee attachment failure is acknowledged', async () => {
    const handleKiloPassInvoiceCreated = jest.fn(async (_params: { invoice: Stripe.Invoice }) => {
      throw new Error('fee attachment failed');
    });
    const invoice = {
      id: 'in_kilo_pass_attach_fail',
      object: 'invoice',
      status: 'draft',
      created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      currency: 'usd',
      customer: 'cus_attach_fail',
      metadata: {
        type: 'kilo-pass',
        kiloUserId: 'user_kilo_pass_attach_fail',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      },
      lines: {
        object: 'list',
        has_more: false,
        data: [
          {
            pricing: {
              price_details: { price: CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID },
            },
            amount: 4_900,
          },
        ],
      },
    } as unknown as Stripe.Invoice;

    try {
      jest.resetModules();
      jest.doMock('@/lib/service-fees/invoice-created', () => {
        const actual = jest.requireActual('@/lib/service-fees/invoice-created');
        return {
          __esModule: true,
          ...actual,
          handleKiloPassInvoiceCreated,
        };
      });

      await jest.isolateModulesAsync(async () => {
        const { processStripePaymentEventHook: dispatch } = await import('@/lib/stripe');
        await expect(
          dispatch({
            ...baseStripeEvent(),
            type: 'invoice.created',
            data: { object: invoice, previous_attributes: {} },
          } as Stripe.Event)
        ).resolves.toBeUndefined();
      });

      expect(handleKiloPassInvoiceCreated).toHaveBeenCalledWith(
        expect.objectContaining({ invoice })
      );
    } finally {
      jest.dontMock('@/lib/service-fees/invoice-created');
      jest.resetModules();
    }
  });

  test('invoice.paid delegates auto-top-up invoice detection to the shared checkout predicate', async () => {
    const isKiloOwnedAutoTopUpInvoice = jest.fn<boolean, [Stripe.Invoice]>(() => false);
    const invoice = {
      id: 'in_shared_auto_top_up_predicate',
      object: 'invoice',
      amount_paid: 0,
      created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      currency: 'usd',
      metadata: {},
      lines: { data: [], has_more: false },
    } as unknown as Stripe.Invoice;
    const event: Stripe.Event = {
      ...baseStripeEvent(),
      type: 'invoice.paid',
      data: { object: invoice, previous_attributes: {} },
    };

    try {
      jest.doMock('@kilocode/web-shared/lib/service-fees/checkout', () => {
        const actual = jest.requireActual<typeof serviceFeeCheckoutModule>(
          '@kilocode/web-shared/lib/service-fees/checkout'
        );
        return {
          __esModule: true,
          ...actual,
          isKiloOwnedAutoTopUpInvoice,
        };
      });

      await jest.isolateModulesAsync(async () => {
        const { processStripePaymentEventHook: dispatch } = await import('@/lib/stripe');
        await dispatch(event);
      });

      expect(isKiloOwnedAutoTopUpInvoice).toHaveBeenCalledWith(invoice);
    } finally {
      jest.dontMock('@kilocode/web-shared/lib/service-fees/checkout');
      jest.resetModules();
    }
  });

  test('invoice.paid dispatches zero-dollar KiloClaw invoices to settlement', async () => {
    const handleKiloClawInvoicePaid = jest.fn<
      Promise<void>,
      [{ eventId: string; invoice: Stripe.Invoice }]
    >();
    handleKiloClawInvoicePaid.mockResolvedValue(undefined);

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_zero_invoice_dispatch',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_zero_invoice_dispatch',
          object: 'invoice',
          amount_paid: 0,
          charge: null,
          currency: 'usd',
          parent: {
            subscription_details: {
              subscription: 'sub_zero_invoice_dispatch',
            },
          },
          lines: {
            data: [
              {
                pricing: {
                  price_details: {
                    price: process.env.STRIPE_KILOCLAW_2026_03_19_STANDARD_PRICE_ID,
                  },
                },
                period: {
                  start: Math.floor(new Date('2026-04-01T00:00:00.000Z').getTime() / 1000),
                  end: Math.floor(new Date('2026-05-01T00:00:00.000Z').getTime() / 1000),
                },
              },
            ],
          },
        } as unknown as Stripe.Invoice,
        previous_attributes: {},
      },
    };

    try {
      jest.resetModules();
      jest.doMock('@/lib/kiloclaw/stripe-handlers', () => {
        const actual = jest.requireActual<typeof kiloclawStripeHandlersModule>(
          '@/lib/kiloclaw/stripe-handlers'
        );
        return {
          __esModule: true,
          ...actual,
          handleKiloClawInvoicePaid,
        };
      });

      await jest.isolateModulesAsync(async () => {
        const { processStripePaymentEventHook: isolatedProcessStripePaymentEventHook } =
          await import('@/lib/stripe');
        await isolatedProcessStripePaymentEventHook(event);
      });

      expect(handleKiloClawInvoicePaid).toHaveBeenCalledWith({
        eventId: 'evt_zero_invoice_dispatch',
        invoice: event.data.object,
      });
    } finally {
      jest.dontMock('@/lib/kiloclaw/stripe-handlers');
      jest.resetModules();
    }
  });
});
