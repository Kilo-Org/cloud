import { describe, expect, test, jest } from '@jest/globals';
import type Stripe from 'stripe';

import {
  ServiceFeeAssessmentConflictError,
  ServiceFeeAssessmentWriteConflictError,
  observeServiceFeeAssessmentRefunds,
  prepareServiceFeeAssessmentDecision,
  sanitizeServiceFeeAssessmentMetadata,
  upsertServiceFeeAssessment,
  type ServiceFeeAssessmentRecord,
  type ServiceFeeAssessmentStore,
} from '@kilocode/web-shared/lib/service-fees/assessments';
import {
  SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
  SERVICE_FEE_ASSESSMENT_METADATA_KEYS,
  SERVICE_FEE_DESCRIPTION,
  SERVICE_FEE_METADATA_TYPE,
  SERVICE_FEE_RATE_BASIS_POINTS,
  SERVICE_FEE_VERSION,
} from '@kilocode/web-shared/lib/service-fees/constants';
import {
  attachPreparedAutoTopUpInvoiceFee,
  buildTopUpServiceFeeCheckoutLineItem,
  checkoutFeeDecisionDisagreesWithSessionCreated,
  createCheckoutServiceFeeAssessmentKey,
  createInvoiceServiceFeeAssessmentKey,
  createTopUpCheckoutSession,
  type CheckoutSessionLike,
  isKiloOwnedAutoTopUpInvoice,
  isWithinServiceFeeActivationBoundaryWindow,
  KILO_OWNED_AUTO_TOP_UP_INVOICE_TYPES,
  prepareAutoTopUpInvoiceFee,
  prepareTopUpCheckoutFee,
  resolveFixedUsdPriceDetails,
  resolveFixedUsdPriceUnitAmount,
  settleTrustedAutoTopUpInvoice,
  settleTrustedTopUpCharge,
  SERVICE_FEE_FAILURE_ACTIVATION_BOUNDARY,
  SERVICE_FEE_FAILURE_APPLICATION,
  type ServiceFeeCheckoutDependencies,
} from '@kilocode/web-shared/lib/service-fees/checkout';
import { buildInheritedInlineServiceFeeTaxInput } from '@kilocode/web-shared/lib/service-fees/tax';
import {
  AUTO_TOP_UP_METADATA_TYPE,
  AUTO_TOP_UP_SETUP_METADATA_TYPE,
  ORG_AUTO_TOP_UP_METADATA_TYPE,
  ORG_AUTO_TOP_UP_SETUP_METADATA_TYPE,
  STRIPE_CHECKOUT_TOP_UP_METADATA_TYPE,
} from '@kilocode/web-shared/lib/autoTopUpConstants';

function createMemoryAssessmentStore(): ServiceFeeAssessmentStore {
  const rows = new Map<string, ServiceFeeAssessmentRecord>();
  const store: ServiceFeeAssessmentStore = {
    async transact(fn) {
      return fn(store);
    },
    async findByAssessmentKey(assessmentKey) {
      const row = rows.get(assessmentKey);
      return row ? { ...row, metadata: { ...row.metadata } } : null;
    },
    async insert(record) {
      if (rows.has(record.assessmentKey)) {
        throw new Error(`duplicate assessment_key ${record.assessmentKey}`);
      }
      const copy = { ...record, metadata: { ...record.metadata } };
      rows.set(record.assessmentKey, copy);
      return { ...copy };
    },
    async update(assessmentKey, patch, options) {
      const existing = rows.get(assessmentKey);
      if (!existing) throw new Error(`missing ${assessmentKey}`);
      if (
        options?.expectedMetadata !== undefined &&
        JSON.stringify(sanitizeServiceFeeAssessmentMetadata(existing.metadata)) !==
          JSON.stringify(sanitizeServiceFeeAssessmentMetadata(options.expectedMetadata))
      ) {
        throw new ServiceFeeAssessmentWriteConflictError(assessmentKey);
      }
      if (
        options?.expectedRefunds !== undefined &&
        (existing.refundedProductMinor !== options.expectedRefunds.refundedProductMinor ||
          existing.refundedFeeMinor !== options.expectedRefunds.refundedFeeMinor ||
          existing.refundedGrossMinor !== options.expectedRefunds.refundedGrossMinor)
      ) {
        throw new ServiceFeeAssessmentWriteConflictError(assessmentKey);
      }
      if (
        options?.expectedSettledAt !== undefined &&
        existing.settledAt !== options.expectedSettledAt
      ) {
        throw new ServiceFeeAssessmentWriteConflictError(assessmentKey);
      }
      const next = {
        ...existing,
        ...patch,
        metadata:
          patch.metadata !== undefined
            ? sanitizeServiceFeeAssessmentMetadata(patch.metadata)
            : { ...existing.metadata },
      };
      rows.set(assessmentKey, next);
      return { ...next };
    },
  };
  return store;
}

function createObservedAssessmentStore() {
  const base = createMemoryAssessmentStore();
  const counts = { transact: 0, find: 0, insert: 0, update: 0 };
  const events: string[] = [];
  let failNextUpdate = false;
  const store: ServiceFeeAssessmentStore = {
    async transact(fn) {
      counts.transact++;
      events.push('transact:start');
      try {
        return await fn(store);
      } finally {
        events.push('transact:end');
      }
    },
    async findByAssessmentKey(assessmentKey) {
      counts.find++;
      return base.findByAssessmentKey(assessmentKey);
    },
    async insert(record) {
      counts.insert++;
      return base.insert(record);
    },
    async update(assessmentKey, patch, options) {
      counts.update++;
      if (failNextUpdate) {
        failNextUpdate = false;
        throw new Error('update failed');
      }
      events.push('update');
      return base.update(assessmentKey, patch, options);
    },
  };
  return {
    store,
    counts,
    events,
    resetCounts() {
      counts.transact = 0;
      counts.find = 0;
      counts.insert = 0;
      counts.update = 0;
      events.length = 0;
    },
    failUpdateOnce() {
      failNextUpdate = true;
    },
  };
}

const ACTIVATION = new Date(SERVICE_FEE_ACTIVATION_UNIX_SECONDS * 1000);
const BEFORE_ACTIVATION = new Date((SERVICE_FEE_ACTIVATION_UNIX_SECONDS - 1) * 1000);
const NEAR_BEFORE = new Date((SERVICE_FEE_ACTIVATION_UNIX_SECONDS - 30) * 1000);
const NEAR_AFTER = new Date((SERVICE_FEE_ACTIVATION_UNIX_SECONDS + 30) * 1000);
const FAR_AFTER = new Date((SERVICE_FEE_ACTIVATION_UNIX_SECONDS + 120) * 1000);

function approvedTax() {
  return buildInheritedInlineServiceFeeTaxInput();
}

function deps(
  store: ServiceFeeAssessmentStore,
  overrides: Partial<ServiceFeeCheckoutDependencies> = {}
): ServiceFeeCheckoutDependencies {
  return {
    store,
    now: ACTIVATION,
    sendAlert: jest.fn(async () => undefined),
    resolveTaxInput: async () => {
      throw new Error(SERVICE_FEE_FAILURE_APPLICATION);
    },
    ...overrides,
  };
}

