import type { Organization, User } from '@kilocode/db/schema';
import { organizations, credit_transactions, transactional_email_log } from '@kilocode/db/schema';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  getOrganizationById,
  getOrganizationMembers,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { createStripeCustomer, getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import {
  findOrganizationPayerFamily,
  type OrganizationPayerFamily,
} from '@kilocode/worker-utils/account-access';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type Stripe from 'stripe';
import { resolveStripeReceiptUrl, type StripeConfig } from '@kilocode/web-shared/lib/credits';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { grantEntityCreditForCategory } from '@kilocode/web-shared/lib/promotionalCredits';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { SYSTEM_AUTO_TOP_UP_USER_ID } from '@kilocode/web-shared/lib/autoTopUpConstants';
import { captureException, captureMessage } from '@sentry/nextjs';
import { sendCreditsTopUpEmail } from '@kilocode/web-shared/lib/email';
import { IS_IN_AUTOMATED_TEST } from '@kilocode/web-shared/lib/config.server';
import { after } from 'next/server';
import {
  resolvePaidCreditPolicy,
  type PaidCreditGrant,
} from '@kilocode/web-shared/lib/paidCreditPolicy';
import { reconcileCreditExpirationsInTransaction } from '@kilocode/db/credit-expiration';
import { recordRefundDebtRepayment } from '@kilocode/db/credit-refund-repayments';

/**
 * The Stripe metadata that ties an organization customer or checkout to its payer family: the
 * root organization. Bouncer reads it to see that a sub-organization paying with the family's card
 * belongs to an established organization.
 */
export type OrganizationPaymentTrustMetadata = {
  rootOrganizationId: string;
};

export async function getOrganizationPaymentTrustMetadata(
  organizationId: Organization['id'],
  payerFamily?: OrganizationPayerFamily | null | undefined
): Promise<OrganizationPaymentTrustMetadata> {
  const family =
    payerFamily !== undefined ? payerFamily : await findOrganizationPayerFamily(db, organizationId);
  return { rootOrganizationId: family?.payerRootOrganizationId ?? organizationId };
}

export function hasCurrentOrganizationPaymentTrustMetadata(
  current: Record<string, string> | null | undefined,
  expected: OrganizationPaymentTrustMetadata
): boolean {
  return Object.entries(expected).every(([key, value]) => current?.[key] === value);
}

export type ReconcileOrganizationStripeCustomerTrustMetadataResult = {
  status: 'updated' | 'unchanged' | 'missing';
  metadata: OrganizationPaymentTrustMetadata;
};

const NO_SUCH_CUSTOMER = 'No such customer';

export async function reconcileOrganizationStripeCustomerTrustMetadata(params: {
  organizationId: Organization['id'];
  stripeCustomerId: string;
  execute: boolean;
  client?: Stripe;
}): Promise<ReconcileOrganizationStripeCustomerTrustMetadataResult> {
  const metadata = await getOrganizationPaymentTrustMetadata(params.organizationId);
  const client = params.client ?? (await getStripeClient());
  try {
    const stripeCustomer = await client.customers.retrieve(params.stripeCustomerId);
    if ('deleted' in stripeCustomer) {
      return { status: 'missing', metadata };
    }
    if (hasCurrentOrganizationPaymentTrustMetadata(stripeCustomer.metadata, metadata)) {
      return { status: 'unchanged', metadata };
    }
    if (params.execute) {
      await client.customers.update(params.stripeCustomerId, { metadata });
    }
    return { status: 'updated', metadata };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes(NO_SUCH_CUSTOMER)) {
      return { status: 'missing', metadata };
    }
    throw error;
  }
}

/**
 * Rewrites an organization customer's `rootOrganizationId` after a hierarchy change moves it to a
 * different family root. Best-effort: a failure is logged and never fails the change, and the
 * backfill repairs any customer left stale.
 */
