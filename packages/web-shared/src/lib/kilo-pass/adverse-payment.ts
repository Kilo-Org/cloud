import 'server-only';

import type Stripe from 'stripe';
import {
  kilo_pass_audit_log,
  kilo_pass_issuances,
  kilo_pass_subscriptions,
  kilocode_users,
  stripe_dispute_cases,
} from '@kilocode/db/schema';
import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassCadence,
  KiloPassIssuanceSource,
  KiloPassPaymentProvider,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { appendKiloPassAuditLog } from '@kilocode/web-shared/lib/kilo-pass/issuance';
import {
  getKiloPassMetadataFromStripeMetadata,
  getKiloPassPriceMetadataFromInvoice,
} from '@kilocode/web-shared/lib/kilo-pass/stripe-handlers-metadata';
import { getOrganizationKiloPassMetadata } from '@kilocode/web-shared/lib/kilo-pass-org/stripe-metadata';
import { and, desc, eq, inArray, lte } from 'drizzle-orm';

export type PersonalStripeKiloPassAdversePaymentEvent = 'refund' | 'chargeback' | 'fraud';

const PERSONAL_KILO_PASS_ADVERSE_PAYMENT_SCOPE = 'personal_kilo_pass_adverse_payment';
const NON_BLOCKING_DISPUTE_STATUSES = new Set(['won', 'warning_closed']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getInvoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const subscription = invoice.parent?.subscription_details?.subscription;
  if (!subscription) return null;
  return typeof subscription === 'string' ? subscription : subscription.id;
}

function isPersonalStripeKiloPassInvoice(invoice: Stripe.Invoice): boolean {
  const metadata = invoice.parent?.subscription_details?.metadata;
  if (getOrganizationKiloPassMetadata(metadata) !== null) return false;

  return (
    getKiloPassMetadataFromStripeMetadata(metadata) !== null ||
    getKiloPassPriceMetadataFromInvoice(invoice) !== null
  );
}

/**
 * Resolves the Stripe invoice that funded the given issuance. Yearly cadence cron issuances have
 * no invoice of their own; they are funded by the latest StripeInvoice-sourced issuance in the
 * same yearly period.
 */
export async function getFundingStripeInvoiceIdForIssuance(
  db: DrizzleConnection,
  params: {
    subscriptionId: string;
    cadence: KiloPassCadence;
    issueMonth: string;
    stripeInvoiceId: string | null;
  }
): Promise<string | null> {
  if (params.stripeInvoiceId) return params.stripeInvoiceId;
  if (params.cadence !== KiloPassCadence.Yearly) return null;

  const rows = await db
    .select({ stripeInvoiceId: kilo_pass_issuances.stripe_invoice_id })
    .from(kilo_pass_issuances)
    .where(
      and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, params.subscriptionId),
        eq(kilo_pass_issuances.source, KiloPassIssuanceSource.StripeInvoice),
        lte(kilo_pass_issuances.issue_month, params.issueMonth)
      )
    )
    .orderBy(desc(kilo_pass_issuances.issue_month))
    .limit(1);

  return rows[0]?.stripeInvoiceId ?? null;
}

type PersonalStripeKiloPassSubscription = {
  id: string;
  kiloUserId: string;
  stripeSubscriptionId: string | null;
  status: string;
  cadence: KiloPassCadence;
};

