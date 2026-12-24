import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import 'server-only'; // This file imports the database and can therefore only be used on the server side.
import Stripe from 'stripe';
import {
  getStripeClient,
  invalidateStripePaymentMethodCache,
} from '@kilocode/web-shared/lib/stripe-client';
import { invalidatePaymentMethodInfoCache } from '@/lib/stripePaymentMethodInfo';
import {
  getStripeChargeInvoice,
  getStripeInvoiceChargeId,
} from '@kilocode/web-shared/lib/stripe-invoice-payments';
import { captureException } from '@sentry/nextjs';
import { db, auto_deleted_at, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { stripeSeatUpdateLockRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import type { User, PaymentMethod, Organization } from '@kilocode/db/schema';
import {
  credit_transactions,
  kilo_pass_audit_log,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_org_agreements,
  kilo_pass_scheduled_changes,
  kilo_pass_subscriptions,
  payment_methods,
  kilocode_users,
  auto_top_up_configs,
  organizations,
  kiloclaw_earlybird_purchases,
} from '@kilocode/db/schema';
import { and, desc, eq, inArray, isNull, ne, not, or, sql } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import type { FraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import { EmptyFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import { toNonNullish } from '@/lib/utils';
import {
  logExceptInTest,
  sentryLogger,
  warnExceptInTest,
} from '@kilocode/web-shared/lib/utils.server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  AUTO_TOP_UP_METADATA_TYPE,
  AUTO_TOP_UP_SETUP_METADATA_TYPE,
  AUTO_TOP_UP_THRESHOLD_DOLLARS,
  DEFAULT_ORG_AUTO_TOP_UP_AMOUNT_CENTS,
  ORG_AUTO_TOP_UP_METADATA_TYPE,
  ORG_AUTO_TOP_UP_SETUP_METADATA_TYPE,
  parseOrgAutoTopUpThresholdCents,
  STRIPE_CHECKOUT_TOP_UP_METADATA_TYPE,
  SYSTEM_AUTO_TOP_UP_USER_ID,
} from '@kilocode/web-shared/lib/autoTopUpConstants';
import { findUserByStripeCustomerId } from '@/lib/user';
import { findOrganizationByStripeCustomerId } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  bouncerAccountId,
  bouncerWireEventId,
  type CreditEvent,
  type StoreCreditEvent,
} from '@kilocode/web-shared/lib/bouncer/client';
import { chargeStanding } from '@kilocode/web-shared/lib/bouncer/charge-gate';
import { deliverBouncerCreditEventNow } from '@/lib/bouncer/dispatch-credit-event-outbox';
import {
  enqueueCreditEvent,
  reportChargeAttempted,
  type ChargeAttemptContext,
} from '@kilocode/web-shared/lib/bouncer/credit-events';
import {
  findOrganizationPayerFamily,
  type OrganizationPayerFamily,
} from '@kilocode/worker-utils/account-access';
import type { UnifiedInvoice } from '@/types/billing';
import type { StripeConfig } from '@kilocode/web-shared/lib/credits';
import { processTopUp } from '@kilocode/web-shared/lib/credits';
import type { PaidCreditGrant } from '@kilocode/web-shared/lib/paidCreditPolicy';
import { getPaidCreditTerms } from '@kilocode/web-shared/lib/paidCreditPolicy.server';
import {
  getOrganizationPaymentTrustMetadata,
  processTopupForOrganization,
  type OrganizationPaymentTrustMetadata,
} from '@/lib/organizations/organization-billing';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
import {
  STRIPE_SUB_QUERY_STRING_KEY,
  TOPUP_CANCELED_QUERY_STRING_KEY,
} from '@kilocode/web-shared/lib/organizations/constants';
import type { SubscriptionMetadata } from '@/lib/organizations/organization-seats';
import { handleSubscriptionEvent } from '@/lib/organizations/organization-seats';
import {
  handlePaidSeatCoverageChargeRefundEvent,
  handlePaidSeatCoverageCreditNoteEvent,
  handlePaidSeatCoverageDisputeByIdEvent,
  handlePaidSeatCoverageDisputeEvent,
  handlePaidSeatCoverageInvoiceEvent,
  handlePaidSeatCoverageSubscriptionEvent,
} from '@/lib/organizations/paid-seat-coverage';
import {
  handleKiloPassInvoicePaid,
  handleKiloPassSubscriptionEvent,
  handleKiloPassVoidedScheduledChangeInvoice,
} from '@/lib/kilo-pass/stripe-handlers';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassIssuanceItemKind,
  KiloPassScheduledChangeStatus,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  KILO_PASS_BONUS_LIKE_ITEM_KINDS,
  appendKiloPassAuditLog,
} from '@kilocode/web-shared/lib/kilo-pass/issuance';
import {
  getFundingStripeInvoiceIdForIssuance,
  recordPersonalStripeKiloPassAdversePayment,
} from '@kilocode/web-shared/lib/kilo-pass/adverse-payment';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import {
  KILO_PASS_TERMINAL_SCHEDULE_STATUSES,
  maybeMapStripeScheduleStatusToDb,
} from '@/lib/kilo-pass/scheduled-change-release';
import {
  classifyKiloPassInvoice,
  invoiceLooksLikeOrganizationKiloPass,
} from '@/lib/kilo-pass/stripe-invoice-classifier.server';
import {
  attachPreparedOrganizationKiloPassServiceFee,
  discardStagedOrganizationKiloPassServiceFeeItem,
  endPendingOrganizationKiloPassForTerminalInvoice,
  handleOrganizationKiloPassPaymentAdverseForInvoice,
  handleOrganizationKiloPassInvoicePaid,
  handleOrganizationKiloPassSubscriptionEvent,
  prepareOrganizationKiloPassSeatCapacityFee,
  resolveOrganizationKiloPassSubscriptionItem,
  stagePreparedOrganizationKiloPassServiceFeeItem,
  type OrganizationKiloPassSeatCapacityFeeDependencies,
  type OrganizationKiloPassSeatCapacityStripe,
  type PreparedOrganizationKiloPassSeatCapacityFee,
} from '@/lib/kilo-pass-org/stripe-adapter';
import {
  releaseCancellationSchedule,
  scheduleToReleaseBeforeSeatUpdate,
} from '@/lib/kilo-pass-org/cancellation-schedule';
import {
  handleKiloClawSubscriptionCreated,
  handleKiloClawSubscriptionUpdated,
  handleKiloClawSubscriptionDeleted,
  handleKiloClawScheduleEvent,
  handleKiloClawInvoicePaid,
} from '@/lib/kiloclaw/stripe-handlers';
import { enqueueImpactSaleReversalForCharge } from '@/lib/impact/affiliate-events';
import { markPersonalKiloPassReferralPaymentAdverse } from '@/lib/impact/kilo-pass-referrals';
import {
  ImpactReferralPaymentProvider,
  KiloPassOrgAgreementState,
  KiloPassOrgPurchaseChannel,
  KiloPassPaymentProvider,
} from '@kilocode/db/schema-types';
import { invoiceLooksLikeKiloClawByPriceId } from '@/lib/kiloclaw/stripe-invoice-classifier.server';
import {
  STRIPE_TEAMS_MONTHLY_PRICE_ID,
  STRIPE_TEAMS_ANNUAL_PRICE_ID,
  STRIPE_ENTERPRISE_MONTHLY_PRICE_ID,
  STRIPE_ENTERPRISE_ANNUAL_PRICE_ID,
} from '@kilocode/web-shared/lib/config.server';
import type {
  OrganizationPlan,
  BillingCycle,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  SEAT_PRICE_IDS,
  isPaidSeatInvoiceLine,
  isSeatLineItem,
} from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';
import { annualTotal, seatPrice } from '@kilocode/web-shared/lib/organizations/constants';
import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import { observeStripeEarlyFraudWarningCreated } from '@/lib/stripe/early-fraud-warning';
import { observeStripeDisputeCreated } from '@/lib/stripe/disputes';
import {
  createTopUpCheckoutSession,
  isKiloOwnedAutoTopUpInvoice,
  mergeServiceFeeCommercialMetadata,
  prepareTopUpCheckoutFee,
  resolveFixedUsdPriceDetails,
  settleTrustedAutoTopUpInvoice,
  settleTrustedTopUpCharge,
  type ServiceFeeCheckoutDependencies,
} from '@kilocode/web-shared/lib/service-fees/checkout';
import type { ServiceFeeAssessmentStore } from '@kilocode/web-shared/lib/service-fees/assessments';
import type { ServiceFeeTaxPrincipal } from '@kilocode/web-shared/lib/service-fees/tax';
import { createServiceFeeStores } from '@kilocode/web-shared/lib/service-fees/drizzle-store';
import { handleKiloPassInvoiceCreated } from '@/lib/service-fees/invoice-created';
import { getEffectiveOrganizationServiceFeeExemption } from '@kilocode/web-shared/lib/service-fees/organization-exemptions';
import {
  isServiceFeeOnlyRefundedCharge,
  observeServiceFeeChargeRefunded,
  observeServiceFeeCreditNote,
} from '@/lib/service-fees/refunds';
import {
  observeServiceFeeDisputeClosed,
  observeServiceFeeDisputeFundsWithdrawn,
} from '@/lib/service-fees/disputes';

type KiloClawChargeContext = {
  chargeId: string;
  invoiceId: string;
};

type AffiliateDisputeSaleKind = 'kiloclaw' | 'kilo-pass';

type StripeReference = string | { id: string } | null | undefined;

type AffiliateDisputeChargeContext = KiloClawChargeContext & {
  saleKind: AffiliateDisputeSaleKind;
};

function getAffiliateDisputeSaleKind(invoice: Stripe.Invoice): AffiliateDisputeSaleKind | null {
  if (invoiceLooksLikeKiloClawByPriceId(invoice)) {
    return 'kiloclaw';
  }

  if (classifyKiloPassInvoice(invoice) !== null) {
    return 'kilo-pass';
  }

  return null;
}

async function resolveAdverseChargeInvoice(
  chargeId: string,
  preFetchedCharge?: Stripe.Charge
): Promise<Stripe.Invoice | null> {
  const client = await getStripeClient();
  const charge = preFetchedCharge ?? (await client.charges.retrieve(chargeId));
  return getStripeChargeInvoice(client, charge);
}

/** Whether `invoice.paid` granted nothing because the payment was reversed at that moment. */
async function wereKiloPassCreditsWithheld(invoiceId: string): Promise<boolean> {
  const withheld = await db.query.kilo_pass_audit_log.findFirst({
    columns: { id: true },
    where: and(
      eq(kilo_pass_audit_log.stripe_invoice_id, invoiceId),
      eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BaseCreditsIssued),
      eq(kilo_pass_audit_log.result, KiloPassAuditLogResult.SkippedIdempotent),
      sql`${kilo_pass_audit_log.payload_json}->>'outcome' = 'adverse_payment_recorded'`
    ),
  });
  return withheld !== undefined;
}

async function restorePersonalKiloPassAfterWonDispute(
  eventId: string,
  disputeCharge: DisputeChargeWithInvoice | null
): Promise<void> {
  if (!disputeCharge) return;

  const client = await getStripeClient();
  const invoice = await getStripeChargeInvoice(client, disputeCharge);
  if (!invoice?.id || classifyKiloPassInvoice(invoice) !== 'personal') return;

  // Stripe does not send `invoice.paid` again, so the won dispute grants the credits
  // that event withheld. The handler issues each invoice's credits at most once.
  if (await wereKiloPassCreditsWithheld(invoice.id)) {
    await handleKiloPassInvoicePaid({ eventId, invoice, stripe: client });
  }

  const subscriptionReference = invoice.parent?.subscription_details?.subscription;
  const stripeSubscriptionId =
    typeof subscriptionReference === 'string'
      ? subscriptionReference
      : (subscriptionReference?.id ?? null);

  const subscriptionColumns = {
    id: kilo_pass_subscriptions.id,
    kiloUserId: kilo_pass_subscriptions.kilo_user_id,
    status: kilo_pass_subscriptions.status,
    cadence: kilo_pass_subscriptions.cadence,
  };

  let subscriptionRows = stripeSubscriptionId
    ? await db
        .select(subscriptionColumns)
        .from(kilo_pass_subscriptions)
        .where(
          and(
            eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubscriptionId),
            eq(kilo_pass_subscriptions.payment_provider, KiloPassPaymentProvider.Stripe)
          )
        )
        .limit(1)
    : [];

  if (subscriptionRows.length === 0) {
    const issuanceSubscriptionRows = await db
      .select({ subscriptionId: kilo_pass_issuances.kilo_pass_subscription_id })
      .from(kilo_pass_issuances)
      .where(eq(kilo_pass_issuances.stripe_invoice_id, invoice.id))
      .limit(1);
    const subscriptionId = issuanceSubscriptionRows[0]?.subscriptionId;
    if (!subscriptionId) return;
    subscriptionRows = await db
      .select(subscriptionColumns)
      .from(kilo_pass_subscriptions)
      .where(
        and(
          eq(kilo_pass_subscriptions.id, subscriptionId),
          eq(kilo_pass_subscriptions.payment_provider, KiloPassPaymentProvider.Stripe)
        )
      )
      .limit(1);
  }

  const subscription = subscriptionRows[0];
  if (!subscription || subscription.status !== 'active') return;

  const latestIssuanceRows = await db
    .select({
      id: kilo_pass_issuances.id,
      issueMonth: kilo_pass_issuances.issue_month,
      stripeInvoiceId: kilo_pass_issuances.stripe_invoice_id,
    })
    .from(kilo_pass_issuances)
    .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, subscription.id))
    .orderBy(desc(kilo_pass_issuances.issue_month))
    .limit(1);
  const latestIssuance = latestIssuanceRows[0];
  if (!latestIssuance) return;

  const fundingInvoiceId = await getFundingStripeInvoiceIdForIssuance(db, {
    subscriptionId: subscription.id,
    cadence: subscription.cadence,
    issueMonth: latestIssuance.issueMonth,
    stripeInvoiceId: latestIssuance.stripeInvoiceId,
  });
  if (fundingInvoiceId !== invoice.id) return;

  const userRow = await db.query.kilocode_users.findFirst({
    columns: { kilo_pass_threshold: true },
    where: eq(kilocode_users.id, subscription.kiloUserId),
  });
  if (!userRow || userRow.kilo_pass_threshold !== null) return;

  const baseItemRows = await db
    .select({
      amountUsd: kilo_pass_issuance_items.amount_usd,
      originalBaselineMicrodollarsUsed: credit_transactions.original_baseline_microdollars_used,
    })
    .from(kilo_pass_issuance_items)
    .innerJoin(
      credit_transactions,
      eq(credit_transactions.id, kilo_pass_issuance_items.credit_transaction_id)
    )
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, latestIssuance.id),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Base)
      )
    )
    .limit(1);
  const baseItem = baseItemRows[0];
  if (!baseItem || baseItem.originalBaselineMicrodollarsUsed === null) return;

  const bonusItemRows = await db
    .select({ id: kilo_pass_issuance_items.id })
    .from(kilo_pass_issuance_items)
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, latestIssuance.id),
        inArray(kilo_pass_issuance_items.kind, KILO_PASS_BONUS_LIKE_ITEM_KINDS)
      )
    )
    .limit(1);
  if (bonusItemRows.length > 0) return;

  const restoredThreshold =
    baseItem.originalBaselineMicrodollarsUsed + toMicrodollars(baseItem.amountUsd);

  await db
    .update(kilocode_users)
    .set({
      kilo_pass_threshold: sql`LEAST(${restoredThreshold}::bigint, ${kilocode_users.total_microdollars_acquired})`,
    })
    .where(
      and(
        eq(kilocode_users.id, subscription.kiloUserId),
        isNull(kilocode_users.kilo_pass_threshold)
      )
    );
}

