import 'server-only';

import { randomUUID } from 'node:crypto';

import type Stripe from 'stripe';
import type { PaidCreditGrant } from '@kilocode/web-shared/lib/paidCreditPolicy';

import {
  sendMissedServiceFeeAlert,
  type MissedServiceFeeAlertInput,
} from '@kilocode/web-shared/lib/service-fees/alerts';
import {
  markServiceFeeAssessmentCharged,
  markServiceFeeAssessmentMissed,
  prepareServiceFeeAssessmentDecision,
  sanitizeServiceFeeAssessmentMetadata,
  ServiceFeeAssessmentWriteConflictError,
  settleLoadedServiceFeeAssessment,
  summarizeServiceFeePreSettlementRefunds,
  upsertServiceFeeAssessment,
  type EffectiveExemptionLookup,
  type PendingServiceFeeSettlementTransition,
  type PreparedServiceFeeDecision,
  type ServiceFeeAssessmentRecord,
  type ServiceFeeAssessmentStore,
  type ServiceFeeStripeIds,
} from '@kilocode/web-shared/lib/service-fees/assessments';
import { calculateServiceFeeMinor } from '@kilocode/web-shared/lib/service-fees/calculation';
import {
  SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
  SERVICE_FEE_ASSESSMENT_METADATA_KEYS,
  SERVICE_FEE_DESCRIPTION,
  SERVICE_FEE_FAILURE_ACTIVATION_BOUNDARY,
  SERVICE_FEE_FAILURE_APPLICATION,
  SERVICE_FEE_FAILURE_MISSING_ASSESSMENT,
  SERVICE_FEE_FAILURE_PRINCIPAL_UNTRUSTED,
  SERVICE_FEE_VERSION,
} from '@kilocode/web-shared/lib/service-fees/constants';
import {
  buildServiceFeeCommercialMetadata,
  buildServiceFeeLineMetadata,
  isServiceFeeCheckoutLine,
} from '@kilocode/web-shared/lib/service-fees/stripe-lines';
import {
  resolveServiceFeeTaxInput,
  type ServiceFeeTaxInput,
  type ServiceFeeTaxPrincipal,
  type StripePriceTaxReader,
} from '@kilocode/web-shared/lib/service-fees/tax';
import {
  SERVICE_FEE_SUPPORTED_CURRENCY,
  type ServiceFeeCommercialMetadata,
  type ServiceFeeFlow,
  type ServiceFeeLineMetadata,
  type ServiceFeeOutcome,
} from '@kilocode/web-shared/lib/service-fees/types';
import {
  customerId,
  failureCodeFromUnknown,
  toIsoTimestamp,
  trimToNull,
  unixToDate,
} from '@kilocode/web-shared/lib/service-fees/values';
import {
  AUTO_TOP_UP_METADATA_TYPE,
  AUTO_TOP_UP_SETUP_METADATA_TYPE,
  ORG_AUTO_TOP_UP_METADATA_TYPE,
  ORG_AUTO_TOP_UP_SETUP_METADATA_TYPE,
} from '@kilocode/web-shared/lib/autoTopUpConstants';

export const SERVICE_FEE_ACTIVATION_BOUNDARY_WINDOW_SECONDS = 60;
export const KILO_OWNED_AUTO_TOP_UP_INVOICE_TYPES = [
  AUTO_TOP_UP_METADATA_TYPE,
  ORG_AUTO_TOP_UP_METADATA_TYPE,
] as const;

export {
  SERVICE_FEE_FAILURE_ACTIVATION_BOUNDARY,
  SERVICE_FEE_FAILURE_APPLICATION,
  SERVICE_FEE_FAILURE_MISSING_ASSESSMENT,
  SERVICE_FEE_FAILURE_PRINCIPAL_UNTRUSTED,
};

export type KiloOwnedAutoTopUpInvoiceType = (typeof KILO_OWNED_AUTO_TOP_UP_INVOICE_TYPES)[number];

export type CheckoutServiceFeeFlow =
  | 'personal_top_up'
  | 'organization_top_up'
  | 'personal_auto_top_up_setup'
  | 'organization_auto_top_up_setup'
  | 'personal_kilo_pass';

export type AutoTopUpInvoiceFlow = 'personal_auto_top_up' | 'organization_auto_top_up';

export type CheckoutSessionLike = {
  id: string;
  created: number;
  url?: string | null;
  line_items?: Pick<Stripe.ApiList<Stripe.LineItem>, 'data' | 'has_more'> | null;
};

export type CheckoutSessionCreateFn = (
  params: Stripe.Checkout.SessionCreateParams
) => Promise<CheckoutSessionLike>;

export type CheckoutLineItemListFn = (
  sessionId: string,
  params?: Stripe.Checkout.SessionListLineItemsParams
) => Promise<Pick<Stripe.ApiList<Stripe.LineItem>, 'data' | 'has_more'>>;

export type InvoiceItemCreateFn = (
  params: Stripe.InvoiceItemCreateParams
) => Promise<Pick<Stripe.InvoiceItem, 'id'>>;

export type TopUpPriceReader = {
  prices: {
    retrieve(
      id: string,
      params?: Stripe.PriceRetrieveParams
    ): Promise<Pick<Stripe.Price, 'id' | 'currency' | 'unit_amount' | 'tax_behavior'>>;
  };
};

export type ServiceFeeCheckoutDependencies = {
  store: ServiceFeeAssessmentStore;
  now?: Date;
  createAssessmentKey?: () => string;
  findEffectiveExemption?: EffectiveExemptionLookup;
  resolveTaxInput?: (params: {
    principal: ServiceFeeTaxPrincipal;
    stripe?: StripePriceTaxReader;
  }) => Promise<ServiceFeeTaxInput>;
  sendAlert?: (input: MissedServiceFeeAlertInput) => Promise<void>;
  stripe?: StripePriceTaxReader & Partial<TopUpPriceReader>;
  listCheckoutLineItems?: CheckoutLineItemListFn;
  expireCheckoutSession?: (sessionId: string) => Promise<unknown>;
  createInvoiceItem?: InvoiceItemCreateFn;
  retrieveCheckoutSessionCreated?: (paymentIntentId: string) => Promise<number | null>;
};

export type PreparedTopUpCheckoutFee = {
  assessmentKey: string;
  flow: CheckoutServiceFeeFlow;
  principalMinor: number;
  decision: PreparedServiceFeeDecision;
  outcome: ServiceFeeOutcome;
  expectedFeeMinor: number;
  checkoutLineItem?: Stripe.Checkout.SessionCreateParams.LineItem;
  commercialMetadata: ServiceFeeCommercialMetadata;
  failureCode?: string;
};

export type PreparedAutoTopUpInvoiceFee = {
  assessmentKey: string;
  flow: AutoTopUpInvoiceFlow;
  principalMinor: number;
  invoiceId: string;
  decision: PreparedServiceFeeDecision;
  outcome: ServiceFeeOutcome;
  expectedFeeMinor: number;
  feeInvoiceItem?: Stripe.InvoiceItemCreateParams;
  commercialMetadata: ServiceFeeCommercialMetadata;
  failureCode?: string;
};