async function findPersonalStripeKiloPassSubscription(
  db: DrizzleConnection,
  invoice: Stripe.Invoice
): Promise<PersonalStripeKiloPassSubscription | null> {
  const stripeSubscriptionId = getInvoiceSubscriptionId(invoice);

  if (stripeSubscriptionId) {
    const rows = await db
      .select({
        id: kilo_pass_subscriptions.id,
        kiloUserId: kilo_pass_subscriptions.kilo_user_id,
        stripeSubscriptionId: kilo_pass_subscriptions.stripe_subscription_id,
        status: kilo_pass_subscriptions.status,
        cadence: kilo_pass_subscriptions.cadence,
      })
      .from(kilo_pass_subscriptions)
      .where(
        and(
          eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubscriptionId),
          eq(kilo_pass_subscriptions.payment_provider, KiloPassPaymentProvider.Stripe)
        )
      )
      .limit(1);
    if (rows[0]) return rows[0];
  }

  const issuanceRows = await db
    .select({ subscriptionId: kilo_pass_issuances.kilo_pass_subscription_id })
    .from(kilo_pass_issuances)
    .where(eq(kilo_pass_issuances.stripe_invoice_id, invoice.id))
    .limit(1);
  const subscriptionId = issuanceRows[0]?.subscriptionId;
  if (!subscriptionId) return null;

  const rows = await db
    .select({
      id: kilo_pass_subscriptions.id,
      kiloUserId: kilo_pass_subscriptions.kilo_user_id,
      stripeSubscriptionId: kilo_pass_subscriptions.stripe_subscription_id,
      status: kilo_pass_subscriptions.status,
      cadence: kilo_pass_subscriptions.cadence,
    })
    .from(kilo_pass_subscriptions)
    .where(
      and(
        eq(kilo_pass_subscriptions.id, subscriptionId),
        eq(kilo_pass_subscriptions.payment_provider, KiloPassPaymentProvider.Stripe)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Idempotently records an adverse Stripe payment event for a personal Kilo Pass subscription and
 * clears the usage-triggered bonus threshold when it applies to the current active period.
 */
export async function recordPersonalStripeKiloPassAdversePayment(params: {
  db: DrizzleConnection;
  invoice: Stripe.Invoice | null;
  eventId: string;
  eventType: string;
  adverseEvent: PersonalStripeKiloPassAdversePaymentEvent;
  stripeChargeId?: string | null;
  stripeDisputeId?: string | null;
  /** For a refund: whether it returned the whole charge, not a goodwill part of it. */
  fullyRefunded?: boolean;
}): Promise<void> {
  const { invoice } = params;
  if (!invoice?.id) return;
  if (!isPersonalStripeKiloPassInvoice(invoice)) return;

  let subscription = await findPersonalStripeKiloPassSubscription(params.db, invoice);
  let verifiedKiloUserId = subscription?.kiloUserId ?? null;
  if (!verifiedKiloUserId) {
    const metadata = getKiloPassMetadataFromStripeMetadata(
      invoice.parent?.subscription_details?.metadata
    );
    if (metadata) {
      const userRows = await params.db
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, metadata.kiloUserId))
        .limit(1);
      verifiedKiloUserId = userRows[0]?.id ?? null;
    }
  }
  if (!verifiedKiloUserId) return;

  if (!subscription) {
    const activeSubscriptionRows = await params.db
      .select({
        id: kilo_pass_subscriptions.id,
        kiloUserId: kilo_pass_subscriptions.kilo_user_id,
        stripeSubscriptionId: kilo_pass_subscriptions.stripe_subscription_id,
        status: kilo_pass_subscriptions.status,
        cadence: kilo_pass_subscriptions.cadence,
      })
      .from(kilo_pass_subscriptions)
      .where(
        and(
          eq(kilo_pass_subscriptions.kilo_user_id, verifiedKiloUserId),
          eq(kilo_pass_subscriptions.payment_provider, KiloPassPaymentProvider.Stripe),
          eq(kilo_pass_subscriptions.status, 'active')
        )
      )
      .limit(1);
    subscription = activeSubscriptionRows[0] ?? null;
  }

  const idempotencyKey = [
    PERSONAL_KILO_PASS_ADVERSE_PAYMENT_SCOPE,
    params.eventId,
    params.adverseEvent,
    invoice.id,
  ].join(':');
  const existingRows = await params.db
    .select({ id: kilo_pass_audit_log.id })
    .from(kilo_pass_audit_log)
    .where(eq(kilo_pass_audit_log.idempotency_key, idempotencyKey))
    .limit(1);

  if (existingRows.length === 0) {
    await appendKiloPassAuditLog(params.db, {
      action: KiloPassAuditLogAction.StripeWebhookReceived,
      result: KiloPassAuditLogResult.Success,
      kiloUserId: verifiedKiloUserId,
      kiloPassSubscriptionId: subscription?.id ?? null,
      idempotencyKey,
      stripeEventId: params.eventId,
      stripeInvoiceId: invoice.id,
      stripeSubscriptionId: subscription?.stripeSubscriptionId ?? getInvoiceSubscriptionId(invoice),
      payload: {
        scope: PERSONAL_KILO_PASS_ADVERSE_PAYMENT_SCOPE,
        type: params.eventType,
        adverseEvent: params.adverseEvent,
        stripeChargeId: params.stripeChargeId ?? null,
        stripeDisputeId: params.stripeDisputeId ?? null,
        ...(params.fullyRefunded === undefined ? {} : { fullyRefunded: params.fullyRefunded }),
      },
    });
  }

  if (!subscription || subscription.status !== 'active') return;

  const latestIssuanceRows = await params.db
    .select({
      issueMonth: kilo_pass_issuances.issue_month,
      stripeInvoiceId: kilo_pass_issuances.stripe_invoice_id,
    })
    .from(kilo_pass_issuances)
    .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, subscription.id))
    .orderBy(desc(kilo_pass_issuances.issue_month))
    .limit(1);
  const latestIssuance = latestIssuanceRows[0];
  if (!latestIssuance) return;

  const fundingInvoiceId = await getFundingStripeInvoiceIdForIssuance(params.db, {
    subscriptionId: subscription.id,
    cadence: subscription.cadence,
    issueMonth: latestIssuance.issueMonth,
    stripeInvoiceId: latestIssuance.stripeInvoiceId,
  });
  if (fundingInvoiceId !== invoice.id) return;

  await params.db
    .update(kilocode_users)
    .set({ kilo_pass_threshold: null })
    .where(eq(kilocode_users.id, subscription.kiloUserId));
}