async function getAffiliateDisputeChargeContext(
  chargeId: string,
  invoice: Stripe.Invoice | null
): Promise<AffiliateDisputeChargeContext | null> {
  if (!invoice) {
    return null;
  }

  const saleKind = getAffiliateDisputeSaleKind(invoice);
  if (!saleKind) {
    return null;
  }

  return {
    chargeId,
    invoiceId: invoice.id,
    saleKind,
  };
}

async function suspendOrganizationKiloPassForAdverseCharge(invoice: Stripe.Invoice | null) {
  if (invoice && invoiceLooksLikeOrganizationKiloPass(invoice)) {
    await handleOrganizationKiloPassPaymentAdverseForInvoice(invoice);
  }
}

function stripeReferenceId(reference: StripeReference): string | undefined {
  if (typeof reference === 'string') {
    return reference || undefined;
  }

  return reference?.id || undefined;
}

type BouncerCreditOwner = {
  userId: string;
  orgId: string | null;
  /** The organization family's established-organization answer; absent for a personal payer. */
  trustedOrganization?: boolean;
};

/**
 * Resolves the bouncer payer for a webhook charge or invoice: the metadata actor/org when present,
 * else the Stripe-customer mapping the dispute and early-fraud-warning observers use. An
 * organization payer is reported as the root organization of its family. Returns null when no owner
 * resolves, in which case callers skip the bouncer event.
 */
async function resolveBouncerCreditOwner(params: {
  kiloUserId?: string | null;
  organizationId?: string | null;
  customer?: StripeReference;
}): Promise<BouncerCreditOwner | null> {
  if (params.organizationId) {
    const organizationRow = params.kiloUserId
      ? null
      : (
          await db
            .select({ actorUserId: organizations.created_by_kilo_user_id })
            .from(organizations)
            .where(eq(organizations.id, params.organizationId))
            .limit(1)
        )[0];
    const actorUserId = params.kiloUserId ?? organizationRow?.actorUserId ?? null;
    if (!actorUserId) return null;
    const family = await findOrganizationPayerFamily(db, params.organizationId);
    return {
      userId: actorUserId,
      orgId: family?.payerRootOrganizationId ?? params.organizationId,
      trustedOrganization: family?.payerTrustedOrganization,
    };
  }
  if (params.kiloUserId) {
    return { userId: params.kiloUserId, orgId: null };
  }
  const customerId = stripeReferenceId(params.customer);
  if (!customerId) {
    return null;
  }
  const user = await findUserByStripeCustomerId(customerId);
  if (user) {
    return { userId: user.id, orgId: null };
  }
  const organization = await findOrganizationByStripeCustomerId(customerId);
  if (!organization?.created_by_kilo_user_id) return null;
  const family = await findOrganizationPayerFamily(db, organization.id);
  return {
    userId: organization.created_by_kilo_user_id,
    orgId: family?.payerRootOrganizationId ?? organization.id,
    trustedOrganization: family?.payerTrustedOrganization,
  };
}

/**
 * Whether the `invoice.paid` event reports this invoice's payment to bouncer. The
 * charge event reports every other payment, including Checkout top-ups, whose
 * invoice Stripe creates only as a receipt.
 */
function isReportedByInvoicePaid(invoice: Stripe.Invoice): boolean {
  return invoice.parent?.subscription_details != null || isKiloOwnedAutoTopUpInvoice(invoice);
}

/** A credit event without its payer: `reportWebhookCreditEvent` resolves the payer. */
type WebhookCreditEvent =
  Exclude<CreditEvent, StoreCreditEvent> extends infer Event
    ? Event extends CreditEvent
      ? Omit<Event, 'userId' | 'orgId'>
      : never
    : never;

/**
 * Resolves the payer and durably enqueues one webhook outcome to bouncer. The enqueue is a database
 * write, so a bouncer HTTP outage never fails the webhook; the cron drainer delivers later. A
 * database error propagates — the webhook route returns non-2xx and Stripe redelivers — so a
 * missing enqueue is never silently accepted. A payer that cannot be resolved at all is skipped
 * with a visible log: retrying would re-read the same absent owner forever. `fingerprintChargeId`
 * names a charge to read a missing card fingerprint from, best-effort.
 */
async function reportWebhookCreditEvent(
  owner: Parameters<typeof resolveBouncerCreditOwner>[0],
  event: WebhookCreditEvent,
  fingerprintChargeId?: string | null
): Promise<{ payer: BouncerCreditOwner; wireEventId: string } | null> {
  const payer = await resolveBouncerCreditOwner(owner).catch(error => {
    captureException(error, { tags: { source: 'bouncer_webhook_credit_event' } });
    throw error;
  });
  if (!payer) {
    warnExceptInTest('Bouncer webhook credit event has no resolvable payer; skipping', {
      eventType: event.type,
      eventId: event.eventId,
    });
    return null;
  }
  const cardFingerprint =
    event.cardFingerprint ??
    (fingerprintChargeId ? await bouncerCardFingerprintForChargeId(fingerprintChargeId) : null);
  // The transaction holds the user-row lock the enqueue's soft-delete check takes.
  await db.transaction(tx =>
    enqueueCreditEvent(tx, {
      ...event,
      cardFingerprint,
      userId: payer.userId,
      orgId: payer.orgId,
    })
  );
  return { payer, wireEventId: bouncerWireEventId(event.eventId) };
}

/** The card fingerprint of a charge, or null when the charge cannot be read. */
async function bouncerCardFingerprintForChargeId(chargeId: string): Promise<string | null> {
  try {
    const client = await getStripeClient();
    const charge = await client.charges.retrieve(chargeId);
    return charge.payment_method_details?.card?.fingerprint ?? null;
  } catch {
    return null;
  }
}

/** The card fingerprint of a payment method, or null when it cannot be read. */
async function bouncerCardFingerprintForPaymentMethodId(
  paymentMethodId: string
): Promise<string | null> {
  try {
    const client = await getStripeClient();
    const paymentMethod = await client.paymentMethods.retrieve(paymentMethodId);
    return paymentMethod.card?.fingerprint ?? null;
  } catch {
    return null;
  }
}

/**
 * Decline codes that mean the customer did not finish authentication. A retried 3DS challenge is
 * not a declined card, and counting it would reach bouncer's `card_testing` threshold of three
 * failures per payer in an hour and block a paying customer once that reason is enforced.
 * `authentication_failed` is a charge outcome reason; the others are payment intent error codes.
 */
const AUTHENTICATION_FAILURE_CODES: Record<string, true> = {
  authentication_failed: true,
  authentication_required: true,
  payment_intent_authentication_failure: true,
};

function isAuthenticationFailureCode(code: string | null | undefined): boolean {
  return code != null && AUTHENTICATION_FAILURE_CODES[code] === true;
}

/** True when a failed payment intent records an authentication failure rather than a decline. */
function isAuthenticationFailure(paymentIntent: Stripe.PaymentIntent): boolean {
  const error = paymentIntent.last_payment_error;
  return (
    isAuthenticationFailureCode(error?.code) || isAuthenticationFailureCode(error?.decline_code)
  );
}

/** True when a failed charge records an authentication failure rather than a declined card. */
function isAuthenticationFailureCharge(charge: Stripe.Charge): boolean {
  return (
    isAuthenticationFailureCode(charge.failure_code) ||
    isAuthenticationFailureCode(charge.outcome?.reason)
  );
}

/** Bounds each Stripe call the failure gate makes from a webhook. */
const CHARGE_GATE_STRIPE_TIMEOUT_MS = 5_000;

/** At most this many open sessions one declined charge expires. */
const CHARGE_GATE_MAX_EXPIRED_SESSIONS = 10;

/**
 * Expires the open checkout sessions behind a declined charge, so a card tester cannot keep cycling
 * cards inside one session. Stripe populates `payment_intent` only on payment-mode sessions, while
 * a subscription checkout (Kilo Pass, KiloClaw, seats, organization Kilo Pass) is found by its
 * customer instead; every checkout session this app creates sets `customer`, so the customer
 * lookup covers both modes. The payment-intent lookup stays as the fallback for a session created
 * without a customer. Best-effort: the caller logs and continues.
 */
async function expireOpenCheckoutSessionsForDeclinedCharge(params: {
  customerId: string | null;
  paymentIntentId: string | null;
}): Promise<void> {
  const client = await getStripeClient();
  if (params.customerId) {
    const listed = await client.checkout.sessions.list(
      {
        customer: params.customerId,
        status: 'open',
        limit: CHARGE_GATE_MAX_EXPIRED_SESSIONS,
      },
      { timeout: CHARGE_GATE_STRIPE_TIMEOUT_MS }
    );
    // In parallel and settled one by one: a session that closed meanwhile or a slow call cannot
    // keep the other sessions open, and the batch is bounded by one call's timeout.
    const expired = await Promise.allSettled(
      listed.data
        .filter(session => session.status === 'open')
        .map(session =>
          client.checkout.sessions.expire(session.id, { timeout: CHARGE_GATE_STRIPE_TIMEOUT_MS })
        )
    );
    const failed = expired.filter(result => result.status === 'rejected').length;
    if (failed > 0) {
      warnExceptInTest('Bouncer decline gate could not expire some open checkout sessions', {
        failed,
        listed: expired.length,
      });
    }
    return;
  }
  if (!params.paymentIntentId) return;
  const listed = await client.checkout.sessions.list(
    { payment_intent: params.paymentIntentId, limit: 1 },
    { timeout: CHARGE_GATE_STRIPE_TIMEOUT_MS }
  );
  const session = listed.data[0];
  if (session?.status !== 'open') return;
  await client.checkout.sessions.expire(session.id, { timeout: CHARGE_GATE_STRIPE_TIMEOUT_MS });
}

/**
 * After a decline is durably enqueued, sends it to bouncer now and asks for the failure-stage
 * verdict. A refusal expires the payer's open checkout sessions. Every step is best-effort and
 * bounded: an error is logged and the webhook still succeeds, so Stripe never retries because of
 * this gate.
 */