export async function syncOrganizationStripeRootMetadata(
  organizationId: Organization['id']
): Promise<void> {
  try {
    const [org] = await db
      .select({ stripeCustomerId: organizations.stripe_customer_id })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1);
    if (!org?.stripeCustomerId) return;
    const trustMetadata = await getOrganizationPaymentTrustMetadata(organizationId);
    const client = await getStripeClient();
    await client.customers.update(org.stripeCustomerId, { metadata: trustMetadata });
  } catch (error) {
    captureException(error, {
      tags: { source: 'organization_stripe_root_metadata' },
      extra: { organizationId },
    });
    logExceptInTest(`Could not update the Stripe root metadata for organization ${organizationId}`);
  }
}

export async function getOrCreateStripeCustomerIdForOrganization(
  organizationId: Organization['id'],
  mockCreateStripeCustomer?: (params: {
    name: string;
    metadata: { organizationId: string; rootOrganizationId?: string };
  }) => Promise<Stripe.Customer>,
  options?: {
    organization?: Organization | undefined;
    payerFamily?: OrganizationPayerFamily | null | undefined;
  }
): Promise<string> {
  const org = options?.organization ?? (await getOrganizationById(organizationId));
  if (!org) {
    throw new Error('Organization not found');
  }
  if (org.stripe_customer_id != null) {
    logExceptInTest(
      `Found existing Stripe customer ID for organization ${organizationId}: ${org.stripe_customer_id}`
    );
    return org.stripe_customer_id;
  }

  const trustMetadata = await getOrganizationPaymentTrustMetadata(
    organizationId,
    options?.payerFamily
  );

  // Serialize customer creation per organization using an advisory lock
  // to prevent concurrent requests from creating duplicate Stripe customers.
  return await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${organizationId}))`);

    // Re-check after acquiring lock — another process may have set it
    const [freshOrg] = await tx
      .select({ stripe_customer_id: organizations.stripe_customer_id })
      .from(organizations)
      .where(eq(organizations.id, organizationId));

    if (freshOrg?.stripe_customer_id != null) {
      return freshOrg.stripe_customer_id;
    }

    const stripeCustomerFn = mockCreateStripeCustomer || createStripeCustomer;
    const customer = await stripeCustomerFn({
      name: org.name,
      metadata: { organizationId, ...trustMetadata },
    });

    try {
      const rows = await tx
        .update(organizations)
        .set({ stripe_customer_id: customer.id })
        .where(and(eq(organizations.id, organizationId), isNull(organizations.stripe_customer_id)))
        .returning();

      if (!rows.length || !rows[0].stripe_customer_id) {
        // Another process won despite the advisory lock (should be unreachable).
        throw new Error('Failed to create Stripe customer for organization');
      }
      return rows[0].stripe_customer_id;
    } catch (error) {
      logExceptInTest(
        `Orphaned Stripe customer ${customer.id} created for org ${organizationId} — manual cleanup required`
      );
      throw error;
    }
  });
}

type Config = StripeConfig;
type ProcessTopupForOrganizationOptions = {
  paidCredit?: PaidCreditGrant;
  isAutoTopUp?: boolean;
  serviceFeeCents?: number;
  grossPaidCents?: number;
  creditsCents?: number;
  /**
   * Runs at the start of the transaction that inserts the credit transaction,
   * before the organization row lock taken by credit expiration reconciliation.
   * Use it to acquire related row locks in the same order as other transactions
   * that update the same rows.
   */
  beforeCreditTransaction?: (tx: DrizzleTransaction) => Promise<void>;
  /**
   * Runs inside the transaction that inserts the credit transaction, and only
   * when a new row is inserted. Throwing rolls back the credit insert, balance
   * update, and audit log.
   */
  onCreditTransactionInserted?: (tx: DrizzleTransaction) => Promise<void>;
};
const ORGANIZATION_CREDITS_TOP_UP_CONFIRMATION_EMAIL_TYPE =
  'organization_credits_top_up_confirmation';

export async function getTopUpConfirmationRecipientsForOrganization(
  organizationId: Organization['id']
): Promise<string[]> {
  const members = await getTopUpConfirmationRecipientMembersForOrganization(organizationId);
  return members.map(member => member.email);
}

async function getTopUpConfirmationRecipientMembersForOrganization(
  organizationId: Organization['id']
): Promise<Array<{ id: User['id']; email: string }>> {
  const members = await getOrganizationMembers(organizationId);
  const recipientsByEmail = new Map<string, { id: User['id']; email: string }>();

  for (const member of members) {
    if (member.status === 'active' && canManageOrganizationBilling(member.role)) {
      recipientsByEmail.set(member.email, { id: member.id, email: member.email });
    }
  }

  return [...recipientsByEmail.values()];
}

export async function maybeSendOrganizationTopUpConfirmationEmail(params: {
  userId: User['id'];
  organization: Organization;
  amountInCents: number;
  serviceFeeCents?: number;
  grossPaidCents?: number;
  creditsCents?: number;
  stripeChargeOrInvoiceId: string;
  isAutoTopUp: boolean;
  purchaseDate?: Date;
}): Promise<void> {
  const {
    userId,
    organization,
    amountInCents,
    serviceFeeCents = 0,
    grossPaidCents = amountInCents,
    creditsCents = amountInCents,
    stripeChargeOrInvoiceId,
    isAutoTopUp,
    purchaseDate,
  } = params;

  let insertedMarker = false;

  try {
    const insertResult = await db
      .insert(transactional_email_log)
      .values({
        user_id: userId === SYSTEM_AUTO_TOP_UP_USER_ID ? null : userId,
        organization_id: organization.id,
        email_type: ORGANIZATION_CREDITS_TOP_UP_CONFIRMATION_EMAIL_TYPE,
        idempotency_key: stripeChargeOrInvoiceId,
      })
      .onConflictDoNothing();

    insertedMarker = (insertResult.rowCount ?? 0) > 0;
  } catch (error) {
    captureException(error, {
      tags: { source: 'organization_credits_topup_email', failure_type: 'marker_insert' },
      extra: {
        user_id: userId,
        organization_id: organization.id,
        stripeChargeOrInvoiceId,
        isAutoTopUp,
      },
    });
    return;
  }

  if (!insertedMarker) return;

  let recipients: Array<{ id: User['id']; email: string }>;
  try {
    recipients = await getTopUpConfirmationRecipientMembersForOrganization(organization.id);
  } catch (error) {
    captureException(error, {
      tags: { source: 'organization_credits_topup_email', failure_type: 'recipient_lookup' },
      extra: {
        user_id: userId,
        organization_id: organization.id,
        stripeChargeOrInvoiceId,
        isAutoTopUp,
      },
    });
    await deleteOrganizationTopUpEmailMarkerBestEffort({
      stripeChargeOrInvoiceId,
      userId,
      organizationId: organization.id,
      isAutoTopUp,
      cleanupReason: 'recipient_lookup',
    });
    return;
  }

  if (recipients.length === 0) {
    captureMessage('Organization top-up confirmation email skipped: no eligible recipients', {
      level: 'warning',
      tags: { source: 'organization_credits_topup_email' },
      extra: { user_id: userId, organization_id: organization.id, stripeChargeOrInvoiceId },
    });
    return;
  }

  let receiptUrl: string | null;
  try {
    receiptUrl = await resolveStripeReceiptUrl(stripeChargeOrInvoiceId);
  } catch (error) {
    captureException(error, {
      tags: { source: 'organization_credits_topup_email', failure_type: 'receipt_lookup' },
      extra: {
        user_id: userId,
        organization_id: organization.id,
        stripeChargeOrInvoiceId,
        isAutoTopUp,
      },
    });
    await deleteOrganizationTopUpEmailMarkerBestEffort({
      stripeChargeOrInvoiceId,
      userId,
      organizationId: organization.id,
      isAutoTopUp,
      cleanupReason: 'receipt_lookup',
    });
    return;
  }

  let sentEmails = 0;
  // Known-safe failures: the provider API was never called for this
  // recipient (e.g. `provider_not_configured`), so retrying cannot
  // duplicate anything already delivered.
  let knownSafeFailures = 0;
  // Ambiguous failures: `sendCreditsTopUpEmail` threw (network timeout,
  // provider 5xx, etc). We cannot tell whether the provider already
  // accepted/delivered the message before the exception surfaced, so these
  // must NOT be treated as safe to retry.
  let ambiguousFailures = 0;
  const [creditTransaction] = await db
    .select({ expiryDate: credit_transactions.expiry_date })
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.organization_id, organization.id),
        eq(credit_transactions.stripe_payment_id, stripeChargeOrInvoiceId)
      )
    )
    .limit(1);

  for (const [recipientIndex, recipient] of recipients.entries()) {
    try {
      const sendResult = await sendCreditsTopUpEmail({
        to: recipient.email,
        variant: isAutoTopUp ? 'org_auto' : 'org_manual',
        principalCents: amountInCents,
        serviceFeeCents,
        grossPaidCents,
        creditsCents,
        purchaseDate: purchaseDate ?? new Date(),
        creditExpiryDate: creditTransaction?.expiryDate
          ? new Date(creditTransaction.expiryDate)
          : null,
        receiptUrl,
        organizationId: organization.id,
        organizationName: organization.name,
      });

      if (sendResult.sent) {
        sentEmails += 1;
      } else {
        knownSafeFailures += 1;
        captureMessage('Organization top-up confirmation email send failed', {
          level: 'warning',
          tags: {
            source: 'organization_credits_topup_email',
            reason: sendResult.reason,
          },
          extra: {
            user_id: userId,
            organization_id: organization.id,
            stripeChargeOrInvoiceId,
            isAutoTopUp,
            recipient_index: recipientIndex + 1,
            recipient_total: recipients.length,
          },
        });
      }
    } catch (error) {
      ambiguousFailures += 1;
      captureException(error, {
        tags: { source: 'organization_credits_topup_email', failure_type: 'recipient_send' },
        extra: {
          user_id: userId,
          organization_id: organization.id,
          stripeChargeOrInvoiceId,
          isAutoTopUp,
          recipient_index: recipientIndex + 1,
          recipient_total: recipients.length,
        },
      });
    }
  }

  // Only roll back the marker when every failure is known to be safe to
  // retry. If even one recipient hit an ambiguous failure, leave the marker
  // in place: a retry (webhook redelivery or the recovery path) could
  // otherwise re-send to a recipient who already received the email,
  // producing the duplicate top-up emails this dedupe exists to prevent.
  if (sentEmails === 0 && knownSafeFailures > 0 && ambiguousFailures === 0) {
    await deleteOrganizationTopUpEmailMarkerBestEffort({
      stripeChargeOrInvoiceId,
      userId,
      organizationId: organization.id,
      isAutoTopUp,
      cleanupReason: 'all_retryable_failures',
    });
  }
}

async function deleteOrganizationTopUpEmailMarkerBestEffort(params: {
  stripeChargeOrInvoiceId: string;
  userId: User['id'];
  organizationId: Organization['id'];
  isAutoTopUp: boolean;
  cleanupReason: 'recipient_lookup' | 'receipt_lookup' | 'all_retryable_failures';
}): Promise<void> {
  const { stripeChargeOrInvoiceId, userId, organizationId, isAutoTopUp, cleanupReason } = params;

  try {
    await deleteOrganizationTopUpEmailMarker(stripeChargeOrInvoiceId);
  } catch (error) {
    captureException(error, {
      tags: {
        source: 'organization_credits_topup_email',
        failure_type: 'marker_cleanup',
        cleanup_reason: cleanupReason,
      },
      extra: {
        user_id: userId,
        organization_id: organizationId,
        stripeChargeOrInvoiceId,
        isAutoTopUp,
      },
    });
  }
}

async function deleteOrganizationTopUpEmailMarker(stripeChargeOrInvoiceId: string): Promise<void> {
  await db
    .delete(transactional_email_log)
    .where(
      and(
        eq(transactional_email_log.email_type, ORGANIZATION_CREDITS_TOP_UP_CONFIRMATION_EMAIL_TYPE),
        eq(transactional_email_log.idempotency_key, stripeChargeOrInvoiceId)
      )
    );
}

export async function processTopupForOrganization(
  kiloUserId: User['id'],
  organizationId: Organization['id'],
  amountInCents: number,
  config: Config,
  options: ProcessTopupForOrganizationOptions = {}
): Promise<boolean> {
  const {
    isAutoTopUp = false,
    serviceFeeCents = 0,
    grossPaidCents = amountInCents,
    creditsCents = amountInCents,
  } = options;
  const organization = await getOrganizationById(organizationId);
  if (!organization) throw new Error('Organization not found: ' + organizationId);

  let user: User | undefined;
  if (kiloUserId !== SYSTEM_AUTO_TOP_UP_USER_ID) {
    user = (await findUserById(kiloUserId)) ?? undefined;
    if (!user) {
      logExceptInTest(`User ${kiloUserId} not found for organization top-up ${organizationId}`);
    }
  }

  const creditDescription = `Organization top-up via ${config.type}`;
  const creditAmountInMicrodollars = toMicrodollars(amountInCents / 100);
  const policy = resolvePaidCreditPolicy(
    options.paidCredit ?? { source: 'stripe', purchasedAt: new Date(), terms: 'legacy' }
  );
  const creditTransactionId = crypto.randomUUID();

  const didInsertCreditTransaction = await db.transaction(async (tx: DrizzleTransaction) => {
    await options.beforeCreditTransaction?.(tx);

    const current = await reconcileCreditExpirationsInTransaction(
      { type: 'organization', id: organization.id },
      tx
    );
    const baseline = Math.min(current.microdollars_used, current.total_microdollars_acquired);
    logExceptInTest(
      `processing topup for ${organization.id} - ${amountInCents} in transaction with payment id ${config.stripe_payment_id}`
    );

    const result = await tx
      .insert(credit_transactions)
      .values({
        id: creditTransactionId,
        kilo_user_id: kiloUserId,
        organization_id: organization.id,
        is_free: false,
        amount_microdollars: creditAmountInMicrodollars,
        description: creditDescription,
        stripe_payment_id: config.stripe_payment_id,
        original_baseline_microdollars_used: current.microdollars_used,
        expiration_baseline_microdollars_used: baseline,
        ...policy,
      })
      .onConflictDoNothing();

    if (result.rowCount === 0) {
      logExceptInTest(
        `Skipping duplicate topup for ${organization.id} - payment id ${config.stripe_payment_id} already processed`
      );
      return false;
    }
    await recordRefundDebtRepayment(tx, {
      owner: { type: 'organization', id: organization.id },
      transactionId: creditTransactionId,
      priorAcquired: current.total_microdollars_acquired,
      priorUsed: current.microdollars_used,
      amountMicrodollars: creditAmountInMicrodollars,
    });

    await tx
      .update(organizations)
      .set({
        total_microdollars_acquired: sql`${organizations.total_microdollars_acquired} + ${Math.round(creditAmountInMicrodollars)}`,
        microdollars_balance: sql`${organizations.microdollars_balance} + ${Math.round(creditAmountInMicrodollars)}`,
        ...(policy.expiry_date && {
          next_credit_expiration_at: sql`LEAST(${organizations.next_credit_expiration_at}, ${policy.expiry_date}::timestamptz)`,
        }),
      })
      .where(eq(organizations.id, organization.id));

    await createAuditLog({
      action: 'organization.purchase_credits',
      actor_id: kiloUserId,
      actor_email: user?.google_user_email || 'unknown',
      actor_name: user?.google_user_name || 'unknown',
      details: { id: 'funds.purchased', amount: amountInCents / 100, method: config.type },
      organization_id: organization.id,
      message: `Purchased $${(amountInCents / 100).toFixed(2)} credit via ${config.type}`,
      tx,
    });

    await options.onCreditTransactionInserted?.(tx);

    return true;
  });

  if (!didInsertCreditTransaction) {
    const existingCreditTransaction = await getExistingOrganizationTopUpCreditTransaction({
      organizationId: organization.id,
      stripeChargeOrInvoiceId: config.stripe_payment_id,
      expectedAmountMicrodollars: creditAmountInMicrodollars,
    });

    if (!existingCreditTransaction) {
      return false;
    }

    await recoverOrganizationTopUpConfirmationEmailIfMissing({
      userId: kiloUserId,
      organization,
      amountInCents,
      serviceFeeCents,
      grossPaidCents,
      creditsCents,
      stripeChargeOrInvoiceId: config.stripe_payment_id,
      isAutoTopUp,
      purchaseDate: new Date(existingCreditTransaction.createdAt),
    });
    return false;
  }

  if (process.env.NODE_ENV === 'test') {
    // 2025-12-03: temporarily disable this promo until devrel decides it's time to go live with it.
    if (user) {
      await grantEntityCreditForCategory(
        { organization, user },
        { credit_category: 'team-topup-bonus-2025', counts_as_selfservice: false }
      );
    }
  }

  await scheduleOrganizationTopUpConfirmationEmail({
    userId: kiloUserId,
    organization,
    amountInCents,
    serviceFeeCents,
    grossPaidCents,
    creditsCents,
    stripeChargeOrInvoiceId: config.stripe_payment_id,
    isAutoTopUp,
  });
  return true;
}

async function recoverOrganizationTopUpConfirmationEmailIfMissing(params: {
  userId: User['id'];
  organization: Organization;
  amountInCents: number;
  serviceFeeCents?: number;
  grossPaidCents?: number;
  creditsCents?: number;
  stripeChargeOrInvoiceId: string;
  isAutoTopUp: boolean;
  purchaseDate: Date;
}): Promise<void> {
  await scheduleOrganizationTopUpConfirmationEmail(params);
}

async function getExistingOrganizationTopUpCreditTransaction(params: {
  organizationId: Organization['id'];
  stripeChargeOrInvoiceId: string;
  expectedAmountMicrodollars: number;
}): Promise<{ createdAt: string } | undefined> {
  const [creditTransaction] = await db
    .select({
      organizationId: credit_transactions.organization_id,
      amountMicrodollars: credit_transactions.amount_microdollars,
      createdAt: credit_transactions.created_at,
    })
    .from(credit_transactions)
    .where(eq(credit_transactions.stripe_payment_id, params.stripeChargeOrInvoiceId))
    .limit(1);

  if (
    !creditTransaction ||
    creditTransaction.organizationId !== params.organizationId ||
    creditTransaction.amountMicrodollars !== params.expectedAmountMicrodollars
  ) {
    captureMessage('Organization top-up duplicate payment id mismatch', {
      level: 'error',
      tags: { source: 'organization_credits_topup_email' },
      extra: {
        organization_id: params.organizationId,
        stripeChargeOrInvoiceId: params.stripeChargeOrInvoiceId,
        existing_organization_id: creditTransaction?.organizationId,
        existing_amount_microdollars: creditTransaction?.amountMicrodollars,
        expected_amount_microdollars: params.expectedAmountMicrodollars,
      },
    });
    return undefined;
  }

  return { createdAt: creditTransaction.createdAt };
}

async function scheduleOrganizationTopUpConfirmationEmail(params: {
  userId: User['id'];
  organization: Organization;
  amountInCents: number;
  serviceFeeCents?: number;
  grossPaidCents?: number;
  creditsCents?: number;
  stripeChargeOrInvoiceId: string;
  isAutoTopUp: boolean;
  purchaseDate?: Date;
}): Promise<void> {
  if (IS_IN_AUTOMATED_TEST) {
    await maybeSendOrganizationTopUpConfirmationEmail(params);
    return;
  }

  after(() => maybeSendOrganizationTopUpConfirmationEmail(params));
}