export type TopUpSettlementResult = {
  principalMinor: number;
  chargedFeeMinor: number;
  grossPaidMinor: number;
  assessment: ServiceFeeAssessmentRecord | null;
  shouldCredit: boolean;
  paidCredit: PaidCreditGrant;
};

type FeeLineIdentity = {
  stripeCheckoutFeeLineItemId?: string;
  stripeFeePriceId?: string;
};

export function createCheckoutServiceFeeAssessmentKey(id: string = randomUUID()): string {
  return `checkout:${id}`;
}

export function createInvoiceServiceFeeAssessmentKey(invoiceId: string): string {
  return `invoice:${invoiceId}`;
}

export function isKiloOwnedAutoTopUpInvoice(
  invoice: Pick<Stripe.Invoice, 'metadata'> | { metadata?: Stripe.Metadata | null }
): boolean {
  const type = invoice.metadata?.type;
  if (!type) return false;
  return (KILO_OWNED_AUTO_TOP_UP_INVOICE_TYPES as readonly string[]).includes(type);
}

export function isWithinServiceFeeActivationBoundaryWindow(unixSeconds: number): boolean {
  return (
    Math.abs(unixSeconds - SERVICE_FEE_ACTIVATION_UNIX_SECONDS) <=
    SERVICE_FEE_ACTIVATION_BOUNDARY_WINDOW_SECONDS
  );
}

export function checkoutFeeDecisionDisagreesWithSessionCreated(params: {
  preparedOutcome: ServiceFeeOutcome;
  sessionCreatedUnixSeconds: number;
}): boolean {
  const sessionEligible = params.sessionCreatedUnixSeconds >= SERVICE_FEE_ACTIVATION_UNIX_SECONDS;
  if (params.preparedOutcome === 'pre_activation') {
    return sessionEligible;
  }
  if (params.preparedOutcome === 'pending') {
    return !sessionEligible;
  }
  return false;
}

export type FixedUsdPriceDetails = {
  unitAmount: number;
  taxBehavior: Stripe.Price.TaxBehavior | null;
};

export async function resolveFixedUsdPriceDetails(params: {
  stripe: TopUpPriceReader;
  priceId: string;
}): Promise<FixedUsdPriceDetails> {
  const price = await params.stripe.prices.retrieve(params.priceId);
  if (price.currency !== SERVICE_FEE_SUPPORTED_CURRENCY) {
    throw new Error(`top-up price ${params.priceId} must be usd, received ${price.currency}`);
  }
  if (typeof price.unit_amount !== 'number' || !Number.isSafeInteger(price.unit_amount)) {
    throw new Error(`top-up price ${params.priceId} must have a fixed usd unit_amount`);
  }
  if (price.unit_amount <= 0) {
    throw new Error(`top-up price ${params.priceId} unit_amount must be positive`);
  }
  return { unitAmount: price.unit_amount, taxBehavior: price.tax_behavior ?? null };
}

export async function resolveFixedUsdPriceUnitAmount(params: {
  stripe: TopUpPriceReader;
  priceId: string;
}): Promise<number> {
  const details = await resolveFixedUsdPriceDetails(params);
  return details.unitAmount;
}

export function buildTopUpServiceFeeCheckoutLineItem(params: {
  assessmentKey: string;
  feeMinor: number;
  taxInput: ServiceFeeTaxInput;
}): Stripe.Checkout.SessionCreateParams.LineItem {
  if (params.feeMinor <= 0) {
    throw new Error('positive service fee is required to build a checkout fee line');
  }

  const metadata = buildServiceFeeLineMetadata(params.assessmentKey);
  return {
    quantity: 1,
    price_data: {
      currency: SERVICE_FEE_SUPPORTED_CURRENCY,
      unit_amount: params.feeMinor,
      product_data: {
        name: SERVICE_FEE_DESCRIPTION,
        metadata,
      },
      ...(params.taxInput.taxBehavior ? { tax_behavior: params.taxInput.taxBehavior } : {}),
    },
  };
}

export function buildAutoTopUpServiceFeeInvoiceItem(params: {
  assessmentKey: string;
  invoiceId: string;
  customerId: string;
  feeMinor: number;
  taxInput: ServiceFeeTaxInput;
}): Stripe.InvoiceItemCreateParams {
  if (params.feeMinor <= 0) {
    throw new Error('positive service fee is required to build an invoice fee item');
  }

  return {
    customer: params.customerId,
    invoice: params.invoiceId,
    amount: params.feeMinor,
    currency: SERVICE_FEE_SUPPORTED_CURRENCY,
    description: SERVICE_FEE_DESCRIPTION,
    discountable: false,
    metadata: buildServiceFeeLineMetadata(params.assessmentKey),
    ...(params.taxInput.taxBehavior ? { tax_behavior: params.taxInput.taxBehavior } : {}),
  };
}

export function mergeServiceFeeCommercialMetadata(
  existing: Stripe.MetadataParam | null | undefined,
  commercial: ServiceFeeCommercialMetadata
): Stripe.MetadataParam {
  return {
    ...(existing ?? {}),
    ...commercial,
  };
}

export async function prepareTopUpCheckoutFee(params: {
  flow: CheckoutServiceFeeFlow;
  principalMinor: number;
  kiloUserId: string;
  organizationId?: string;
  stripeCustomerId?: string;
  taxPrincipal?: ServiceFeeTaxPrincipal;
  deps: ServiceFeeCheckoutDependencies;
}): Promise<PreparedTopUpCheckoutFee> {
  const now = params.deps.now ?? new Date();
  const assessmentKey = (
    params.deps.createAssessmentKey ?? createCheckoutServiceFeeAssessmentKey
  )();
  const commercialMetadata = buildServiceFeeCommercialMetadata({
    assessmentKey,
    flow: params.flow,
    principalMinor: params.principalMinor,
    organizationId: params.organizationId,
  });

  try {
    const decision = await prepareServiceFeeAssessmentDecision(
      {
        assessmentKey,
        flow: params.flow,
        currency: SERVICE_FEE_SUPPORTED_CURRENCY,
        eligibilityCreatedAt: now,
        eligibleSubtotalMinor: params.principalMinor,
        kiloUserId: params.kiloUserId,
        organizationId: params.organizationId,
        stripeCustomerId: params.stripeCustomerId,
      },
      { findEffectiveExemption: params.deps.findEffectiveExemption }
    );

    if (decision.outcome !== 'pending') {
      return {
        assessmentKey,
        flow: params.flow,
        principalMinor: params.principalMinor,
        decision,
        outcome: decision.outcome,
        expectedFeeMinor: decision.expectedFeeMinor,
        commercialMetadata,
      };
    }

    const resolveTax = params.deps.resolveTaxInput ?? resolveServiceFeeTaxInput;
    const taxInput = await resolveTax({
      principal: params.taxPrincipal ?? { kind: 'inline' },
      stripe: params.deps.stripe,
    });

    return {
      assessmentKey,
      flow: params.flow,
      principalMinor: params.principalMinor,
      decision,
      outcome: 'pending',
      expectedFeeMinor: decision.expectedFeeMinor,
      checkoutLineItem: buildTopUpServiceFeeCheckoutLineItem({
        assessmentKey,
        feeMinor: decision.expectedFeeMinor,
        taxInput,
      }),
      commercialMetadata,
    };
  } catch (error) {
    const failureCode = failureCodeFromUnknown(error, SERVICE_FEE_FAILURE_APPLICATION);
    const fallbackDecision = await safePrepareDecision({
      assessmentKey,
      flow: params.flow,
      principalMinor: params.principalMinor,
      kiloUserId: params.kiloUserId,
      organizationId: params.organizationId,
      stripeCustomerId: params.stripeCustomerId,
      now,
      findEffectiveExemption: params.deps.findEffectiveExemption,
    });
    return missedCheckoutPreparation({
      assessmentKey,
      flow: params.flow,
      principalMinor: params.principalMinor,
      decision: fallbackDecision,
      commercialMetadata,
      failureCode,
    });
  }
}

