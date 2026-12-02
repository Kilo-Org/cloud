process.env.STRIPE_KILOCLAW_2026_03_19_STANDARD_INTRO_PRICE_ID ||= 'price_legacy_standard_intro';
process.env.STRIPE_KILOCLAW_2026_03_19_STANDARD_PRICE_ID ||= 'price_legacy_standard';
process.env.STRIPE_KILOCLAW_2026_03_19_COMMIT_PRICE_ID ||= 'price_legacy_commit';
process.env.STRIPE_KILOCLAW_2026_05_10_STANDARD_PRICE_ID ||= 'price_current_standard';
process.env.STRIPE_KILOCLAW_2026_05_10_COMMIT_PRICE_ID ||= 'price_current_commit';

import { and, eq } from 'drizzle-orm';
import { CURRENT_KILOCLAW_PRICE_VERSION, insertKiloClawSubscriptionChangeLog } from '@kilocode/db';
import {
  credit_transactions,
  kiloclaw_email_log,
  kiloclaw_instances,
  kiloclaw_subscriptions,
  kilocode_users,
  transactional_email_log,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { processTopUp, resolveStripeReceiptUrl } from '@kilocode/web-shared/lib/credits';
import {
  KILOCLAW_SUBSCRIPTION_STARTED_EMAIL_TYPE,
  shouldSendSubscriptionStartedEmailForActivation,
} from '@/lib/kiloclaw/credit-billing';
import type * as creditBillingModule from '@/lib/kiloclaw/credit-billing';
import {
  renderTemplate,
  buildCreditsTopUpCreditsRowSection,
  buildCreditsTopUpInfoRow,
  buildCreditsTopUpReceiptSection,
  buildCreditsTopUpExpirySection,
  buildCreditsTopUpServiceFeeSection,
  type RawHtml,
  subjects,
  sendCreditsTopUpEmail,
  sendKiloClawSubscriptionStartedEmail,
} from '@kilocode/web-shared/lib/email';
import { processFirstTopupBonus } from '@kilocode/web-shared/lib/firstTopupBonus';
import { grantCreditForCategory } from '@kilocode/web-shared/lib/promotionalCredits';

jest.mock('@kilocode/web-shared/lib/firstTopupBonus', () => ({
  processFirstTopupBonus: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/promotionalCredits', () => ({
  grantCreditForCategory: jest.fn(async () => ({
    success: true,
    message: 'ok',
    amount_usd: 1,
    credit_transaction_id: 'promo-credit-id',
  })),
}));

jest.mock('@/lib/kiloclaw/instance-lifecycle', () => ({
  autoResumeIfSuspended: jest.fn(async () => {}),
  clearTrialInactivityStopAfterTrialTransition: jest.fn(async () => {}),
}));

jest.mock('@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus', () => ({
  computeUsageTriggeredMonthlyBonusDecision: jest.fn(() => ({ bonusPercentApplied: 0 })),
  maybeIssueKiloPassBonusFromUsageThreshold: jest.fn(async () => {}),
}));

jest.mock('@/lib/impact/affiliate-events', () => ({
  enqueueAffiliateEventForUser: jest.fn(async () => {}),
  buildAffiliateEventDedupeKey: jest.fn(() => 'test-dedupe-key'),
  recordAffiliateAttributionAndQueueParentEvent: jest.fn(async () => {}),
}));

const processFirstTopupBonusMock = jest.mocked(processFirstTopupBonus);
const grantCreditForCategoryMock = jest.mocked(grantCreditForCategory);

type SendViaMailgunParams = { to: string; subject: string; html: string; replyTo?: string };
const sendViaMailgunMock = jest.fn<Promise<boolean>, [SendViaMailgunParams]>(async () => true);
const verifyEmailMock = jest.fn<Promise<boolean>, [string]>(async () => true);

jest.mock('@kilocode/web-shared/lib/email-mailgun', () => ({
  getEmailVerificationRecipient: (email: string) => email,
  sendViaMailgun: (params: SendViaMailgunParams) => sendViaMailgunMock(params),
}));

jest.mock('@kilocode/web-shared/lib/email-neverbounce', () => ({
  verifyEmail: (email: string) => verifyEmailMock(email),
}));

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const client = {
    charges: { retrieve: jest.fn(async () => ({ receipt_url: null })) },
    invoices: { retrieve: jest.fn(async () => ({ hosted_invoice_url: null })) },
    paymentIntents: { retrieve: jest.fn(async () => ({ latest_charge: null })) },
  };
  return { client, getStripeClient: async () => client };
});

import type Stripe from 'stripe';

const { client: stripeClient } = jest.requireMock<{ client: Stripe }>(
  '@kilocode/web-shared/lib/stripe-client'
);

const stripeChargeRetrieveMock = jest.mocked(stripeClient.charges.retrieve);
const stripeInvoiceRetrieveMock = jest.mocked(stripeClient.invoices.retrieve);
const stripePaymentIntentRetrieveMock = jest.mocked(stripeClient.paymentIntents.retrieve);

function feeFreeTopUpCents(cents: number) {
  return {
    principalCents: cents,
    serviceFeeCents: 0,
    grossPaidCents: cents,
    creditsCents: cents,
  };
}

function creditsTopUpTemplateVars(
  overrides: Partial<{
    heading: string;
    intro: string;
    amount_label: string;
    amount_usd: string;
    service_fee_section: ReturnType<typeof buildCreditsTopUpServiceFeeSection>;
    credits_row_section: ReturnType<typeof buildCreditsTopUpCreditsRowSection>;
    purchase_date: string;
    credit_expiry_section: RawHtml;
    credits_url: string;
    receipt_section: ReturnType<typeof buildCreditsTopUpReceiptSection>;
    year: string;
  }> = {}
) {
  return {
    heading: 'Thanks for your top-up',
    intro: 'hello',
    amount_label: 'Amount',
    amount_usd: '15.00',
    service_fee_section: buildCreditsTopUpServiceFeeSection({
      serviceFeeCents: 0,
      grossPaidCents: 1500,
    }),
    credits_row_section: buildCreditsTopUpCreditsRowSection({
      creditsCents: 1500,
      hasServiceFee: false,
    }),
    purchase_date: 'January 1, 2026',
    credit_expiry_section: buildCreditsTopUpExpirySection(undefined),
    credits_url: 'https://app.kilocode.ai/credits',
    receipt_section: buildCreditsTopUpReceiptSection('https://stripe.test/receipt'),
    year: '2026',
    ...overrides,
  };
}

describe('creditsTopUp template', () => {
  test('renders required fields', () => {
    const html = renderTemplate('creditsTopUp', creditsTopUpTemplateVars());

    expect(html).toContain('Thanks for your top-up');
    expect(html).toMatch(
      /<strong class="kc-strong" style="color: #1a1a1a"\s*>Amount:<\/strong\s*>/
    );
    expect(html).toContain('$15.00 USD');
    expect(html).toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">Credits:</strong> $15.00 USD'
    );
    expect(html).toContain('January 1, 2026');
    expect(html).toContain('https://app.kilocode.ai/credits');
    expect(html).toContain('https://stripe.test/receipt');
    expect(html).not.toContain('Service fee (5%)');
    expect(html).not.toContain('Credit principal');
    expect(html).not.toContain('Total paid');
  });

  test('omits receipt section when receipt URL is missing', () => {
    const html = renderTemplate(
      'creditsTopUp',
      creditsTopUpTemplateVars({
        heading: 'h',
        intro: 'i',
        amount_usd: '5.00',
        receipt_section: buildCreditsTopUpReceiptSection(null),
      })
    );

    expect(html).not.toContain('View your Stripe receipt');
  });

  test('injects escaped service-fee rows without template conditionals', () => {
    const html = renderTemplate(
      'creditsTopUp',
      creditsTopUpTemplateVars({
        amount_label: 'Credits added',
        amount_usd: '20.00',
        service_fee_section: buildCreditsTopUpServiceFeeSection({
          serviceFeeCents: 100,
          grossPaidCents: 2100,
        }),
        credits_row_section: buildCreditsTopUpCreditsRowSection({
          creditsCents: 2000,
          hasServiceFee: true,
        }),
      })
    );

    expect(html).toMatch(
      /<strong class="kc-strong" style="color: #1a1a1a"\s*>Credits added:<\/strong\s*>/
    );
    expect(html).toContain('$20.00 USD');
    expect(html).toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">Service fee (5%):</strong> $1.00 USD'
    );
    expect(html).toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">Total paid:</strong> $21.00 USD'
    );
    expect(html).not.toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">Credits:</strong>'
    );
    expect(html).not.toContain('Credit principal');
    expect(html).not.toContain('Amount:');
  });

  test('renders the persisted purchased-credit deadline or nonexpiring terms', () => {
    const expiring = renderTemplate(
      'creditsTopUp',
      creditsTopUpTemplateVars({
        credit_expiry_section: buildCreditsTopUpExpirySection(new Date('2027-02-28T12:34:00.000Z')),
      })
    );
    expect(expiring).toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">Purchased credits expire:</strong> February 28, 2027 at 12:34 PM UTC.'
    );

    const nonexpiring = renderTemplate(
      'creditsTopUp',
      creditsTopUpTemplateVars({ credit_expiry_section: buildCreditsTopUpExpirySection(null) })
    );
    expect(nonexpiring).toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">Purchased credits:</strong> No expiration.'
    );

    const unknown = renderTemplate('creditsTopUp', creditsTopUpTemplateVars());
    expect(unknown).not.toContain('Purchased credits');
  });
});