async function enforceDeclinedChargeStanding(params: {
  payer: BouncerCreditOwner;
  wireEventId: string;
  requestId: string;
  customerId: string | null;
  paymentIntentId: string | null;
}): Promise<void> {
  try {
    // The credit-event POST applies the payer standing before it answers, so the verdict below
    // sees this failure.
    if (!(await deliverBouncerCreditEventNow(params.wireEventId))) return;
    const verdict = await chargeStanding({
      stage: 'failure',
      requestId: params.requestId,
      accountId: bouncerAccountId(params.payer.userId, params.payer.orgId),
      userId: params.payer.userId,
      trustedOrganization: params.payer.trustedOrganization,
    });
    if (!verdict?.enforced) return;
    await expireOpenCheckoutSessionsForDeclinedCharge({
      customerId: params.customerId,
      paymentIntentId: params.paymentIntentId,
    });
  } catch (error) {
    warnExceptInTest('Bouncer decline gate could not expire the open checkout session', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Reports one declined charge attempt to bouncer as `charge.failed`.
 *
 * Stripe describes one attempt with up to two events: `charge.failed`, and
 * `payment_intent.payment_failed` for the payment intent behind it. Both carry the same charge id,
 * so the event id is derived from that charge and a second event for the same attempt counts once.
 * An attempt with no charge keeps its payment intent id. An attempt with neither id is skipped
 * with a visible log, so an enqueue is never keyed on an empty string.
 *
 * `cardFingerprint` is what the event itself carries. `fingerprintSource` names where to read a
 * fingerprint the event lacks; a `charge.failed` payload is the charge, so a second read of it
 * returns the same answer and it passes none. Without a fingerprint bouncer cannot count the card
 * ledger and files a `missing_card` review instead.
 *
 * After the durable enqueue, the attempt is delivered to bouncer immediately and the failure-stage
 * verdict is applied, so an enforced standing expires the open checkout sessions of the charge's
 * customer, whether the session is payment- or subscription-mode. A redelivered second event for
 * the same attempt finds the row already delivered and leaves the sessions alone.
 */
async function reportDeclinedCharge(params: {
  owner: Parameters<typeof resolveBouncerCreditOwner>[0];
  chargeId: string | null | undefined;
  paymentIntentId: string | null | undefined;
  occurredAt: Date;
  cardFingerprint: string | null;
  fingerprintSource?: {
    chargeId: string | null | undefined;
    paymentMethodId: string | null | undefined;
  };
}): Promise<void> {
  const chargeId = params.chargeId ?? null;
  const eventId = chargeId
    ? `charge:${chargeId}`
    : params.paymentIntentId
      ? `payment_intent:${params.paymentIntentId}`
      : null;
  if (!eventId) {
    warnExceptInTest('Bouncer declined charge has no charge or payment intent id; skipping');
    return;
  }
  const lookupChargeId = params.fingerprintSource?.chargeId ?? null;
  const cardFingerprint =
    params.cardFingerprint ??
    (lookupChargeId ? await bouncerCardFingerprintForChargeId(lookupChargeId) : null) ??
    (params.fingerprintSource?.paymentMethodId
      ? await bouncerCardFingerprintForPaymentMethodId(params.fingerprintSource.paymentMethodId)
      : null);
  const reported = await reportWebhookCreditEvent(params.owner, {
    type: 'charge.failed',
    eventId,
    occurredAt: params.occurredAt,
    cardFingerprint,
  });
  if (!reported) return;
  const paymentIntentId = params.paymentIntentId ?? null;
  await enforceDeclinedChargeStanding({
    payer: reported.payer,
    wireEventId: reported.wireEventId,
    requestId: chargeId ?? paymentIntentId ?? eventId,
    customerId: stripeReferenceId(params.owner.customer) ?? null,
    paymentIntentId,
  });
}

/**
 * Reports the bouncer `charge.attempted` for an organization seat change, right before the prorated
 * invoice is paid. The organization comes from the seat subscription metadata.
 */
async function reportSeatChangeAttempt(params: {
  subscription: Stripe.Subscription;
  amountCents: number;
  userId: string;
  ip?: string | null;
  ipCountry?: string | null;
  ja4?: string | null;
}): Promise<void> {
  const organizationId = params.subscription.metadata?.organizationId;
  if (!organizationId) {
    return;
  }
  const [organization] = await db
    .select({
      createdAt: organizations.created_at,
      usedMicrodollars: organizations.microdollars_used,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!organization) {
    return;
  }
  await reportChargeAttempted({
    flow: 'seats',
    userId: params.userId,
    orgId: organizationId,
    amountCents: params.amountCents,
    accountCreatedAt: organization.createdAt,
    accountUsedMicrodollars: organization.usedMicrodollars,
    ip: params.ip,
    ipCountry: params.ipCountry,
    ja4: params.ja4,
  });
}

if (!APP_URL) throw new Error('APP_URL constant is not set');

export async function isCardFingerprintEligibleForFreeCredits(
  fingerprint: string | null | undefined,
  kiloUserId: string
): Promise<boolean> {
  return (
    !!fingerprint &&
    (await db.query.payment_methods.findFirst({
      columns: { id: true },
      where: and(
        eq(payment_methods.stripe_fingerprint, fingerprint),
        ne(payment_methods.user_id, kiloUserId)
      ),
    })) === undefined
  );
}

export type StripeTopupMetadata = {
  type?: string;
  kiloUserId?: User['id'];
  organizationId?: Organization['id'] | null;
  /** The root organization of the payer's family, for an organization purchase. */
  rootOrganizationId?: Organization['id'];
  amountCents?: string;
  paid_credit_policy?: string;
  serviceFeeAssessmentKey?: string;
  serviceFeeVersion?: string;
  serviceFeeFlow?: string;
  serviceFeePrincipalMinor?: string;
  serviceFeeOrganizationId?: string;
};

function createStripeTopUpFeeDeps(client: Stripe): ServiceFeeCheckoutDependencies {
  const stores = createServiceFeeStores();
  return {
    store: stores.assessments,
    findEffectiveExemption: async (organizationId, at) =>
      getEffectiveOrganizationServiceFeeExemption({
        store: stores.exemptions,
        organizationId,
        at,
      }),
    stripe: client,
    listCheckoutLineItems: (sessionId, params) =>
      client.checkout.sessions.listLineItems(sessionId, params),
    expireCheckoutSession: sessionId => client.checkout.sessions.expire(sessionId),
    createInvoiceItem: itemParams => client.invoiceItems.create(itemParams),
    retrieveCheckoutSessionCreated: async paymentIntentId => {
      try {
        const listed = await client.checkout.sessions.list({
          payment_intent: paymentIntentId,
          limit: 1,
        });
        return listed.data[0]?.created ?? null;
      } catch {
        return null;
      }
    },
  };
}

async function lookupOrganizationKiloPassPurchaseChannel(
  organizationId: string
): Promise<'self_serve' | 'manual' | null> {
  const agreement = await db.query.kilo_pass_org_agreements.findFirst({
    columns: { purchase_channel: true },
    where: and(
      eq(kilo_pass_org_agreements.parent_organization_id, organizationId),
      ne(kilo_pass_org_agreements.state, KiloPassOrgAgreementState.Ended)
    ),
  });
  if (
    agreement?.purchase_channel === KiloPassOrgPurchaseChannel.SelfServe ||
    agreement?.purchase_channel === KiloPassOrgPurchaseChannel.Manual
  ) {
    return agreement.purchase_channel;
  }
  return null;
}

function metadataLooksStoreManaged(metadata: Stripe.Metadata | null | undefined): boolean {
  const provider = metadata?.paymentProvider ?? metadata?.payment_provider;
  return (
    provider === KiloPassPaymentProvider.AppStore || provider === KiloPassPaymentProvider.GooglePlay
  );
}

async function isKiloPassInvoiceStoreManaged(input: {
  invoice: Stripe.Invoice;
  subscription: Stripe.Subscription | null;
}): Promise<boolean> {
  if (
    metadataLooksStoreManaged(input.invoice.metadata) ||
    metadataLooksStoreManaged(input.invoice.parent?.subscription_details?.metadata) ||
    metadataLooksStoreManaged(input.subscription?.metadata)
  ) {
    return true;
  }

  const subscriptionId =
    input.subscription?.id ??
    stripeReferenceId(input.invoice.parent?.subscription_details?.subscription);
  if (!subscriptionId) {
    return false;
  }

  const row = await db.query.kilo_pass_subscriptions.findFirst({
    columns: { payment_provider: true },
    where: or(
      eq(kilo_pass_subscriptions.stripe_subscription_id, subscriptionId),
      eq(kilo_pass_subscriptions.provider_subscription_id, subscriptionId)
    ),
  });
  return Boolean(row && row.payment_provider !== KiloPassPaymentProvider.Stripe);
}

export async function ensurePaymentMethodStored(
  kiloUserId: string,
  paymentMethod: Stripe.PaymentMethod,
  headers: FraudDetectionHeaders = EmptyFraudDetectionHeaders,
  organizationId?: Organization['id'],
  options: { preserveExisting?: boolean } = {}
): Promise<PaymentMethod | null> {
  const { http_user_agent: _http_user_agent, ...headersWithoutUserAgent } = headers;

  // Check if fingerprint exists for other users
  const eligible_for_free_credits = await isCardFingerprintEligibleForFreeCredits(
    paymentMethod.card?.fingerprint,
    kiloUserId
  );

  const now = new Date().toISOString();
  const newPaymentMethod = {
    id: randomUUID(),
    ...headersWithoutUserAgent,
    ...asDbPaymentMethodProps(paymentMethod),
    user_id: kiloUserId,
    eligible_for_free_credits: eligible_for_free_credits,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    organization_id: organizationId ?? null, // Allow organization_id to be optional
  };

  try {
    if (options.preserveExisting) {
      // Replay recovery: fill in a missing row without reviving a deleted
      // payment method or overwriting details written by a newer event.
      const inserted = await db
        .insert(payment_methods)
        .values(newPaymentMethod)
        .onConflictDoNothing({
          target: [payment_methods.user_id, payment_methods.stripe_id],
        })
        .returning();
      if (inserted[0]) logExceptInTest('Payment method attached and saved');
      return inserted[0] ?? null;
    }

    const upserted = await db
      .insert(payment_methods)
      .values(newPaymentMethod)
      .onConflictDoUpdate({
        target: [payment_methods.user_id, payment_methods.stripe_id],
        set: {
          ...headersWithoutUserAgent,
          ...asDbPaymentMethodProps(paymentMethod),
          deleted_at: null,
          updated_at: now,
          organization_id: organizationId ?? sql`${payment_methods.organization_id}`,
        },
      })
      .returning();
    logExceptInTest('Payment method attached and saved');
    return upserted[0];
  } catch (error) {
    const context = {
      tags: { source: 'stripe_payment_method_storage' },
      extra: {
        kiloUserId,
        paymentMethodId: paymentMethod.id,
        paymentMethodType: paymentMethod.type,
        organizationId,
      },
    };
    const safeError = sanitizeErrorForTelemetry(error);
    captureException(safeError, context);
    if (process.env.NODE_ENV !== 'test')
      console.error('Error saving payment method for user ' + kiloUserId, safeError, context);
    return null;
  }
}

function asDbPaymentMethodProps(paymentMethod: Stripe.PaymentMethod) {
  return {
    stripe_data: paymentMethod,
    stripe_fingerprint: paymentMethod.card?.fingerprint ?? null,
    stripe_id: paymentMethod.id,
    type: paymentMethod.type,
    last4: paymentMethod.card?.last4 ?? null,
    brand: paymentMethod.card?.brand ?? null,
    three_d_secure_supported: paymentMethod.card?.three_d_secure_usage?.supported ?? null,
    funding: paymentMethod.card?.funding ?? null,
    regulated_status: paymentMethod.card?.regulated_status ?? null,
    address_line1_check_status: paymentMethod.card?.checks?.address_line1_check ?? null,
    postal_code_check_status: paymentMethod.card?.checks?.address_postal_code_check ?? null,
    name: paymentMethod.billing_details?.name ?? null,
    address_line1: paymentMethod.billing_details?.address?.line1 ?? null,
    address_line2: paymentMethod.billing_details?.address?.line2 ?? null,
    address_city: paymentMethod.billing_details?.address?.city ?? null,
    address_state: paymentMethod.billing_details?.address?.state ?? null,
    address_zip: paymentMethod.billing_details?.address?.postal_code ?? null,
    address_country: paymentMethod.billing_details?.address?.country ?? null,
  } satisfies Omit<typeof payment_methods.$inferInsert, 'user_id' | 'organization_id'>;
}

/**
 * Finds a User by their Stripe customer ID if the customer field is a string
 * @param customer - The customer field from a Stripe object (could be string or Stripe.Customer object)
 * @returns Promise<User | null> - The user if found, null otherwise
 */
async function findUserByStripeCustomer(
  customer: string | Stripe.Customer | Stripe.DeletedCustomer | null
): Promise<User | null> {
  if (typeof customer !== 'string') {
    return null;
  }

  return (
    (await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.stripe_customer_id, customer),
    })) || null
  );
}

/**
 * Handles the initial auto-top-up setup charge.
 * Saves the payment method, enables auto-top-up, and credits the initial payment.
 */
async function handleAutoTopUpSetup(
  user: User,
  paymentIntent: Stripe.PaymentIntent,
  creditAmountInCents: number,
  config: StripeConfig,
  emailAmounts: {
    serviceFeeCents?: number;
    grossPaidCents?: number;
    paidCredit?: PaidCreditGrant;
  } = {}
) {
  logExceptInTest(
    `Processing auto-topup-setup for user ${user.id} from payment intent ${paymentIntent.id}`
  );

  // Save the payment method for future auto-top-ups
  const paymentMethodId =
    typeof paymentIntent.payment_method === 'string'
      ? paymentIntent.payment_method
      : paymentIntent.payment_method?.id;

  if (!paymentMethodId) {
    sentryLogger('stripe', 'error')(
      'Missing auto top-up payment method despite setup_future_usage: "off_session"',
      {
        kilo_user_id: user.id,
        payment_intent_id: paymentIntent.id,
        ...config,
      }
    );
    throw new Error('Missing auto top-up payment method despite setup_future_usage: "off_session"');
  }

  const amountCents = paymentIntent.metadata.amountCents
    ? parseInt(paymentIntent.metadata.amountCents, 10)
    : 5000;

  // Credit the initial payment to the user's balance. The setup mutations run
  // inside the same transaction as the credit insert, and only when the payment
  // has not been recorded yet, so replays cannot re-enable disabled auto-top-up
  // or overwrite newer settings.
  const setupTopUpOk = await processTopUp(user, creditAmountInCents, config, {
    serviceFeeCents: emailAmounts.serviceFeeCents,
    grossPaidCents: emailAmounts.grossPaidCents,
    paidCredit: emailAmounts.paidCredit,
    // Lock the owner before the config row, matching account deletion and the
    // auto-top-up toggle and dispute writers. Credit expiration reconciliation
    // locks the same owner row inside this transaction.
    beforeCreditTransaction: async tx => {
      await tx
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, user.id))
        .for('no key update')
        .limit(1);
      await tx
        .select({ id: auto_top_up_configs.id })
        .from(auto_top_up_configs)
        .where(eq(auto_top_up_configs.owned_by_user_id, user.id))
        .for('update')
        .limit(1);
    },
    onCreditTransactionInserted: async tx => {
      await tx
        .insert(auto_top_up_configs)
        .values({
          owned_by_user_id: user.id,
          stripe_payment_method_id: paymentMethodId,
          amount_cents: amountCents,
          disabled_reason: null,
        })
        .onConflictDoUpdate({
          target: auto_top_up_configs.owned_by_user_id,
          set: {
            stripe_payment_method_id: paymentMethodId,
            amount_cents: amountCents,
            disabled_reason: null,
          },
          // `owned_by_user_id` uniqueness is enforced by a partial unique index.
          // Include the predicate so Postgres can match the conflict target.
          targetWhere: sql`${auto_top_up_configs.owned_by_user_id} IS NOT NULL`,
        });

      // Enable auto-top-up for the user
      await tx
        .update(kilocode_users)
        .set({
          auto_top_up_enabled: true,
        })
        .where(eq(kilocode_users.id, user.id));
    },
  });
  if (setupTopUpOk) {
    invalidatePaymentMethodInfoCache(paymentMethodId);
  } else {
    sentryLogger('stripe', 'info')('Auto-topup-setup already registered or failed to insert', {
      kilo_user_id: user.id,
      ...config,
    });
  }
}

async function handleOrgAutoTopUpSetup(
  organizationId: string,
  kiloUserId: string,
  paymentIntent: Stripe.PaymentIntent,
  config: StripeConfig,
  tx: DrizzleTransaction
) {
  logExceptInTest(
    `Processing org-auto-topup-setup for organization ${organizationId} from payment intent ${paymentIntent.id}`
  );

  const paymentMethodId =
    typeof paymentIntent.payment_method === 'string'
      ? paymentIntent.payment_method
      : paymentIntent.payment_method?.id;

  if (!paymentMethodId) {
    sentryLogger('stripe', 'error')(
      'Missing org auto top-up payment method despite setup_future_usage: "off_session"',
      {
        organizationId,
        payment_intent_id: paymentIntent.id,
        ...config,
      }
    );
    return;
  }

  const amountCents = paymentIntent.metadata.amountCents
    ? parseInt(paymentIntent.metadata.amountCents, 10)
    : DEFAULT_ORG_AUTO_TOP_UP_AMOUNT_CENTS;
  const thresholdCents = parseOrgAutoTopUpThresholdCents(
    paymentIntent.metadata.thresholdCents
      ? parseInt(paymentIntent.metadata.thresholdCents, 10)
      : undefined
  );

  await tx
    .insert(auto_top_up_configs)
    .values({
      owned_by_organization_id: organizationId,
      stripe_payment_method_id: paymentMethodId,
      amount_cents: amountCents,
      threshold_cents: thresholdCents,
      disabled_reason: null,
      created_by_user_id: kiloUserId,
    })
    .onConflictDoUpdate({
      target: auto_top_up_configs.owned_by_organization_id,
      set: {
        stripe_payment_method_id: paymentMethodId,
        amount_cents: amountCents,
        threshold_cents: thresholdCents,
        disabled_reason: null,
        created_by_user_id: kiloUserId,
      },
      targetWhere: sql`${auto_top_up_configs.owned_by_organization_id} IS NOT NULL`,
    });

  await tx
    .update(organizations)
    .set({
      auto_top_up_enabled: true,
    })
    .where(eq(organizations.id, organizationId));
}

function getSafeStripeChargeLogContext(charge: Stripe.Charge, paymentIntent: Stripe.PaymentIntent) {
  return {
    chargeId: charge.id,
    paymentIntentId: paymentIntent.id,
    customerId: stripeReferenceId(charge.customer) ?? null,
    paymentIntentType: paymentIntent.metadata.type ?? null,
  };
}

async function handleSuccessfulCharge(
  event: Stripe.ChargeSucceededEvent
): Promise<Stripe.PaymentIntent> {
  const paymentIntentUnion = toNonNullish(event.data.object.payment_intent);
  const paymentIntent =
    typeof paymentIntentUnion === 'string'
      ? await (
          await getStripeClient()
        ).paymentIntents.retrieve(paymentIntentUnion, { expand: ['payment_method'] })
      : paymentIntentUnion;

  await handleSuccessfulChargeWithPayment(event.data.object, paymentIntent);
  return paymentIntent;
}