export async function createTopUpCheckoutSession(params: {
  prepared: PreparedTopUpCheckoutFee;
  buildSessionParams: (
    feeLineItem?: Stripe.Checkout.SessionCreateParams.LineItem
  ) => Stripe.Checkout.SessionCreateParams;
  createSession: CheckoutSessionCreateFn;
  deps: ServiceFeeCheckoutDependencies;
}): Promise<CheckoutSessionLike> {
  const firstParams = params.buildSessionParams(params.prepared.checkoutLineItem);
  const firstSession = await params.createSession(firstParams);
  return finalizeTopUpCheckoutSession({
    prepared: params.prepared,
    session: firstSession,
    attemptUnixSeconds: Math.floor((params.deps.now ?? new Date()).getTime() / 1000),
    buildSessionParams: params.buildSessionParams,
    createSession: params.createSession,
    deps: params.deps,
  });
}

export async function persistTopUpCheckoutSession(params: {
  prepared: PreparedTopUpCheckoutFee;
  session: CheckoutSessionLike;
  deps: ServiceFeeCheckoutDependencies;
  replacementFailureCode?: string;
}): Promise<ServiceFeeAssessmentRecord | null> {
  const identity = await resolveCheckoutFeeLineIdentity(params.session, params.deps);
  return persistPreparedAssessment({
    prepared: params.prepared,
    stripeIds: {
      stripeCustomerId: params.prepared.decision.stripeCustomerId,
      stripeCheckoutSessionId: params.session.id,
      ...identity,
    },
    eligibilityCreatedAt: new Date(params.session.created * 1000),
    deps: params.deps,
    replacementFailureCode: params.replacementFailureCode,
  });
}

export async function prepareAutoTopUpInvoiceFee(params: {
  flow: AutoTopUpInvoiceFlow;
  invoiceId: string;
  principalMinor: number;
  kiloUserId?: string;
  organizationId?: string;
  stripeCustomerId: string;
  invoiceCreated?: Date;
  taxPrincipal?: ServiceFeeTaxPrincipal;
  deps: ServiceFeeCheckoutDependencies;
}): Promise<PreparedAutoTopUpInvoiceFee> {
  const now = params.invoiceCreated ?? params.deps.now ?? new Date();
  const assessmentKey = createInvoiceServiceFeeAssessmentKey(params.invoiceId);
  const commercialMetadata = buildServiceFeeCommercialMetadata({
    assessmentKey,
    flow: params.flow,
    principalMinor: params.principalMinor,
    organizationId: params.organizationId,
  });

  try {
    const decision = await prepareServiceFeeAssessmentDecision(
      {
        assessmentKey,
        flow: params.flow,
        currency: SERVICE_FEE_SUPPORTED_CURRENCY,
        eligibilityCreatedAt: now,
        eligibleSubtotalMinor: params.principalMinor,
        kiloUserId: params.kiloUserId,
        organizationId: params.organizationId,
        stripeCustomerId: params.stripeCustomerId,
      },
      { findEffectiveExemption: params.deps.findEffectiveExemption }
    );

    if (decision.outcome !== 'pending') {
      await upsertServiceFeeAssessment({
        store: params.deps.store,
        decision,
        stripeIds: {
          stripeCustomerId: params.stripeCustomerId,
          stripeInvoiceId: params.invoiceId,
        },
        now,
      });
      return {
        assessmentKey,
        flow: params.flow,
        principalMinor: params.principalMinor,
        invoiceId: params.invoiceId,
        decision,
        outcome: decision.outcome,
        expectedFeeMinor: decision.expectedFeeMinor,
        commercialMetadata,
      };
    }

    const resolveTax = params.deps.resolveTaxInput ?? resolveServiceFeeTaxInput;
    const taxInput = await resolveTax({
      principal: params.taxPrincipal ?? { kind: 'inline' },
      stripe: params.deps.stripe,
    });

    await upsertServiceFeeAssessment({
      store: params.deps.store,
      decision,
      stripeIds: {
        stripeCustomerId: params.stripeCustomerId,
        stripeInvoiceId: params.invoiceId,
      },
      now,
    });

    return {
      assessmentKey,
      flow: params.flow,
      principalMinor: params.principalMinor,
      invoiceId: params.invoiceId,
      decision,
      outcome: 'pending',
      expectedFeeMinor: decision.expectedFeeMinor,
      feeInvoiceItem: buildAutoTopUpServiceFeeInvoiceItem({
        assessmentKey,
        invoiceId: params.invoiceId,
        customerId: params.stripeCustomerId,
        feeMinor: decision.expectedFeeMinor,
        taxInput,
      }),
      commercialMetadata,
    };
  } catch (error) {
    const failureCode = failureCodeFromUnknown(error, SERVICE_FEE_FAILURE_APPLICATION);
    const fallbackDecision = await safePrepareDecision({
      assessmentKey,
      flow: params.flow,
      principalMinor: params.principalMinor,
      kiloUserId: params.kiloUserId,
      organizationId: params.organizationId,
      stripeCustomerId: params.stripeCustomerId,
      now,
      findEffectiveExemption: params.deps.findEffectiveExemption,
    });
    return persistMissedInvoicePreparation({
      assessmentKey,
      flow: params.flow,
      principalMinor: params.principalMinor,
      invoiceId: params.invoiceId,
      decision: fallbackDecision,
      commercialMetadata,
      stripeCustomerId: params.stripeCustomerId,
      failureCode,
      deps: params.deps,
      now,
    });
  }
}