describe('subjects map', () => {
  test('includes transactional purchase templates', () => {
    expect(subjects.creditsTopUp).toBeTruthy();
    expect(subjects.kiloClawSubscriptionStarted).toBeTruthy();
    expect(subjects.codeReviewDisabled).toBe('Action Required: Code Reviewer Disabled');
  });
});

describe('kiloPassDuplicateCardCanceled template', () => {
  test('explains payment-method limits without disclosing enforcement details', () => {
    const html = renderTemplate('kiloPassDuplicateCardCanceled', {
      support_url: 'https://kilo.ai/support',
      year: '2026',
    });

    expect(html).toContain('payment method used');
    expect(html).toContain('limits across Kilo Pass accounts');
    expect(html).toMatch(/will be\s+refunded/);
    expect(html).toMatch(/shared\s+payment method for legitimate reasons/);
    expect(html).toContain('https://kilo.ai/support');
    expect(html).not.toContain('active Kilo Pass subscription');
    expect(html).not.toContain('24-hour');
  });
});

describe('codeReviewDisabled template', () => {
  test('renders neutral wording, reason, and recovery link', () => {
    const reason =
      'Code Reviewer was disabled after three repository clone timeouts today. Contact hi@kilo.ai for help, then enable Code Reviewer again.';
    const html = renderTemplate('codeReviewDisabled', {
      reason,
      recovery_url:
        'mailto:hi@kilo.ai?subject=Repository%20clone%20timeouts%20for%20Code%20Reviewer',
      recovery_label: 'Contact support',
      year: '2026',
    });

    expect(html).toContain('Code Reviewer Disabled');
    expect(html).toContain('Code Reviewer was disabled for this reason');
    expect(html).toContain(reason);
    expect(html).toMatch(/Resolve the issue, then enable Code\s+Reviewer again/);
    expect(html).toContain(
      'mailto:hi@kilo.ai?subject=Repository%20clone%20timeouts%20for%20Code%20Reviewer'
    );
    expect(html).toContain('Contact support');
    expect(html).not.toContain('Code Reviewer was disabled because it needs attention.');
    expect(html).not.toContain('configuration attention');
    expect(html).not.toContain('Fix the configuration issue');
  });
});

describe('kiloClawSubscriptionStarted template', () => {
  test('renders required fields', () => {
    const html = renderTemplate('kiloClawSubscriptionStarted', {
      plan_name: 'KiloClaw Standard',
      price_usd: '9.00',
      billing_period: 'May 1, 2026 - June 1, 2026',
      next_billing_date: 'June 1, 2026',
      manage_url: 'https://app.kilocode.ai/claw/subscription',
      year: '2026',
    });

    expect(html).toContain('Your KiloClaw subscription is active');
    expect(html).toContain('KiloClaw Standard');
    expect(html).toContain('$9.00 USD');
    expect(html).toContain('May 1, 2026 - June 1, 2026');
    expect(html).toContain('June 1, 2026');
    expect(html).toContain('https://app.kilocode.ai/claw/subscription');
  });
});

describe('organization KiloClaw lifecycle templates', () => {
  const commonVars = {
    organization_name: 'Acme Corp',
    instance_label: 'Research Claw',
    year: '2026',
  };

  test('renders billing-authority suspension copy with organization billing CTA', () => {
    const html = renderTemplate('clawOrganizationTrialSuspendedBillingAuthority', {
      ...commonVars,
      destruction_date: 'May 25, 2026',
      organization_billing_url: 'https://app.kilocode.ai/organizations/org-123/payment-details',
    });

    expect(html).toContain('Organization KiloClaw Suspended');
    expect(html).toContain('Restore Organization Access');
    expect(html).toContain('Acme Corp');
    expect(html).toContain('Research Claw');
    expect(html).toContain('https://app.kilocode.ai/organizations/org-123/payment-details');
    expect(html).not.toContain('https://app.kilocode.ai/claw');
  });

  test('renders associated-user warning copy with contact-admin guidance and organization CTA', () => {
    const html = renderTemplate('clawOrganizationDestructionWarningUser', {
      ...commonVars,
      destruction_date: 'May 25, 2026',
      organization_claw_url: 'https://app.kilocode.ai/organizations/org-123/claw',
    });

    expect(html).toContain('Ask an organization owner or billing manager');
    expect(html).toContain('View Organization KiloClaw');
    expect(html).toContain('https://app.kilocode.ai/organizations/org-123/claw');
    expect(html).not.toContain('https://app.kilocode.ai/claw');
  });

  test('renders user suspension and billing-authority warning variants', () => {
    const suspendedUserHtml = renderTemplate('clawOrganizationTrialSuspendedUser', {
      ...commonVars,
      destruction_date: 'May 25, 2026',
      organization_claw_url: 'https://app.kilocode.ai/organizations/org-123/claw',
    });
    const authorityWarningHtml = renderTemplate(
      'clawOrganizationDestructionWarningBillingAuthority',
      {
        ...commonVars,
        destruction_date: 'May 25, 2026',
        organization_billing_url: 'https://app.kilocode.ai/organizations/org-123/payment-details',
      }
    );

    expect(suspendedUserHtml).toContain('Ask an organization owner or billing manager');
    expect(authorityWarningHtml).toContain('Restore Organization Access');
  });

  test('renders both destroyed variants with organization destinations', () => {
    const billingHtml = renderTemplate('clawOrganizationInstanceDestroyedBillingAuthority', {
      ...commonVars,
      organization_billing_url: 'https://app.kilocode.ai/organizations/org-123/payment-details',
    });
    const userHtml = renderTemplate('clawOrganizationInstanceDestroyedUser', {
      ...commonVars,
      organization_claw_url: 'https://app.kilocode.ai/organizations/org-123/claw',
    });

    expect(billingHtml).toContain('View Organization Billing');
    expect(billingHtml).toContain('https://app.kilocode.ai/organizations/org-123/payment-details');
    expect(userHtml).toContain('Ask an organization owner or billing');
    expect(userHtml).toContain('https://app.kilocode.ai/organizations/org-123/claw');
  });
});

const CREDITS_TOPUP_MANUAL_SUBJECT = subjects.creditsTopUp;
const CREDITS_TOPUP_AUTO_SUBJECT = 'Kilo auto top-up successful';