async function prepareChargedCheckoutScenario(
  store: ServiceFeeAssessmentStore,
  suffix: string
): Promise<{
  assessmentKey: string;
  charge: {
    id: string;
    amount: number;
    created: number;
    customer: string;
  };
  paymentIntent: {
    id: string;
    metadata: { serviceFeeAssessmentKey: string; serviceFeePrincipalMinor: string };
    customer: string;
  };
}> {
  const prepared = await prepareTopUpCheckoutFee({
    flow: 'personal_top_up',
    principalMinor: 10_000,
    kiloUserId: 'user_1',
    deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
  });
  await createTopUpCheckoutSession({
    prepared,
    buildSessionParams: line => ({
      mode: 'payment',
      line_items: line ? [{ quantity: 1 }, line] : [{ quantity: 1 }],
    }),
    createSession: async () => ({
      id: `cs_${suffix}`,
      created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      url: `https://checkout.stripe.com/${suffix}`,
      line_items: {
        data: [
          {
            id: `li_fee_${suffix}`,
            price: {
              id: `price_fee_${suffix}`,
              product: {
                metadata: {
                  type: SERVICE_FEE_METADATA_TYPE,
                  serviceFeeVersion: SERVICE_FEE_VERSION,
                },
              },
            },
          } as unknown as Stripe.LineItem,
        ],
        has_more: false,
      },
    }),
    deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
  });
  return {
    assessmentKey: prepared.assessmentKey,
    charge: {
      id: `ch_${suffix}`,
      amount: 10_500,
      created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      customer: 'cus_1',
    },
    paymentIntent: {
      id: `pi_${suffix}`,
      metadata: {
        serviceFeeAssessmentKey: prepared.assessmentKey,
        serviceFeePrincipalMinor: '10000',
      },
      customer: 'cus_1',
    },
  };
}

describe('checkout service-fee helpers', () => {
  test('auto top-up Stripe metadata type constants preserve wire values', () => {
    expect(STRIPE_CHECKOUT_TOP_UP_METADATA_TYPE).toBe('stripe-checkout-topup');
    expect(AUTO_TOP_UP_SETUP_METADATA_TYPE).toBe('auto-topup-setup');
    expect(ORG_AUTO_TOP_UP_SETUP_METADATA_TYPE).toBe('org-auto-topup-setup');
    expect(AUTO_TOP_UP_METADATA_TYPE).toBe('auto-topup');
    expect(ORG_AUTO_TOP_UP_METADATA_TYPE).toBe('org-auto-topup');
    expect(KILO_OWNED_AUTO_TOP_UP_INVOICE_TYPES).toEqual(['auto-topup', 'org-auto-topup']);
  });

  test('assessment keys and kilo-owned invoice skip', () => {
    expect(createCheckoutServiceFeeAssessmentKey('11111111-1111-4111-8111-111111111111')).toBe(
      'checkout:11111111-1111-4111-8111-111111111111'
    );
    expect(createInvoiceServiceFeeAssessmentKey('in_123')).toBe('invoice:in_123');
    expect(isKiloOwnedAutoTopUpInvoice({ metadata: { type: 'auto-topup' } })).toBe(true);
    expect(isKiloOwnedAutoTopUpInvoice({ metadata: { type: 'org-auto-topup' } })).toBe(true);
    expect(isKiloOwnedAutoTopUpInvoice({ metadata: { type: 'kilo-pass' } })).toBe(false);
  });

  test('activation boundary window and decision disagreement', () => {
    expect(
      isWithinServiceFeeActivationBoundaryWindow(SERVICE_FEE_ACTIVATION_UNIX_SECONDS - 60)
    ).toBe(true);
    expect(
      isWithinServiceFeeActivationBoundaryWindow(SERVICE_FEE_ACTIVATION_UNIX_SECONDS + 61)
    ).toBe(false);
    expect(
      checkoutFeeDecisionDisagreesWithSessionCreated({
        preparedOutcome: 'pending',
        sessionCreatedUnixSeconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS - 1,
      })
    ).toBe(true);
    expect(
      checkoutFeeDecisionDisagreesWithSessionCreated({
        preparedOutcome: 'pre_activation',
        sessionCreatedUnixSeconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      })
    ).toBe(true);
    expect(
      checkoutFeeDecisionDisagreesWithSessionCreated({
        preparedOutcome: 'pending',
        sessionCreatedUnixSeconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      })
    ).toBe(false);
  });

  test('fixed usd price requires unit_amount', async () => {
    await expect(
      resolveFixedUsdPriceUnitAmount({
        stripe: {
          prices: {
            retrieve: async () => ({
              id: 'price_1',
              currency: 'usd',
              unit_amount: 10_000,
              tax_behavior: 'unspecified',
            }),
          },
        },
        priceId: 'price_1',
      })
    ).resolves.toBe(10_000);

    await expect(
      resolveFixedUsdPriceUnitAmount({
        stripe: {
          prices: {
            retrieve: async () => ({
              id: 'price_2',
              currency: 'eur',
              unit_amount: 10_000,
              tax_behavior: 'unspecified',
            }),
          },
        },
        priceId: 'price_2',
      })
    ).rejects.toThrow(/must be usd/);

    await expect(
      resolveFixedUsdPriceUnitAmount({
        stripe: {
          prices: {
            retrieve: async () => ({
              id: 'price_3',
              currency: 'usd',
              unit_amount: null,
              tax_behavior: 'unspecified',
            }),
          },
        },
        priceId: 'price_3',
      })
    ).rejects.toThrow(/fixed usd unit_amount/);
  });

  test('fixed usd price details carry unit_amount and tax_behavior', async () => {
    const retrieve = jest.fn(async (id: string) => ({
      id,
      currency: 'usd',
      unit_amount: 10_000,
      tax_behavior: 'inclusive' as const,
    }));
    await expect(
      resolveFixedUsdPriceDetails({
        stripe: { prices: { retrieve } },
        priceId: 'price_1',
      })
    ).resolves.toEqual({ unitAmount: 10_000, taxBehavior: 'inclusive' });
    expect(retrieve).toHaveBeenCalledTimes(1);

    await expect(
      resolveFixedUsdPriceDetails({
        stripe: {
          prices: {
            retrieve: async () => ({
              id: 'price_2',
              currency: 'usd',
              unit_amount: 0,
              tax_behavior: 'exclusive',
            }),
          },
        },
        priceId: 'price_2',
      })
    ).rejects.toThrow(/must be positive/);
  });

  test('positive fee line carries exact product_data metadata', () => {
    const line = buildTopUpServiceFeeCheckoutLineItem({
      assessmentKey: 'checkout:abc',
      feeMinor: 500,
      taxInput: approvedTax(),
    });
    expect(line.price_data?.product_data?.name).toBe(SERVICE_FEE_DESCRIPTION);
    expect(line.price_data?.unit_amount).toBe(500);
    expect(line.price_data?.product_data?.metadata).toEqual({
      type: SERVICE_FEE_METADATA_TYPE,
      serviceFeeVersion: SERVICE_FEE_VERSION,
      serviceFeeAssessmentKey: 'checkout:abc',
      serviceFeeRateBasisPoints: String(SERVICE_FEE_RATE_BASIS_POINTS),
    });
    expect(line.price_data?.recurring).toBeUndefined();
  });
});