export async function handleSuccessfulChargeWithPayment(
  charge: Stripe.Charge,
  paymentIntent: Stripe.PaymentIntent
) {
  // NOTE: (bmc) PLEASE NOTE this is called for ALL successful charges, including subscriptions and org purchases
  // the user topup flow and credit application stuff should only apply the charge is not from an organization
  const config: StripeConfig = { type: 'stripe', stripe_payment_id: charge.id };
  const client = await getStripeClient();
  const feeDeps = createStripeTopUpFeeDeps(client);

  const organizationId = paymentIntent.metadata.organizationId;
  const kiloUserId = paymentIntent.metadata.kiloUserId;

  // process organization top-ups if its an org toup first as the flow is much less complex
  if (organizationId) {
    // Only the two Checkout flows are credited here. An auto top-up invoice is credited by
    // `invoice.paid` under its charge id, so crediting its charge too would pay twice.
    if (
      paymentIntent.metadata.type !== STRIPE_CHECKOUT_TOP_UP_METADATA_TYPE &&
      paymentIntent.metadata.type !== ORG_AUTO_TOP_UP_SETUP_METADATA_TYPE
    ) {
      warnExceptInTest(
        'Organization charge is not a Checkout top-up; skipping credit.',
        getSafeStripeChargeLogContext(charge, paymentIntent)
      );
      return;
    }
    if (!kiloUserId) {
      sentryLogger('stripe', 'warning')('Org top-up missing kiloUserId in PaymentIntent metadata', {
        payment_intent_id: paymentIntent.id,
        charge_id: charge.id,
        organization_id: organizationId,
      });
      return;
    }
    logExceptInTest(
      `Processing top-up for organization ${organizationId} from charge ${charge.id}`
    );
    config.stripe_payment_id = paymentIntent.id;
    const settlement = await settleTrustedTopUpCharge({
      charge,
      paymentIntent,
      kiloUserId,
      organizationId,
      flowHint:
        paymentIntent.metadata.type === ORG_AUTO_TOP_UP_SETUP_METADATA_TYPE
          ? 'organization_auto_top_up_setup'
          : 'organization_top_up',
      deps: feeDeps,
    });
    if (!settlement.shouldCredit) {
      return;
    }
    const isOrgAutoTopUpSetup = paymentIntent.metadata.type === ORG_AUTO_TOP_UP_SETUP_METADATA_TYPE;
    const didInsertCreditTransaction = await processTopupForOrganization(
      kiloUserId,
      organizationId,
      settlement.principalMinor,
      config,
      {
        isAutoTopUp: isOrgAutoTopUpSetup,
        serviceFeeCents: settlement.chargedFeeMinor,
        grossPaidCents: settlement.grossPaidMinor,
        paidCredit: settlement.paidCredit,
        ...(isOrgAutoTopUpSetup
          ? {
              // Lock the owner before the config row, matching account deletion
              // and the org auto-top-up toggle and dispute writers. Credit
              // expiration reconciliation locks the same organization row.
              beforeCreditTransaction: async (tx: DrizzleTransaction) => {
                await tx
                  .select({ id: organizations.id })
                  .from(organizations)
                  .where(eq(organizations.id, organizationId))
                  .for('no key update')
                  .limit(1);
                await tx
                  .select({ id: auto_top_up_configs.id })
                  .from(auto_top_up_configs)
                  .where(eq(auto_top_up_configs.owned_by_organization_id, organizationId))
                  .for('update')
                  .limit(1);
              },
              onCreditTransactionInserted: async (tx: DrizzleTransaction) => {
                await handleOrgAutoTopUpSetup(
                  organizationId,
                  kiloUserId,
                  paymentIntent,
                  config,
                  tx
                );
              },
            }
          : {}),
      }
    );

    // Save payment method for organization (for future auto-top-ups). Replays
    // recover a missing row without reviving a deleted payment method or
    // overwriting newer details.
    const paymentMethodId =
      typeof paymentIntent.payment_method === 'string'
        ? paymentIntent.payment_method
        : paymentIntent.payment_method?.id;
    if (isOrgAutoTopUpSetup && paymentMethodId) {
      invalidatePaymentMethodInfoCache(paymentMethodId);
    }
    if (paymentMethodId) {
      const paymentMethod = await client.paymentMethods.retrieve(paymentMethodId);
      await ensurePaymentMethodStored(
        kiloUserId,
        paymentMethod,
        EmptyFraudDetectionHeaders,
        organizationId,
        { preserveExisting: !didInsertCreditTransaction }
      );
    }
    return;
  }
  const user = await findUserByStripeCustomerId(charge.customer as string);
  if (!user) {
    warnExceptInTest(
      'No user found for Stripe charge; skipping processing.',
      getSafeStripeChargeLogContext(charge, paymentIntent)
    );
    return;
  }

  // If this charge did not originate from our stripe-checkout-powered top-up flow,
  // check if it's an auto-topup-setup.
  if (!paymentIntent || paymentIntent.metadata.type !== STRIPE_CHECKOUT_TOP_UP_METADATA_TYPE) {
    // Auto-topup-setup is the initial $15 charge when user enables auto-top-up
    const isAutoTopUpSetup = paymentIntent?.metadata?.type === AUTO_TOP_UP_SETUP_METADATA_TYPE;

    // KiloClaw earlybird purchases are handled separately - not a credit top-up
    const isKiloclawEarlybird = paymentIntent?.metadata?.type === 'kiloclaw-earlybird';

    // Invoice-based auto-top-ups are handled by `invoice.payment_succeeded` webhook,
    // which has direct access to invoice metadata. Skip them here to avoid duplicate processing.
    const invoiceId =
      'invoice' in charge && typeof charge.invoice === 'string' ? charge.invoice : null;

    if (invoiceId) {
      // This charge is from an invoice payment. Auto-top-ups are handled by
      // `invoice.payment_succeeded` which has direct access to invoice metadata.
      // Skip processing here to avoid duplicate credit application.
      logExceptInTest(
        `Skipping invoice-based charge ${charge.id} in charge.succeeded - will be handled by invoice.payment_succeeded`
      );
    } else if (isAutoTopUpSetup) {
      const settlement = await settleTrustedTopUpCharge({
        charge,
        paymentIntent,
        kiloUserId: user.id,
        flowHint: 'personal_auto_top_up_setup',
        deps: feeDeps,
      });
      if (!settlement.shouldCredit) {
        return;
      }
      await handleAutoTopUpSetup(user, paymentIntent, settlement.principalMinor, config, {
        serviceFeeCents: settlement.chargedFeeMinor,
        grossPaidCents: settlement.grossPaidMinor,
        paidCredit: settlement.paidCredit,
      });
    } else if (isKiloclawEarlybird) {
      await recordKiloclawEarlybirdPurchase(user, charge);
    } else {
      // Unknown charge type - log warning but don't process
      warnExceptInTest(
        'Unknown charge type (not stripe-checkout-topup, not auto-topup-setup). Ignoring.',
        getSafeStripeChargeLogContext(charge, paymentIntent)
      );
    }
    return;
  }

  const settlement = await settleTrustedTopUpCharge({
    charge,
    paymentIntent,
    kiloUserId: user.id,
    flowHint: 'personal_top_up',
    deps: feeDeps,
  });
  if (!settlement.shouldCredit) {
    return;
  }
  const topUpOk = await processTopUp(user, settlement.principalMinor, config, {
    serviceFeeCents: settlement.chargedFeeMinor,
    grossPaidCents: settlement.grossPaidMinor,
    paidCredit: settlement.paidCredit,
  });
  if (!topUpOk) {
    sentryLogger('stripe', 'warning')('Ignoring already registered top-up', {
      kilo_user_id: user.id,
      ...config,
    });
  }
}

async function recordKiloclawEarlybirdPurchase(user: User, charge: Stripe.Charge) {
  const result = await db
    .insert(kiloclaw_earlybird_purchases)
    .values({
      user_id: user.id,
      stripe_charge_id: charge.id,
      amount_cents: charge.amount,
    })
    .onConflictDoNothing()
    .returning({ id: kiloclaw_earlybird_purchases.id });

  if (result.length > 0) {
    logExceptInTest(
      `Recorded kiloclaw-earlybird purchase for user ${user.id}, charge ${charge.id}`
    );
  } else {
    logExceptInTest(
      `Duplicate kiloclaw-earlybird charge skipped for user ${user.id}, charge ${charge.id}`
    );
  }
}

// old form: array limit 100, no hasMore; remove when every client pages.
export async function getStripeInvoices(
  stripeCustomerId: string,
  dateThreshold?: Date | null
): Promise<UnifiedInvoice[]> {
  const listParams: Stripe.InvoiceListParams = {
    customer: stripeCustomerId,
    limit: 100,
    expand: ['data.lines.data'],
  };

  if (dateThreshold) {
    listParams.created = {
      gte: Math.floor(dateThreshold.getTime() / 1000), // Convert to Unix timestamp
    };
  }

  const invoices = await (await getStripeClient()).invoices.list(listParams);
  const invoiceData: Stripe.Invoice[] = invoices.data;

  return mapStripeInvoicesToUnified(invoiceData);
}

function mapStripeInvoicesToUnified(invoices: Stripe.Invoice[]): UnifiedInvoice[] {
  return invoices.map(invoice => {
    // Classify as 'seats' if any line item has seats metadata or a known paid seat price ID
    const isSeatInvoice =
      invoice.lines?.data?.some(line => {
        const hasSeatsMetadata =
          line.metadata != null && Object.prototype.hasOwnProperty.call(line.metadata, 'seats');
        const hasSeatPriceId = isPaidSeatInvoiceLine(line);
        return hasSeatsMetadata || hasSeatPriceId;
      }) ?? false;

    const firstLineDescription = invoice.lines?.data?.[0]?.description || null;

    return {
      id: invoice.id || '',
      number: invoice.number,
      status: invoice.status || 'unknown',
      amount_due: invoice.amount_due || 0,
      currency: invoice.currency || 'usd',
      created: invoice.created || 0,
      hosted_invoice_url: invoice.hosted_invoice_url || null,
      invoice_pdf: invoice.invoice_pdf || null,
      invoice_type: isSeatInvoice ? 'seats' : 'topup',
      description: firstLineDescription,
    };
  });
}

export type StripeInvoicesPage = {
  entries: UnifiedInvoice[];
  hasMore: boolean;
  nextCursor: string | null;
};

export async function getStripeInvoicesPage(
  stripeCustomerId: string,
  dateThreshold?: Date | null,
  startingAfter?: string | null
): Promise<StripeInvoicesPage> {
  const listParams: Stripe.InvoiceListParams = {
    customer: stripeCustomerId,
    limit: 25,
    expand: ['data.lines.data'],
  };

  if (dateThreshold) {
    listParams.created = {
      gte: Math.floor(dateThreshold.getTime() / 1000), // Convert to Unix timestamp
    };
  }

  if (startingAfter) {
    listParams.starting_after = startingAfter;
  }

  const invoices = await (await getStripeClient()).invoices.list(listParams);
  const entries = mapStripeInvoicesToUnified(invoices.data);
  const lastInvoice = invoices.data[invoices.data.length - 1];

  // Tie the cursor to Stripe's own continuation signal. A full final page has
  // a last invoice but no next page, and advertising its id as a cursor makes
  // the caller fetch an empty page it can never end on.
  return {
    entries,
    hasMore: invoices.has_more,
    nextCursor: invoices.has_more ? (lastInvoice?.id ?? null) : null,
  };
}

async function handlePaymentMethodEvent(
  event:
    | Stripe.PaymentMethodAttachedEvent
    | Stripe.PaymentMethodDetachedEvent
    | Stripe.PaymentMethodUpdatedEvent
) {
  const paymentMethod = event.data.object;
  // Any payment method change invalidates the cached card details (and marks stale in-flight
  // lookups so they cannot repopulate the cache).
  invalidatePaymentMethodInfoCache(paymentMethod.id);
  if (event.type === 'payment_method.detached') {
    await db
      .update(payment_methods)
      .set({ ...auto_deleted_at })
      .where(eq(payment_methods.stripe_id, paymentMethod.id));
    const stripeCustomerId = stripeReferenceId(paymentMethod.customer);
    if (stripeCustomerId) invalidateStripePaymentMethodCache(stripeCustomerId);
    return;
  }

  const user = await findUserByStripeCustomer(paymentMethod.customer);
  if (!user) return;
  await ensurePaymentMethodStored(user.id, paymentMethod);
  // Attaching or updating a card changes the answer for this customer.
  invalidateStripePaymentMethodCache(user.stripe_customer_id);
}

type AutoTopUpOwner = { type: 'user'; id: string } | { type: 'organization'; id: string };
type DisputeChargeWithInvoice = Stripe.Charge & { invoice?: string | Stripe.Invoice | null };

async function releaseAutoTopUpAttemptLock(owner: AutoTopUpOwner): Promise<void> {
  if (owner.type === 'user') {
    await db
      .update(auto_top_up_configs)
      .set({ attempt_started_at: null })
      .where(eq(auto_top_up_configs.owned_by_user_id, owner.id));
    return;
  }

  await db
    .update(auto_top_up_configs)
    .set({ attempt_started_at: null })
    .where(eq(auto_top_up_configs.owned_by_organization_id, owner.id));
}

async function markAutoTopUpCompleted(owner: AutoTopUpOwner): Promise<void> {
  if (owner.type === 'user') {
    await db
      .update(auto_top_up_configs)
      .set({ last_auto_top_up_at: sql`NOW()`, attempt_started_at: null })
      .where(eq(auto_top_up_configs.owned_by_user_id, owner.id));
    return;
  }

  await db
    .update(auto_top_up_configs)
    .set({ last_auto_top_up_at: sql`NOW()`, attempt_started_at: null })
    .where(eq(auto_top_up_configs.owned_by_organization_id, owner.id));
}

async function syncStripeDisputeCaseFromWebhook(params: {
  eventId: string;
  eventCreated: number;
  dispute: Stripe.Dispute;
}): Promise<{ chargeId: string | undefined; disputeCharge: DisputeChargeWithInvoice | null }> {
  const chargeId = stripeReferenceId(params.dispute.charge);

  if (!chargeId) {
    await observeStripeDisputeCreated({
      eventId: params.eventId,
      eventCreated: params.eventCreated,
      dispute: params.dispute,
    });
    return { chargeId, disputeCharge: null };
  }

  const client = await getStripeClient();
  let disputeCharge: DisputeChargeWithInvoice;
  try {
    disputeCharge = await client.charges.retrieve(chargeId);
  } catch (error) {
    await observeStripeDisputeCreated({
      eventId: params.eventId,
      eventCreated: params.eventCreated,
      dispute: params.dispute,
    });
    throw error;
  }

  await observeStripeDisputeCreated({
    eventId: params.eventId,
    eventCreated: params.eventCreated,
    dispute: params.dispute,
    preFetchedCharge: disputeCharge,
  });

  return { chargeId, disputeCharge };
}