describe('processTopUp credit top-up email', () => {
  beforeEach(() => {
    sendViaMailgunMock.mockClear();
    verifyEmailMock.mockClear();
    processFirstTopupBonusMock.mockReset();
    grantCreditForCategoryMock.mockReset().mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 1,
      credit_transaction_id: 'promo-credit-id',
    });
  });

  afterEach(() => {
    sendViaMailgunMock.mockClear();
    verifyEmailMock.mockClear();
    processFirstTopupBonusMock.mockReset();
    grantCreditForCategoryMock.mockReset();
  });

  test('sends credit top-up email once for a successful manual top-up', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });

    const stripePaymentId = `ch_test_${Date.now()}_${Math.random()}`;
    const first = await processTopUp(user, 1500, {
      type: 'stripe',
      stripe_payment_id: stripePaymentId,
    });
    expect(first).toBe(true);

    expect(sendViaMailgunMock).toHaveBeenCalledTimes(1);
    const [topUpSend] = sendViaMailgunMock.mock.calls[0];
    expect(topUpSend.subject).toBe(CREDITS_TOPUP_MANUAL_SUBJECT);
    expect(topUpSend.html).toContain('$15.00 USD');
    expect(topUpSend.to).toBe(user.google_user_email);

    sendViaMailgunMock.mockClear();

    const second = await processTopUp(user, 1500, {
      type: 'stripe',
      stripe_payment_id: stripePaymentId,
    });
    expect(second).toBe(false);
    expect(sendViaMailgunMock).not.toHaveBeenCalled();
  });

  test('uses auto-top-up copy when isAutoTopUp is true', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });

    await processTopUp(
      user,
      2000,
      { type: 'stripe', stripe_payment_id: `ch_auto_${Date.now()}_${Math.random()}` },
      { isAutoTopUp: true }
    );

    expect(sendViaMailgunMock).toHaveBeenCalledTimes(1);
    const [autoSend] = sendViaMailgunMock.mock.calls[0];
    expect(autoSend.subject).toBe(CREDITS_TOPUP_AUTO_SUBJECT);
    expect(autoSend.html).toContain('Your auto top-up was successful');
    expect(autoSend.html).not.toContain('Thanks for your top-up');
  });

  test('does not send an email when skipPostTopUpFreeStuff is true', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });

    await processTopUp(
      user,
      1000,
      { type: 'stripe', stripe_payment_id: `ch_skip_${Date.now()}_${Math.random()}` },
      { skipPostTopUpFreeStuff: true }
    );

    expect(sendViaMailgunMock).not.toHaveBeenCalled();

    const [txn] = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, user.id))
      .limit(1);
    expect(txn).toBeTruthy();
  });

  test('recovers confirmation email on webhook retry when first attempt did not send', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });

    const stripePaymentId = `ch_recover_${Date.now()}_${Math.random()}`;

    await db.insert(credit_transactions).values({
      id: crypto.randomUUID(),
      kilo_user_id: user.id,
      is_free: false,
      amount_microdollars: 1500 * 10_000,
      description: 'Top-up via stripe',
      original_baseline_microdollars_used: 0,
      stripe_payment_id: stripePaymentId,
    });

    const retry = await processTopUp(user, 1500, {
      type: 'stripe',
      stripe_payment_id: stripePaymentId,
    });
    expect(retry).toBe(false);
    expect(sendViaMailgunMock).toHaveBeenCalledTimes(1);

    const [marker] = await db
      .select({ id: transactional_email_log.id })
      .from(transactional_email_log)
      .where(eq(transactional_email_log.idempotency_key, stripePaymentId))
      .limit(1);
    expect(marker).toBeTruthy();

    sendViaMailgunMock.mockClear();

    const thirdAttempt = await processTopUp(user, 1500, {
      type: 'stripe',
      stripe_payment_id: stripePaymentId,
    });
    expect(thirdAttempt).toBe(false);
    expect(sendViaMailgunMock).not.toHaveBeenCalled();
  });

  test('uses original credit transaction date when recovering a confirmation email', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });

    const stripePaymentId = `ch_recover_date_${Date.now()}_${Math.random()}`;
    const originalCreatedAt = '2026-01-07T08:30:00.000Z';

    await db.insert(credit_transactions).values({
      id: crypto.randomUUID(),
      kilo_user_id: user.id,
      is_free: false,
      amount_microdollars: 1500 * 10_000,
      description: 'Top-up via stripe',
      original_baseline_microdollars_used: 0,
      stripe_payment_id: stripePaymentId,
      created_at: originalCreatedAt,
    });

    const retry = await processTopUp(user, 1500, {
      type: 'stripe',
      stripe_payment_id: stripePaymentId,
    });
    expect(retry).toBe(false);
    expect(sendViaMailgunMock).toHaveBeenCalledTimes(1);
    const [topUpSend] = sendViaMailgunMock.mock.calls[0];
    expect(topUpSend.html).toContain('January 7, 2026');
  });

  test('writes a transactional_email_log marker on first-attempt send', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });

    const stripePaymentId = `ch_marker_${Date.now()}_${Math.random()}`;
    const first = await processTopUp(user, 1500, {
      type: 'stripe',
      stripe_payment_id: stripePaymentId,
    });
    expect(first).toBe(true);

    const [marker] = await db
      .select({ idempotency_key: transactional_email_log.idempotency_key })
      .from(transactional_email_log)
      .where(eq(transactional_email_log.idempotency_key, stripePaymentId))
      .limit(1);
    expect(marker).toEqual({ idempotency_key: stripePaymentId });
  });

  test('does not duplicate the email after an ambiguous provider exception on retry', async () => {
    // Regression test: an exception thrown by the provider send (e.g. a
    // network timeout after Mailgun already accepted the message) must not
    // roll back the transactional_email_log marker. Rolling it back let a
    // Stripe webhook retry re-send a duplicate confirmation email even
    // though the first send may have already been delivered.
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });

    const stripePaymentId = `ch_ambiguous_${Date.now()}_${Math.random()}`;
    sendViaMailgunMock.mockRejectedValueOnce(new Error('ambiguous network failure'));

    const first = await processTopUp(user, 1500, {
      type: 'stripe',
      stripe_payment_id: stripePaymentId,
    });
    expect(first).toBe(true);
    expect(sendViaMailgunMock).toHaveBeenCalledTimes(1);

    // The marker must still exist despite the send throwing — this is what
    // prevents a webhook retry from re-attempting the send.
    const [marker] = await db
      .select({ idempotency_key: transactional_email_log.idempotency_key })
      .from(transactional_email_log)
      .where(eq(transactional_email_log.idempotency_key, stripePaymentId))
      .limit(1);
    expect(marker).toEqual({ idempotency_key: stripePaymentId });

    sendViaMailgunMock.mockClear();

    // Simulate a Stripe webhook retry for the same charge/invoice hitting
    // the duplicate-credit-transaction recovery path.
    const retry = await processTopUp(user, 1500, {
      type: 'stripe',
      stripe_payment_id: stripePaymentId,
    });
    expect(retry).toBe(false);
    expect(sendViaMailgunMock).not.toHaveBeenCalled();
  });

  test('recovery path skips email when skipPostTopUpFreeStuff is true on retry', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });

    const stripePaymentId = `ch_skip_retry_${Date.now()}_${Math.random()}`;

    await db.insert(credit_transactions).values({
      id: crypto.randomUUID(),
      kilo_user_id: user.id,
      is_free: false,
      amount_microdollars: 1500 * 10_000,
      description: 'Top-up via stripe',
      original_baseline_microdollars_used: 0,
      stripe_payment_id: stripePaymentId,
    });

    const retry = await processTopUp(
      user,
      1500,
      { type: 'stripe', stripe_payment_id: stripePaymentId },
      { skipPostTopUpFreeStuff: true }
    );
    expect(retry).toBe(false);
    expect(sendViaMailgunMock).not.toHaveBeenCalled();

    const [marker] = await db
      .select({ id: transactional_email_log.id })
      .from(transactional_email_log)
      .where(eq(transactional_email_log.idempotency_key, stripePaymentId))
      .limit(1);
    expect(marker).toBeUndefined();
  });

  test('rolls back the credit transaction when the balance update fails before email recovery', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });

    const stripePaymentId = `ch_atomic_${Date.now()}_${Math.random()}`;

    await expect(
      db.transaction(async tx => {
        await tx.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
        await processTopUp(
          user,
          1500,
          { type: 'stripe', stripe_payment_id: stripePaymentId },
          { dbOrTx: tx }
        );
      })
    ).rejects.toThrow();

    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));

    const [txnAfterRollback] = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.stripe_payment_id, stripePaymentId))
      .limit(1);
    expect(txnAfterRollback).toBeUndefined();

    const restoredUser = await insertTestUser(user);
    const retry = await processTopUp(restoredUser, 1500, {
      type: 'stripe',
      stripe_payment_id: stripePaymentId,
    });

    expect(retry).toBe(true);
    expect(sendViaMailgunMock).toHaveBeenCalledTimes(1);

    const [updatedUser] = await db
      .select({ total_microdollars_acquired: kilocode_users.total_microdollars_acquired })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id))
      .limit(1);
    expect(updatedUser?.total_microdollars_acquired).toBe(1500 * 10_000);
  });

  test('sends confirmation email when first top-up bonus fails after credit commit', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    processFirstTopupBonusMock.mockRejectedValueOnce(new Error('bonus failed'));

    const stripePaymentId = `ch_bonus_failure_${Date.now()}_${Math.random()}`;
    const first = await processTopUp(user, 1500, {
      type: 'stripe',
      stripe_payment_id: stripePaymentId,
    });

    expect(first).toBe(true);
    expect(sendViaMailgunMock).toHaveBeenCalledTimes(1);

    const [marker] = await db
      .select({ idempotency_key: transactional_email_log.idempotency_key })
      .from(transactional_email_log)
      .where(eq(transactional_email_log.idempotency_key, stripePaymentId))
      .limit(1);
    expect(marker).toEqual({ idempotency_key: stripePaymentId });
  });

  test('sends auto top-up confirmation email when promo grant fails after credit commit', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    grantCreditForCategoryMock.mockRejectedValueOnce(new Error('promo failed'));

    const stripePaymentId = `ch_auto_promo_failure_${Date.now()}_${Math.random()}`;
    const first = await processTopUp(
      user,
      2000,
      { type: 'stripe', stripe_payment_id: stripePaymentId },
      { isAutoTopUp: true }
    );

    expect(first).toBe(true);
    expect(sendViaMailgunMock).toHaveBeenCalledTimes(1);
    const [topUpSend] = sendViaMailgunMock.mock.calls[0];
    expect(topUpSend.subject).toBe(CREDITS_TOPUP_AUTO_SUBJECT);

    const [marker] = await db
      .select({ idempotency_key: transactional_email_log.idempotency_key })
      .from(transactional_email_log)
      .where(eq(transactional_email_log.idempotency_key, stripePaymentId))
      .limit(1);
    expect(marker).toEqual({ idempotency_key: stripePaymentId });
  });
});