describe('prepareTopUpCheckoutFee', () => {
  test('tax resolution failure fails open with missed and no line', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      deps: deps(store),
    });

    expect(prepared.checkoutLineItem).toBeUndefined();
    expect(prepared.outcome).toBe('missed');
    expect(prepared.failureCode).toBe(SERVICE_FEE_FAILURE_APPLICATION);
    expect(prepared.expectedFeeMinor).toBe(500);
    expect(prepared.commercialMetadata).toMatchObject({
      serviceFeeAssessmentKey: prepared.assessmentKey,
      serviceFeePrincipalMinor: '10000',
      serviceFeeFlow: 'personal_top_up',
    });
  });

  test('repeated decision failure falls back to a terminal missed assessment', async () => {
    const store = createMemoryAssessmentStore();
    const findEffectiveExemption = jest.fn(async () => {
      throw new Error('exemption lookup unavailable');
    });
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'organization_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      organizationId: 'org_1',
      deps: deps(store, { findEffectiveExemption }),
    });

    expect(prepared).toMatchObject({
      outcome: 'missed',
      expectedFeeMinor: 500,
      failureCode: SERVICE_FEE_FAILURE_APPLICATION,
    });

    await createTopUpCheckoutSession({
      prepared,
      buildSessionParams: feeLine => ({
        mode: 'payment',
        line_items: feeLine ? [{ quantity: 1 }, feeLine] : [{ quantity: 1 }],
      }),
      createSession: async () => ({
        id: 'cs_double_failure',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      }),
      deps: deps(store),
    });

    expect(await store.findByAssessmentKey(prepared.assessmentKey)).toMatchObject({
      outcome: 'missed',
      expectedFeeMinor: 500,
      failureCode: SERVICE_FEE_FAILURE_APPLICATION,
    });
    expect(findEffectiveExemption).toHaveBeenCalledTimes(2);
  });

  test('injected approved tax builds a positive fee line', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      deps: deps(store, {
        resolveTaxInput: async () => approvedTax(),
      }),
    });

    expect(prepared.outcome).toBe('pending');
    expect(prepared.checkoutLineItem?.price_data?.unit_amount).toBe(500);
    expect(prepared.checkoutLineItem?.price_data?.product_data?.name).toBe(SERVICE_FEE_DESCRIPTION);
  });

  test('price principal with direct taxBehavior builds a fee line without retrieving the Price', async () => {
    const store = createMemoryAssessmentStore();
    const retrieve = jest.fn(async () => {
      throw new Error('should not retrieve');
    });
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      taxPrincipal: { kind: 'price', priceId: 'price_1', taxBehavior: 'exclusive' },
      deps: {
        ...deps(store),
        resolveTaxInput: undefined,
        stripe: { prices: { retrieve } },
      },
    });

    expect(prepared.outcome).toBe('pending');
    expect(prepared.checkoutLineItem?.price_data?.tax_behavior).toBe('exclusive');
    expect(prepared.checkoutLineItem?.price_data?.unit_amount).toBe(500);
    expect(retrieve).not.toHaveBeenCalled();
  });

  test('exact organization exemption omits the fee line', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'organization_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      organizationId: 'org_1',
      deps: deps(store, {
        resolveTaxInput: async () => approvedTax(),
        findEffectiveExemption: async () => ({ id: 'hist_1', isExempt: true }),
      }),
    });

    expect(prepared.outcome).toBe('exempt');
    expect(prepared.checkoutLineItem).toBeUndefined();
    expect(prepared.decision.exemptionId).toBe('hist_1');
    expect(prepared.expectedFeeMinor).toBe(500);
  });

  test('pre-activation omits the fee line', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_auto_top_up_setup',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      deps: deps(store, {
        now: BEFORE_ACTIVATION,
        resolveTaxInput: async () => approvedTax(),
      }),
    });
    expect(prepared.outcome).toBe('pre_activation');
    expect(prepared.checkoutLineItem).toBeUndefined();
    expect(prepared.expectedFeeMinor).toBe(250);
  });
});

describe('createTopUpCheckoutSession', () => {
  test('creates principal-only checkout after fee preparation failure and persists session', async () => {
    const store = createMemoryAssessmentStore();
    const createSession = jest.fn(
      async (_params: Stripe.Checkout.SessionCreateParams): Promise<CheckoutSessionLike> => ({
        id: 'cs_missed',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        url: 'https://checkout.stripe.com/missed',
        line_items: { data: [], has_more: false },
      })
    );
    const sendAlert = jest.fn(async () => undefined);
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      deps: deps(store, { sendAlert }),
    });

    const session = await createTopUpCheckoutSession({
      prepared,
      buildSessionParams: feeLine => ({
        mode: 'payment',
        line_items: feeLine ? [{ quantity: 1 }, feeLine] : [{ quantity: 1 }],
      }),
      createSession,
      deps: deps(store, { sendAlert }),
    });

    expect(session.id).toBe('cs_missed');
    expect(createSession).toHaveBeenCalledTimes(1);
    const createParams = createSession.mock.calls[0]?.[0];
    expect(createParams?.line_items).toHaveLength(1);
    const record = await store.findByAssessmentKey(prepared.assessmentKey);
    expect(record).toMatchObject({
      outcome: 'missed',
      failureCode: SERVICE_FEE_FAILURE_APPLICATION,
      stripeCheckoutSessionId: 'cs_missed',
      chargedFeeMinor: 0,
      eligibilityCreatedAt: new Date(SERVICE_FEE_ACTIVATION_UNIX_SECONDS * 1000).toISOString(),
    });
    expect(sendAlert).toHaveBeenCalled();
  });

  test('persists positive fee line identity after session create', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'organization_auto_top_up_setup',
      principalMinor: 50_000,
      kiloUserId: 'user_1',
      organizationId: 'org_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });

    const feeLine = {
      id: 'li_fee',
      price: {
        id: 'price_fee',
        product: {
          id: 'prod_fee',
          metadata: {
            type: SERVICE_FEE_METADATA_TYPE,
            serviceFeeVersion: SERVICE_FEE_VERSION,
          },
        },
      },
    } as unknown as Stripe.LineItem;

    const session = await createTopUpCheckoutSession({
      prepared,
      buildSessionParams: line => ({
        mode: 'payment',
        line_items: [{ quantity: 1 }, ...(line ? [line] : [])],
      }),
      createSession: async () => ({
        id: 'cs_fee',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        url: 'https://checkout.stripe.com/fee',
        line_items: { data: [feeLine], has_more: false },
      }),
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });

    expect(session.id).toBe('cs_fee');
    const record = await store.findByAssessmentKey(prepared.assessmentKey);
    expect(record).toMatchObject({
      outcome: 'charged',
      chargedFeeMinor: 0,
      stripeCheckoutSessionId: 'cs_fee',
      stripeCheckoutFeeLineItemId: 'li_fee',
      stripeFeePriceId: 'price_fee',
    });
  });

  test('near-boundary disagreement expires and replaces once', async () => {
    const store = createMemoryAssessmentStore();
    const expire = jest.fn(async (_sessionId: string) => undefined);
    const createSession = jest
      .fn<(params: Stripe.Checkout.SessionCreateParams) => Promise<CheckoutSessionLike>>()
      .mockResolvedValueOnce({
        id: 'cs_early',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        url: 'https://checkout.stripe.com/early',
      })
      .mockResolvedValueOnce({
        id: 'cs_replaced',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        url: 'https://checkout.stripe.com/replaced',
        line_items: { data: [], has_more: false },
      });

    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      deps: deps(store, {
        now: NEAR_BEFORE,
        resolveTaxInput: async () => approvedTax(),
      }),
    });
    expect(prepared.outcome).toBe('pre_activation');

    const session = await createTopUpCheckoutSession({
      prepared,
      buildSessionParams: line => ({
        mode: 'payment',
        line_items: line ? [{ quantity: 1 }, line] : [{ quantity: 1 }],
      }),
      createSession,
      deps: deps(store, {
        now: NEAR_BEFORE,
        resolveTaxInput: async () => approvedTax(),
        expireCheckoutSession: expire,
        listCheckoutLineItems: async () => ({
          data: [
            {
              id: 'li_fee_replaced',
              price: {
                id: 'price_fee_replaced',
                product: {
                  metadata: {
                    type: SERVICE_FEE_METADATA_TYPE,
                    serviceFeeVersion: SERVICE_FEE_VERSION,
                  },
                },
              },
            } as unknown as Stripe.LineItem,
          ],
          has_more: false,
        }),
      }),
    });

    expect(expire).toHaveBeenCalledWith('cs_early');
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(session.id).toBe('cs_replaced');
    const secondParams = createSession.mock.calls[1]?.[0];
    expect(secondParams?.line_items).toHaveLength(2);
  });

  test('outside the one-minute window does not expire or replace', async () => {
    const store = createMemoryAssessmentStore();
    const expire = jest.fn(async () => undefined);
    const createSession = jest.fn(async () => ({
      id: 'cs_far',
      created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS + 90,
      url: 'https://checkout.stripe.com/far',
      line_items: { data: [], has_more: false },
    }));

    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      deps: deps(store, {
        now: FAR_AFTER,
        resolveTaxInput: async () => approvedTax(),
      }),
    });

    const session = await createTopUpCheckoutSession({
      prepared,
      buildSessionParams: line => ({
        mode: 'payment',
        line_items: line ? [{ quantity: 1 }, line] : [{ quantity: 1 }],
      }),
      createSession,
      deps: deps(store, {
        now: FAR_AFTER,
        expireCheckoutSession: expire,
        resolveTaxInput: async () => approvedTax(),
      }),
    });

    expect(session.id).toBe('cs_far');
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(expire).not.toHaveBeenCalled();
  });

  test('replacement that still disagrees fails open to a principal-only session', async () => {
    const store = createMemoryAssessmentStore();
    const createSession = jest
      .fn<(params: Stripe.Checkout.SessionCreateParams) => Promise<CheckoutSessionLike>>()
      .mockResolvedValueOnce({
        id: 'cs_1',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS - 1,
        url: 'https://checkout.stripe.com/1',
      })
      .mockResolvedValueOnce({
        id: 'cs_2',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        url: 'https://checkout.stripe.com/2',
      })
      .mockResolvedValueOnce({
        id: 'cs_3',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        url: 'https://checkout.stripe.com/3',
        line_items: { data: [], has_more: false },
      });

    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      deps: deps(store, {
        now: NEAR_AFTER,
        resolveTaxInput: async () => approvedTax(),
      }),
    });

    const session = await createTopUpCheckoutSession({
      prepared,
      buildSessionParams: line => ({
        mode: 'payment',
        line_items: line ? [{ quantity: 1 }, line] : [{ quantity: 1 }],
      }),
      createSession,
      deps: deps(store, {
        now: NEAR_AFTER,
        resolveTaxInput: async () => approvedTax(),
        expireCheckoutSession: async () => undefined,
      }),
    });

    expect(session.id).toBe('cs_3');
    expect(createSession).toHaveBeenCalledTimes(3);
    const lastParams = createSession.mock.calls[2]?.[0];
    expect(lastParams?.line_items).toHaveLength(1);
    const record = await store.findByAssessmentKey(prepared.assessmentKey);
    expect(record?.outcome).toBe('missed');
    expect(record?.failureCode).toBe(SERVICE_FEE_FAILURE_ACTIVATION_BOUNDARY);
  });

  test('fee-domain errors do not wrap the base Stripe create', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });

    await expect(
      createTopUpCheckoutSession({
        prepared,
        buildSessionParams: () => ({ mode: 'payment', line_items: [] }),
        createSession: async () => {
          throw new Error('stripe_create_failed');
        },
        deps: deps(store),
      })
    ).rejects.toThrow('stripe_create_failed');
  });
});