export async function processStripePaymentEventHook(event: Stripe.Event) {
  switch (event.type) {
    case 'checkout.session.completed':
      // no handling necessary now that we removed the hold
      break;

    // charge.succeeded is for one-time payments, like top-ups
    // this also actually gets called when the user first purchases a subscription as well
    case 'charge.succeeded': {
      const paymentIntent = await handleSuccessfulCharge(event);
      const charge = event.data.object;
      // One payment is reported once: a subscription or auto-top-up invoice is reported by the
      // `invoice.paid` case below, and every other charge (the top-up and auto-top-up setup
      // charges this handler credits) is reported here.
      const chargeInvoice = await getStripeChargeInvoice(await getStripeClient(), charge);
      if (!chargeInvoice || !isReportedByInvoicePaid(chargeInvoice)) {
        await reportWebhookCreditEvent(
          {
            kiloUserId: paymentIntent.metadata.kiloUserId,
            organizationId: paymentIntent.metadata.organizationId,
            customer: charge.customer,
          },
          {
            type: 'charge.succeeded',
            eventId: event.id,
            occurredAt: new Date(event.created * 1000),
            cardFingerprint: charge.payment_method_details?.card?.fingerprint,
            amountCents: charge.amount,
          }
        );
      }
      break;
    }

    case 'invoice.created': {
      const invoice = event.data.object;
      // Kilo-owned auto-top-up invoices attach their own fee before pay.
      // Skip without creating an assessment or attaching a second fee.
      if (isKiloOwnedAutoTopUpInvoice(invoice)) {
        break;
      }
      const client = await getStripeClient();
      try {
        const stores = createServiceFeeStores();
        await handleKiloPassInvoiceCreated({
          invoice,
          stripe: client,
          store: stores.assessments,
          deps: {
            findEffectiveExemption: async (organizationId, at) =>
              getEffectiveOrganizationServiceFeeExemption({
                store: stores.exemptions,
                organizationId,
                at,
              }),
            getOrganizationPurchaseChannel: lookupOrganizationKiloPassPurchaseChannel,
            isStoreManaged: isKiloPassInvoiceStoreManaged,
          },
        });
      } catch (error) {
        captureException(error, {
          tags: { source: 'kilo_pass_invoice_created_service_fee' },
          extra: {
            stripe_event_id: event.id,
            stripe_invoice_id: invoice.id,
          },
        });
      }
      break;
    }

    // Handle auto-topups via invoice.paid - this has direct access to invoice metadata.
    // invoice.paid is a superset of invoice.payment_succeeded per Stripe docs.
    case 'invoice.voided':
    case 'invoice.marked_uncollectible': {
      const invoice = event.data.object;
      if (invoiceLooksLikeOrganizationKiloPass(invoice)) {
        await endPendingOrganizationKiloPassForTerminalInvoice(invoice);
      }
      if (event.type === 'invoice.voided') {
        await handleKiloPassVoidedScheduledChangeInvoice({
          eventId: event.id,
          invoice,
        });
      }
      await handlePaidSeatCoverageInvoiceEvent({ invoice, eventCreated: event.created });
      break;
    }

    case 'invoice.paid': {
      const invoice = event.data.object;
      const client = await getStripeClient();

      // Bouncer: one `charge.succeeded` per invoice-backed payment (subscription invoices and
      // auto top-up invoices). A one-time checkout charge is reported by the `charge.succeeded`
      // case above, so gating on the invoice kind keeps one payment to one event.
      let settledInvoiceChargeId: string | null | undefined;
      const resolveSettledInvoiceChargeId = async (): Promise<string | null> => {
        if (settledInvoiceChargeId === undefined) {
          settledInvoiceChargeId = await getStripeInvoiceChargeId(client, invoice);
        }
        return settledInvoiceChargeId;
      };
      if (isReportedByInvoicePaid(invoice) && invoice.amount_paid > 0) {
        const subscriptionMetadata = invoice.parent?.subscription_details?.metadata;
        const invoiceChargeId = await resolveSettledInvoiceChargeId();
        await reportWebhookCreditEvent(
          {
            kiloUserId: invoice.metadata?.kiloUserId ?? subscriptionMetadata?.kiloUserId,
            organizationId:
              invoice.metadata?.organizationId ?? subscriptionMetadata?.organizationId,
            customer: invoice.customer,
          },
          {
            type: 'charge.succeeded',
            eventId: event.id,
            occurredAt: new Date(event.created * 1000),
            amountCents: invoice.amount_paid,
          },
          invoiceChargeId
        );
      }

      // Kilo Pass invoice.paid events should be routed to the Kilo Pass handler first.
      // If it is a Kilo Pass invoice, no other invoice.paid handler should run.
      const kiloPassInvoiceKind = classifyKiloPassInvoice(invoice);

      if (kiloPassInvoiceKind === 'organization') {
        await handleOrganizationKiloPassInvoicePaid({ invoice });
        await handlePaidSeatCoverageInvoiceEvent({ invoice, eventCreated: event.created });
        break;
      }

      if (kiloPassInvoiceKind === 'personal') {
        await handleKiloPassInvoicePaid({ eventId: event.id, invoice, stripe: client });
        break;
      }

      if (invoiceLooksLikeKiloClawByPriceId(invoice)) {
        await handleKiloClawInvoicePaid({ eventId: event.id, invoice });
        break;
      }

      // Handle auto-topup (user or organization)
      const isUserAutoTopup = invoice.metadata?.type === AUTO_TOP_UP_METADATA_TYPE;
      const isOrgAutoTopup = invoice.metadata?.type === ORG_AUTO_TOP_UP_METADATA_TYPE;

      if (isUserAutoTopup || isOrgAutoTopup) {
        const chargeId = await resolveSettledInvoiceChargeId();
        if (!chargeId) {
          throw new Error(`Paid auto-top-up invoice ${invoice.id} has no settled charge`);
        }

        const config: StripeConfig = { type: 'stripe', stripe_payment_id: chargeId };

        if (isUserAutoTopup) {
          const kiloUserId = invoice.metadata?.kiloUserId;
          if (!kiloUserId) break;

          const user = await db.query.kilocode_users.findFirst({
            where: eq(kilocode_users.id, kiloUserId),
          });
          if (!user) break;

          const traceId = invoice.metadata?.traceId ?? event.id;
          let processedSuccessfully = false;

          try {
            logExceptInTest(`Processing auto top-up for user ${user.id}`, {
              invoice_id: invoice.id,
              charge_id: chargeId,
              amount_paid: invoice.amount_paid,
              traceId,
            });

            const settlement = await settleTrustedAutoTopUpInvoice({
              invoice,
              chargeId,
              kiloUserId: user.id,
              flow: 'personal_auto_top_up',
              deps: createStripeTopUpFeeDeps(client),
            });
            if (!settlement.shouldCredit) {
              break;
            }

            const autoTopUpOk = await processTopUp(user, settlement.principalMinor, config, {
              isAutoTopUp: true,
              serviceFeeCents: settlement.chargedFeeMinor,
              grossPaidCents: settlement.grossPaidMinor,
              paidCredit: settlement.paidCredit,
            });

            if (!autoTopUpOk) {
              sentryLogger('stripe', 'info')('Auto top-up already registered (invoice fallback)', {
                kilo_user_id: user.id,
                invoice_id: invoice.id,
                charge_id: chargeId,
                traceId,
              });
            }

            processedSuccessfully = true;
          } catch (error) {
            sentryLogger('stripe', 'error')('Auto top-up webhook processing failed for user', {
              invoice_id: invoice.id,
              charge_id: chargeId,
              kilo_user_id: user.id,
              traceId,
              type: AUTO_TOP_UP_METADATA_TYPE,
              error: error instanceof Error ? error.message : String(error),
            });
            throw error;
          } finally {
            try {
              if (processedSuccessfully) {
                await markAutoTopUpCompleted({ type: 'user', id: user.id });
              } else {
                await releaseAutoTopUpAttemptLock({ type: 'user', id: user.id });
              }
            } catch (lockError) {
              captureException(lockError);
            }
          }
        } else {
          const organizationId = invoice.metadata?.organizationId;
          if (!organizationId) break;

          const traceId = invoice.metadata?.traceId ?? event.id;
          let processedSuccessfully = false;

          try {
            logExceptInTest(`Processing org auto top-up for organization ${organizationId}`, {
              invoice_id: invoice.id,
              charge_id: chargeId,
              amount_paid: invoice.amount_paid,
              traceId,
            });

            const autoTopUpConfig = await db.query.auto_top_up_configs.findFirst({
              where: eq(auto_top_up_configs.owned_by_organization_id, organizationId),
              columns: { created_by_user_id: true },
            });
            const initiatingUserId =
              autoTopUpConfig?.created_by_user_id ?? SYSTEM_AUTO_TOP_UP_USER_ID;
            const settlement = await settleTrustedAutoTopUpInvoice({
              invoice,
              chargeId,
              kiloUserId:
                initiatingUserId === SYSTEM_AUTO_TOP_UP_USER_ID ? undefined : initiatingUserId,
              organizationId,
              flow: 'organization_auto_top_up',
              deps: createStripeTopUpFeeDeps(client),
            });
            if (!settlement.shouldCredit) {
              break;
            }

            await processTopupForOrganization(
              initiatingUserId,
              organizationId,
              settlement.principalMinor,
              config,
              {
                isAutoTopUp: true,
                serviceFeeCents: settlement.chargedFeeMinor,
                grossPaidCents: settlement.grossPaidMinor,
                paidCredit: settlement.paidCredit,
              }
            );

            processedSuccessfully = true;
          } catch (error) {
            sentryLogger('stripe', 'error')(
              'Auto top-up webhook processing failed for organization',
              {
                invoice_id: invoice.id,
                charge_id: chargeId,
                organization_id: organizationId,
                traceId,
                type: ORG_AUTO_TOP_UP_METADATA_TYPE,
                error: error instanceof Error ? error.message : String(error),
              }
            );
            throw error;
          } finally {
            try {
              if (processedSuccessfully) {
                await markAutoTopUpCompleted({ type: 'organization', id: organizationId });
              } else {
                await releaseAutoTopUpAttemptLock({ type: 'organization', id: organizationId });
              }
            } catch (lockError) {
              captureException(lockError);
            }
          }
        }
        break;
      }

      await handlePaidSeatCoverageInvoiceEvent({ invoice, eventCreated: event.created });
      break;
    }

    case 'charge.dispute.created': {
      const dispute = event.data.object;
      const { chargeId, disputeCharge } = await syncStripeDisputeCaseFromWebhook({
        eventId: event.id,
        eventCreated: event.created,
        dispute,
      });

      // Bouncer: report the dispute against the payer the disputed charge resolved to.
      await reportWebhookCreditEvent(
        { customer: disputeCharge?.customer },
        {
          type: 'charge.disputed',
          eventId: event.id,
          occurredAt: new Date(event.created * 1000),
          cardFingerprint: disputeCharge?.payment_method_details?.card?.fingerprint ?? null,
          disputeId: dispute.id,
        }
      );

      if (!chargeId) {
        await handlePaidSeatCoverageDisputeEvent({
          charge: disputeCharge,
          eventCreated: event.created,
        });
        break;
      }

      const adverseInvoice = await resolveAdverseChargeInvoice(
        chargeId,
        disputeCharge ?? undefined
      );
      await handlePaidSeatCoverageDisputeEvent({
        charge: disputeCharge,
        eventCreated: event.created,
        invoice: adverseInvoice,
      });
      await suspendOrganizationKiloPassForAdverseCharge(adverseInvoice);
      await recordPersonalStripeKiloPassAdversePayment({
        db,
        invoice: adverseInvoice,
        eventId: event.id,
        eventType: event.type,
        adverseEvent: 'chargeback',
        stripeChargeId: chargeId,
        stripeDisputeId: dispute.id,
      });
      const affiliateDisputeCharge = await getAffiliateDisputeChargeContext(
        chargeId,
        adverseInvoice
      );
      if (!affiliateDisputeCharge) {
        break;
      }

      try {
        await enqueueImpactSaleReversalForCharge({
          stripeChargeId: affiliateDisputeCharge.chargeId,
          disputeId: dispute.id,
          amount: dispute.amount / 100,
          currency: dispute.currency,
          eventDate: new Date(dispute.created * 1000),
        });
      } catch (error) {
        sentryLogger('stripe', 'warning')(
          'Impact sale reversal enqueue failed for eligible sale dispute',
          {
            stripe_charge_id: affiliateDisputeCharge.chargeId,
            stripe_invoice_id: affiliateDisputeCharge.invoiceId,
            dispute_id: dispute.id,
            error: error instanceof Error ? error.message : String(error),
          }
        );
      }
      if (affiliateDisputeCharge.saleKind === 'kilo-pass') {
        await markPersonalKiloPassReferralPaymentAdverse({
          sourcePaymentId: affiliateDisputeCharge.invoiceId,
          paymentProvider: ImpactReferralPaymentProvider.Stripe,
          reason: 'chargeback',
          occurredAt: new Date(dispute.created * 1000),
        });
      }
      break;
    }

    case 'charge.dispute.updated':
    case 'charge.dispute.closed': {
      const dispute = event.data.object;
      if (event.type === 'charge.dispute.closed') {
        await observeServiceFeeDisputeClosed({
          store: createServiceFeeStores().assessments,
          dispute,
        });
      }
      const { disputeCharge } = await syncStripeDisputeCaseFromWebhook({
        eventId: event.id,
        eventCreated: event.created,
        dispute,
      });

      await handlePaidSeatCoverageDisputeEvent({
        charge: disputeCharge,
        eventCreated: event.created,
      });

      if (
        event.type === 'charge.dispute.closed' &&
        (dispute.status === 'won' || dispute.status === 'warning_closed')
      ) {
        await restorePersonalKiloPassAfterWonDispute(event.id, disputeCharge);
      }

      // Bouncer: a won dispute clears the payer's fraud history. `charge.dispute.closed` is the
      // canonical terminal event (Stripe also emits `charge.dispute.updated` for the same status
      // change), so reporting only on `closed` keeps one win to one event. Reuse the disputed
      // charge so the win repeats the same payer and card as `charge.disputed`.
      if (event.type === 'charge.dispute.closed' && dispute.status === 'won') {
        await reportWebhookCreditEvent(
          { customer: disputeCharge?.customer },
          {
            type: 'charge.dispute_won',
            eventId: event.id,
            occurredAt: new Date(event.created * 1000),
            cardFingerprint: disputeCharge?.payment_method_details?.card?.fingerprint ?? null,
            disputeId: dispute.id,
          }
        );
      }
      break;
    }

    case 'charge.refunded': {
      const charge = event.data.object;
      if (charge.amount_refunded <= 0) {
        break;
      }

      const client = await getStripeClient();
      const invoice = await getStripeChargeInvoice(client, charge);
      const feeRefund = await observeServiceFeeChargeRefunded({
        store: createServiceFeeStores().assessments,
        charge: { ...charge, invoice: invoice?.id ?? null },
        stripe: client,
      });
      const feeAssessment = feeRefund.assessment;
      const feeOnlyRefund =
        feeAssessment !== null &&
        (await isServiceFeeOnlyRefundedCharge({
          charge,
          chargedFeeMinor: feeAssessment.chargedFeeMinor,
          stripe: client,
        }));
      if (!feeOnlyRefund) {
        await suspendOrganizationKiloPassForAdverseCharge(invoice);
        await recordPersonalStripeKiloPassAdversePayment({
          db,
          invoice,
          eventId: event.id,
          eventType: event.type,
          adverseEvent: 'refund',
          fullyRefunded: charge.refunded,
          stripeChargeId: charge.id,
        });
        const referralAdverseCharge = await getAffiliateDisputeChargeContext(charge.id, invoice);
        if (referralAdverseCharge?.saleKind === 'kilo-pass') {
          await markPersonalKiloPassReferralPaymentAdverse({
            sourcePaymentId: referralAdverseCharge.invoiceId,
            paymentProvider: ImpactReferralPaymentProvider.Stripe,
            reason: 'refund',
            occurredAt: new Date(charge.created * 1000),
          });
        }
      }
      await handlePaidSeatCoverageChargeRefundEvent({
        invoice,
        eventCreated: event.created,
        stripe: client,
      });
      break;
    }

    case 'credit_note.created':
    case 'credit_note.updated': {
      const stripe = await getStripeClient();
      await observeServiceFeeCreditNote({
        store: createServiceFeeStores().assessments,
        creditNote: event.data.object,
        stripe,
      });
      await handlePaidSeatCoverageCreditNoteEvent({
        creditNote: event.data.object,
        eventCreated: event.created,
        stripe,
      });
      break;
    }

    case 'credit_note.voided': {
      const stripe = await getStripeClient();
      await handlePaidSeatCoverageCreditNoteEvent({
        creditNote: event.data.object,
        eventCreated: event.created,
        stripe,
      });
      break;
    }

    case 'charge.updated': {
      const charge = event.data.object;
      const isFraudMarked =
        charge.fraud_details?.user_report === 'fraudulent' ||
        charge.fraud_details?.stripe_report === 'fraudulent';
      if (!isFraudMarked) {
        break;
      }

      const client = await getStripeClient();
      const invoice = await getStripeChargeInvoice(client, charge);
      await suspendOrganizationKiloPassForAdverseCharge(invoice);
      await recordPersonalStripeKiloPassAdversePayment({
        db,
        invoice,
        eventId: event.id,
        eventType: event.type,
        adverseEvent: 'fraud',
        stripeChargeId: charge.id,
      });
      const referralAdverseCharge = await getAffiliateDisputeChargeContext(charge.id, invoice);
      if (!referralAdverseCharge) {
        break;
      }

      if (referralAdverseCharge.saleKind === 'kilo-pass') {
        await markPersonalKiloPassReferralPaymentAdverse({
          sourcePaymentId: referralAdverseCharge.invoiceId,
          paymentProvider: ImpactReferralPaymentProvider.Stripe,
          reason: 'fraud',
          occurredAt: new Date(charge.created * 1000),
        });
      }
      break;
    }

    // invoice.payment_succeeded is for subscriptions
    case 'customer.subscription.created': {
      const createdSubType = event.data.object.metadata?.type;
      if (createdSubType === 'kilo-pass-org') {
        await handleOrganizationKiloPassSubscriptionEvent(event.data.object);
        await handleSubscriptionEvent(
          event.data.object,
          event.request?.idempotency_key ?? event.id,
          true
        );
        await handlePaidSeatCoverageSubscriptionEvent({
          subscription: event.data.object,
          eventCreated: event.created,
        });
        break;
      }
      if (createdSubType === 'kilo-pass') {
        await handleKiloPassSubscriptionEvent({
          eventId: event.id,
          eventType: event.type,
          subscription: event.data.object,
        });
        break;
      }

      if (createdSubType === 'kiloclaw') {
        await handleKiloClawSubscriptionCreated({
          eventId: event.id,
          subscription: event.data.object,
        });
        break;
      }

      // Only dispatch to seat handler for recognized seat subscription types
      if (
        createdSubType === 'seats' ||
        createdSubType === 'stripe-checkout-seats' ||
        createdSubType === 'organization_seats'
      ) {
        await handleSubscriptionEvent(
          event.data.object,
          event.request?.idempotency_key ?? event.id,
          true
        );
        await handlePaidSeatCoverageSubscriptionEvent({
          subscription: event.data.object,
          eventCreated: event.created,
        });
      } else {
        warnExceptInTest(
          `Unrecognized subscription metadata type "${createdSubType}" for subscription ${event.data.object.id}, discarding`
        );
      }
      break;
    }
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const updatedSubType = event.data.object.metadata?.type;
      if (updatedSubType === 'kilo-pass-org') {
        await handleOrganizationKiloPassSubscriptionEvent(event.data.object);
        await handleSubscriptionEvent(
          event.data.object,
          event.request?.idempotency_key ?? event.id
        );
        await handlePaidSeatCoverageSubscriptionEvent({
          subscription: event.data.object,
          eventCreated: event.created,
        });
        break;
      }
      if (updatedSubType === 'kilo-pass') {
        await handleKiloPassSubscriptionEvent({
          eventId: event.id,
          eventType: event.type,
          subscription: event.data.object,
        });
        break;
      }

      if (updatedSubType === 'kiloclaw') {
        if (event.type === 'customer.subscription.deleted') {
          await handleKiloClawSubscriptionDeleted({
            eventId: event.id,
            subscription: event.data.object,
          });
        } else {
          await handleKiloClawSubscriptionUpdated({
            eventId: event.id,
            subscription: event.data.object,
          });
        }
        break;
      }

      if (
        updatedSubType === 'seats' ||
        updatedSubType === 'stripe-checkout-seats' ||
        updatedSubType === 'organization_seats'
      ) {
        await handleSubscriptionEvent(
          event.data.object,
          event.request?.idempotency_key ?? event.id
        );
        await handlePaidSeatCoverageSubscriptionEvent({
          subscription: event.data.object,
          eventCreated: event.created,
        });
      } else {
        warnExceptInTest(
          `Unrecognized subscription metadata type "${updatedSubType}" for subscription ${event.data.object.id}, discarding`
        );
      }
      break;
    }

    case 'payment_method.detached':
    case 'payment_method.updated':
    case 'payment_method.attached': {
      await handlePaymentMethodEvent(event);
      break;
    }

    case 'subscription_schedule.updated':
    case 'subscription_schedule.canceled':
    case 'subscription_schedule.aborted':
    case 'subscription_schedule.released':
    case 'subscription_schedule.completed': {
      const schedule = event.data.object;

      // Try KiloClaw schedule handling first
      await handleKiloClawScheduleEvent({
        eventId: event.id,
        schedule,
      });
      // Note: handleKiloClawScheduleEvent returns silently if the schedule
      // doesn't belong to a KiloClaw subscription (no matching stripe_schedule_id)

      const scheduleId = schedule.id;
      const scheduleStatus = schedule.status;
      const shouldDeleteFromStatus =
        scheduleStatus === 'released' ||
        scheduleStatus === 'canceled' ||
        scheduleStatus === 'completed';

      const scheduleStatusForDb = maybeMapStripeScheduleStatusToDb(scheduleStatus);
      if (scheduleStatusForDb === null) {
        await appendKiloPassAuditLog(db, {
          action: KiloPassAuditLogAction.StripeWebhookReceived,
          result: KiloPassAuditLogResult.Failed,
          stripeEventId: event.id,
          payload: {
            scope: 'kilo_pass_scheduled_change',
            type: event.type,
            scheduleId,
            scheduleStatus,
            reason: 'unrecognized_schedule_status',
          },
        });
        return;
      }

      await db.transaction(async tx => {
        const previousStatus = event.data.previous_attributes?.['status'];
        const softDeleteUpdate = shouldDeleteFromStatus ? auto_deleted_at : {};
        const updatedRows = await tx
          .update(kilo_pass_scheduled_changes)
          .set({ status: scheduleStatusForDb, ...softDeleteUpdate })
          .where(
            and(
              eq(kilo_pass_scheduled_changes.stripe_schedule_id, scheduleId),
              // Only touch the active row.
              isNull(kilo_pass_scheduled_changes.deleted_at),
              // Prevent status regressions once we hit a terminal status.
              // (Still allows idempotent replays of the same terminal status.)
              or(
                not(
                  inArray(kilo_pass_scheduled_changes.status, KILO_PASS_TERMINAL_SCHEDULE_STATUSES)
                ),
                eq(kilo_pass_scheduled_changes.status, scheduleStatusForDb)
              )
            )
          )
          .returning({
            id: kilo_pass_scheduled_changes.id,
            kilo_user_id: kilo_pass_scheduled_changes.kilo_user_id,
            stripe_subscription_id: kilo_pass_scheduled_changes.stripe_subscription_id,
            effective_at: kilo_pass_scheduled_changes.effective_at,
          });

        const row = updatedRows[0];
        if (!row) {
          await appendKiloPassAuditLog(tx, {
            action: KiloPassAuditLogAction.StripeWebhookReceived,
            result: KiloPassAuditLogResult.SkippedIdempotent,
            stripeEventId: event.id,
            payload: {
              scope: 'kilo_pass_scheduled_change',
              type: event.type,
              scheduleId,
              scheduleStatus,
              reason: 'scheduled_change_not_found_or_already_terminal',
            },
          });
          return;
        }

        await appendKiloPassAuditLog(tx, {
          action: KiloPassAuditLogAction.StripeWebhookReceived,
          result: KiloPassAuditLogResult.Success,
          kiloUserId: row.kilo_user_id,
          stripeEventId: event.id,
          stripeSubscriptionId: row.stripe_subscription_id,
          payload: {
            scope: 'kilo_pass_scheduled_change',
            type: event.type,
            scheduleId,
            scheduledChangeId: row.id,
            scheduleStatus,
            previousScheduleStatus: typeof previousStatus === 'string' ? previousStatus : null,
            scheduleStatusForDb,
            softDeleted: shouldDeleteFromStatus,
            effectiveAt: new Date(row.effective_at).toISOString(),
            unexpectedPreEffectiveRelease:
              scheduleStatus === KiloPassScheduledChangeStatus.Released &&
              new Date(row.effective_at).getTime() > Date.now(),
          },
        });
      });

      break;
    }

    case 'charge.dispute.funds_withdrawn': {
      const dispute = event.data.object;
      await observeServiceFeeDisputeFundsWithdrawn({
        store: createServiceFeeStores().assessments,
        dispute,
      });
      await handlePaidSeatCoverageDisputeByIdEvent({
        dispute,
        eventCreated: event.created,
      });
      break;
    }

    case 'charge.dispute.funds_reinstated': {
      await handlePaidSeatCoverageDisputeByIdEvent({
        dispute: event.data.object,
        eventCreated: event.created,
      });
      break;
    }

    case 'radar.early_fraud_warning.created': {
      const earlyFraudWarning = event.data.object;
      const warnedCharge = await observeStripeEarlyFraudWarningCreated({
        eventId: event.id,
        eventCreated: event.created,
        earlyFraudWarning,
      });
      // Bouncer: skip when the warning's charge could not be read, so no owner resolves.
      if (warnedCharge) {
        await reportWebhookCreditEvent(
          {
            kiloUserId: warnedCharge.metadata?.kiloUserId,
            organizationId: warnedCharge.metadata?.organizationId,
            customer: warnedCharge.customer,
          },
          {
            type: 'charge.early_fraud_warning',
            eventId: event.id,
            occurredAt: new Date(event.created * 1000),
            cardFingerprint: warnedCharge.payment_method_details?.card?.fingerprint ?? null,
          }
        );

        const client = await getStripeClient();
        const invoice = await getStripeChargeInvoice(client, warnedCharge);
        await suspendOrganizationKiloPassForAdverseCharge(invoice);
        await recordPersonalStripeKiloPassAdversePayment({
          db,
          invoice,
          eventId: event.id,
          eventType: event.type,
          adverseEvent: 'fraud',
          stripeChargeId: warnedCharge.id,
        });
        const referralAdverseCharge = await getAffiliateDisputeChargeContext(
          warnedCharge.id,
          invoice
        );
        if (referralAdverseCharge?.saleKind === 'kilo-pass') {
          await markPersonalKiloPassReferralPaymentAdverse({
            sourcePaymentId: referralAdverseCharge.invoiceId,
            paymentProvider: ImpactReferralPaymentProvider.Stripe,
            reason: 'fraud',
            occurredAt: new Date((earlyFraudWarning.created ?? event.created) * 1000),
          });
        }
      }
      break;
    }

    case 'charge.failed': {
      const charge = event.data.object;
      if (isAuthenticationFailureCharge(charge)) {
        break;
      }
      await reportDeclinedCharge({
        owner: {
          kiloUserId: charge.metadata?.kiloUserId,
          organizationId: charge.metadata?.organizationId,
          customer: charge.customer,
        },
        chargeId: charge.id,
        paymentIntentId: stripeReferenceId(charge.payment_intent),
        occurredAt: new Date(event.created * 1000),
        cardFingerprint: charge.payment_method_details?.card?.fingerprint ?? null,
      });
      break;
    }

    // A declined card reaches the webhook as this event, not as `charge.failed`. Reporting it keeps
    // bouncer's `card_testing` rule fed; without it the rule never sees a failure.
    case 'payment_intent.payment_failed': {
      const paymentIntent = event.data.object;
      if (isAuthenticationFailure(paymentIntent)) {
        break;
      }
      await reportDeclinedCharge({
        owner: {
          kiloUserId: paymentIntent.metadata?.kiloUserId,
          organizationId: paymentIntent.metadata?.organizationId,
          customer: paymentIntent.customer,
        },
        chargeId: stripeReferenceId(paymentIntent.latest_charge),
        paymentIntentId: paymentIntent.id,
        occurredAt: new Date(event.created * 1000),
        cardFingerprint: null,
        fingerprintSource: {
          chargeId: stripeReferenceId(paymentIntent.latest_charge),
          paymentMethodId: stripeReferenceId(paymentIntent.payment_method),
        },
      });
      break;
    }

    case 'payment_intent.succeeded': {
      break;
    }

    default:
      warnExceptInTest('Unknown stripe event type:', event.type);
      break;
  }
}