describe('sendCreditsTopUpEmail payload', () => {
  beforeEach(() => {
    sendViaMailgunMock.mockClear();
    verifyEmailMock.mockClear();
  });

  test('manual variant emits the canonical subject, formatted amounts, and a receipt link', async () => {
    const result = await sendCreditsTopUpEmail({
      to: 'recipient@example.com',
      variant: 'manual',
      ...feeFreeTopUpCents(1500),
      purchaseDate: new Date('2026-01-15T12:00:00Z'),
      receiptUrl: 'https://pay.stripe.com/receipts/abc',
    });

    expect(result).toEqual({ sent: true });
    expect(sendViaMailgunMock).toHaveBeenCalledTimes(1);
    const [params] = sendViaMailgunMock.mock.calls[0];
    expect(params.to).toBe('recipient@example.com');
    expect(params.subject).toBe(subjects.creditsTopUp);
    expect(params.html).toMatch(
      /<strong class="kc-strong" style="color: #1a1a1a"\s*>Amount:<\/strong\s*>/
    );
    expect(params.html).toContain('$15.00 USD');
    expect(params.html).toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">Credits:</strong> $15.00 USD'
    );
    expect(params.html).toContain('January 15, 2026');
    expect(params.html).toContain('/credits');
    expect(params.html).toContain('https://pay.stripe.com/receipts/abc');
    expect(params.html).toContain('View your Stripe receipt');
    expect(params.html).not.toContain('Service fee (5%)');
    expect(params.html).not.toContain('Credit principal');
    expect(params.html).not.toContain('Total paid');
  });

  test('positive service fee renders credits added, fee, total paid, and date', async () => {
    await sendCreditsTopUpEmail({
      to: 'recipient@example.com',
      variant: 'manual',
      principalCents: 2000,
      serviceFeeCents: 100,
      grossPaidCents: 2100,
      creditsCents: 2000,
      purchaseDate: new Date('2026-01-15T12:00:00Z'),
      receiptUrl: null,
    });

    const [params] = sendViaMailgunMock.mock.calls[0];
    expect(params.html).toMatch(
      /<strong class="kc-strong" style="color: #1a1a1a"\s*>Credits added:<\/strong\s*>/
    );
    expect(params.html).toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">Service fee (5%):</strong> $1.00 USD'
    );
    expect(params.html).toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">Total paid:</strong> $21.00 USD'
    );
    expect(params.html).toContain('$20.00 USD');
    expect(params.html).not.toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">Credits:</strong>'
    );
    expect(params.html).toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">Date:</strong> January 15, 2026'
    );
    expect(params.html).not.toContain('Amount:');
    expect(params.html).not.toContain('Credit principal');
  });

  test('fee-free top-ups omit the fee row without exposing an exemption reason', async () => {
    const feeSection = buildCreditsTopUpServiceFeeSection({
      serviceFeeCents: 0,
      grossPaidCents: 1500,
    });
    expect(feeSection.html).toBe('');

    await sendCreditsTopUpEmail({
      to: 'recipient@example.com',
      variant: 'manual',
      ...feeFreeTopUpCents(1500),
      purchaseDate: new Date('2026-01-15T12:00:00Z'),
      receiptUrl: null,
    });

    const [params] = sendViaMailgunMock.mock.calls[0];
    expect(params.html).toMatch(
      /<strong class="kc-strong" style="color: #1a1a1a"\s*>Amount:<\/strong\s*>/
    );
    expect(params.html).toContain('$15.00 USD');
    expect(params.html).toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">Credits:</strong> $15.00 USD'
    );
    expect(params.html).not.toContain('Service fee (5%)');
    expect(params.html).not.toContain('Credit principal');
    expect(params.html).not.toContain('Total paid');
    expect(params.html).not.toContain('exempt');
    expect(params.html).not.toContain('waiver');
    expect(params.html).not.toContain('failed to apply');
  });

  test('escapes organization names, receipt URLs, and optional fee-row interpolations', async () => {
    const injectedRow = buildCreditsTopUpInfoRow(
      'Service fee (5%)<script>alert(1)</script>',
      '$1.00 USD & more'
    );
    expect(injectedRow).toContain('Service fee (5%)&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(injectedRow).toContain('$1.00 USD &amp; more');
    expect(injectedRow).not.toContain('<script>alert(1)</script>');

    const receipt = buildCreditsTopUpReceiptSection(
      'https://stripe.test/receipt?q="><script>alert(1)</script>'
    );
    expect(receipt.html).toContain('&quot;');
    expect(receipt.html).toContain('&lt;script&gt;');
    expect(receipt.html).not.toContain('<script>alert(1)</script>');

    await sendCreditsTopUpEmail({
      to: 'billing@example.com',
      variant: 'org_manual',
      principalCents: 2000,
      serviceFeeCents: 100,
      grossPaidCents: 2100,
      creditsCents: 2000,
      purchaseDate: new Date('2026-04-01T00:00:00Z'),
      receiptUrl: 'https://pay.stripe.com/receipts/" onclick="alert(1)',
      organizationId: 'org_123',
      organizationName: 'Acme <script>alert(1)</script>',
    });

    const [params] = sendViaMailgunMock.mock.calls[0];
    expect(params.html).toContain('Acme &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(params.html).not.toContain('<script>alert(1)</script>');
    expect(params.html).toContain('&quot;');
    expect(params.html).not.toContain('" onclick="alert(1)');
    expect(params.html).toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">Service fee (5%):</strong> $1.00 USD'
    );
  });

  test('auto variant overrides the subject and swaps the heading copy', async () => {
    await sendCreditsTopUpEmail({
      to: 'recipient@example.com',
      variant: 'auto',
      ...feeFreeTopUpCents(2000),
      purchaseDate: new Date('2026-02-01T00:00:00Z'),
      receiptUrl: null,
    });

    const [params] = sendViaMailgunMock.mock.calls[0];
    expect(params.subject).toBe('Kilo auto top-up successful');
    expect(params.html).toContain('Your auto top-up was successful');
    expect(params.html).not.toContain('View your Stripe receipt');
  });

  test('org_manual variant emits org copy and organization payment details URL', async () => {
    await sendCreditsTopUpEmail({
      to: 'billing@example.com',
      variant: 'org_manual',
      ...feeFreeTopUpCents(2500),
      purchaseDate: new Date('2026-04-01T00:00:00Z'),
      receiptUrl: 'https://pay.stripe.com/receipts/org-manual',
      organizationId: 'org_123',
      organizationName: 'Acme Labs',
    });

    const [params] = sendViaMailgunMock.mock.calls[0];
    expect(params.subject).toBe('Your Kilo org credit top-up');
    expect(params.html).toContain('Team credits added');
    expect(params.html).toContain(
      'A Kilo credit top-up has been processed for Acme Labs. The credits are now available to the organization.'
    );
    expect(params.html).toContain(
      'href="http://localhost:3000/organizations/org_123/payment-details"'
    );
    expect(params.html).toContain('https://pay.stripe.com/receipts/org-manual');
  });

  test('org_auto variant emits team auto-top-up copy and organization payment details URL', async () => {
    await sendCreditsTopUpEmail({
      to: 'billing@example.com',
      variant: 'org_auto',
      ...feeFreeTopUpCents(4000),
      purchaseDate: new Date('2026-05-01T00:00:00Z'),
      receiptUrl: null,
      organizationId: 'org_456',
      organizationName: 'Globex',
    });

    const [params] = sendViaMailgunMock.mock.calls[0];
    expect(params.subject).toBe('Kilo team auto top-up successful');
    expect(params.html).toContain('Team auto top-up was successful');
    expect(params.html).toContain(
      'Globex was automatically topped up so your team can keep using Kilo without interruption. The new credits are available now.'
    );
    expect(params.html).toContain(
      'href="http://localhost:3000/organizations/org_456/payment-details"'
    );
    expect(params.html).not.toContain('/credits');
  });

  // @ts-expect-error org top-up emails need organizationId or creditsUrl.
  const invalidOrganizationTopUpEmailParams: Parameters<typeof sendCreditsTopUpEmail>[0] = {
    to: 'billing@example.com',
    variant: 'org_manual',
    ...feeFreeTopUpCents(2500),
    purchaseDate: new Date('2026-04-01T00:00:00Z'),
    receiptUrl: null,
    organizationName: 'Acme Labs',
  };

  test('org variants require an organization destination at the type boundary', () => {
    expect(invalidOrganizationTopUpEmailParams).toBeDefined();
  });

  test('org variants reject missing organization destination at runtime', async () => {
    await expect(
      sendCreditsTopUpEmail({
        to: 'billing@example.com',
        variant: 'org_manual',
        ...feeFreeTopUpCents(2500),
        purchaseDate: new Date('2026-04-01T00:00:00Z'),
        receiptUrl: null,
        organizationName: 'Acme Labs',
      } as Parameters<typeof sendCreditsTopUpEmail>[0])
    ).rejects.toThrow('Organization top-up emails require creditsUrl or organizationId');

    expect(sendViaMailgunMock).not.toHaveBeenCalled();
  });

  test('org variants ignore empty URL overrides when an organization ID is available', async () => {
    await sendCreditsTopUpEmail({
      to: 'billing@example.com',
      variant: 'org_manual',
      ...feeFreeTopUpCents(2500),
      purchaseDate: new Date('2026-04-01T00:00:00Z'),
      receiptUrl: null,
      creditsUrl: '',
      organizationId: 'org_123',
      organizationName: 'Acme Labs',
    });

    const [params] = sendViaMailgunMock.mock.calls[0];
    expect(params.html).toContain(
      'href="http://localhost:3000/organizations/org_123/payment-details"'
    );
    expect(params.html).not.toContain('href=""');
  });

  test('null receipt URL renders an empty receipt section without breaking the template', async () => {
    await sendCreditsTopUpEmail({
      to: 'recipient@example.com',
      variant: 'manual',
      ...feeFreeTopUpCents(500),
      purchaseDate: new Date('2026-03-01T00:00:00Z'),
      receiptUrl: null,
    });

    const [params] = sendViaMailgunMock.mock.calls[0];
    expect(params.html).toContain('$5.00 USD');
    expect(params.html).not.toContain('View your Stripe receipt');
  });

  test('neverbounce rejection short-circuits before Mailgun is called', async () => {
    verifyEmailMock.mockImplementationOnce(async () => false);

    const result = await sendCreditsTopUpEmail({
      to: 'bad@example.com',
      variant: 'manual',
      ...feeFreeTopUpCents(1000),
      purchaseDate: new Date(),
      receiptUrl: null,
    });

    expect(result).toEqual({ sent: false, reason: 'neverbounce_rejected' });
    expect(sendViaMailgunMock).not.toHaveBeenCalled();
  });

  test('mailgun misconfiguration surfaces as provider_not_configured', async () => {
    sendViaMailgunMock.mockImplementationOnce(async () => false);

    const result = await sendCreditsTopUpEmail({
      to: 'recipient@example.com',
      variant: 'manual',
      ...feeFreeTopUpCents(1000),
      purchaseDate: new Date(),
      receiptUrl: null,
    });

    expect(result).toEqual({ sent: false, reason: 'provider_not_configured' });
  });
});