export async function attachPreparedAutoTopUpInvoiceFee(params: {
  prepared: PreparedAutoTopUpInvoiceFee;
  deps: ServiceFeeCheckoutDependencies;
}): Promise<ServiceFeeAssessmentRecord | null> {
  const now = params.deps.now ?? new Date();
  if (!params.prepared.feeInvoiceItem || params.prepared.outcome !== 'pending') {
    return params.deps.store.findByAssessmentKey(params.prepared.assessmentKey);
  }
  if (!params.deps.createInvoiceItem) {
    return persistMissedAfterPrepare({
      prepared: params.prepared,
      stripeIds: {
        stripeCustomerId: params.prepared.decision.stripeCustomerId,
        stripeInvoiceId: params.prepared.invoiceId,
      },
      deps: params.deps,
      failureCode: SERVICE_FEE_FAILURE_APPLICATION,
    });
  }

  try {
    const item = await params.deps.createInvoiceItem(params.prepared.feeInvoiceItem);
    return markServiceFeeAssessmentCharged({
      store: params.deps.store,
      assessmentKey: params.prepared.assessmentKey,
      chargedFeeMinor: params.prepared.expectedFeeMinor,
      stripeIds: {
        stripeCustomerId: params.prepared.decision.stripeCustomerId,
        stripeInvoiceId: params.prepared.invoiceId,
        stripeInvoiceFeeItemId: item.id,
      },
      now,
    });
  } catch (error) {
    return persistMissedAfterPrepare({
      prepared: params.prepared,
      stripeIds: {
        stripeCustomerId: params.prepared.decision.stripeCustomerId,
        stripeInvoiceId: params.prepared.invoiceId,
      },
      deps: params.deps,
      failureCode: failureCodeFromUnknown(error, SERVICE_FEE_FAILURE_APPLICATION),
    });
  }
}

export async function settleTrustedTopUpCharge(params: {
  charge: Pick<Stripe.Charge, 'id' | 'amount' | 'created' | 'customer'>;
  paymentIntent: Pick<Stripe.PaymentIntent, 'id' | 'metadata' | 'customer'>;
  kiloUserId?: string;
  organizationId?: string;
  flowHint?: ServiceFeeFlow;
  deps: ServiceFeeCheckoutDependencies;
}): Promise<TopUpSettlementResult> {
  const now = params.deps.now ?? new Date();
  const metadata = params.paymentIntent.metadata ?? {};
  const assessmentKey = trimToNull(metadata.serviceFeeAssessmentKey);
  const metadataPrincipal = parseMinor(metadata.serviceFeePrincipalMinor);
  const amountCentsPrincipal = parseMinor(metadata.amountCents);
  const grossPaidMinor = params.charge.amount;
  const paidCredit = stripePaidCreditGrant(metadata, params.charge.created);

  if (assessmentKey) {
    const settledOutcome = await params.deps.store.transact(async store => {
      const assessment = await store.findByAssessmentKey(assessmentKey);
      if (!assessment) return null;

      assertAssessmentMatchesCharge({
        assessment,
        paymentIntentId: params.paymentIntent.id,
        kiloUserId: params.kiloUserId,
        organizationId: params.organizationId,
        principalMinor: metadataPrincipal ?? assessment.eligibleSubtotalMinor,
      });

      const principalMinor = metadataPrincipal ?? assessment.eligibleSubtotalMinor;
      const plan = planPendingSettlement(assessment);
      const settled = await reconcileFullRefundAllocation({
        store,
        settled: await settleLoadedServiceFeeAssessment({
          store,
          assessment,
          settledAt: unixToDate(params.charge.created) ?? now,
          settledProductMinor: principalMinor,
          grossPaidMinor,
          chargedFeeMinor: plan.chargedFeeMinor,
          pendingTransition: plan.transition,
          stripeIds: {
            stripePaymentIntentId: params.paymentIntent.id,
            stripeChargeId: params.charge.id,
            stripeCustomerId: customerId(params.charge.customer) ?? assessment.stripeCustomerId,
          },
          now,
        }),
        now,
      });
      return { principalMinor, settled, alertOnCommit: plan.alertOnCommit };
    });

    if (!settledOutcome) {
      await alertMissed({
        assessmentKey,
        flow: params.flowHint ?? inferFlowFromMetadata(metadata, params.organizationId),
        kiloUserId: params.kiloUserId,
        organizationId: params.organizationId,
        stripePaymentIntentId: params.paymentIntent.id,
        stripeChargeId: params.charge.id,
        eligibleSubtotalMinor: metadataPrincipal ?? 0,
        expectedFeeMinor: 0,
        failureCode: SERVICE_FEE_FAILURE_MISSING_ASSESSMENT,
        deps: params.deps,
      });
      const principalMinor = metadataPrincipal ?? amountCentsPrincipal;
      return {
        principalMinor: principalMinor ?? 0,
        paidCredit,
        chargedFeeMinor: 0,
        grossPaidMinor,
        assessment: null,
        shouldCredit: principalMinor != null,
      };
    }

    if (settledOutcome.alertOnCommit) {
      await alertForRecord(settledOutcome.settled, params.deps);
    }

    const credit = settlementCredit({
      principalMinor: settledOutcome.principalMinor,
      settled: settledOutcome.settled,
    });
    return {
      principalMinor: credit.principalMinor,
      paidCredit,
      chargedFeeMinor: settledOutcome.settled.chargedFeeMinor,
      grossPaidMinor: settledOutcome.settled.grossPaidMinor,
      assessment: settledOutcome.settled,
      shouldCredit: credit.shouldCredit,
    };
  }

  let sessionCreated: number | null = null;
  if (params.deps.retrieveCheckoutSessionCreated) {
    try {
      sessionCreated = await params.deps.retrieveCheckoutSessionCreated(params.paymentIntent.id);
    } catch {
      sessionCreated = null;
    }
  }
  const createdUnix = sessionCreated ?? null;
  const isLegacyPreActivation =
    createdUnix != null && createdUnix < SERVICE_FEE_ACTIVATION_UNIX_SECONDS;

  if (isLegacyPreActivation) {
    return {
      principalMinor: params.charge.amount,
      paidCredit,
      chargedFeeMinor: 0,
      grossPaidMinor,
      assessment: null,
      shouldCredit: true,
    };
  }

  const trustedPrincipal = metadataPrincipal ?? amountCentsPrincipal;
  if (trustedPrincipal != null) {
    if (createdUnix == null || createdUnix >= SERVICE_FEE_ACTIVATION_UNIX_SECONDS) {
      await alertMissed({
        assessmentKey: `missing:${params.paymentIntent.id}`,
        flow: params.flowHint ?? inferFlowFromMetadata(metadata, params.organizationId),
        kiloUserId: params.kiloUserId,
        organizationId: params.organizationId,
        stripePaymentIntentId: params.paymentIntent.id,
        stripeChargeId: params.charge.id,
        eligibleSubtotalMinor: trustedPrincipal,
        expectedFeeMinor: 0,
        failureCode: SERVICE_FEE_FAILURE_MISSING_ASSESSMENT,
        deps: params.deps,
      });
    }
    return {
      principalMinor: trustedPrincipal,
      paidCredit,
      chargedFeeMinor: 0,
      grossPaidMinor,
      assessment: null,
      shouldCredit: true,
    };
  }

  await alertMissed({
    assessmentKey: `untrusted:${params.paymentIntent.id}`,
    flow: params.flowHint ?? inferFlowFromMetadata(metadata, params.organizationId),
    kiloUserId: params.kiloUserId,
    organizationId: params.organizationId,
    stripePaymentIntentId: params.paymentIntent.id,
    stripeChargeId: params.charge.id,
    eligibleSubtotalMinor: params.charge.amount,
    expectedFeeMinor: 0,
    failureCode: SERVICE_FEE_FAILURE_PRINCIPAL_UNTRUSTED,
    deps: params.deps,
  });

  return {
    principalMinor: 0,
    paidCredit,
    chargedFeeMinor: 0,
    grossPaidMinor,
    assessment: null,
    shouldCredit: false,
  };
}