/**
 * Creates a Stripe checkout session that:
 * 1. Performs an initial $15 top-up
 * 2. Saves the payment method for future off-session charges (auto-top-up)
 *
 * The key is `setup_future_usage: 'off_session'` which tells Stripe to save
 * the payment method for future charges without customer interaction.
 */
export async function createAutoTopUpSetupCheckoutSession(
  kiloUserId: string,
  stripeCustomerId: string,
  amountCents: number = 5000
): Promise<string | null> {
  const amountDollars = amountCents / 100;
  const paidCreditTerms = getPaidCreditTerms('stripe');
  const client = await getStripeClient();
  const feeDeps = createStripeTopUpFeeDeps(client);
  const prepared = await prepareTopUpCheckoutFee({
    flow: 'personal_auto_top_up_setup',
    principalMinor: amountCents,
    kiloUserId,
    stripeCustomerId,
    taxPrincipal: { kind: 'inline' },
    deps: feeDeps,
  });

  const checkoutSession = await createTopUpCheckoutSession({
    prepared,
    buildSessionParams: feeLine => ({
      mode: 'payment',
      ...(paidCreditTerms === 'one_year' && {
        custom_text: {
          submit: {
            message:
              'Purchased credits expire one year after purchase. Existing credits keep their current terms. Promotional and bonus credits may expire sooner.',
          },
        },
      }),
      customer: stripeCustomerId,
      billing_address_collection: 'required',
      line_items: [
        {
          price_data: {
            currency: 'usd',
            product_data: {
              name: 'Credit Top-Up with Auto-Refill Setup',
              description: `Initial $${amountDollars} top-up. Your card will be saved for automatic $${amountDollars} top ups when balance drops below $${AUTO_TOP_UP_THRESHOLD_DOLLARS}.`,
            },
            unit_amount: amountCents,
          },
          quantity: 1,
        },
        ...(feeLine ? [feeLine] : []),
      ],
      invoice_creation: {
        enabled: true,
      },
      customer_update: {
        name: 'auto',
        address: 'auto',
      },
      tax_id_collection: {
        enabled: true,
        required: 'never',
      },
      success_url: `${APP_URL}/payments/auto-topup/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${APP_URL}/profile?auto_topup_setup=cancelled`,
      metadata: mergeServiceFeeCommercialMetadata(
        { type: AUTO_TOP_UP_SETUP_METADATA_TYPE, kiloUserId, paid_credit_policy: paidCreditTerms },
        prepared.commercialMetadata
      ),
      payment_intent_data: {
        metadata: mergeServiceFeeCommercialMetadata(
          {
            type: AUTO_TOP_UP_SETUP_METADATA_TYPE,
            kiloUserId,
            amountCents: String(amountCents),
            paid_credit_policy: paidCreditTerms,
          },
          prepared.commercialMetadata
        ),
        // KEY CONFIGURATION: This saves the payment method for future off-session charges
        setup_future_usage: 'off_session',
      },
      expand: ['line_items.data.price.product'],
    }),
    createSession: params => client.checkout.sessions.create(params),
    deps: feeDeps,
  });

  return typeof checkoutSession.url === 'string' ? checkoutSession.url : null;
}