describe('sendKiloClawSubscriptionStartedEmail payload', () => {
  beforeEach(() => {
    sendViaMailgunMock.mockClear();
    verifyEmailMock.mockClear();
  });

  test('emits canonical subject, formatted price/date, and manage subscription URL', async () => {
    const result = await sendKiloClawSubscriptionStartedEmail({
      to: 'recipient@example.com',
      planName: 'KiloClaw Standard',
      priceCents: 900,
      billingPeriod: 'May 1, 2026 - June 1, 2026',
      nextBillingDate: new Date('2026-06-01T00:00:00Z'),
    });

    expect(result).toEqual({ sent: true });
    expect(sendViaMailgunMock).toHaveBeenCalledTimes(1);
    const [params] = sendViaMailgunMock.mock.calls[0];
    expect(params.to).toBe('recipient@example.com');
    expect(params.subject).toBe(subjects.kiloClawSubscriptionStarted);
    expect(params.html).toContain('KiloClaw Standard');
    expect(params.html).toContain('$9.00 USD');
    expect(params.html).toContain('June 1, 2026');
    expect(params.html).toContain('/claw/subscription');
  });

  test('zero-cent activation still renders a valid price', async () => {
    await sendKiloClawSubscriptionStartedEmail({
      to: 'recipient@example.com',
      planName: 'KiloClaw Standard',
      priceCents: 0,
      billingPeriod: 'May 1, 2026 - June 1, 2026',
      nextBillingDate: new Date('2026-06-01T00:00:00Z'),
    });

    const [params] = sendViaMailgunMock.mock.calls[0];
    expect(params.html).toContain('$0.00 USD');
  });

  test('neverbounce rejection short-circuits before Mailgun is called', async () => {
    verifyEmailMock.mockImplementationOnce(async () => false);

    const result = await sendKiloClawSubscriptionStartedEmail({
      to: 'bad@example.com',
      planName: 'KiloClaw Standard',
      priceCents: 900,
      billingPeriod: 'May 1, 2026 - June 1, 2026',
      nextBillingDate: new Date('2026-06-01T00:00:00Z'),
    });

    expect(result).toEqual({ sent: false, reason: 'neverbounce_rejected' });
    expect(sendViaMailgunMock).not.toHaveBeenCalled();
  });

  test('mailgun misconfiguration surfaces as provider_not_configured', async () => {
    sendViaMailgunMock.mockImplementationOnce(async () => false);

    const result = await sendKiloClawSubscriptionStartedEmail({
      to: 'recipient@example.com',
      planName: 'KiloClaw Standard',
      priceCents: 900,
      billingPeriod: 'May 1, 2026 - June 1, 2026',
      nextBillingDate: new Date('2026-06-01T00:00:00Z'),
    });

    expect(result).toEqual({ sent: false, reason: 'provider_not_configured' });
  });
});