export async function settleTrustedAutoTopUpInvoice(params: {
  invoice: Pick<
    Stripe.Invoice,
    'id' | 'amount_paid' | 'created' | 'metadata' | 'status_transitions' | 'customer'
  >;
  chargeId: string;
  kiloUserId?: string;
  organizationId?: string;
  flow: AutoTopUpInvoiceFlow;
  deps: ServiceFeeCheckoutDependencies;
}): Promise<TopUpSettlementResult> {
  const now = params.deps.now ?? new Date();
  const metadata = params.invoice.metadata ?? {};
  const assessmentKey =
    trimToNull(metadata.serviceFeeAssessmentKey) ??
    (params.invoice.id ? createInvoiceServiceFeeAssessmentKey(params.invoice.id) : null);
  const metadataPrincipal = parseMinor(metadata.serviceFeePrincipalMinor);
  const grossPaidMinor = params.invoice.amount_paid;
  const paidAt =
    unixToDate(params.invoice.status_transitions?.paid_at) ??
    unixToDate(params.invoice.created) ??
    now;
  const paidCredit = stripePaidCreditGrant(metadata, paidAt.getTime() / 1000);

  if (assessmentKey) {
    const settledOutcome = await params.deps.store.transact(async store => {
      const assessment = await store.findByAssessmentKey(assessmentKey);
      if (!assessment) return null;

      const principalMinor = metadataPrincipal ?? assessment.eligibleSubtotalMinor;
      const plan = planPendingSettlement(assessment);
      const settled = await reconcileFullRefundAllocation({
        store,
        settled: await settleLoadedServiceFeeAssessment({
          store,
          assessment,
          settledAt: paidAt,
          settledProductMinor: principalMinor,
          grossPaidMinor,
          chargedFeeMinor: plan.chargedFeeMinor,
          pendingTransition: plan.transition,
          stripeIds: {
            stripeInvoiceId: params.invoice.id,
            stripeChargeId: params.chargeId,
            stripeCustomerId: customerId(params.invoice.customer) ?? assessment.stripeCustomerId,
          },
          now,
        }),
        now,
      });
      return { principalMinor, settled, alertOnCommit: plan.alertOnCommit };
    });

    if (settledOutcome) {
      if (settledOutcome.alertOnCommit) {
        await alertForRecord(settledOutcome.settled, params.deps);
      }
      const settled = settledOutcome.settled;
      const credit = settlementCredit({
        principalMinor: settledOutcome.principalMinor,
        settled,
      });
      return {
        principalMinor: credit.principalMinor,
        paidCredit,
        chargedFeeMinor: settled.chargedFeeMinor,
        grossPaidMinor: settled.grossPaidMinor,
        assessment: settled,
        shouldCredit: credit.shouldCredit,
      };
    }
  }

  const invoiceCreated = params.invoice.created;
  if (invoiceCreated < SERVICE_FEE_ACTIVATION_UNIX_SECONDS) {
    return {
      principalMinor: params.invoice.amount_paid,
      paidCredit,
      chargedFeeMinor: 0,
      grossPaidMinor,
      assessment: null,
      shouldCredit: true,
    };
  }

  if (metadataPrincipal != null) {
    await alertMissed({
      assessmentKey: assessmentKey ?? `missing:${params.invoice.id}`,
      flow: params.flow,
      kiloUserId: params.kiloUserId,
      organizationId: params.organizationId,
      stripeInvoiceId: params.invoice.id,
      stripeChargeId: params.chargeId,
      eligibleSubtotalMinor: metadataPrincipal,
      expectedFeeMinor: 0,
      failureCode: SERVICE_FEE_FAILURE_MISSING_ASSESSMENT,
      deps: params.deps,
    });
    return {
      principalMinor: metadataPrincipal,
      paidCredit,
      chargedFeeMinor: 0,
      grossPaidMinor,
      assessment: null,
      shouldCredit: true,
    };
  }

  await alertMissed({
    assessmentKey: assessmentKey ?? `untrusted:${params.invoice.id}`,
    flow: params.flow,
    kiloUserId: params.kiloUserId,
    organizationId: params.organizationId,
    stripeInvoiceId: params.invoice.id,
    stripeChargeId: params.chargeId,
    eligibleSubtotalMinor: params.invoice.amount_paid,
    expectedFeeMinor: 0,
    failureCode: SERVICE_FEE_FAILURE_PRINCIPAL_UNTRUSTED,
    deps: params.deps,
  });

  return {
    principalMinor: 0,
    paidCredit,
    chargedFeeMinor: 0,
    grossPaidMinor,
    assessment: null,
    shouldCredit: false,
  };
}

function stripePaidCreditGrant(
  metadata: Stripe.Metadata,
  purchasedAtUnix: number
): PaidCreditGrant {
  const terms = metadata.paid_credit_policy;
  return {
    source: 'stripe',
    purchasedAt: new Date(purchasedAtUnix * 1000),
    terms: terms === 'one_year' ? 'one_year' : 'legacy',
  };
}

async function finalizeTopUpCheckoutSession(params: {
  prepared: PreparedTopUpCheckoutFee;
  session: CheckoutSessionLike;
  attemptUnixSeconds: number;
  buildSessionParams: (
    feeLineItem?: Stripe.Checkout.SessionCreateParams.LineItem
  ) => Stripe.Checkout.SessionCreateParams;
  createSession: CheckoutSessionCreateFn;
  deps: ServiceFeeCheckoutDependencies;
}): Promise<CheckoutSessionLike> {
  const nearBoundary = isWithinServiceFeeActivationBoundaryWindow(params.attemptUnixSeconds);
  const disagrees = checkoutFeeDecisionDisagreesWithSessionCreated({
    preparedOutcome: params.prepared.outcome,
    sessionCreatedUnixSeconds: params.session.created,
  });

  if (!nearBoundary || !disagrees) {
    await persistTopUpCheckoutSession({
      prepared: params.prepared,
      session: params.session,
      deps: params.deps,
    });
    return params.session;
  }

  if (params.deps.expireCheckoutSession) {
    try {
      await params.deps.expireCheckoutSession(params.session.id);
    } catch {
      // Replacement still proceeds; the original session is abandoned.
    }
  }

  const replacementPrepared = await prepareReplacementForSessionCreated({
    original: params.prepared,
    sessionCreatedUnixSeconds: params.session.created,
    deps: params.deps,
  });
  const replacementSession = await params.createSession(
    params.buildSessionParams(replacementPrepared.checkoutLineItem)
  );

  const replacementDisagrees = checkoutFeeDecisionDisagreesWithSessionCreated({
    preparedOutcome: replacementPrepared.outcome,
    sessionCreatedUnixSeconds: replacementSession.created,
  });

  if (replacementDisagrees) {
    const failOpen = await prepareFailOpenReplacement({
      original: params.prepared,
      deps: params.deps,
    });
    if (params.deps.expireCheckoutSession) {
      try {
        await params.deps.expireCheckoutSession(replacementSession.id);
      } catch {
        // Continue with a principal-only session.
      }
    }
    const failOpenSession = await params.createSession(params.buildSessionParams(undefined));
    await persistTopUpCheckoutSession({
      prepared: failOpen,
      session: failOpenSession,
      deps: params.deps,
      replacementFailureCode: SERVICE_FEE_FAILURE_ACTIVATION_BOUNDARY,
    });
    return failOpenSession;
  }

  await persistTopUpCheckoutSession({
    prepared: replacementPrepared,
    session: replacementSession,
    deps: params.deps,
  });
  return replacementSession;
}