describe('auto-top-up invoice fee attachment', () => {
  test('tax resolution failure persists missed and does not create a fee item', async () => {
    const store = createMemoryAssessmentStore();
    const sendAlert = jest.fn(async () => undefined);
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_1',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(store, { sendAlert }),
    });

    expect(prepared.feeInvoiceItem).toBeUndefined();
    expect(prepared.outcome).toBe('missed');
    const record = await store.findByAssessmentKey(prepared.assessmentKey);
    expect(record).toMatchObject({
      outcome: 'missed',
      failureCode: SERVICE_FEE_FAILURE_APPLICATION,
      stripeInvoiceId: 'in_1',
    });
    expect(sendAlert).toHaveBeenCalled();
  });

  test('approved tax attaches one non-discountable fee item before pay', async () => {
    const store = createMemoryAssessmentStore();
    const createInvoiceItem = jest.fn(async () => ({ id: 'ii_fee' }));
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'organization_auto_top_up',
      invoiceId: 'in_org',
      principalMinor: 50_000,
      organizationId: 'org_1',
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_org',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });

    expect(prepared.feeInvoiceItem).toMatchObject({
      invoice: 'in_org',
      amount: 2_500,
      discountable: false,
      description: SERVICE_FEE_DESCRIPTION,
      metadata: {
        type: SERVICE_FEE_METADATA_TYPE,
        serviceFeeAssessmentKey: prepared.assessmentKey,
      },
    });

    const charged = await attachPreparedAutoTopUpInvoiceFee({
      prepared,
      deps: deps(store, { createInvoiceItem }),
    });
    expect(createInvoiceItem).toHaveBeenCalledTimes(1);
    expect(charged).toMatchObject({
      outcome: 'charged',
      chargedFeeMinor: 2_500,
      stripeInvoiceFeeItemId: 'ii_fee',
      stripeInvoiceFeeLineItemId: null,
    });
  });
});