describe('KiloClaw subscription-started idempotency', () => {
  test('activation eligibility excludes renewals and dunning recovery', () => {
    expect(shouldSendSubscriptionStartedEmailForActivation('trialing')).toBe(true);
    expect(shouldSendSubscriptionStartedEmailForActivation('canceled')).toBe(true);
    expect(shouldSendSubscriptionStartedEmailForActivation('active')).toBe(false);
    expect(shouldSendSubscriptionStartedEmailForActivation('past_due')).toBe(false);
    expect(shouldSendSubscriptionStartedEmailForActivation('unpaid')).toBe(false);
    expect(shouldSendSubscriptionStartedEmailForActivation(null)).toBe(false);
  });

  test('email log dedupes webhook replays for the same activation period', async () => {
    const user = await insertTestUser({});
    const [instance] = await db
      .insert(kiloclaw_instances)
      .values({
        user_id: user.id,
        sandbox_id: `test-sandbox-${crypto.randomUUID()}`,
      })
      .returning();
    const periodStart = new Date().toISOString();

    const first = await db
      .insert(kiloclaw_email_log)
      .values({
        user_id: user.id,
        instance_id: instance.id,
        email_type: KILOCLAW_SUBSCRIPTION_STARTED_EMAIL_TYPE,
        period_start: periodStart,
      })
      .onConflictDoNothing();
    expect(first.rowCount).toBe(1);

    const replay = await db
      .insert(kiloclaw_email_log)
      .values({
        user_id: user.id,
        instance_id: instance.id,
        email_type: KILOCLAW_SUBSCRIPTION_STARTED_EMAIL_TYPE,
        period_start: periodStart,
      })
      .onConflictDoNothing();
    expect(replay.rowCount).toBe(0);
  });

  test('email log allows a new row for a later activation period', async () => {
    const user = await insertTestUser({});
    const [instance] = await db
      .insert(kiloclaw_instances)
      .values({
        user_id: user.id,
        sandbox_id: `test-sandbox-${crypto.randomUUID()}`,
      })
      .returning();
    const firstPeriodStart = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const secondPeriodStart = new Date().toISOString();

    const first = await db
      .insert(kiloclaw_email_log)
      .values({
        user_id: user.id,
        instance_id: instance.id,
        email_type: KILOCLAW_SUBSCRIPTION_STARTED_EMAIL_TYPE,
        period_start: firstPeriodStart,
      })
      .onConflictDoNothing();
    expect(first.rowCount).toBe(1);

    const second = await db
      .insert(kiloclaw_email_log)
      .values({
        user_id: user.id,
        instance_id: instance.id,
        email_type: KILOCLAW_SUBSCRIPTION_STARTED_EMAIL_TYPE,
        period_start: secondPeriodStart,
      })
      .onConflictDoNothing();
    expect(second.rowCount).toBe(1);

    const rows = await db
      .select({ id: kiloclaw_email_log.id })
      .from(kiloclaw_email_log)
      .where(
        and(
          eq(kiloclaw_email_log.user_id, user.id),
          eq(kiloclaw_email_log.instance_id, instance.id),
          eq(kiloclaw_email_log.email_type, KILOCLAW_SUBSCRIPTION_STARTED_EMAIL_TYPE)
        )
      );
    expect(rows).toHaveLength(2);
  });
});