async function prepareReplacementForSessionCreated(params: {
  original: PreparedTopUpCheckoutFee;
  sessionCreatedUnixSeconds: number;
  deps: ServiceFeeCheckoutDependencies;
}): Promise<PreparedTopUpCheckoutFee> {
  return prepareTopUpCheckoutFee({
    flow: params.original.flow,
    principalMinor: params.original.principalMinor,
    kiloUserId: params.original.decision.kiloUserId ?? '',
    organizationId: params.original.decision.organizationId ?? undefined,
    stripeCustomerId: params.original.decision.stripeCustomerId ?? undefined,
    deps: {
      ...params.deps,
      now: new Date(params.sessionCreatedUnixSeconds * 1000),
      createAssessmentKey: () => params.original.assessmentKey,
    },
  });
}

async function prepareFailOpenReplacement(params: {
  original: PreparedTopUpCheckoutFee;
  deps: ServiceFeeCheckoutDependencies;
}): Promise<PreparedTopUpCheckoutFee> {
  return {
    ...params.original,
    outcome: 'missed',
    checkoutLineItem: undefined,
    failureCode: SERVICE_FEE_FAILURE_ACTIVATION_BOUNDARY,
  };
}

async function persistPreparedAssessment(params: {
  prepared: PreparedTopUpCheckoutFee;
  stripeIds: ServiceFeeStripeIds;
  eligibilityCreatedAt: Date;
  deps: ServiceFeeCheckoutDependencies;
  replacementFailureCode?: string;
}): Promise<ServiceFeeAssessmentRecord | null> {
  const now = params.deps.now ?? new Date();
  const failureCode = params.replacementFailureCode ?? params.prepared.failureCode;

  try {
    const decision = {
      ...params.prepared.decision,
      eligibilityCreatedAt: toIsoTimestamp(params.eligibilityCreatedAt),
    };
    const record = await upsertServiceFeeAssessment({
      store: params.deps.store,
      decision,
      stripeIds: params.stripeIds,
      now,
    });

    if (failureCode) {
      const missed = await markServiceFeeAssessmentMissed({
        store: params.deps.store,
        assessmentKey: params.prepared.assessmentKey,
        failureCode,
        stripeIds: params.stripeIds,
        now,
      });
      await alertForRecord(missed, params.deps);
      return missed;
    }

    if (
      params.prepared.outcome === 'pending' &&
      params.prepared.checkoutLineItem &&
      params.stripeIds.stripeCheckoutFeeLineItemId
    ) {
      return markServiceFeeAssessmentCharged({
        store: params.deps.store,
        assessmentKey: params.prepared.assessmentKey,
        chargedFeeMinor: 0,
        stripeIds: params.stripeIds,
        now,
      });
    }

    return record;
  } catch (error) {
    await alertMissed({
      assessmentKey: params.prepared.assessmentKey,
      flow: params.prepared.flow,
      kiloUserId: params.prepared.decision.kiloUserId,
      organizationId: params.prepared.decision.organizationId,
      stripeCheckoutSessionId: params.stripeIds.stripeCheckoutSessionId,
      eligibleSubtotalMinor: params.prepared.principalMinor,
      expectedFeeMinor: params.prepared.expectedFeeMinor,
      failureCode: failureCodeFromUnknown(error, SERVICE_FEE_FAILURE_APPLICATION),
      deps: params.deps,
    });
    return null;
  }
}

async function persistMissedAfterPrepare(params: {
  prepared: Pick<
    PreparedTopUpCheckoutFee,
    'assessmentKey' | 'principalMinor' | 'decision' | 'expectedFeeMinor'
  >;
  stripeIds: ServiceFeeStripeIds;
  deps: ServiceFeeCheckoutDependencies;
  failureCode: string;
}): Promise<ServiceFeeAssessmentRecord | null> {
  const now = params.deps.now ?? new Date();
  try {
    await upsertServiceFeeAssessment({
      store: params.deps.store,
      decision: params.prepared.decision,
      stripeIds: params.stripeIds,
      now,
    });
    const missed = await markServiceFeeAssessmentMissed({
      store: params.deps.store,
      assessmentKey: params.prepared.assessmentKey,
      failureCode: params.failureCode,
      stripeIds: params.stripeIds,
      now,
    });
    await alertForRecord(missed, params.deps);
    return missed;
  } catch (error) {
    await alertMissed({
      assessmentKey: params.prepared.assessmentKey,
      flow: params.prepared.decision.flow,
      kiloUserId: params.prepared.decision.kiloUserId,
      organizationId: params.prepared.decision.organizationId,
      stripeInvoiceId: params.stripeIds.stripeInvoiceId,
      eligibleSubtotalMinor: params.prepared.principalMinor,
      expectedFeeMinor: params.prepared.expectedFeeMinor,
      failureCode: failureCodeFromUnknown(error, params.failureCode),
      deps: params.deps,
    });
    return null;
  }
}

async function persistMissedInvoicePreparation(params: {
  assessmentKey: string;
  flow: AutoTopUpInvoiceFlow;
  principalMinor: number;
  invoiceId: string;
  decision: PreparedServiceFeeDecision;
  commercialMetadata: ServiceFeeCommercialMetadata;
  stripeCustomerId: string;
  failureCode: string;
  deps: ServiceFeeCheckoutDependencies;
  now: Date;
}): Promise<PreparedAutoTopUpInvoiceFee> {
  try {
    await upsertServiceFeeAssessment({
      store: params.deps.store,
      decision: params.decision,
      stripeIds: {
        stripeCustomerId: params.stripeCustomerId,
        stripeInvoiceId: params.invoiceId,
      },
      now: params.now,
    });
    if (params.decision.expectedFeeMinor > 0) {
      const missed = await markServiceFeeAssessmentMissed({
        store: params.deps.store,
        assessmentKey: params.assessmentKey,
        failureCode: params.failureCode,
        stripeIds: {
          stripeCustomerId: params.stripeCustomerId,
          stripeInvoiceId: params.invoiceId,
        },
        now: params.now,
      });
      await alertForRecord(missed, params.deps);
    }
  } catch (error) {
    await alertMissed({
      assessmentKey: params.assessmentKey,
      flow: params.flow,
      kiloUserId: params.decision.kiloUserId,
      organizationId: params.decision.organizationId,
      stripeInvoiceId: params.invoiceId,
      eligibleSubtotalMinor: params.principalMinor,
      expectedFeeMinor: params.decision.expectedFeeMinor,
      failureCode: failureCodeFromUnknown(error, params.failureCode),
      deps: params.deps,
    });
  }

  return {
    assessmentKey: params.assessmentKey,
    flow: params.flow,
    principalMinor: params.principalMinor,
    invoiceId: params.invoiceId,
    decision: params.decision,
    outcome: params.decision.expectedFeeMinor > 0 ? 'missed' : params.decision.outcome,
    expectedFeeMinor: params.decision.expectedFeeMinor,
    commercialMetadata: params.commercialMetadata,
    failureCode: params.failureCode,
  };
}

