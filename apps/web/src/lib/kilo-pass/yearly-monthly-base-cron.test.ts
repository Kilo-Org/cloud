import { describe, test, expect } from '@jest/globals';

import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  credit_transactions,
  kilo_pass_audit_log,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_scheduled_changes,
  kilo_pass_subscriptions,
  kilocode_users,
} from '@kilocode/db/schema';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassIssuanceItemKind,
  KiloPassCadence,
  KiloPassScheduledChangeStatus,
  KiloPassTier,
  KiloPassIssuanceSource,
  KiloPassPaymentProvider,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { and, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';

import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { runKiloPassYearlyMonthlyBaseCron } from '@/lib/kilo-pass/yearly-monthly-base-cron';
import { KILO_PASS_TIER_CONFIG } from '@kilocode/web-shared/lib/kilo-pass/constants';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';

function stripeSubscriptionFields(): {
  provider_subscription_id: string;
  stripe_subscription_id: string;
} {
  const stripeSubscriptionId = `test-stripe-sub-${crypto.randomUUID()}`;
  return {
    provider_subscription_id: stripeSubscriptionId,
    stripe_subscription_id: stripeSubscriptionId,
  };
}

describe('runKiloPassYearlyMonthlyBaseCron', () => {
  test('issues yearly cadence monthly base (with catch-up) and advances next_yearly_issue_at', async () => {
    const now = new Date('2026-01-06T00:00:00.000Z');
    const dueAtIso = '2025-12-01T00:00:00.000Z';

    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 100_000_000,
    });

    const inserted = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        ...stripeSubscriptionFields(),
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        started_at: '2025-11-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: dueAtIso,
      })
      .returning({ subscriptionId: kilo_pass_subscriptions.id });

    const subscriptionId = inserted[0]?.subscriptionId;
    expect(subscriptionId).toBeTruthy();
    if (!subscriptionId) throw new Error('Failed to insert kilo_pass_subscriptions row');

    const summary = await runKiloPassYearlyMonthlyBaseCron(db, { now });

    expect(summary.ran).toBe(true);
    expect(summary.processedSubscriptionCount).toBe(1);
    expect(summary.catchupStepCount).toBe(2);
    expect(summary.baseIssuedCount).toBe(2);
    expect(summary.nextYearlyIssueAtAdvancedCount).toBe(2);

    const updated = await db
      .select({ nextYearlyIssueAt: kilo_pass_subscriptions.next_yearly_issue_at })
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.id, subscriptionId))
      .limit(1);

    const nextYearlyIssueAt = updated[0]?.nextYearlyIssueAt;
    expect(nextYearlyIssueAt).toBeTruthy();
    if (!nextYearlyIssueAt) throw new Error('Expected next_yearly_issue_at to be set');
    expect(new Date(nextYearlyIssueAt).toISOString()).toBe('2026-02-01T00:00:00.000Z');

    const issuances = await db
      .select({ issuanceId: kilo_pass_issuances.id, issueMonth: kilo_pass_issuances.issue_month })
      .from(kilo_pass_issuances)
      .where(
        and(
          eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId),
          inArray(kilo_pass_issuances.issue_month, ['2025-12-01', '2026-01-01'])
        )
      )
      .limit(10);

    expect(issuances.length).toBe(2);
    const issuanceIds = issuances.map(r => r.issuanceId);

    const issuanceItems = await db
      .select({
        creditTransactionId: kilo_pass_issuance_items.credit_transaction_id,
        issuanceId: kilo_pass_issuance_items.kilo_pass_issuance_id,
      })
      .from(kilo_pass_issuance_items)
      .where(
        and(
          inArray(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceIds),
          eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Base)
        )
      )
      .limit(10);

    expect(issuanceItems.length).toBe(2);

    const creditTransactionIds = issuanceItems
      .map(i => i.creditTransactionId)
      .filter((x): x is string => Boolean(x));
    expect(creditTransactionIds.length).toBe(2);

    const credits = await db
      .select({
        amountMicrodollars: credit_transactions.amount_microdollars,
        isFree: credit_transactions.is_free,
      })
      .from(credit_transactions)
      .where(inArray(credit_transactions.id, creditTransactionIds))
      .limit(10);

    expect(credits.length).toBe(2);
    for (const c of credits) {
      expect(c.isFree).toBe(false);
      expect(c.amountMicrodollars).toBe(
        toMicrodollars(KILO_PASS_TIER_CONFIG[KiloPassTier.Tier49].monthlyPriceUsd)
      );
    }

    const userRow = await db
      .select({ threshold: kilocode_users.kilo_pass_threshold })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id))
      .limit(1);
    expect(userRow[0]?.threshold).toBe(
      toMicrodollars(KILO_PASS_TIER_CONFIG[KiloPassTier.Tier49].monthlyPriceUsd) * 2
    );
  });

  test('issues credits for paused yearly subscription', async () => {
    const now = new Date('2026-02-06T00:00:00.000Z');
    const dueAtIso = '2026-01-01T00:00:00.000Z';

    const user = await insertTestUser();

    const inserted = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        ...stripeSubscriptionFields(),
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'paused',
        started_at: now.toISOString(),
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: dueAtIso,
      })
      .returning({ subscriptionId: kilo_pass_subscriptions.id });

    const subscriptionId = inserted[0]?.subscriptionId;
    expect(subscriptionId).toBeTruthy();
    if (!subscriptionId) throw new Error('Failed to insert kilo_pass_subscriptions row');

    const summary = await runKiloPassYearlyMonthlyBaseCron(db, { now });

    expect(summary.ran).toBe(true);
    expect(summary.processedSubscriptionCount).toBeGreaterThanOrEqual(1);
    expect(summary.baseIssuedCount).toBeGreaterThanOrEqual(1);
  });

  test.each([
    {
      label: 'halts and keeps the due date after a full refund',
      payload: { type: 'charge.refunded', adverseEvent: 'refund', fullyRefunded: true },
      halts: true,
    },
    {
      label: 'halts and keeps the due date after a legacy refund of unknown size',
      payload: { type: 'charge.refunded', adverseEvent: 'refund' },
      halts: true,
    },
    {
      label: 'halts and keeps the due date after a dispute',
      payload: { type: 'charge.dispute.created', adverseEvent: 'chargeback' },
      halts: true,
    },
    {
      label: 'keeps issuing after a partial refund',
      payload: { type: 'charge.refunded', adverseEvent: 'refund', fullyRefunded: false },
      halts: false,
    },
    {
      label: 'keeps issuing after a fraud warning alone',
      payload: { type: 'radar.early_fraud_warning.created', adverseEvent: 'fraud' },
      halts: false,
    },
  ])('$label', async ({ payload, halts }) => {
    const dueAtIso = '2026-01-01T00:00:00.000Z';
    const user = await insertTestUser();
    const [subscription] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        ...stripeSubscriptionFields(),
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        started_at: '2025-12-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: dueAtIso,
      })
      .returning({ id: kilo_pass_subscriptions.id });
    if (!subscription) throw new Error('Failed to insert kilo_pass_subscriptions row');
    const invoiceId = `in_refunded_${crypto.randomUUID()}`;
    await db.insert(kilo_pass_issuances).values({
      kilo_pass_subscription_id: subscription.id,
      issue_month: '2025-12-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripe_invoice_id: invoiceId,
    });
    await db.insert(kilo_pass_audit_log).values({
      action: KiloPassAuditLogAction.StripeWebhookReceived,
      result: KiloPassAuditLogResult.Success,
      kilo_user_id: user.id,
      stripe_invoice_id: invoiceId,
      payload_json: payload,
    });

    await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-01-06T00:00:00.000Z') });

    const issuances = await db
      .select({ issueMonth: kilo_pass_issuances.issue_month })
      .from(kilo_pass_issuances)
      .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, subscription.id));
    expect(issuances.map(row => row.issueMonth).sort()).toEqual(
      halts ? ['2025-12-01'] : ['2025-12-01', '2026-01-01']
    );
    const audits = await db
      .select({ payload: kilo_pass_audit_log.payload_json })
      .from(kilo_pass_audit_log)
      .where(eq(kilo_pass_audit_log.kilo_pass_subscription_id, subscription.id));
    expect(audits.filter(row => row.payload.reason === 'funding_payment_reversed')).toHaveLength(
      halts ? 1 : 0
    );
    const [stored] = await db
      .select({ nextYearlyIssueAt: kilo_pass_subscriptions.next_yearly_issue_at })
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.id, subscription.id));
    expect(new Date(stored?.nextYearlyIssueAt ?? '').toISOString()).toBe(
      halts ? dueAtIso : '2026-02-01T00:00:00.000Z'
    );
  });

  test('stops issuing after 12 issuances for paused yearly subscription', async () => {
    // Place the subscription far in the past so 13+ months would be due
    const subscriptionStartedAt = '2024-12-01T00:00:00.000Z';
    // Invoice-sourced issuance at start of period (month 1 already issued by stripe invoice)
    const invoiceIssuanceMonth = '2024-12-01';
    // now is 14 months after the invoice issuance — 13 more months would be due without cap
    const now = new Date('2026-02-06T00:00:00.000Z');
    // next_yearly_issue_at = one month after the invoice issuance (month 2 onwards handled by cron)
    const dueAtIso = '2025-01-01T00:00:00.000Z';

    const user = await insertTestUser();

    const inserted = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        ...stripeSubscriptionFields(),
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'paused',
        started_at: subscriptionStartedAt,
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: dueAtIso,
      })
      .returning({ subscriptionId: kilo_pass_subscriptions.id });

    const subscriptionId = inserted[0]?.subscriptionId;
    expect(subscriptionId).toBeTruthy();
    if (!subscriptionId) throw new Error('Failed to insert kilo_pass_subscriptions row');

    // Seed 1 invoice-sourced issuance (the initial yearly payment — month 1)
    await db.insert(kilo_pass_issuances).values({
      kilo_pass_subscription_id: subscriptionId,
      issue_month: invoiceIssuanceMonth,
      source: KiloPassIssuanceSource.StripeInvoice,
      stripe_invoice_id: `in_seed_invoice_${crypto.randomUUID()}`,
    });

    await runKiloPassYearlyMonthlyBaseCron(db, { now });

    // Count all issuances for this subscription
    const allIssuances = await db
      .select({ id: kilo_pass_issuances.id })
      .from(kilo_pass_issuances)
      .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId));

    // Should never exceed 12 total issuances (1 invoice + up to 11 cron = 12 max)
    expect(allIssuances.length).toBeLessThanOrEqual(12);
  });

  test('yearly subscription at the 12-issuance cap does not advance next_yearly_issue_at', async () => {
    // Period starts with the invoice-sourced issuance; all 12 months are already issued.
    const invoiceIssuanceMonth = '2024-12-01';
    const subscriptionStartedAt = '2024-12-01T00:00:00.000Z';
    const now = new Date('2025-12-15T00:00:00.000Z');
    const dueAtIso = '2025-12-01T00:00:00.000Z';

    const user = await insertTestUser();

    const inserted = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        ...stripeSubscriptionFields(),
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        started_at: subscriptionStartedAt,
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: dueAtIso,
      })
      .returning({ subscriptionId: kilo_pass_subscriptions.id });

    const subscriptionId = inserted[0]?.subscriptionId;
    expect(subscriptionId).toBeTruthy();
    if (!subscriptionId) throw new Error('Failed to insert kilo_pass_subscriptions row');

    // Seed the full yearly period: 1 invoice-sourced issuance + 11 cron-sourced issuances.
    await db.insert(kilo_pass_issuances).values({
      kilo_pass_subscription_id: subscriptionId,
      issue_month: invoiceIssuanceMonth,
      source: KiloPassIssuanceSource.StripeInvoice,
      stripe_invoice_id: `in_seed_invoice_${crypto.randomUUID()}`,
    });
    await db.insert(kilo_pass_issuances).values(
      Array.from({ length: 11 }, (_, i) => ({
        kilo_pass_subscription_id: subscriptionId,
        issue_month: `2025-${String(i + 1).padStart(2, '0')}-01`,
        source: KiloPassIssuanceSource.Cron,
      }))
    );

    await runKiloPassYearlyMonthlyBaseCron(db, { now });

    // The cap branch leaves the cursor at the current due boundary until the
    // Year 2 invoice.paid handler advances it.
    const afterFirstRun = await db
      .select({ nextYearlyIssueAt: kilo_pass_subscriptions.next_yearly_issue_at })
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.id, subscriptionId))
      .limit(1);
    const cursorAfterFirstRun = afterFirstRun[0]?.nextYearlyIssueAt;
    expect(cursorAfterFirstRun).toBeTruthy();
    if (!cursorAfterFirstRun) throw new Error('Expected next_yearly_issue_at to be set');
    expect(new Date(cursorAfterFirstRun).toISOString()).toBe(dueAtIso);

    // The subscription stays due, but a second run still issues nothing further.
    const dueSubscriptions = await db
      .select({ subscriptionId: kilo_pass_subscriptions.id })
      .from(kilo_pass_subscriptions)
      .where(
        and(
          eq(kilo_pass_subscriptions.cadence, KiloPassCadence.Yearly),
          inArray(kilo_pass_subscriptions.status, ['active', 'paused']),
          eq(kilo_pass_subscriptions.payment_provider, KiloPassPaymentProvider.Stripe),
          isNotNull(kilo_pass_subscriptions.stripe_subscription_id),
          isNotNull(kilo_pass_subscriptions.next_yearly_issue_at),
          lte(kilo_pass_subscriptions.next_yearly_issue_at, now.toISOString())
        )
      );
    expect(dueSubscriptions.map(row => row.subscriptionId)).toContain(subscriptionId);

    await runKiloPassYearlyMonthlyBaseCron(db, { now });

    const afterSecondRun = await db
      .select({ nextYearlyIssueAt: kilo_pass_subscriptions.next_yearly_issue_at })
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.id, subscriptionId))
      .limit(1);
    expect(new Date(afterSecondRun[0]!.nextYearlyIssueAt!).toISOString()).toBe(dueAtIso);

    const issuanceCount = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(kilo_pass_issuances)
      .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId));
    expect(issuanceCount[0]?.count).toBe(12);
  });

  test('anchors monthly due dates to the subscription start day instead of drifting', async () => {
    // Started Jan 31. The due cursor drifted to Feb 28; the next due date must be
    // Mar 31 (not Mar 28), then Apr 30.
    const now = new Date('2026-04-02T00:00:00.000Z');

    const user = await insertTestUser();

    const inserted = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        ...stripeSubscriptionFields(),
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        started_at: '2026-01-31T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: '2026-02-28T00:00:00.000Z',
      })
      .returning({ subscriptionId: kilo_pass_subscriptions.id });

    const subscriptionId = inserted[0]?.subscriptionId;
    expect(subscriptionId).toBeTruthy();
    if (!subscriptionId) throw new Error('Failed to insert kilo_pass_subscriptions row');

    await db.insert(kilo_pass_issuances).values({
      kilo_pass_subscription_id: subscriptionId,
      issue_month: '2026-01-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripe_invoice_id: `in_seed_invoice_${crypto.randomUUID()}`,
    });

    const summary = await runKiloPassYearlyMonthlyBaseCron(db, { now });
    expect(summary.processedSubscriptionCount).toBeGreaterThanOrEqual(1);
    expect(summary.catchupStepCount).toBeGreaterThanOrEqual(2);

    const updated = await db
      .select({ nextYearlyIssueAt: kilo_pass_subscriptions.next_yearly_issue_at })
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.id, subscriptionId))
      .limit(1);
    const nextYearlyIssueAt = updated[0]?.nextYearlyIssueAt;
    expect(nextYearlyIssueAt).toBeTruthy();
    if (!nextYearlyIssueAt) throw new Error('Expected next_yearly_issue_at to be set');
    expect(new Date(nextYearlyIssueAt).toISOString()).toBe('2026-04-30T00:00:00.000Z');

    const issuances = await db
      .select({ issueMonth: kilo_pass_issuances.issue_month })
      .from(kilo_pass_issuances)
      .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId));
    expect(issuances.map(row => row.issueMonth).sort()).toEqual([
      '2026-01-01',
      '2026-02-01',
      '2026-03-01',
    ]);
  });

  test('defers issuing during an active scheduled change draft window and resumes if the schedule is canceled', async () => {
    const effectiveAtIso = '2027-01-10T08:50:43.000Z';
    const nowDuringDraftWindow = new Date('2027-01-10T09:00:00.000Z');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const subIds = stripeSubscriptionFields();

    const [inserted] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        ...subIds,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        started_at: '2026-12-10T08:50:43.000Z',
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: effectiveAtIso,
      })
      .returning({ subscriptionId: kilo_pass_subscriptions.id });
    const subscriptionId = inserted!.subscriptionId;

    await db.insert(kilo_pass_issuances).values({
      kilo_pass_subscription_id: subscriptionId,
      issue_month: '2026-12-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripe_invoice_id: `in_initial_${crypto.randomUUID()}`,
    });

    const [scheduledChange] = await db
      .insert(kilo_pass_scheduled_changes)
      .values({
        kilo_user_id: user.id,
        stripe_subscription_id: subIds.stripe_subscription_id,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: `sub_sched_${crypto.randomUUID()}`,
        effective_at: effectiveAtIso,
        status: KiloPassScheduledChangeStatus.Active,
        deleted_at: null,
      })
      .returning({ id: kilo_pass_scheduled_changes.id });

    await runKiloPassYearlyMonthlyBaseCron(db, { now: nowDuringDraftWindow });

    // Must NOT issue unpaid credits or create a cron header for the upgrade month.
    const janIssuance = await db.query.kilo_pass_issuances.findFirst({
      where: and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId),
        eq(kilo_pass_issuances.issue_month, '2027-01-01')
      ),
    });
    expect(janIssuance).toBeUndefined();

    const creditsDuringDraft = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, user.id));
    expect(creditsDuringDraft).toHaveLength(0);

    // Cursor stays at effectiveAtIso so releasing/canceling the schedule resumes issuance.
    const subAfterDefer = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.id, subscriptionId),
    });
    expect(new Date(subAfterDefer!.next_yearly_issue_at!).toISOString()).toBe(effectiveAtIso);

    const deferredAudit = await db.query.kilo_pass_audit_log.findFirst({
      where: and(
        eq(kilo_pass_audit_log.kilo_pass_subscription_id, subscriptionId),
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.YearlyMonthlyBaseCronCompleted),
        eq(kilo_pass_audit_log.result, KiloPassAuditLogResult.SkippedIdempotent)
      ),
    });
    expect(deferredAudit?.payload_json).toMatchObject({
      reason: 'pending_scheduled_change',
      scheduledChangeId: scheduledChange!.id,
      issueMonth: '2027-01-01',
    });

    // If the user cancels during the draft window (e.g. cancelSubscription releases the schedule,
    // abandons the draft invoice, and sets cancel_at_period_end=true), Stripe does NOT revert
    // `tier` back to Tier19 — the DB row stays at Tier49 with status='active'.
    // The cron must issue only prepaid `from_tier` ($19), never unpaid `to_tier` ($49),
    // and stay bounded by the prior paid term's 12-month cap.
    await db
      .update(kilo_pass_scheduled_changes)
      .set({
        status: KiloPassScheduledChangeStatus.Released,
        deleted_at: '2027-01-10T09:05:00.000Z',
      })
      .where(eq(kilo_pass_scheduled_changes.id, scheduledChange!.id));
    await db
      .update(kilo_pass_subscriptions)
      .set({ cancel_at_period_end: true })
      .where(eq(kilo_pass_subscriptions.id, subscriptionId));

    await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2027-01-10T10:00:00.000Z') });

    const creditsAfterDraftCancel = await db
      .select({ amount: credit_transactions.amount_microdollars })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, user.id));
    expect(creditsAfterDraftCancel).toEqual([
      { amount: toMicrodollars(KILO_PASS_TIER_CONFIG.tier_19.monthlyPriceUsd) },
    ]);
  });

  test('blocks unpaid Tier199 credits across the remaining year when cancelSubscription fires during the draft window', async () => {
    const effectiveAtIso = '2026-12-10T08:50:43.000Z';
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const subIds = stripeSubscriptionFields();

    const [inserted] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        ...subIds,
        // Stripe phase flipped to Tier199 and cancelSubscription abandoned the draft invoice
        // while keeping status='active' and cancel_at_period_end=true.
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: true,
        started_at: '2026-10-10T08:50:43.000Z',
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: effectiveAtIso,
      })
      .returning({ subscriptionId: kilo_pass_subscriptions.id });
    const subscriptionId = inserted!.subscriptionId;

    await db.insert(kilo_pass_issuances).values([
      {
        kilo_pass_subscription_id: subscriptionId,
        issue_month: '2026-10-01',
        source: KiloPassIssuanceSource.StripeInvoice,
        stripe_invoice_id: `in_oct_starter_${crypto.randomUUID()}`,
      },
      {
        kilo_pass_subscription_id: subscriptionId,
        issue_month: '2026-11-01',
        source: KiloPassIssuanceSource.Cron,
        stripe_invoice_id: null,
      },
    ]);

    await db.insert(kilo_pass_scheduled_changes).values({
      kilo_user_id: user.id,
      stripe_subscription_id: subIds.stripe_subscription_id,
      from_tier: KiloPassTier.Tier19,
      from_cadence: KiloPassCadence.Yearly,
      to_tier: KiloPassTier.Tier199,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: `sub_sched_${crypto.randomUUID()}`,
      effective_at: effectiveAtIso,
      status: KiloPassScheduledChangeStatus.Released,
      deleted_at: '2026-12-10T08:55:00.000Z',
    });

    // Advance across the remaining 11 months of the year (10 remaining prepaid Starter months + cap).
    await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2027-10-10T10:00:00.000Z') });

    const credits = await db
      .select({ amount: credit_transactions.amount_microdollars })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, user.id));
    // Must grant exactly 10 remaining prepaid Starter ($19) months — NEVER $199!
    expect(credits).toHaveLength(10);
    expect(
      credits.every(c => c.amount === toMicrodollars(KILO_PASS_TIER_CONFIG.tier_19.monthlyPriceUsd))
    ).toBe(true);
  });

  test('catches up prior unpaid months using from_tier and stops at the scheduled change month (including month-end drift)', async () => {
    // Jan 31 subscriber whose monthly cursor drifted to the 28th, with a scheduled change effective Jan 31.
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const subIds = stripeSubscriptionFields();

    const [inserted] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        ...subIds,
        // Stripe subscription.updated already wrote the new tier after effective_at.
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        started_at: '2026-01-31T08:00:00.000Z',
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: '2026-12-28T08:00:00.000Z',
      })
      .returning({ subscriptionId: kilo_pass_subscriptions.id });
    const subscriptionId = inserted!.subscriptionId;

    await db.insert(kilo_pass_issuances).values({
      kilo_pass_subscription_id: subscriptionId,
      issue_month: '2026-01-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripe_invoice_id: `in_jan31_${crypto.randomUUID()}`,
    });

    await db.insert(kilo_pass_scheduled_changes).values({
      kilo_user_id: user.id,
      stripe_subscription_id: subIds.stripe_subscription_id,
      from_tier: KiloPassTier.Tier19,
      from_cadence: KiloPassCadence.Yearly,
      to_tier: KiloPassTier.Tier49,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: `sub_sched_${crypto.randomUUID()}`,
      effective_at: '2027-01-31T08:00:00.000Z',
      status: KiloPassScheduledChangeStatus.Active,
      deleted_at: null,
    });

    await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2027-01-31T08:30:00.000Z') });

    // December caught up with from_tier ($19), while January (same month as Jan 31 effective_at) deferred.
    const issuances = await db
      .select({ issueMonth: kilo_pass_issuances.issue_month, source: kilo_pass_issuances.source })
      .from(kilo_pass_issuances)
      .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId));
    expect(issuances.map(r => r.issueMonth).sort()).toEqual(['2026-01-01', '2026-12-01']);

    const credits = await db
      .select({ amount: credit_transactions.amount_microdollars })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, user.id));
    expect(credits).toEqual([
      { amount: toMicrodollars(KILO_PASS_TIER_CONFIG.tier_19.monthlyPriceUsd) },
    ]);

    const sub = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.id, subscriptionId),
    });
    // Anchored to started_at (Jan 31) rather than perpetuating the drifted 28th.
    expect(new Date(sub!.next_yearly_issue_at!).toISOString()).toBe('2027-01-31T08:00:00.000Z');
  });
});