describe('trusted principal settlement', () => {
  test('credits principal from trusted metadata and settles before returning email amounts', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    await createTopUpCheckoutSession({
      prepared,
      buildSessionParams: line => ({
        mode: 'payment',
        line_items: line ? [{ quantity: 1 }, line] : [{ quantity: 1 }],
      }),
      createSession: async () => ({
        id: 'cs_settle',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        url: 'https://checkout.stripe.com/settle',
        line_items: {
          data: [
            {
              id: 'li_fee_settle',
              price: {
                id: 'price_fee_settle',
                product: {
                  metadata: {
                    type: SERVICE_FEE_METADATA_TYPE,
                    serviceFeeVersion: SERVICE_FEE_VERSION,
                  },
                },
              },
            } as unknown as Stripe.LineItem,
          ],
          has_more: false,
        },
      }),
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });

    const result = await settleTrustedTopUpCharge({
      charge: {
        id: 'ch_1',
        amount: 10_500,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        customer: 'cus_1',
      },
      paymentIntent: {
        id: 'pi_1',
        metadata: {
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '10000',
          type: 'stripe-checkout-topup',
        },
        customer: 'cus_1',
      },
      kiloUserId: 'user_1',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 10_000,
      chargedFeeMinor: 500,
      grossPaidMinor: 10_500,
    });
    const record = await store.findByAssessmentKey(prepared.assessmentKey);
    expect(record?.settledAt).toBeTruthy();
    expect(record?.settledProductMinor).toBe(10_000);
    expect(record?.stripeChargeId).toBe('ch_1');
  });

  test('duplicate settlement is idempotent', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    await createTopUpCheckoutSession({
      prepared,
      buildSessionParams: () => ({ mode: 'payment', line_items: [] }),
      createSession: async () => ({
        id: 'cs_dup',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        url: 'https://checkout.stripe.com/dup',
        line_items: {
          data: [
            {
              id: 'li_dup',
              price: {
                id: 'price_dup',
                product: {
                  metadata: {
                    type: SERVICE_FEE_METADATA_TYPE,
                    serviceFeeVersion: SERVICE_FEE_VERSION,
                  },
                },
              },
            } as unknown as Stripe.LineItem,
          ],
          has_more: false,
        },
      }),
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });

    const charge = {
      id: 'ch_dup',
      amount: 10_500,
      created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      customer: 'cus_1',
    };
    const paymentIntent = {
      id: 'pi_dup',
      metadata: {
        serviceFeeAssessmentKey: prepared.assessmentKey,
        serviceFeePrincipalMinor: '10000',
      },
      customer: 'cus_1',
    };
    const first = await settleTrustedTopUpCharge({
      charge,
      paymentIntent,
      kiloUserId: 'user_1',
      deps: deps(store),
    });
    const second = await settleTrustedTopUpCharge({
      charge,
      paymentIntent,
      kiloUserId: 'user_1',
      deps: deps(store),
    });
    expect(second.principalMinor).toBe(first.principalMinor);
    expect(second.assessment?.settledAt).toBe(first.assessment?.settledAt);
  });

  test('legacy pre-activation without fee metadata uses charge.amount', async () => {
    const store = createMemoryAssessmentStore();
    const result = await settleTrustedTopUpCharge({
      charge: {
        id: 'ch_legacy',
        amount: 2300,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS + 10,
        customer: 'cus_1',
      },
      paymentIntent: {
        id: 'pi_legacy',
        metadata: { type: 'stripe-checkout-topup' },
        customer: 'cus_1',
      },
      kiloUserId: 'user_1',
      deps: deps(store, {
        retrieveCheckoutSessionCreated: async () => SERVICE_FEE_ACTIVATION_UNIX_SECONDS - 5,
      }),
    });
    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 2300,
      chargedFeeMinor: 0,
    });
  });

  test('post-activation metadata-free events do not grant gross charge.amount', async () => {
    const store = createMemoryAssessmentStore();
    const sendAlert: NonNullable<ServiceFeeCheckoutDependencies['sendAlert']> = jest.fn(
      async () => undefined
    );
    const result = await settleTrustedTopUpCharge({
      charge: {
        id: 'ch_bad',
        amount: 10_500,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        customer: 'cus_1',
      },
      paymentIntent: {
        id: 'pi_bad',
        metadata: { type: 'stripe-checkout-topup' },
        customer: 'cus_1',
      },
      kiloUserId: 'user_1',
      deps: deps(store, {
        sendAlert,
        retrieveCheckoutSessionCreated: async () => SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      }),
    });
    expect(result.shouldCredit).toBe(false);
    expect(result.principalMinor).toBe(0);
    expect(sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({ failureCode: 'principal_untrusted' })
    );
  });

  test('auto invoice settlement uses principal metadata not amount_paid', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_paid',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    await attachPreparedAutoTopUpInvoiceFee({
      prepared,
      deps: deps(store, { createInvoiceItem: async () => ({ id: 'ii_paid' }) }),
    });

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: 'in_paid',
        amount_paid: 5_250,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          type: 'auto-topup',
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '5000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: 'ch_paid',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 5_000,
      chargedFeeMinor: 250,
      grossPaidMinor: 5_250,
    });
  });

  test('pending settlement without a trusted fee line marks missed and still credits principal', async () => {
    const store = createMemoryAssessmentStore();
    const sendAlert: NonNullable<ServiceFeeCheckoutDependencies['sendAlert']> = jest.fn(
      async () => undefined
    );
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    await upsertServiceFeeAssessment({
      store,
      decision: prepared.decision,
      stripeIds: { stripeCustomerId: 'cus_1' },
    });

    const result = await settleTrustedTopUpCharge({
      charge: {
        id: 'ch_pending_missed',
        amount: 10_500,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        customer: 'cus_1',
      },
      paymentIntent: {
        id: 'pi_pending_missed',
        metadata: {
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '10000',
        },
        customer: 'cus_1',
      },
      kiloUserId: 'user_1',
      deps: deps(store, { sendAlert }),
    });

    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 10_000,
      chargedFeeMinor: 0,
      grossPaidMinor: 10_500,
    });
    expect(result.assessment).toMatchObject({
      outcome: 'missed',
      chargedFeeMinor: 0,
      failureCode: 'fee_application_failed',
      settledAt: expect.any(String),
      settledProductMinor: 10_000,
    });
    expect(sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({ failureCode: 'fee_application_failed' })
    );
  });

  test('pending settlement with a trusted fee line identity books the observed fee', async () => {
    const store = createMemoryAssessmentStore();
    const decision = await prepareServiceFeeAssessmentDecision({
      assessmentKey: 'checkout:trusted-pending',
      flow: 'personal_top_up',
      currency: 'usd',
      eligibilityCreatedAt: ACTIVATION,
      eligibleSubtotalMinor: 10_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
    });
    await upsertServiceFeeAssessment({
      store,
      decision,
      stripeIds: {
        stripeCustomerId: 'cus_1',
        stripeCheckoutFeeLineItemId: 'li_fee_trusted',
        stripeFeePriceId: 'price_fee_trusted',
      },
    });

    const result = await settleTrustedTopUpCharge({
      charge: {
        id: 'ch_pending_trusted',
        amount: 10_500,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        customer: 'cus_1',
      },
      paymentIntent: {
        id: 'pi_pending_trusted',
        metadata: {
          serviceFeeAssessmentKey: 'checkout:trusted-pending',
          serviceFeePrincipalMinor: '10000',
        },
        customer: 'cus_1',
      },
      kiloUserId: 'user_1',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 10_000,
      chargedFeeMinor: 500,
      grossPaidMinor: 10_500,
    });
    expect(result.assessment).toMatchObject({
      outcome: 'charged',
      chargedFeeMinor: 500,
      settledProductMinor: 10_000,
    });
  });

  test('pending auto-top-up settlement does not book the expected fee', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_pending',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    expect(prepared.outcome).toBe('pending');

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: 'in_pending',
        amount_paid: 5_250,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          type: 'auto-topup',
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '5000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: 'ch_pending_auto',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 5_000,
      chargedFeeMinor: 0,
      grossPaidMinor: 5_250,
    });
    expect(result.assessment).toMatchObject({
      outcome: 'missed',
      failureCode: 'fee_application_failed',
      chargedFeeMinor: 0,
    });
  });

  test('conflicting principal throws rather than granting the wrong credits', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    await createTopUpCheckoutSession({
      prepared,
      buildSessionParams: () => ({ mode: 'payment', line_items: [] }),
      createSession: async () => ({
        id: 'cs_conflict',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        url: 'https://checkout.stripe.com/conflict',
        line_items: {
          data: [
            {
              id: 'li_conflict',
              price: {
                id: 'price_conflict',
                product: {
                  metadata: {
                    type: SERVICE_FEE_METADATA_TYPE,
                    serviceFeeVersion: SERVICE_FEE_VERSION,
                  },
                },
              },
            } as unknown as Stripe.LineItem,
          ],
          has_more: false,
        },
      }),
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });

    await expect(
      settleTrustedTopUpCharge({
        charge: {
          id: 'ch_c',
          amount: 10_500,
          created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          customer: 'cus_1',
        },
        paymentIntent: {
          id: 'pi_c',
          metadata: {
            serviceFeeAssessmentKey: prepared.assessmentKey,
            serviceFeePrincipalMinor: '9999',
          },
          customer: 'cus_1',
        },
        kiloUserId: 'user_1',
        deps: deps(store),
      })
    ).rejects.toThrow(/principal mismatch/);
    expect(ServiceFeeAssessmentConflictError).toBeDefined();
  });
});