export async function getStripeTopUpCheckoutUrl(
  kiloUserId: User['id'],
  stripeCustomerId: User['stripe_customer_id'],
  amount: number,
  origin: string = 'web',
  organizationId?: string | null,
  /** Optional internal path to redirect to when the user cancels checkout. */
  cancelPath?: string | null,
  /** Bouncer context; omit it to create the session without a `charge.attempted` report. */
  attempt?: ChargeAttemptContext,
  /** The payer family when the caller already resolved it; `null` means none was found. */
  payerFamily?: OrganizationPayerFamily | null | undefined
): Promise<string | null> {
  const client = await getStripeClient();
  const resolvedPayerFamily =
    attempt?.payerFamily !== undefined ? attempt.payerFamily : payerFamily;
  const trustMetadata = organizationId
    ? await getOrganizationPaymentTrustMetadata(organizationId, resolvedPayerFamily)
    : {};
  const feeDeps = createStripeTopUpFeeDeps(client);
  const paidCreditTerms = getPaidCreditTerms('stripe');
  const defaultPriceId = amount ? null : getEnvVariable('STRIPE_TOP_UP_PRICE_ID');
  let principalMinor: number;
  let taxPrincipal: ServiceFeeTaxPrincipal;
  if (amount) {
    principalMinor = Math.round(amount * 100);
    taxPrincipal = { kind: 'inline' };
  } else {
    const priceDetails = await resolveFixedUsdPriceDetails({
      stripe: client,
      priceId: defaultPriceId as string,
    });
    principalMinor = priceDetails.unitAmount;
    taxPrincipal = {
      kind: 'price',
      priceId: defaultPriceId as string,
      taxBehavior: priceDetails.taxBehavior,
    };
  }
  const principalLine = amount
    ? {
        price_data: {
          currency: 'usd',
          product_data: {
            name: 'Kilo Balance Top Up',
          },
          unit_amount: principalMinor,
        },
        quantity: 1,
      }
    : {
        price: defaultPriceId as string,
        quantity: 1,
      };

  const isOrganizationTopUp = Boolean(organizationId);
  let cancelUrl: string;
  if (cancelPath) {
    cancelUrl = `${APP_URL}${cancelPath}`;
  } else if (isOrganizationTopUp) {
    cancelUrl = `${APP_URL}/organizations/${organizationId}?${TOPUP_CANCELED_QUERY_STRING_KEY}=true`;
  } else {
    cancelUrl = `${APP_URL}/profile?payment_status=topup_cancelled&origin=${origin}`;
  }

  const prepared = await prepareTopUpCheckoutFee({
    flow: isOrganizationTopUp ? 'organization_top_up' : 'personal_top_up',
    principalMinor,
    kiloUserId,
    organizationId: organizationId ?? undefined,
    stripeCustomerId: stripeCustomerId ?? undefined,
    taxPrincipal,
    deps: feeDeps,
  });

  if (attempt) {
    await reportChargeAttempted({
      flow: 'topup',
      userId: kiloUserId,
      orgId: organizationId,
      amountCents: principalMinor,
      accountCreatedAt: attempt.accountCreatedAt,
      accountUsedMicrodollars: attempt.accountUsedMicrodollars,
      ip: attempt.ip,
      ipCountry: attempt.ipCountry,
      cardFingerprint: attempt.cardFingerprint,
      cardCountry: attempt.cardCountry,
      ja4: attempt.ja4,
      payerFamily: resolvedPayerFamily,
    });
  }

  const checkoutSession = await createTopUpCheckoutSession({
    prepared,
    buildSessionParams: feeLine => ({
      mode: 'payment',
      ...(paidCreditTerms === 'one_year' && {
        custom_text: {
          submit: {
            message:
              'Purchased credits expire one year after purchase. Existing credits keep their current terms. Promotional and bonus credits may expire sooner.',
          },
        },
      }),
      customer: stripeCustomerId,
      billing_address_collection: 'required',
      line_items: feeLine ? [principalLine, feeLine] : [principalLine],
      invoice_creation: {
        enabled: true,
      },
      customer_update: {
        name: 'auto',
        address: 'auto',
      },
      tax_id_collection: {
        enabled: true,
        required: 'never',
      },
      success_url: `${APP_URL}/payments/topup/success?session_id={CHECKOUT_SESSION_ID}&origin=${origin}`,
      cancel_url: cancelUrl,
      metadata: mergeServiceFeeCommercialMetadata(
        {
          type: STRIPE_CHECKOUT_TOP_UP_METADATA_TYPE,
          kiloUserId,
          paid_credit_policy: paidCreditTerms,
          ...(organizationId ? { organizationId } : {}),
          ...trustMetadata,
        },
        prepared.commercialMetadata
      ),
      payment_intent_data: {
        metadata: mergeServiceFeeCommercialMetadata(
          {
            type: STRIPE_CHECKOUT_TOP_UP_METADATA_TYPE,
            kiloUserId,
            organizationId: organizationId ?? null,
            amountCents: String(principalMinor),
            paid_credit_policy: paidCreditTerms,
            ...trustMetadata,
          } satisfies StripeTopupMetadata,
          prepared.commercialMetadata
        ),
      },
      saved_payment_method_options: {
        payment_method_save: 'enabled',
      },
      expand: ['line_items.data.price.product'],
    }),
    createSession: params => client.checkout.sessions.create(params),
    deps: feeDeps,
  });

  const url: string | null = typeof checkoutSession.url === 'string' ? checkoutSession.url : null;
  return url;
}

export async function getSubscriptionsForStripeCustomerId(
  customerId: string
): Promise<Stripe.Subscription[]> {
  const subscriptions = await (
    await getStripeClient()
  ).subscriptions.list({
    customer: customerId,
  });

  const subscriptionData: Stripe.Subscription[] = subscriptions.data;
  return subscriptionData;
}

type GetStripeCheckoutUrlProps = {
  kiloUserId: User['id'];
  stripeCustomerId: User['stripe_customer_id'];
  quantity: number;
  organizationId: string;
  cancelUrl: string;
  plan: OrganizationPlan;
  billingCycle: BillingCycle;
  /** Bouncer context; omit it to create the session without a `charge.attempted` report. */
  attempt?: ChargeAttemptContext;
};

const assertNever = (x: never): never => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  throw new Error('Unexpected object: ' + (x as any));
};

export function getPriceIdForPlanAndCycle(
  plan: OrganizationPlan,
  billingCycle: BillingCycle
): string {
  switch (plan) {
    case 'teams':
      return billingCycle === 'monthly'
        ? STRIPE_TEAMS_MONTHLY_PRICE_ID
        : STRIPE_TEAMS_ANNUAL_PRICE_ID;
    case 'enterprise':
      return billingCycle === 'monthly'
        ? STRIPE_ENTERPRISE_MONTHLY_PRICE_ID
        : STRIPE_ENTERPRISE_ANNUAL_PRICE_ID;
    default:
      return assertNever(plan);
  }
}

/** All known paid seat price IDs across plans and billing cycles. */
export const KNOWN_SEAT_PRICE_IDS = SEAT_PRICE_IDS;

/** Derive the plan tier from a Stripe price ID. Returns null for unknown prices. */
export function getPlanForPriceId(priceId: string): OrganizationPlan | null {
  if (priceId === STRIPE_TEAMS_MONTHLY_PRICE_ID || priceId === STRIPE_TEAMS_ANNUAL_PRICE_ID) {
    return 'teams';
  }
  if (
    priceId === STRIPE_ENTERPRISE_MONTHLY_PRICE_ID ||
    priceId === STRIPE_ENTERPRISE_ANNUAL_PRICE_ID
  ) {
    return 'enterprise';
  }
  return null;
}

export async function getStripeSeatsCheckoutUrl(
  props: GetStripeCheckoutUrlProps
): Promise<string | null> {
  const { kiloUserId, stripeCustomerId, quantity, organizationId, cancelUrl, plan, billingCycle } =
    props;

  const subscriptionMetadata: SubscriptionMetadata & OrganizationPaymentTrustMetadata = {
    type: 'seats',
    kiloUserId,
    organizationId,
    seats: quantity,
    planType: plan,
    ...(await getOrganizationPaymentTrustMetadata(organizationId)),
  };

  const client = await getStripeClient();
  try {
    const priceId = getPriceIdForPlanAndCycle(plan, billingCycle);

    const line_items = [
      {
        price: priceId,
        quantity,
      },
    ];

    const successUrl = `${process.env.NEXTAUTH_URL}/payments/subscriptions/success?organizationId=${organizationId}&${STRIPE_SUB_QUERY_STRING_KEY}={CHECKOUT_SESSION_ID}`;

    if (props.attempt) {
      await reportChargeAttempted({
        flow: 'seats',
        userId: kiloUserId,
        orgId: organizationId,
        // `seatPrice` is a per-month rate for both cycles; an annual checkout charges the year.
        amountCents:
          Math.round(
            (billingCycle === 'annual' ? annualTotal(plan) : seatPrice(plan, billingCycle)) * 100
          ) * quantity,
        accountCreatedAt: props.attempt.accountCreatedAt,
        accountUsedMicrodollars: props.attempt.accountUsedMicrodollars,
        ip: props.attempt.ip,
        ipCountry: props.attempt.ipCountry,
        ja4: props.attempt.ja4,
      });
    }

    const checkoutSession = await client.checkout.sessions.create({
      mode: 'subscription',
      customer: stripeCustomerId,
      allow_promotion_codes: true,
      billing_address_collection: 'required',
      line_items: line_items,
      customer_update: {
        name: 'auto',
        address: 'auto',
      },
      tax_id_collection: {
        enabled: true,
        required: 'never',
      },
      success_url: successUrl,
      cancel_url: cancelUrl,
      metadata: {
        isSubscription: 'yes',
      },
      subscription_data: {
        metadata: subscriptionMetadata,
      },
    });

    const url: string | null = typeof checkoutSession.url === 'string' ? checkoutSession.url : null;
    return url;
  } catch (error) {
    console.error('Error creating Stripe checkout session for seats:', error);

    captureException(error, {
      tags: { source: 'stripe_seats_checkout' },
      extra: {
        kiloUserId,
        stripeCustomerId,
        quantity,
        organizationId,
      },
    });
    throw error;
  }
}

export async function retrieveSubscription(subscriptionId: string): Promise<Stripe.Subscription> {
  const client = await getStripeClient();
  const subscription: Stripe.Subscription = await client.subscriptions.retrieve(subscriptionId, {
    expand: ['schedule'],
  });
  return subscription;
}

export async function handleStopCancellation(
  subscriptionStripeId: string
): Promise<{ success: boolean; message: string }> {
  const idempotencyKey = `sub-stop-cancel-${randomUUID()}`;

  const sub = await (
    await getStripeClient()
  ).subscriptions.update(
    subscriptionStripeId,
    {
      cancel_at_period_end: false,
    },
    {
      idempotencyKey,
    }
  );

  // we can eagerly update our database here & not wait for webhook
  await handleSubscriptionEvent(sub, idempotencyKey);

  return successResult({
    message: 'Subscription cancellation has been stopped. Your subscription will continue.',
  });
}

export async function handleCancelSubscription(subscriptionStripeId: string) {
  // Try cancelling directly first. If the subscription has an attached schedule
  // Stripe may reject the update, in which case we release the schedule and
  // retry. This avoids silently dropping a pending billing-cycle change when
  // the cancel itself is the step that fails (Subscription Lifecycle 4).
  const client = await getStripeClient();
  let idempotencyKey = `sub-cancel-${randomUUID()}`;
  let sub: Stripe.Subscription;
  try {
    sub = await client.subscriptions.update(
      subscriptionStripeId,
      { cancel_at_period_end: true },
      { idempotencyKey }
    );
  } catch (directCancelError) {
    // Release the schedule and retry. If there is no schedule the cancel
    // failed for an unrelated reason — rethrow immediately.
    const currentSub = await client.subscriptions.retrieve(subscriptionStripeId, {
      expand: ['schedule'],
    });
    if (!currentSub.schedule) {
      throw directCancelError;
    }
    const schedule =
      typeof currentSub.schedule === 'string'
        ? await client.subscriptionSchedules.retrieve(currentSub.schedule)
        : currentSub.schedule;
    if (schedule.status === 'active' || schedule.status === 'not_started') {
      await client.subscriptionSchedules.release(schedule.id);
    }
    idempotencyKey = `sub-cancel-${randomUUID()}`;
    sub = await client.subscriptions.update(
      subscriptionStripeId,
      { cancel_at_period_end: true },
      { idempotencyKey }
    );
  }

  // Cancel succeeded — release any remaining schedule so its phases
  // don't interfere with the pending cancellation.
  if (sub.schedule) {
    try {
      const scheduleId = typeof sub.schedule === 'string' ? sub.schedule : sub.schedule.id;
      await client.subscriptionSchedules.release(scheduleId);
    } catch {
      // Non-critical: the subscription is already set to cancel at period end
    }
  }

  // Eagerly update our database here and not wait for webhook
  await handleSubscriptionEvent(sub, idempotencyKey);
}

export type UpdateSeatCountResult = {
  success: boolean;
  message: string;
  requiresAction?: boolean;
  paymentIntentClientSecret?: string;
};

export type UpdateSeatCountServiceFeeDependencies =
  OrganizationKiloPassSeatCapacityFeeDependencies & {
    store?: ServiceFeeAssessmentStore;
    stripe?: OrganizationKiloPassSeatCapacityStripe;
  };

function resolveSeatUpdateOrganizationPassItem(
  subscription: Stripe.Subscription
): Stripe.SubscriptionItem | undefined {
  if (subscription.metadata?.type !== 'kilo-pass-org') {
    return undefined;
  }
  if (typeof resolveOrganizationKiloPassSubscriptionItem === 'function') {
    return resolveOrganizationKiloPassSubscriptionItem({ subscription });
  }
  // Adapter test doubles omit the resolver. Keep the bound non-seat add-on so
  // the base capacity update still runs.
  return subscription.items.data.find(
    item => !isSeatLineItem(item) && !KNOWN_SEAT_PRICE_IDS.has(item.price.id)
  );
}

const SEAT_UPDATE_LOCK_TTL_MS = 900_000;
const SEAT_UPDATE_LOCK_WAIT_TIMEOUT_MS = 30_000;
const SEAT_UPDATE_LOCK_RETRY_INTERVAL_MS = 50;

function seatUpdateLockTimeoutError(): Error {
  return new Error('A seat update is already in progress for this subscription. Please try again.');
}

// Takes the lock, or confirms this request already holds it. The Upstash client retries a
// request whose connection dropped, and a retry of a `SET NX` that was already applied
// would otherwise read as another request holding the lock.
const ACQUIRE_SEAT_UPDATE_LOCK_SCRIPT = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then
  return 1