describe('applyStripeFundedKiloClawPeriod subscription-started email', () => {
  beforeEach(() => {
    sendViaMailgunMock.mockClear();
    verifyEmailMock.mockClear();
    processFirstTopupBonusMock.mockReset();
    grantCreditForCategoryMock.mockReset().mockResolvedValue({
      success: true,
      message: 'ok',
      amount_usd: 1,
      credit_transaction_id: 'promo-credit-id',
    });
  });

  afterEach(() => {
    sendViaMailgunMock.mockClear();
    verifyEmailMock.mockClear();
    processFirstTopupBonusMock.mockReset();
    grantCreditForCategoryMock.mockReset();
  });

  async function applyStripeFundedKiloClawPeriod(
    params: Omit<
      Parameters<typeof creditBillingModule.applyStripeFundedKiloClawPeriod>[0],
      'stripeSubscriptionStatus'
    >
  ): Promise<boolean> {
    const mod = await import('@/lib/kiloclaw/credit-billing');
    return mod.applyStripeFundedKiloClawPeriod({ ...params, stripeSubscriptionStatus: 'active' });
  }

  async function enrollWithCredits(
    params: Parameters<typeof creditBillingModule.enrollWithCredits>[0]
  ): Promise<void> {
    const mod = await import('@/lib/kiloclaw/credit-billing');
    return mod.enrollWithCredits(params);
  }

  async function seedSubscription(params: {
    userId: string;
    status: 'trialing' | 'canceled' | 'active' | 'past_due' | 'unpaid';
    plan: 'trial' | 'standard' | 'commit';
    stripeSubscriptionId: string;
  }) {
    const [instance] = await db
      .insert(kiloclaw_instances)
      .values({
        user_id: params.userId,
        sandbox_id: `test-sandbox-${crypto.randomUUID()}`,
      })
      .returning();
    const now = new Date();
    const [subscription] = await db
      .insert(kiloclaw_subscriptions)
      .values({
        user_id: params.userId,
        instance_id: instance.id,
        stripe_subscription_id: params.stripeSubscriptionId,
        payment_source: 'stripe',
        kiloclaw_price_version: CURRENT_KILOCLAW_PRICE_VERSION,
        plan: params.plan,
        status: params.status,
        trial_started_at:
          params.plan === 'trial' ? new Date(now.getTime() - 14 * 86_400_000).toISOString() : null,
        trial_ends_at:
          params.plan === 'trial' ? new Date(now.getTime() - 7 * 86_400_000).toISOString() : null,
        current_period_start:
          params.plan !== 'trial' ? new Date(now.getTime() - 30 * 86_400_000).toISOString() : null,
        current_period_end:
          params.plan !== 'trial' ? new Date(now.getTime() - 1 * 86_400_000).toISOString() : null,
      })
      .returning();
    return { instance, subscription };
  }

  function countSubscriptionStartedSends(): number {
    return sendViaMailgunMock.mock.calls
      .map(([params]) => params)
      .filter(p => p.subject === subjects.kiloClawSubscriptionStarted).length;
  }

  async function countEmailLogRows(userId: string, instanceId: string): Promise<number> {
    const rows = await db
      .select({ id: kiloclaw_email_log.id })
      .from(kiloclaw_email_log)
      .where(
        and(
          eq(kiloclaw_email_log.user_id, userId),
          eq(kiloclaw_email_log.instance_id, instanceId),
          eq(kiloclaw_email_log.email_type, KILOCLAW_SUBSCRIPTION_STARTED_EMAIL_TYPE)
        )
      );
    return rows.length;
  }

  async function seedCreditEnrollmentAnchor(userId: string) {
    const [instance] = await db
      .insert(kiloclaw_instances)
      .values({
        user_id: userId,
        sandbox_id: `test-sandbox-${crypto.randomUUID()}`,
      })
      .returning();
    await db.insert(kiloclaw_subscriptions).values({
      user_id: userId,
      instance_id: instance.id,
      kiloclaw_price_version: CURRENT_KILOCLAW_PRICE_VERSION,
      plan: 'trial',
      status: 'trialing',
      trial_started_at: new Date().toISOString(),
      trial_ends_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    return instance;
  }

  test('trialing trial -> Stripe settlement sends one subscription-started email and writes the log row', async () => {
    const user = await insertTestUser({});
    const stripeSubscriptionId = `sub_trialing_${crypto.randomUUID()}`;
    const { instance } = await seedSubscription({
      userId: user.id,
      status: 'trialing',
      plan: 'trial',
      stripeSubscriptionId,
    });

    const applied = await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId,
      stripePaymentId: `ch_${crypto.randomUUID()}`,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      amountMicrodollars: 9_000_000,
      periodStart: new Date().toISOString(),
      periodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });

    expect(applied).toBe(true);
    expect(countSubscriptionStartedSends()).toBe(1);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(1);
  });

  test('trialing trial -> credit enrollment sends one subscription-started email and writes the log row', async () => {
    const user = await insertTestUser({ total_microdollars_acquired: 60_000_000 });
    const instance = await seedCreditEnrollmentAnchor(user.id);

    await enrollWithCredits({
      userId: user.id,
      instanceId: instance.id,
      plan: 'standard',
      hadPaidSubscription: false,
    });

    expect(countSubscriptionStartedSends()).toBe(1);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(1);

    const [subscription] = await db
      .select()
      .from(kiloclaw_subscriptions)
      .where(eq(kiloclaw_subscriptions.instance_id, instance.id))
      .limit(1);
    const [emailLog] = await db
      .select()
      .from(kiloclaw_email_log)
      .where(
        and(
          eq(kiloclaw_email_log.user_id, user.id),
          eq(kiloclaw_email_log.instance_id, instance.id),
          eq(kiloclaw_email_log.email_type, KILOCLAW_SUBSCRIPTION_STARTED_EMAIL_TYPE)
        )
      )
      .limit(1);

    expect(emailLog?.period_start).toBe(subscription.current_period_start);
  });

  test('canceled trial -> Stripe settlement sends one subscription-started email', async () => {
    const user = await insertTestUser({});
    const stripeSubscriptionId = `sub_canceled_trial_${crypto.randomUUID()}`;
    const { instance } = await seedSubscription({
      userId: user.id,
      status: 'canceled',
      plan: 'trial',
      stripeSubscriptionId,
    });

    const applied = await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId,
      stripePaymentId: `ch_${crypto.randomUUID()}`,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      amountMicrodollars: 9_000_000,
      periodStart: new Date().toISOString(),
      periodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });

    expect(applied).toBe(true);
    expect(countSubscriptionStartedSends()).toBe(1);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(1);
  });

  test('canceled paid row -> Stripe settlement sends one subscription-started email for resubscribe', async () => {
    const user = await insertTestUser({});
    const stripeSubscriptionId = `sub_canceled_paid_${crypto.randomUUID()}`;
    const { instance } = await seedSubscription({
      userId: user.id,
      status: 'canceled',
      plan: 'standard',
      stripeSubscriptionId,
    });

    // Stripe never bills an ended subscription again; resubscribing creates a new one.
    const periodStart = new Date().toISOString();
    const applied = await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId: `sub_resubscribed_${crypto.randomUUID()}`,
      stripePaymentId: `ch_${crypto.randomUUID()}`,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      checkoutConfirmedAt: periodStart,
      amountMicrodollars: 9_000_000,
      periodStart,
      periodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });

    expect(applied).toBe(true);
    expect(countSubscriptionStartedSends()).toBe(1);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(1);
  });

  test('$0 Stripe settlement still sends one subscription-started email', async () => {
    const user = await insertTestUser({});
    const stripeSubscriptionId = `sub_zero_amount_${crypto.randomUUID()}`;
    const { instance } = await seedSubscription({
      userId: user.id,
      status: 'trialing',
      plan: 'trial',
      stripeSubscriptionId,
    });

    const applied = await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId,
      stripePaymentId: `in_${crypto.randomUUID()}`,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      amountMicrodollars: 0,
      periodStart: new Date().toISOString(),
      periodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });

    expect(applied).toBe(true);
    expect(countSubscriptionStartedSends()).toBe(1);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(1);
    const [zeroAmountSend] = sendViaMailgunMock.mock.calls.map(([params]) => params);
    expect(zeroAmountSend.html).toContain('$0.00 USD');
  });

  test('activate -> cancel -> resubscribe on same instance sends a second subscription-started email', async () => {
    const user = await insertTestUser({});
    const stripeSubscriptionId = `sub_resubscribe_${crypto.randomUUID()}`;
    const { instance, subscription } = await seedSubscription({
      userId: user.id,
      status: 'trialing',
      plan: 'trial',
      stripeSubscriptionId,
    });

    await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId,
      stripePaymentId: `ch_first_${crypto.randomUUID()}`,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      amountMicrodollars: 9_000_000,
      periodStart: new Date(Date.now() - 60 * 86_400_000).toISOString(),
      periodEnd: new Date(Date.now() - 30 * 86_400_000).toISOString(),
    });
    expect(countSubscriptionStartedSends()).toBe(1);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(1);

    sendViaMailgunMock.mockClear();
    verifyEmailMock.mockClear();

    await db
      .update(kiloclaw_subscriptions)
      .set({ status: 'canceled' })
      .where(eq(kiloclaw_subscriptions.id, subscription.id));

    // Stripe never bills an ended subscription again; resubscribing creates a new one.
    const resubscribedAt = new Date().toISOString();
    const applied = await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId: `sub_resubscribed_${crypto.randomUUID()}`,
      stripePaymentId: `ch_second_${crypto.randomUUID()}`,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      checkoutConfirmedAt: resubscribedAt,
      amountMicrodollars: 9_000_000,
      periodStart: resubscribedAt,
      periodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });

    expect(applied).toBe(true);
    expect(countSubscriptionStartedSends()).toBe(1);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(2);
  });

  test('subscription.created before invoice.paid -> settlement still sends one subscription-started email', async () => {
    const user = await insertTestUser({});
    const stripeSubscriptionId = `sub_created_before_paid_${crypto.randomUUID()}`;
    const { instance, subscription } = await seedSubscription({
      userId: user.id,
      status: 'trialing',
      plan: 'trial',
      stripeSubscriptionId,
    });

    const periodStart = new Date().toISOString();
    const periodEnd = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const [activatedSubscription] = await db
      .update(kiloclaw_subscriptions)
      .set({
        status: 'active',
        plan: 'standard',
        current_period_start: periodStart,
        current_period_end: periodEnd,
      })
      .where(eq(kiloclaw_subscriptions.id, subscription.id))
      .returning();
    await insertKiloClawSubscriptionChangeLog(db, {
      subscriptionId: subscription.id,
      actor: { actorType: 'system', actorId: 'stripe-webhook' },
      action: 'status_changed',
      reason: 'stripe_subscription_created',
      before: subscription,
      after: activatedSubscription,
    });

    const applied = await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId,
      stripePaymentId: `ch_${crypto.randomUUID()}`,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      amountMicrodollars: 9_000_000,
      periodStart,
      periodEnd,
    });

    expect(applied).toBe(true);
    expect(countSubscriptionStartedSends()).toBe(1);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(1);
  });

  test('active renewal -> no subscription-started email', async () => {
    const user = await insertTestUser({});
    const stripeSubscriptionId = `sub_renewal_${crypto.randomUUID()}`;
    const { instance } = await seedSubscription({
      userId: user.id,
      status: 'active',
      plan: 'standard',
      stripeSubscriptionId,
    });

    const applied = await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId,
      stripePaymentId: `ch_${crypto.randomUUID()}`,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      amountMicrodollars: 9_000_000,
      periodStart: new Date().toISOString(),
      periodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });

    expect(applied).toBe(true);
    expect(countSubscriptionStartedSends()).toBe(0);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(0);
  });

  test('past_due and unpaid recovery settlements do not send subscription-started email', async () => {
    for (const status of ['past_due', 'unpaid'] as const) {
      const user = await insertTestUser({});
      const stripeSubscriptionId = `sub_${status}_${crypto.randomUUID()}`;
      const { instance } = await seedSubscription({
        userId: user.id,
        status,
        plan: 'standard',
        stripeSubscriptionId,
      });

      const applied = await applyStripeFundedKiloClawPeriod({
        userId: user.id,
        metadataInstanceId: instance.id,
        stripeSubscriptionId,
        stripePaymentId: `ch_${crypto.randomUUID()}`,
        plan: 'standard',
        priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
        amountMicrodollars: 9_000_000,
        periodStart: new Date().toISOString(),
        periodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      });

      expect(applied).toBe(true);
      expect(countSubscriptionStartedSends()).toBe(0);
      expect(await countEmailLogRows(user.id, instance.id)).toBe(0);
    }
  });

  test('subscription.created log for a different period does not trigger a renewal email', async () => {
    const user = await insertTestUser({});
    const stripeSubscriptionId = `sub_renewal_after_prior_${crypto.randomUUID()}`;
    const { instance, subscription } = await seedSubscription({
      userId: user.id,
      status: 'active',
      plan: 'standard',
      stripeSubscriptionId,
    });

    await insertKiloClawSubscriptionChangeLog(db, {
      subscriptionId: subscription.id,
      actor: { actorType: 'system', actorId: 'stripe-webhook' },
      action: 'status_changed',
      reason: 'stripe_subscription_created',
      before: { ...subscription, status: 'trialing' },
      after: subscription,
    });
    await insertKiloClawSubscriptionChangeLog(db, {
      subscriptionId: subscription.id,
      actor: { actorType: 'system', actorId: 'kiloclaw-credit-billing' },
      action: 'period_advanced',
      reason: 'stripe_invoice_settlement',
      before: { ...subscription, status: 'trialing' },
      after: subscription,
    });

    const applied = await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId,
      stripePaymentId: `ch_${crypto.randomUUID()}`,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      amountMicrodollars: 9_000_000,
      periodStart: new Date().toISOString(),
      periodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });

    expect(applied).toBe(true);
    expect(countSubscriptionStartedSends()).toBe(0);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(0);
  });

  test('duplicate webhook replay does not send a second email when the log row already exists', async () => {
    const user = await insertTestUser({});
    const stripeSubscriptionId = `sub_replay_${crypto.randomUUID()}`;
    const { instance } = await seedSubscription({
      userId: user.id,
      status: 'trialing',
      plan: 'trial',
      stripeSubscriptionId,
    });
    const periodStart = new Date().toISOString();
    const periodEnd = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const stripePaymentId = `ch_${crypto.randomUUID()}`;

    await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId,
      stripePaymentId,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      amountMicrodollars: 9_000_000,
      periodStart,
      periodEnd,
    });
    expect(countSubscriptionStartedSends()).toBe(1);

    sendViaMailgunMock.mockClear();
    verifyEmailMock.mockClear();

    await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId,
      stripePaymentId,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      amountMicrodollars: 9_000_000,
      periodStart,
      periodEnd,
    });

    expect(countSubscriptionStartedSends()).toBe(0);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(1);
  });

  test('duplicate webhook recovery sends email once when durable activation log exists but email log is missing', async () => {
    const user = await insertTestUser({});
    const stripeSubscriptionId = `sub_recovery_${crypto.randomUUID()}`;
    const { instance } = await seedSubscription({
      userId: user.id,
      status: 'trialing',
      plan: 'trial',
      stripeSubscriptionId,
    });
    const periodStart = new Date().toISOString();
    const periodEnd = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const stripePaymentId = `ch_${crypto.randomUUID()}`;

    await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId,
      stripePaymentId,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      amountMicrodollars: 9_000_000,
      periodStart,
      periodEnd,
    });
    expect(countSubscriptionStartedSends()).toBe(1);

    await db
      .delete(kiloclaw_email_log)
      .where(
        and(
          eq(kiloclaw_email_log.user_id, user.id),
          eq(kiloclaw_email_log.instance_id, instance.id),
          eq(kiloclaw_email_log.email_type, KILOCLAW_SUBSCRIPTION_STARTED_EMAIL_TYPE)
        )
      );
    sendViaMailgunMock.mockClear();
    verifyEmailMock.mockClear();

    await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId,
      stripePaymentId,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      amountMicrodollars: 9_000_000,
      periodStart,
      periodEnd,
    });

    expect(countSubscriptionStartedSends()).toBe(1);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(1);
  });

  test('provider_not_configured clears email log row so a retry can re-attempt', async () => {
    const user = await insertTestUser({});
    const stripeSubscriptionId = `sub_provider_unconfigured_${crypto.randomUUID()}`;
    const { instance } = await seedSubscription({
      userId: user.id,
      status: 'trialing',
      plan: 'trial',
      stripeSubscriptionId,
    });
    sendViaMailgunMock.mockImplementationOnce(async () => false);

    const applied = await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId,
      stripePaymentId: `ch_${crypto.randomUUID()}`,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      amountMicrodollars: 9_000_000,
      periodStart: new Date().toISOString(),
      periodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });

    expect(applied).toBe(true);
    expect(countSubscriptionStartedSends()).toBe(1);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(0);
  });

  test('neverbounce_rejected keeps email log row so terminal addresses do not retry', async () => {
    const user = await insertTestUser({});
    const stripeSubscriptionId = `sub_neverbounce_rejected_${crypto.randomUUID()}`;
    const { instance } = await seedSubscription({
      userId: user.id,
      status: 'trialing',
      plan: 'trial',
      stripeSubscriptionId,
    });
    verifyEmailMock.mockImplementationOnce(async () => false);

    const applied = await applyStripeFundedKiloClawPeriod({
      userId: user.id,
      metadataInstanceId: instance.id,
      stripeSubscriptionId,
      stripePaymentId: `ch_${crypto.randomUUID()}`,
      plan: 'standard',
      priceVersion: CURRENT_KILOCLAW_PRICE_VERSION,
      amountMicrodollars: 9_000_000,
      periodStart: new Date().toISOString(),
      periodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });

    expect(applied).toBe(true);
    expect(verifyEmailMock).toHaveBeenCalledWith(user.google_user_email);
    expect(countSubscriptionStartedSends()).toBe(0);
    expect(await countEmailLogRows(user.id, instance.id)).toBe(1);
  });
});