describe('top-up settlement work boundaries', () => {
  test('pending top-up with a trusted fee line settles in one transaction, one read, and one update', async () => {
    const observed = createObservedAssessmentStore();
    const sendAlert = jest.fn(async () => undefined);
    const decision = await prepareServiceFeeAssessmentDecision({
      assessmentKey: 'checkout:atomic-trusted',
      flow: 'personal_top_up',
      currency: 'usd',
      eligibilityCreatedAt: ACTIVATION,
      eligibleSubtotalMinor: 10_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
    });
    await upsertServiceFeeAssessment({
      store: observed.store,
      decision,
      stripeIds: {
        stripeCustomerId: 'cus_1',
        stripeCheckoutFeeLineItemId: 'li_fee_atomic',
        stripeFeePriceId: 'price_fee_atomic',
      },
    });
    observed.resetCounts();

    const result = await settleTrustedTopUpCharge({
      charge: {
        id: 'ch_atomic',
        amount: 10_500,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        customer: 'cus_1',
      },
      paymentIntent: {
        id: 'pi_atomic',
        metadata: {
          serviceFeeAssessmentKey: decision.assessmentKey,
          serviceFeePrincipalMinor: '10000',
        },
        customer: 'cus_1',
      },
      kiloUserId: 'user_1',
      deps: deps(observed.store, { sendAlert }),
    });

    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 10_000,
      chargedFeeMinor: 500,
      grossPaidMinor: 10_500,
    });
    expect(result.assessment).toMatchObject({
      outcome: 'charged',
      chargedFeeMinor: 500,
      settledProductMinor: 10_000,
      settledAt: ACTIVATION.toISOString(),
    });
    expect(observed.counts).toEqual({ transact: 1, find: 1, insert: 0, update: 1 });
    expect(sendAlert).not.toHaveBeenCalled();
  });

  test('pending missed settlement updates once and alerts only after commit', async () => {
    const observed = createObservedAssessmentStore();
    const prepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      deps: deps(observed.store, { resolveTaxInput: async () => approvedTax() }),
    });
    await upsertServiceFeeAssessment({
      store: observed.store,
      decision: prepared.decision,
      stripeIds: { stripeCustomerId: 'cus_1' },
    });
    observed.resetCounts();
    const sendAlert: NonNullable<ServiceFeeCheckoutDependencies['sendAlert']> = jest.fn(
      async () => {
        observed.events.push('alert');
      }
    );

    const result = await settleTrustedTopUpCharge({
      charge: {
        id: 'ch_atomic_missed',
        amount: 10_500,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        customer: 'cus_1',
      },
      paymentIntent: {
        id: 'pi_atomic_missed',
        metadata: {
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '10000',
        },
        customer: 'cus_1',
      },
      kiloUserId: 'user_1',
      deps: deps(observed.store, { sendAlert }),
    });

    expect(result.assessment).toMatchObject({
      outcome: 'missed',
      chargedFeeMinor: 0,
      failureCode: 'fee_application_failed',
      settledProductMinor: 10_000,
      settledAt: ACTIVATION.toISOString(),
    });
    expect(observed.counts).toEqual({ transact: 1, find: 1, insert: 0, update: 1 });
    expect(observed.events).toEqual(['transact:start', 'update', 'transact:end', 'alert']);
    expect(sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({ failureCode: 'fee_application_failed' })
    );
  });

  test('already-settled top-up replay performs one read and zero updates', async () => {
    const observed = createObservedAssessmentStore();
    const decision = await prepareServiceFeeAssessmentDecision({
      assessmentKey: 'checkout:atomic-replay',
      flow: 'personal_top_up',
      currency: 'usd',
      eligibilityCreatedAt: ACTIVATION,
      eligibleSubtotalMinor: 10_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
    });
    await upsertServiceFeeAssessment({
      store: observed.store,
      decision,
      stripeIds: {
        stripeCustomerId: 'cus_1',
        stripeCheckoutFeeLineItemId: 'li_fee_replay',
      },
    });
    const charge = {
      id: 'ch_replay',
      amount: 10_500,
      created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      customer: 'cus_1',
    };
    const paymentIntent = {
      id: 'pi_replay',
      metadata: {
        serviceFeeAssessmentKey: decision.assessmentKey,
        serviceFeePrincipalMinor: '10000',
      },
      customer: 'cus_1',
    };
    const first = await settleTrustedTopUpCharge({
      charge,
      paymentIntent,
      kiloUserId: 'user_1',
      deps: deps(observed.store),
    });
    observed.resetCounts();

    const second = await settleTrustedTopUpCharge({
      charge,
      paymentIntent,
      kiloUserId: 'user_1',
      deps: deps(observed.store),
    });

    expect(second.assessment).toMatchObject({
      settledAt: first.assessment?.settledAt,
      chargedFeeMinor: 500,
      stripeChargeId: 'ch_replay',
      stripePaymentIntentId: 'pi_replay',
    });
    expect(observed.counts).toEqual({ transact: 1, find: 1, insert: 0, update: 0 });
  });

  test('auto-top-up invoice settlement uses one transaction, one read, and one update', async () => {
    const observed = createObservedAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_atomic',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(observed.store, { resolveTaxInput: async () => approvedTax() }),
    });
    await attachPreparedAutoTopUpInvoiceFee({
      prepared,
      deps: deps(observed.store, { createInvoiceItem: async () => ({ id: 'ii_atomic' }) }),
    });
    observed.resetCounts();

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: 'in_atomic',
        amount_paid: 5_250,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          type: 'auto-topup',
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '5000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: 'ch_in_atomic',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(observed.store),
    });

    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 5_000,
      chargedFeeMinor: 250,
      grossPaidMinor: 5_250,
    });
    expect(observed.counts).toEqual({ transact: 1, find: 1, insert: 0, update: 1 });
  });

  test('full refund recorded before auto-top-up settlement reconciles and withholds credits', async () => {
    const observed = createObservedAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_refunded_before_settlement',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(observed.store, { resolveTaxInput: async () => approvedTax() }),
    });
    await attachPreparedAutoTopUpInvoiceFee({
      prepared,
      deps: deps(observed.store, { createInvoiceItem: async () => ({ id: 'ii_refunded' }) }),
    });
    await observeServiceFeeAssessmentRefunds({
      store: observed.store,
      assessmentKey: prepared.assessmentKey,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 5_250,
      unresolved: true,
      now: ACTIVATION,
    });
    observed.resetCounts();
    const invoice = {
      id: 'in_refunded_before_settlement',
      amount_paid: 5_250,
      created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      metadata: {
        type: 'auto-topup',
        serviceFeeAssessmentKey: prepared.assessmentKey,
        serviceFeePrincipalMinor: '5000',
      },
      status_transitions: {
        finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        marked_uncollectible_at: null,
        paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        voided_at: null,
      },
      customer: 'cus_1',
    };

    const first = await settleTrustedAutoTopUpInvoice({
      invoice,
      chargeId: 'ch_refunded_before_settlement',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(observed.store),
    });

    expect(first).toMatchObject({
      shouldCredit: false,
      principalMinor: 0,
      chargedFeeMinor: 250,
      grossPaidMinor: 5_250,
    });
    expect(first.assessment).toMatchObject({
      outcome: 'charged',
      settledProductMinor: 5_000,
      chargedFeeMinor: 250,
      grossPaidMinor: 5_250,
      refundedGrossMinor: 5_250,
      refundedProductMinor: 5_000,
      refundedFeeMinor: 250,
    });
    expect(first.assessment?.metadata).toEqual({});
    expect(observed.counts.transact).toBe(1);
    expect(observed.counts.update).toBe(2);

    observed.resetCounts();
    const replay = await settleTrustedAutoTopUpInvoice({
      invoice,
      chargeId: 'ch_refunded_before_settlement',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(observed.store),
    });

    expect(replay).toMatchObject({
      shouldCredit: false,
      principalMinor: 0,
    });
    expect(replay.assessment).toMatchObject({
      refundedProductMinor: 5_000,
      refundedFeeMinor: 250,
    });
    expect(observed.counts).toEqual({ transact: 1, find: 1, insert: 0, update: 0 });
  });

  test('full refund reconciliation retries when concurrent metadata changes the settled row', async () => {
    const base = createMemoryAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_reconcile_conflict',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(base, { resolveTaxInput: async () => approvedTax() }),
    });
    await attachPreparedAutoTopUpInvoiceFee({
      prepared,
      deps: deps(base, { createInvoiceItem: async () => ({ id: 'ii_reconcile_conflict' }) }),
    });
    await observeServiceFeeAssessmentRefunds({
      store: base,
      assessmentKey: prepared.assessmentKey,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 5_250,
      unresolved: true,
      now: ACTIVATION,
    });

    let injected = false;
    const store: ServiceFeeAssessmentStore = {
      transact: fn => base.transact(() => fn(store)),
      findByAssessmentKey: key => base.findByAssessmentKey(key),
      insert: record => base.insert(record),
      async update(key, patch, options) {
        if (!injected && options?.expectedMetadata !== undefined) {
          injected = true;
          const current = await base.findByAssessmentKey(key);
          await base.update(key, {
            metadata: {
              ...(current?.metadata ?? {}),
              service_fee_rate_deviation: true,
            },
          });
        }
        return base.update(key, patch, options);
      },
    };

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: 'in_reconcile_conflict',
        amount_paid: 5_250,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          type: 'auto-topup',
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '5000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: 'ch_reconcile_conflict',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(store),
    });

    expect(injected).toBe(true);
    expect(result).toMatchObject({
      shouldCredit: false,
      principalMinor: 0,
      chargedFeeMinor: 250,
      grossPaidMinor: 5_250,
    });
    expect(result.assessment).toMatchObject({
      refundedGrossMinor: 5_250,
      refundedProductMinor: 5_000,
      refundedFeeMinor: 250,
      metadata: { service_fee_rate_deviation: true },
    });
    expect(result.assessment?.metadata.refund_allocation_unresolved).toBeUndefined();
    expect(result.assessment?.metadata.pre_settlement_charge_refunded_gross_minor).toBeUndefined();
  });

  test('pre-settlement full credit note reconciles refunded gross on auto-top-up settlement', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_credit_note_full_both',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    await attachPreparedAutoTopUpInvoiceFee({
      prepared,
      deps: deps(store, { createInvoiceItem: async () => ({ id: 'ii_credit_note_full_both' }) }),
    });
    await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: prepared.assessmentKey,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      unresolved: true,
      metadata: {
        [SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS]: {
          cn_full_both: {
            grossMinor: 5_250,
            productMinor: 5_000,
            feeMinor: 250,
            complete: true,
          },
        },
      },
      now: ACTIVATION,
    });

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: 'in_credit_note_full_both',
        amount_paid: 5_250,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          type: 'auto-topup',
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '5000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: 'ch_credit_note_full_both',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: false,
      principalMinor: 0,
      chargedFeeMinor: 250,
      grossPaidMinor: 5_250,
    });
    expect(result.assessment).toMatchObject({
      refundedGrossMinor: 5_250,
      refundedProductMinor: 5_000,
      refundedFeeMinor: 250,
    });
    expect(result.assessment?.metadata).toEqual({});
  });

  test('full refund on an exempt assessment reconciles product refund and withholds credits', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'organization_auto_top_up',
      invoiceId: 'in_exempt_refunded',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      organizationId: 'org_1',
      stripeCustomerId: 'cus_1',
      deps: deps(store, {
        findEffectiveExemption: async () => ({ id: 'exempt_1', isExempt: true }),
      }),
    });
    expect(prepared.outcome).toBe('exempt');
    await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: prepared.assessmentKey,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 5_000,
      unresolved: false,
      now: ACTIVATION,
    });

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: 'in_exempt_refunded',
        amount_paid: 5_000,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          type: 'org-auto-topup',
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '5000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: 'ch_exempt_refunded',
      kiloUserId: 'user_1',
      organizationId: 'org_1',
      flow: 'organization_auto_top_up',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: false,
      principalMinor: 0,
      chargedFeeMinor: 0,
      grossPaidMinor: 5_000,
    });
    expect(result.assessment).toMatchObject({
      outcome: 'exempt',
      settledProductMinor: 5_000,
      refundedProductMinor: 5_000,
      refundedFeeMinor: 0,
      refundedGrossMinor: 5_000,
    });
  });

  test('partial refund recorded before auto-top-up settlement withholds the refunded gross', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_partial_refunded',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    await attachPreparedAutoTopUpInvoiceFee({
      prepared,
      deps: deps(store, { createInvoiceItem: async () => ({ id: 'ii_partial' }) }),
    });
    await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: prepared.assessmentKey,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 2_000,
      unresolved: true,
      now: ACTIVATION,
    });

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: 'in_partial_refunded',
        amount_paid: 5_250,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          type: 'auto-topup',
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '5000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: 'ch_partial_refunded',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 3_000,
      chargedFeeMinor: 250,
      grossPaidMinor: 5_250,
    });
    expect(result.assessment).toMatchObject({
      refundedGrossMinor: 2_000,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      metadata: { refund_allocation_unresolved: true },
    });
  });

  test('fee-only refund recorded before auto-top-up settlement still credits principal', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_fee_only_refunded',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    await attachPreparedAutoTopUpInvoiceFee({
      prepared,
      deps: deps(store, { createInvoiceItem: async () => ({ id: 'ii_fee_only' }) }),
    });
    await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: prepared.assessmentKey,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 250,
      unresolved: true,
      metadata: {
        [SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS]: {
          cn_fee_only_before: {
            grossMinor: 250,
            productMinor: 0,
            feeMinor: 250,
            complete: true,
          },
        },
      },
      now: ACTIVATION,
    });

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: 'in_fee_only_refunded',
        amount_paid: 5_250,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          type: 'auto-topup',
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '5000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: 'ch_fee_only_refunded',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 5_000,
      chargedFeeMinor: 250,
      grossPaidMinor: 5_250,
    });
  });

  test('pre-settlement unresolved gross withholds the full refunded gross', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_credit_note_before_settlement',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    await attachPreparedAutoTopUpInvoiceFee({
      prepared,
      deps: deps(store, { createInvoiceItem: async () => ({ id: 'ii_credit_note_before' }) }),
    });
    await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: prepared.assessmentKey,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 5_000,
      unresolved: true,
      now: ACTIVATION,
    });

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: 'in_credit_note_before_settlement',
        amount_paid: 5_250,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          type: 'auto-topup',
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '5000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: 'ch_credit_note_before',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: false,
      principalMinor: 0,
      chargedFeeMinor: 250,
      grossPaidMinor: 5_250,
    });
  });

  test('pre-settlement complete product credit note allocation withholds the product principal', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_credit_note_before_allocated',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    await attachPreparedAutoTopUpInvoiceFee({
      prepared,
      deps: deps(store, {
        createInvoiceItem: async () => ({ id: 'ii_credit_note_before_allocated' }),
      }),
    });
    await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: prepared.assessmentKey,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 5_000,
      unresolved: true,
      metadata: {
        [SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS]: {
          cn_before_allocated: {
            grossMinor: 5_000,
            productMinor: 5_000,
            feeMinor: 0,
            complete: true,
          },
        },
      },
      now: ACTIVATION,
    });

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: 'in_credit_note_before_allocated',
        amount_paid: 5_250,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          type: 'auto-topup',
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '5000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: 'ch_credit_note_before_allocated',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: false,
      principalMinor: 0,
      chargedFeeMinor: 250,
      grossPaidMinor: 5_250,
    });
  });

  test('resolved fee-only refund above the charged fee withholds the unallocated excess', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_fee_only_resolved',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    await attachPreparedAutoTopUpInvoiceFee({
      prepared,
      deps: deps(store, { createInvoiceItem: async () => ({ id: 'ii_fee_only_resolved' }) }),
    });
    await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: prepared.assessmentKey,
      refundedProductMinor: 0,
      refundedFeeMinor: 250,
      refundedGrossMinor: 1_000,
      unresolved: false,
      now: ACTIVATION,
    });

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: 'in_fee_only_resolved',
        amount_paid: 5_250,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          type: 'auto-topup',
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '5000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: 'ch_fee_only_resolved',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 4_250,
      chargedFeeMinor: 250,
      grossPaidMinor: 5_250,
    });
  });

  test('full product credit note refund withholds credits without altering fee refunds', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_credit_note_refunded',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    await attachPreparedAutoTopUpInvoiceFee({
      prepared,
      deps: deps(store, { createInvoiceItem: async () => ({ id: 'ii_credit_note' }) }),
    });
    const invoice = {
      id: 'in_credit_note_refunded',
      amount_paid: 5_250,
      created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      metadata: {
        type: 'auto-topup',
        serviceFeeAssessmentKey: prepared.assessmentKey,
        serviceFeePrincipalMinor: '5000',
      },
      status_transitions: {
        finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        marked_uncollectible_at: null,
        paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        voided_at: null,
      },
      customer: 'cus_1',
    };

    const first = await settleTrustedAutoTopUpInvoice({
      invoice,
      chargeId: 'ch_credit_note_refunded',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(store),
    });
    expect(first.shouldCredit).toBe(true);

    await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: prepared.assessmentKey,
      refundedProductMinor: 5_000,
      refundedFeeMinor: 0,
      refundedGrossMinor: 0,
      unresolved: false,
      now: ACTIVATION,
    });

    const replay = await settleTrustedAutoTopUpInvoice({
      invoice,
      chargeId: 'ch_credit_note_refunded',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(store),
    });

    expect(replay).toMatchObject({
      shouldCredit: false,
      principalMinor: 0,
      chargedFeeMinor: 250,
      grossPaidMinor: 5_250,
    });
    expect(replay.assessment).toMatchObject({
      refundedProductMinor: 5_000,
      refundedFeeMinor: 0,
      refundedGrossMinor: 0,
    });
  });

  test('pre-settlement full charge refund withholds all top-up credits', async () => {
    const store = createMemoryAssessmentStore();
    const scenario = await prepareChargedCheckoutScenario(store, 'charge_full_refund');
    await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: scenario.assessmentKey,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 10_500,
      unresolved: true,
      now: ACTIVATION,
    });

    const result = await settleTrustedTopUpCharge({
      charge: scenario.charge,
      paymentIntent: scenario.paymentIntent,
      kiloUserId: 'user_1',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: false,
      principalMinor: 0,
      chargedFeeMinor: 500,
      grossPaidMinor: 10_500,
    });
    expect(result.assessment).toMatchObject({
      refundedGrossMinor: 10_500,
      refundedProductMinor: 10_000,
      refundedFeeMinor: 500,
    });
    expect(result.assessment?.metadata).toEqual({});
  });

  test('pre-settlement partial charge refund withholds the full refunded gross', async () => {
    const store = createMemoryAssessmentStore();
    const scenario = await prepareChargedCheckoutScenario(store, 'charge_partial_refund');
    await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: scenario.assessmentKey,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 2_100,
      unresolved: true,
      now: ACTIVATION,
    });

    const result = await settleTrustedTopUpCharge({
      charge: scenario.charge,
      paymentIntent: scenario.paymentIntent,
      kiloUserId: 'user_1',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 7_900,
      chargedFeeMinor: 500,
      grossPaidMinor: 10_500,
    });
  });

  test('pre-settlement unresolved charge refund equal to the charged fee withholds that gross', async () => {
    const store = createMemoryAssessmentStore();
    const scenario = await prepareChargedCheckoutScenario(store, 'charge_fee_refund');
    await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: scenario.assessmentKey,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 500,
      unresolved: true,
      now: ACTIVATION,
    });

    const result = await settleTrustedTopUpCharge({
      charge: scenario.charge,
      paymentIntent: scenario.paymentIntent,
      kiloUserId: 'user_1',
      deps: deps(store),
    });

    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 9_500,
      chargedFeeMinor: 500,
      grossPaidMinor: 10_500,
    });
  });

  test('validation and update failures do not update or send missed alerts', async () => {
    const observed = createObservedAssessmentStore();
    const sendAlert = jest.fn(async () => undefined);
    const decision = await prepareServiceFeeAssessmentDecision({
      assessmentKey: 'checkout:atomic-conflict',
      flow: 'personal_top_up',
      currency: 'usd',
      eligibilityCreatedAt: ACTIVATION,
      eligibleSubtotalMinor: 10_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
    });
    await upsertServiceFeeAssessment({
      store: observed.store,
      decision,
      stripeIds: {
        stripeCustomerId: 'cus_1',
        stripeCheckoutFeeLineItemId: 'li_fee_conflict',
      },
    });
    observed.resetCounts();

    await expect(
      settleTrustedTopUpCharge({
        charge: {
          id: 'ch_atomic_conflict',
          amount: 10_500,
          created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          customer: 'cus_1',
        },
        paymentIntent: {
          id: 'pi_atomic_conflict',
          metadata: {
            serviceFeeAssessmentKey: decision.assessmentKey,
            serviceFeePrincipalMinor: '9999',
          },
          customer: 'cus_1',
        },
        kiloUserId: 'user_1',
        deps: deps(observed.store, { sendAlert }),
      })
    ).rejects.toThrow(/principal mismatch/);
    expect(observed.counts).toEqual({ transact: 1, find: 1, insert: 0, update: 0 });
    expect(sendAlert).not.toHaveBeenCalled();

    const missedObserved = createObservedAssessmentStore();
    const missedPrepared = await prepareTopUpCheckoutFee({
      flow: 'personal_top_up',
      principalMinor: 10_000,
      kiloUserId: 'user_1',
      deps: deps(missedObserved.store, { resolveTaxInput: async () => approvedTax() }),
    });
    await upsertServiceFeeAssessment({
      store: missedObserved.store,
      decision: missedPrepared.decision,
      stripeIds: { stripeCustomerId: 'cus_1' },
    });
    missedObserved.resetCounts();
    missedObserved.failUpdateOnce();
    const missedAlert = jest.fn(async () => undefined);

    await expect(
      settleTrustedTopUpCharge({
        charge: {
          id: 'ch_atomic_update_fail',
          amount: 10_500,
          created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          customer: 'cus_1',
        },
        paymentIntent: {
          id: 'pi_atomic_update_fail',
          metadata: {
            serviceFeeAssessmentKey: missedPrepared.assessmentKey,
            serviceFeePrincipalMinor: '10000',
          },
          customer: 'cus_1',
        },
        kiloUserId: 'user_1',
        deps: deps(missedObserved.store, { sendAlert: missedAlert }),
      })
    ).rejects.toThrow('update failed');
    expect(missedObserved.counts).toEqual({ transact: 1, find: 1, insert: 0, update: 1 });
    expect(missedAlert).not.toHaveBeenCalled();
  });
});