end
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return 1
end
return 0
`;

// Deletes the lock only while this request still owns it, so a request that outlived its TTL
// cannot release the lock a later request holds.
const RELEASE_SEAT_UPDATE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const seatUpdateLockTails = new Map<string, Promise<void>>();

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function withProcessSeatUpdateLock<T>(
  subscriptionStripeId: string,
  deadline: number,
  run: () => Promise<T>
): Promise<T> {
  const previous = seatUpdateLockTails.get(subscriptionStripeId);
  const gate = Promise.withResolvers<void>();
  const tail = (previous ?? Promise.resolve()).then(() => gate.promise);
  seatUpdateLockTails.set(subscriptionStripeId, tail);
  void tail.then(() => {
    if (seatUpdateLockTails.get(subscriptionStripeId) === tail) {
      seatUpdateLockTails.delete(subscriptionStripeId);
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (previous) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw seatUpdateLockTimeoutError();
      const waited = await Promise.race([
        previous.then(() => true),
        new Promise<false>(resolve => {
          timer = setTimeout(() => resolve(false), remaining);
        }),
      ]);
      if (!waited) throw seatUpdateLockTimeoutError();
    }
    return await run();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    gate.resolve();
  }
}

async function withRedisSeatUpdateLock<T>(
  subscriptionStripeId: string,
  deadline: number,
  run: () => Promise<T>
): Promise<T> {
  const redis = await getRedisClient().catch(() => null);
  if (!redis) {
    warnExceptInTest('Seat update lock running without Redis; Redis is unavailable', {
      subscriptionStripeId,
    });
    return run();
  }

  const key = stripeSeatUpdateLockRedisKey(subscriptionStripeId);
  const token = randomUUID();
  let lockMayBeHeld = false;
  let observedContention = false;
  try {
    for (;;) {
      let acquired: number;
      try {
        acquired = Number(
          await redis.eval(ACQUIRE_SEAT_UPDATE_LOCK_SCRIPT, [key], [token, SEAT_UPDATE_LOCK_TTL_MS])
        );
      } catch (error) {
        lockMayBeHeld = true;
        if (observedContention) {
          throw new Error(
            `Seat update lock for subscription ${subscriptionStripeId} became unavailable while waiting`,
            { cause: error }
          );
        }
        warnExceptInTest('Seat update lock unavailable in Redis; running under process lock only', {
          subscriptionStripeId,
        });
        return await run();
      }
      if (acquired === 1) {
        lockMayBeHeld = true;
        break;
      }
      observedContention = true;
      if (Date.now() >= deadline) throw seatUpdateLockTimeoutError();
      await sleep(SEAT_UPDATE_LOCK_RETRY_INTERVAL_MS);
    }
    return await run();
  } finally {
    if (lockMayBeHeld) {
      try {
        await redis.eval(RELEASE_SEAT_UPDATE_LOCK_SCRIPT, [key], [token]);
      } catch {
        // The TTL releases it.
      }
    }
  }
}

async function withSeatUpdateLock<T>(
  subscriptionStripeId: string,
  run: () => Promise<T>
): Promise<T> {
  const deadline = Date.now() + SEAT_UPDATE_LOCK_WAIT_TIMEOUT_MS;
  return withProcessSeatUpdateLock(subscriptionStripeId, deadline, () =>
    withRedisSeatUpdateLock(subscriptionStripeId, deadline, run)
  );
}

export async function handleUpdateSeatCount(
  subscriptionStripeId: string,
  newSeatCount: number,
  currentSeatCount: number,
  feeDeps: UpdateSeatCountServiceFeeDependencies = {},
  attempt?: {
    userId: string;
    ip?: string | null;
    ipCountry?: string | null;
    ja4?: string | null;
  }
): Promise<UpdateSeatCountResult> {
  const isIncreasingSeats = currentSeatCount < newSeatCount;
  const idempotencyKey = `sub-update-${randomUUID()}`;
  const now = feeDeps.now ?? new Date();
  const prorationDate = Math.floor(now.getTime() / 1000);
  const client = await getStripeClient();
  const subscription = await client.subscriptions.retrieve(subscriptionStripeId);

  // Find the paid seat item by known price ID, not blindly using items[0]
  // which could be a free-seat line item (Finding #5).
  const paidSeatItem = subscription.items.data.find(item =>
    KNOWN_SEAT_PRICE_IDS.has(item.price.id)
  );
  if (!paidSeatItem) {
    throw new Error(`No recognized paid seat item found in subscription ${subscriptionStripeId}`);
  }

  if (isIncreasingSeats) {
    if (subscription.status !== 'active') {
      throw new Error(
        `Cannot increase seats: subscription ${subscriptionStripeId} is not active (status: ${subscription.status})`
      );
    }
    if (subscription.pending_update) {
      throw new Error(
        `Cannot increase seats: subscription ${subscriptionStripeId} already has a pending update`
      );
    }
    const openInvoices = await client.invoices.list({
      subscription: subscriptionStripeId,
      status: 'open',
      limit: 1,
    });
    if (openInvoices.data.length > 0) {
      throw new Error(
        `Cannot increase seats: subscription ${subscriptionStripeId} has an open unpaid invoice`
      );
    }
  }

  // Calculate the free seat count from non-paid seat-product items to preserve them.
  // Non-seat add-ons can share the subscription but must not reduce the paid seat quantity.
  const freeSeatCount = subscription.items.data
    .filter(item => isSeatLineItem(item) && !KNOWN_SEAT_PRICE_IDS.has(item.price.id))
    .reduce((total, item) => total + (item.quantity ?? 0), 0);

  // The requested newSeatCount is the desired total. Deduct free seats to get paid quantity.
  // The Stripe subscription must retain at least 1 paid seat (Stripe does not allow 0-quantity
  // line items). Reducing to 0 paid seats requires cancelling the subscription instead.
  const rawPaidQuantity = newSeatCount - freeSeatCount;
  if (rawPaidQuantity < 1) {
    throw new Error(
      `Cannot reduce paid seats below 1 (requested total: ${newSeatCount}, free seats: ${freeSeatCount}). Cancel the subscription to remove all paid seats.`
    );
  }
  const paidSeatQuantity = rawPaidQuantity;
  const organizationPassItem = resolveSeatUpdateOrganizationPassItem(subscription);
  const scheduleToRelease = await scheduleToReleaseBeforeSeatUpdate({
    subscription,
    paidSeatItem,
    passItem: organizationPassItem,
  });

  let prepared: PreparedOrganizationKiloPassSeatCapacityFee = {
    prorationDate,
    organizationPassItemId: organizationPassItem?.id ?? null,
    shouldAttach: false,
    assessmentKey: null,
    assessment: null,
    feeInvoiceItem: null,
    expectedFeeMinor: 0,
    commercialMetadata: null,
  };
  if (
    organizationPassItem &&
    isIncreasingSeats &&
    typeof prepareOrganizationKiloPassSeatCapacityFee === 'function'
  ) {
    try {
      prepared = await prepareOrganizationKiloPassSeatCapacityFee({
        subscription,
        paidSeatItemId: paidSeatItem.id,
        paidSeatQuantity,
        isIncreasingSeats,
        prorationDate,
        stripe: feeDeps.stripe,
        store: feeDeps.store,
        deps: {
          now,
          findEffectiveExemption: feeDeps.findEffectiveExemption,
          resolveTaxInput: feeDeps.resolveTaxInput,
          getOrganizationPurchaseChannel:
            feeDeps.getOrganizationPurchaseChannel ?? lookupOrganizationKiloPassPurchaseChannel,
          sendAlert: feeDeps.sendAlert,
        },
      });
    } catch (error) {
      captureException(error, {
        tags: { source: 'seat_capacity_service_fee_prepare' },
        extra: { subscriptionStripeId },
      });
    }
  }

  // Serialize concurrent seat quantity updates for the same subscription with an
  // in-process FIFO queue and a Redis lock. Fee preview, assessment writes,
  // invoiceItems.create, finalize, and pay stay outside it so the lock never
  // holds a Postgres connection across Stripe HTTP I/O.
  const pendingFeeItemId = await stagePreparedOrganizationKiloPassServiceFeeItem({
    prepared,
    stripe: feeDeps.stripe,
  });
  let updatedSubscription: Stripe.Subscription;
  let invoiceObj: Stripe.Invoice | null;
  try {
    const locked = await withSeatUpdateLock(subscriptionStripeId, async () => {
      if (scheduleToRelease) await releaseCancellationSchedule(scheduleToRelease);
      const updated = await client.subscriptions.update(
        subscriptionStripeId,
        {
          proration_behavior: isIncreasingSeats ? 'always_invoice' : 'none',
          payment_behavior: isIncreasingSeats ? 'pending_if_incomplete' : undefined,
          ...(isIncreasingSeats ? { proration_date: prepared.prorationDate } : {}),
          // Only modify the paid seat item; free-seat items remain untouched.
          items: [
            {
              id: paidSeatItem.id,
              quantity: paidSeatQuantity,
            },
            ...(organizationPassItem
              ? [{ id: organizationPassItem.id, quantity: paidSeatQuantity }]
              : []),
          ],
          expand: ['latest_invoice.lines'],
        },
        {
          idempotencyKey,
        }
      );
      const latestInvoice = updated.latest_invoice;
      return {
        updatedSubscription: updated,
        invoiceObj: typeof latestInvoice === 'object' ? latestInvoice : null,
      };
    });
    updatedSubscription = locked.updatedSubscription;
    invoiceObj = locked.invoiceObj;
  } catch (error) {
    if (pendingFeeItemId) {
      await discardStagedOrganizationKiloPassServiceFeeItem({
        invoiceItemId: pendingFeeItemId,
        stripe: feeDeps.stripe,
      });
    }
    return handleUpdateSeatCountRequiresActionError(error, subscriptionStripeId);
  }

  let paymentIntent: Stripe.PaymentIntent | null = null;

  if (
    invoiceObj &&
    prepared.shouldAttach &&
    typeof attachPreparedOrganizationKiloPassServiceFee === 'function'
  ) {
    try {
      const charged = await attachPreparedOrganizationKiloPassServiceFee({
        prepared,
        invoice: invoiceObj,
        stripe: feeDeps.stripe,
        store: feeDeps.store,
        deps: {
          now,
          sendAlert: feeDeps.sendAlert,
        },
        pendingInvoiceItemId: pendingFeeItemId,
      });
      if (charged) {
        prepared = { ...prepared, assessment: charged, shouldAttach: false };
      }
    } catch (error) {
      captureException(error, {
        tags: { source: 'seat_capacity_service_fee_attach' },
        extra: { subscriptionStripeId, invoiceId: invoiceObj.id },
      });
    }
  }

  // If the invoice is open or draft, attempt to pay it to trigger PaymentIntent creation
  if (invoiceObj && (invoiceObj.status === 'open' || invoiceObj.status === 'draft')) {
    try {
      // Finalize if draft
      if (invoiceObj.status === 'draft') {
        invoiceObj = await client.invoices.finalizeInvoice(invoiceObj.id);
      }

      if (attempt) {
        // Best-effort pre-charge report: a failed enqueue is reported, but must not look like a
        // payment failure to the catch below.
        await reportSeatChangeAttempt({
          subscription: updatedSubscription,
          amountCents: invoiceObj.amount_due,
          userId: attempt.userId,
          ip: attempt.ip,
          ipCountry: attempt.ipCountry,
          ja4: attempt.ja4,
        }).catch(error => {
          captureException(error, { tags: { source: 'bouncer_charge_attempted' } });
        });
      }

      // Attempt to pay the invoice - this will create a PaymentIntent and attempt charge
      const paidInvoice = (await client.invoices.pay(invoiceObj.id, {
        expand: ['payment_intent'],
      })) as Stripe.Invoice & { payment_intent?: Stripe.PaymentIntent | string | null };
      invoiceObj = paidInvoice;

      if (typeof paidInvoice.payment_intent === 'object' && paidInvoice.payment_intent) {
        paymentIntent = paidInvoice.payment_intent;
      } else if (typeof paidInvoice.payment_intent === 'string') {
        paymentIntent = await client.paymentIntents.retrieve(paidInvoice.payment_intent);
      }
    } catch (payError) {
      // Invoice.pay() throws when payment fails (e.g., needs 3DS/SCA)
      // When this happens with subscriptions, Stripe may void the original invoice
      // and create a NEW invoice with the PaymentIntent that requires action.
      // We need to list recent invoices for the subscription and find the one
      // with a payment_intent in requires_action status.

      // List recent invoices for this subscription to find one with requires_action
      const recentInvoices = await client.invoices.list({
        subscription: subscriptionStripeId,
        limit: 5,
        expand: ['data.payment_intent'],
      });

      type InvoiceWithPaymentIntent = Stripe.Invoice & {
        payment_intent?: Stripe.PaymentIntent | string | null;
      };

      // Find an invoice with a payment_intent that requires action
      for (const inv of recentInvoices.data) {
        const invWithPi = inv as InvoiceWithPaymentIntent;
        const pi = invWithPi.payment_intent;
        if (typeof pi === 'object' && pi && pi.status === 'requires_action') {
          paymentIntent = pi;
          break;
        }
      }

      // If still not found, try listing PaymentIntents directly for the customer
      if (!paymentIntent) {
        // subscription.customer can be a string ID, expanded Customer object, or DeletedCustomer.
        // Extract the customer ID string regardless of the shape.
        const customerId =
          typeof subscription.customer === 'string'
            ? subscription.customer
            : subscription.customer?.id;

        if (customerId) {
          const paymentIntents = await client.paymentIntents.list({
            customer: customerId,
            limit: 5,
          });

          for (const pi of paymentIntents.data) {
            if (pi.status === 'requires_action') {
              paymentIntent = pi;
              break;
            }
          }
        }
      }

      // If we couldn't identify a requires_action payment intent, the invoice payment
      // failed for another reason (e.g., card declined, insufficient funds).
      // Re-throw to avoid falsely treating the seat update as successful.
      if (!paymentIntent || paymentIntent.status !== 'requires_action') {
        throw payError;
      }
    }
  }

  if (paymentIntent && paymentIntent.status === 'requires_action') {
    // 3DS authentication is required - return the client secret for frontend handling
    return {
      success: false,
      message:
        'Payment requires additional authentication. Please complete the verification process.',
      requiresAction: true,
      paymentIntentClientSecret: paymentIntent.client_secret ?? undefined,
    };
  }

  if (
    paymentIntent &&
    (paymentIntent.status === 'requires_payment_method' || paymentIntent.status === 'canceled')
  ) {
    // Payment failed for another reason
    throw new Error('Payment failed. Please update your payment method and try again.');
  }

  if (isIncreasingSeats && invoiceObj?.status === 'paid' && updatedSubscription.pending_update) {
    // A pending_if_incomplete quantity change applies only once its invoice settles.
    updatedSubscription = await client.subscriptions.retrieve(subscriptionStripeId, {
      expand: ['latest_invoice.lines'],
    });
  }

  if (isIncreasingSeats) {
    if (!invoiceObj || invoiceObj.status !== 'paid') {
      throw new Error(
        `Seat increase payment was not completed for subscription ${subscriptionStripeId}`
      );
    }
    if (updatedSubscription.pending_update) {
      throw new Error(
        `Seat increase for subscription ${subscriptionStripeId} is still pending payment`
      );
    }
  }

  if (
    isIncreasingSeats &&
    organizationPassItem &&
    invoiceObj?.status === 'paid' &&
    invoiceObj.amount_paid > 0
  ) {
    const reconciled = await handleOrganizationKiloPassInvoicePaid({
      invoice: invoiceObj,
      subscription: updatedSubscription,
      paidSeatCount: paidSeatQuantity,
      serviceFee: {
        store: feeDeps.store,
        stripe: feeDeps.stripe,
        deps: {
          now,
          sendAlert: feeDeps.sendAlert,
        },
      },
    });
    if (!reconciled) {
      warnExceptInTest('Could not eagerly reconcile organization Kilo Pass seat increase', {
        subscriptionStripeId,
        invoiceId: invoiceObj.id,
      });
    }
  }

  // immediately update our seats purchases - it will usually be updated again by the webhook
  // but this allows us to be immediately consistent
  await handleSubscriptionEvent(updatedSubscription, idempotencyKey);

  return {
    success: true,
    message: `Subscription updated to ${newSeatCount} seats successfully.`,
  };
}

async function handleUpdateSeatCountRequiresActionError(
  error: unknown,
  subscriptionStripeId: string
): Promise<UpdateSeatCountResult> {
  const isStripeError = error instanceof Stripe.errors.StripeError;
  const stripeError = error as Stripe.errors.StripeError & {
    payment_intent?: Stripe.PaymentIntent;
    raw?: {
      payment_intent?: Stripe.PaymentIntent;
    };
  };
  const errorCode = isStripeError ? stripeError.code : undefined;
  const requires3DS =
    errorCode === 'subscription_payment_intent_requires_action' ||
    errorCode === 'invoice_payment_intent_requires_action';

  if (isStripeError && requires3DS) {
    if (stripeError.payment_intent && stripeError.payment_intent.status === 'requires_action') {
      return {
        success: false,
        message:
          'Payment requires additional authentication. Please complete the verification process.',
        requiresAction: true,
        paymentIntentClientSecret: stripeError.payment_intent.client_secret ?? undefined,
      };
    }

    const client = await getStripeClient();
    const updatedSubscription = await client.subscriptions.retrieve(subscriptionStripeId, {
      expand: ['latest_invoice.payment_intent', 'pending_setup_intent'],
    });
    const latestInvoice = updatedSubscription.latest_invoice as
      | (Stripe.Invoice & { payment_intent?: Stripe.PaymentIntent | string | null })
      | null;

    let paymentIntent: Stripe.PaymentIntent | null = null;
    if (
      latestInvoice &&
      typeof latestInvoice.payment_intent === 'object' &&
      latestInvoice.payment_intent !== null
    ) {
      paymentIntent = latestInvoice.payment_intent;
    }
    if (!paymentIntent && latestInvoice) {
      const paymentIntentId =
        typeof latestInvoice.payment_intent === 'string' ? latestInvoice.payment_intent : undefined;
      if (paymentIntentId) {
        paymentIntent = await client.paymentIntents.retrieve(paymentIntentId);
      }
    }
    if (!paymentIntent) {
      const recentInvoices = await client.invoices.list({
        subscription: subscriptionStripeId,
        limit: 10,
        expand: ['data.payment_intent'],
      });
      for (const inv of recentInvoices.data) {
        const invoiceWithPi = inv as Stripe.Invoice & {
          payment_intent?: Stripe.PaymentIntent | null;
        };
        const pi = invoiceWithPi.payment_intent;
        if (pi && pi.status === 'requires_action') {
          paymentIntent = pi;
          break;
        }
      }
    }

    if (paymentIntent && paymentIntent.status === 'requires_action') {
      return {
        success: false,
        message:
          'Payment requires additional authentication. Please complete the verification process.',
        requiresAction: true,
        paymentIntentClientSecret: paymentIntent.client_secret ?? undefined,
      };
    }
  }

  throw error;
}