function getAdversePaymentEventKind(
  payload: unknown
): PersonalStripeKiloPassAdversePaymentEvent | null {
  if (!isRecord(payload)) return null;

  const explicit = payload.adverseEvent ?? payload.adversePaymentEvent;
  if (explicit === 'refund' || explicit === 'chargeback' || explicit === 'fraud') {
    return explicit;
  }

  if (payload.type === 'charge.refunded') return 'refund';
  if (payload.type === 'charge.dispute.created') return 'chargeback';
  if (payload.type === 'charge.updated') return 'fraud';

  return null;
}

export type StripeInvoiceAdversePayment = {
  /** An adverse event that still stands. It stops bonuses and referral rewards. */
  event: PersonalStripeKiloPassAdversePaymentEvent | null;
  /**
   * The money went back: a full refund or a blocking dispute. Only this stops base
   * credits the customer prepaid. A partial refund or a fraud warning does not. A
   * refund recorded before `fullyRefunded` existed counts as a full one.
   */
  reversed: boolean;
};

export async function getStripeAdversePaymentForInvoice(
  db: DrizzleConnection,
  params: { invoiceId: string }
): Promise<StripeInvoiceAdversePayment> {
  const rows = await db
    .select({ payload: kilo_pass_audit_log.payload_json })
    .from(kilo_pass_audit_log)
    .where(
      and(
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.StripeWebhookReceived),
        eq(kilo_pass_audit_log.result, KiloPassAuditLogResult.Success),
        eq(kilo_pass_audit_log.stripe_invoice_id, params.invoiceId)
      )
    );

  const chargebackDisputeIds: string[] = [];
  let event: PersonalStripeKiloPassAdversePaymentEvent | null = null;

  for (const { payload } of rows) {
    const kind = getAdversePaymentEventKind(payload);
    if (kind === null) continue;

    if (kind === 'chargeback') {
      const disputeId =
        isRecord(payload) && typeof payload.stripeDisputeId === 'string'
          ? payload.stripeDisputeId
          : null;
      if (!disputeId) return { event: 'chargeback', reversed: true };
      chargebackDisputeIds.push(disputeId);
      continue;
    }

    if (kind === 'refund' && isRecord(payload) && payload.fullyRefunded !== false) {
      return { event: 'refund', reversed: true };
    }
    event ??= kind;
  }

  if (await hasBlockingDispute(db, chargebackDisputeIds)) {
    return { event: 'chargeback', reversed: true };
  }
  return { event, reversed: false };
}

export async function hasStripeAdversePaymentEventForInvoice(
  db: DrizzleConnection,
  params: { invoiceId: string }
): Promise<boolean> {
  return (await getStripeAdversePaymentForInvoice(db, params)).event !== null;
}

async function hasBlockingDispute(
  db: DrizzleConnection,
  disputeIds: readonly string[]
): Promise<boolean> {
  if (disputeIds.length === 0) return false;

  const disputeRows = await db
    .select({
      disputeId: stripe_dispute_cases.stripe_dispute_id,
      stripeStatus: stripe_dispute_cases.stripe_status,
    })
    .from(stripe_dispute_cases)
    .where(inArray(stripe_dispute_cases.stripe_dispute_id, [...disputeIds]));

  const statusByDisputeId = new Map(
    disputeRows.map(row => [row.disputeId, row.stripeStatus] as const)
  );

  return disputeIds.some(disputeId => {
    const status = statusByDisputeId.get(disputeId);
    return !status || !NON_BLOCKING_DISPUTE_STATUSES.has(status);
  });
}