function missedCheckoutPreparation(params: {
  assessmentKey: string;
  flow: CheckoutServiceFeeFlow;
  principalMinor: number;
  decision: PreparedServiceFeeDecision;
  commercialMetadata: ServiceFeeCommercialMetadata;
  failureCode: string;
}): PreparedTopUpCheckoutFee {
  return {
    assessmentKey: params.assessmentKey,
    flow: params.flow,
    principalMinor: params.principalMinor,
    decision: params.decision,
    outcome: params.decision.expectedFeeMinor > 0 ? 'missed' : params.decision.outcome,
    expectedFeeMinor: params.decision.expectedFeeMinor,
    commercialMetadata: params.commercialMetadata,
    failureCode: params.decision.expectedFeeMinor > 0 ? params.failureCode : undefined,
  };
}

async function safePrepareDecision(params: {
  assessmentKey: string;
  flow: ServiceFeeFlow;
  principalMinor: number;
  kiloUserId?: string;
  organizationId?: string;
  stripeCustomerId?: string;
  now: Date;
  findEffectiveExemption?: EffectiveExemptionLookup;
}): Promise<PreparedServiceFeeDecision> {
  try {
    return await prepareServiceFeeAssessmentDecision(
      {
        assessmentKey: params.assessmentKey,
        flow: params.flow,
        currency: SERVICE_FEE_SUPPORTED_CURRENCY,
        eligibilityCreatedAt: params.now,
        eligibleSubtotalMinor: params.principalMinor,
        kiloUserId: params.kiloUserId,
        organizationId: params.organizationId,
        stripeCustomerId: params.stripeCustomerId,
      },
      { findEffectiveExemption: params.findEffectiveExemption }
    );
  } catch {
    const eligibleSubtotalMinor =
      Number.isSafeInteger(params.principalMinor) && params.principalMinor >= 0
        ? params.principalMinor
        : 0;
    const expectedFeeMinor = calculateServiceFeeMinor(eligibleSubtotalMinor);
    return {
      assessmentKey: params.assessmentKey,
      version: SERVICE_FEE_VERSION,
      flow: params.flow,
      outcome: expectedFeeMinor > 0 ? 'pending' : 'zero_rounded',
      currency: SERVICE_FEE_SUPPORTED_CURRENCY,
      kiloUserId: params.kiloUserId ?? null,
      organizationId: params.organizationId ?? null,
      stripeCustomerId: params.stripeCustomerId ?? null,
      eligibilityCreatedAt: params.now.toISOString(),
      eligibleSubtotalMinor,
      expectedFeeMinor,
      chargedFeeMinor: 0,
      exemptionId: null,
      failureCode: null,
      metadata: {},
    };
  }
}

async function resolveCheckoutFeeLineIdentity(
  session: CheckoutSessionLike,
  deps: ServiceFeeCheckoutDependencies
): Promise<FeeLineIdentity> {
  const fromEmbedded = identifyFeeLine(session.line_items?.data ?? []);
  if (fromEmbedded.stripeCheckoutFeeLineItemId) {
    return fromEmbedded;
  }
  if (!deps.listCheckoutLineItems) {
    return {};
  }
  try {
    const page = await deps.listCheckoutLineItems(session.id, {
      limit: 100,
      expand: ['data.price.product'],
    });
    return identifyFeeLine(page.data);
  } catch {
    return {};
  }
}

function identifyFeeLine(lines: readonly Stripe.LineItem[]): FeeLineIdentity {
  const feeLine = lines.find(line => isServiceFeeCheckoutLine(line));
  if (!feeLine) return {};
  const price = feeLine.price;
  return {
    stripeCheckoutFeeLineItemId: feeLine.id,
    stripeFeePriceId: typeof price === 'string' ? price : (price?.id ?? undefined),
  };
}

function hasTrustedTopUpFeeLineIdentity(assessment: ServiceFeeAssessmentRecord): boolean {
  return Boolean(
    assessment.stripeCheckoutFeeLineItemId ||
    assessment.stripeInvoiceFeeItemId ||
    assessment.stripeInvoiceFeeLineItemId ||
    assessment.stripeFeePriceId
  );
}

function trustedObservedFeeMinor(assessment: ServiceFeeAssessmentRecord): number {
  return assessment.chargedFeeMinor > 0
    ? assessment.chargedFeeMinor
    : hasTrustedTopUpFeeLineIdentity(assessment)
      ? assessment.expectedFeeMinor
      : 0;
}

const MAX_FULL_REFUND_RECONCILE_ATTEMPTS = 4;

async function reconcileFullRefundAllocation(params: {
  store: ServiceFeeAssessmentStore;
  settled: ServiceFeeAssessmentRecord;
  now: Date;
}): Promise<ServiceFeeAssessmentRecord> {
  let settled = params.settled;
  for (let attempt = 0; ; attempt += 1) {
    const refundSummary = summarizeServiceFeePreSettlementRefunds(settled);
    if (
      !settled.settledAt ||
      settled.grossPaidMinor <= 0 ||
      refundSummary.effectiveGrossMinor < settled.grossPaidMinor
    ) {
      return settled;
    }
    const unresolvedKey = SERVICE_FEE_ASSESSMENT_METADATA_KEYS.REFUND_ALLOCATION_UNRESOLVED;
    const allocationChanged =
      settled.refundedProductMinor !== settled.settledProductMinor ||
      settled.refundedFeeMinor !== settled.chargedFeeMinor;
    const metadataChanged =
      refundSummary.hasPreSettlementSources ||
      settled.metadata[unresolvedKey] === true ||
      settled.metadata[
        SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CHARGE_REFUNDED_GROSS
      ] !== undefined ||
      settled.metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS] !==
        undefined;
    if (!allocationChanged && !metadataChanged) {
      return settled;
    }
    const nextMetadata = sanitizeServiceFeeAssessmentMetadata(settled.metadata);
    delete nextMetadata[unresolvedKey];
    delete nextMetadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CHARGE_REFUNDED_GROSS];
    delete nextMetadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS];
    try {
      return await params.store.update(
        settled.assessmentKey,
        {
          refundedGrossMinor: Math.max(
            settled.refundedGrossMinor,
            refundSummary.effectiveGrossMinor
          ),
          refundedProductMinor: settled.settledProductMinor,
          refundedFeeMinor: settled.chargedFeeMinor,
          ...(metadataChanged ? { metadata: nextMetadata } : {}),
          updatedAt: toIsoTimestamp(params.now),
        },
        {
          expectedMetadata: settled.metadata,
          expectedRefunds: {
            refundedProductMinor: settled.refundedProductMinor,
            refundedFeeMinor: settled.refundedFeeMinor,
            refundedGrossMinor: settled.refundedGrossMinor,
          },
        }
      );
    } catch (error) {
      if (
        !(error instanceof ServiceFeeAssessmentWriteConflictError) ||
        attempt >= MAX_FULL_REFUND_RECONCILE_ATTEMPTS - 1
      ) {
        throw error;
      }
      const refreshed = await params.store.findByAssessmentKey(settled.assessmentKey);
      if (!refreshed) throw error;
      settled = refreshed;
    }
  }
}