describe('resolveStripeReceiptUrl', () => {
  beforeEach(() => {
    stripeChargeRetrieveMock.mockClear();
    stripeInvoiceRetrieveMock.mockClear();
    stripePaymentIntentRetrieveMock.mockClear();
  });

  test('resolves charge receipt URLs', async () => {
    stripeChargeRetrieveMock.mockResolvedValueOnce({
      receipt_url: 'https://pay.stripe.com/receipts/ch_test',
    } as Awaited<ReturnType<typeof stripeClient.charges.retrieve>>);

    await expect(resolveStripeReceiptUrl('ch_test', { skipInAutomatedTest: false })).resolves.toBe(
      'https://pay.stripe.com/receipts/ch_test'
    );

    expect(stripeChargeRetrieveMock).toHaveBeenCalledWith('ch_test');
  });

  test('resolves invoice hosted invoice URLs', async () => {
    stripeInvoiceRetrieveMock.mockResolvedValueOnce({
      hosted_invoice_url: 'https://invoice.stripe.com/i/in_test',
    } as Awaited<ReturnType<typeof stripeClient.invoices.retrieve>>);

    await expect(resolveStripeReceiptUrl('in_test', { skipInAutomatedTest: false })).resolves.toBe(
      'https://invoice.stripe.com/i/in_test'
    );

    expect(stripeInvoiceRetrieveMock).toHaveBeenCalledWith('in_test');
  });

  test('resolves expanded payment intent latest charge receipt URLs', async () => {
    stripePaymentIntentRetrieveMock.mockResolvedValueOnce({
      latest_charge: { receipt_url: 'https://pay.stripe.com/receipts/pi_test' },
    } as Awaited<ReturnType<typeof stripeClient.paymentIntents.retrieve>>);

    await expect(resolveStripeReceiptUrl('pi_test', { skipInAutomatedTest: false })).resolves.toBe(
      'https://pay.stripe.com/receipts/pi_test'
    );

    expect(stripePaymentIntentRetrieveMock).toHaveBeenCalledWith('pi_test', {
      expand: ['latest_charge'],
    });
  });
});