describe('paid-credit settlement terms', () => {
  test.each([undefined, 'legacy', 'one_year'])(
    'preserves captured %s terms rather than settlement clock',
    async terms => {
      const purchasedAt = new Date('2026-06-01T00:00:00.000Z');
      const result = await settleTrustedTopUpCharge({
        charge: {
          id: 'ch_policy',
          amount: 10_500,
          created: purchasedAt.getTime() / 1000,
          customer: 'cus_1',
        },
        paymentIntent: {
          id: 'pi_policy',
          customer: 'cus_1',
          metadata: { amountCents: '10000', ...(terms ? { paid_credit_policy: terms } : {}) },
        },
        deps: deps(createMemoryAssessmentStore(), { now: new Date('2030-01-01T00:00:00.000Z') }),
      });
      expect(result.principalMinor).toBe(10_000);
      expect(result.paidCredit).toEqual({
        source: 'stripe',
        purchasedAt,
        terms: terms === 'one_year' ? 'one_year' : 'legacy',
      });
    }
  );

  test('keeps an invoice initiated under old terms legacy after later payment', async () => {
    const created = new Date('2026-06-01T00:00:00.000Z');
    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: 'in_old_policy',
        customer: 'cus_1',
        amount_paid: 5000,
        created: created.getTime() / 1000,
        status_transitions: {
          paid_at: new Date('2026-08-01T00:00:00.000Z').getTime() / 1000,
          finalized_at: null,
          marked_uncollectible_at: null,
          voided_at: null,
        },
        metadata: { serviceFeePrincipalMinor: '5000', paid_credit_policy: 'legacy' },
      },
      chargeId: 'ch_old_policy',
      flow: 'personal_auto_top_up',
      deps: deps(createMemoryAssessmentStore()),
    });
    expect(result.paidCredit).toEqual({
      source: 'stripe',
      purchasedAt: new Date('2026-08-01T00:00:00.000Z'),
      terms: 'legacy',
    });
    expect(result.principalMinor).toBe(5000);
  });

  test('unusable paid_at and created record the grant at the settlement clock', async () => {
    const store = createMemoryAssessmentStore();
    const prepared = await prepareAutoTopUpInvoiceFee({
      flow: 'personal_auto_top_up',
      invoiceId: 'in_no_paid_at',
      principalMinor: 5_000,
      kiloUserId: 'user_1',
      stripeCustomerId: 'cus_1',
      deps: deps(store, { resolveTaxInput: async () => approvedTax() }),
    });
    await attachPreparedAutoTopUpInvoiceFee({
      prepared,
      deps: deps(store, { createInvoiceItem: async () => ({ id: 'ii_no_paid_at' }) }),
    });

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: 'in_no_paid_at',
        customer: 'cus_1',
        amount_paid: 5_250,
        created: 0,
        status_transitions: {
          paid_at: 0,
          finalized_at: null,
          marked_uncollectible_at: null,
          voided_at: null,
        },
        metadata: {
          type: 'auto-topup',
          serviceFeeAssessmentKey: prepared.assessmentKey,
          serviceFeePrincipalMinor: '5000',
        },
      },
      chargeId: 'ch_no_paid_at',
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: deps(store),
    });

    expect(result.paidCredit.purchasedAt).toEqual(ACTIVATION);
    expect(result.assessment?.settledAt).toBe(ACTIVATION.toISOString());
  });
});