function withheldSettlementProductMinor(assessment: ServiceFeeAssessmentRecord): number {
  const settledProductMinor = Math.max(0, assessment.settledProductMinor);
  const refundSummary = summarizeServiceFeePreSettlementRefunds(assessment);
  const knownProductMinor = Math.min(
    settledProductMinor,
    Math.max(0, refundSummary.knownProductMinor)
  );
  const remainingProductMinor = Math.max(0, settledProductMinor - knownProductMinor);
  const unresolvedProductMinor = Math.min(
    remainingProductMinor,
    Math.max(0, refundSummary.unresolvedGrossMinor)
  );
  return knownProductMinor + unresolvedProductMinor;
}

function settlementCredit(params: {
  principalMinor: number;
  settled: ServiceFeeAssessmentRecord;
}): { principalMinor: number; shouldCredit: boolean } {
  const principalMinor = Math.max(0, params.principalMinor);
  const withheldProductMinor = withheldSettlementProductMinor(params.settled);
  const creditPrincipalMinor = Math.max(0, principalMinor - withheldProductMinor);
  return {
    principalMinor: creditPrincipalMinor,
    shouldCredit: !(principalMinor > 0 && creditPrincipalMinor === 0),
  };
}

function planPendingSettlement(assessment: ServiceFeeAssessmentRecord): {
  transition: PendingServiceFeeSettlementTransition | undefined;
  alertOnCommit: boolean;
  chargedFeeMinor: number;
} {
  if (assessment.outcome !== 'pending') {
    return {
      transition: undefined,
      alertOnCommit: false,
      chargedFeeMinor: assessment.outcome === 'charged' ? trustedObservedFeeMinor(assessment) : 0,
    };
  }
  const trustedObservedFee = trustedObservedFeeMinor(assessment);
  if (trustedObservedFee > 0) {
    return {
      transition: { outcome: 'charged', chargedFeeMinor: trustedObservedFee },
      alertOnCommit: false,
      chargedFeeMinor: trustedObservedFee,
    };
  }
  if (assessment.expectedFeeMinor > 0) {
    return {
      transition: { outcome: 'missed', failureCode: SERVICE_FEE_FAILURE_APPLICATION },
      alertOnCommit: true,
      chargedFeeMinor: 0,
    };
  }
  return { transition: undefined, alertOnCommit: false, chargedFeeMinor: 0 };
}

function assertAssessmentMatchesCharge(params: {
  assessment: ServiceFeeAssessmentRecord;
  paymentIntentId: string;
  kiloUserId?: string;
  organizationId?: string;
  principalMinor: number;
}): void {
  if (
    params.assessment.stripePaymentIntentId &&
    params.assessment.stripePaymentIntentId !== params.paymentIntentId
  ) {
    throw new Error(
      `service fee assessment ${params.assessment.assessmentKey} payment intent mismatch`
    );
  }
  if (params.organizationId && params.assessment.organizationId !== params.organizationId) {
    throw new Error(
      `service fee assessment ${params.assessment.assessmentKey} organization mismatch`
    );
  }
  if (
    params.kiloUserId &&
    params.assessment.kiloUserId &&
    params.assessment.kiloUserId !== params.kiloUserId
  ) {
    throw new Error(`service fee assessment ${params.assessment.assessmentKey} user mismatch`);
  }
  if (params.assessment.eligibleSubtotalMinor !== params.principalMinor) {
    throw new Error(`service fee assessment ${params.assessment.assessmentKey} principal mismatch`);
  }
}

function inferFlowFromMetadata(metadata: Stripe.Metadata, organizationId?: string): ServiceFeeFlow {
  const type = metadata.type;
  if (type === ORG_AUTO_TOP_UP_SETUP_METADATA_TYPE) return 'organization_auto_top_up_setup';
  if (type === AUTO_TOP_UP_SETUP_METADATA_TYPE) return 'personal_auto_top_up_setup';
  if (type === ORG_AUTO_TOP_UP_METADATA_TYPE) return 'organization_auto_top_up';
  if (type === AUTO_TOP_UP_METADATA_TYPE) return 'personal_auto_top_up';
  return organizationId ? 'organization_top_up' : 'personal_top_up';
}

async function alertForRecord(
  record: ServiceFeeAssessmentRecord,
  deps: ServiceFeeCheckoutDependencies
): Promise<void> {
  await alertMissed({
    assessmentKey: record.assessmentKey,
    flow: record.flow,
    kiloUserId: record.kiloUserId,
    organizationId: record.organizationId,
    stripeCheckoutSessionId: record.stripeCheckoutSessionId,
    stripeInvoiceId: record.stripeInvoiceId,
    stripePaymentIntentId: record.stripePaymentIntentId,
    stripeChargeId: record.stripeChargeId,
    eligibleSubtotalMinor: record.eligibleSubtotalMinor,
    expectedFeeMinor: record.expectedFeeMinor,
    failureCode: record.failureCode ?? SERVICE_FEE_FAILURE_APPLICATION,
    deps,
  });
}

type MissedServiceFeeAlertPayload = Omit<
  MissedServiceFeeAlertInput,
  'currency' | 'attemptedAt' | 'livemode'
> & { deps: ServiceFeeCheckoutDependencies };

async function alertMissed(params: MissedServiceFeeAlertPayload): Promise<void> {
  const sendAlert = params.deps.sendAlert ?? sendMissedServiceFeeAlert;
  await sendAlert({
    assessmentKey: params.assessmentKey,
    flow: params.flow,
    kiloUserId: params.kiloUserId,
    organizationId: params.organizationId,
    stripeCheckoutSessionId: params.stripeCheckoutSessionId,
    stripeInvoiceId: params.stripeInvoiceId,
    stripePaymentIntentId: params.stripePaymentIntentId,
    stripeChargeId: params.stripeChargeId,
    eligibleSubtotalMinor: params.eligibleSubtotalMinor,
    expectedFeeMinor: params.expectedFeeMinor,
    currency: SERVICE_FEE_SUPPORTED_CURRENCY,
    failureCode: params.failureCode,
    attemptedAt: params.deps.now ?? new Date(),
  });
}

function parseMinor(value: string | null | undefined): number | null {
  const raw = trimToNull(value);
  if (!raw) return null;
  if (!/^-?\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

export type { ServiceFeeLineMetadata };
