import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { KILO_PASS_TIER_CONFIG } from '@kilocode/web-shared/lib/kilo-pass/constants';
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
  KiloPassCadence,
  KiloPassIssuanceItemKind,
  KiloPassIssuanceSource,
  KiloPassScheduledChangeStatus,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  createOrGetIssuanceHeader,
  issueBaseCreditsForIssuance,
} from '@kilocode/web-shared/lib/kilo-pass/issuance';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, asc, eq, sql } from 'drizzle-orm';
import type Stripe from 'stripe';
import type * as UtilsServer from '@kilocode/web-shared/lib/utils.server';

import type { runKiloPassYearlyMonthlyBaseCron as RunYearlyMonthlyBaseCron } from '@/lib/kilo-pass/yearly-monthly-base-cron';

const mockStripeSubscriptionsRetrieve = jest.fn<(id: string) => Promise<Stripe.Subscription>>();
jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  getStripeClient: async () => ({
    subscriptions: {
      retrieve: (id: string) => mockStripeSubscriptionsRetrieve(id),
    },
  }),
}));

const mockSentryWarning = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => {
  const actual = jest.requireActual<typeof UtilsServer>('@kilocode/web-shared/lib/utils.server');
  return {
    ...actual,
    sentryLogger: (source: string, severity?: Parameters<typeof actual.sentryLogger>[1]) =>
      severity === 'warning'
        ? (message: string, ...args: unknown[]) => mockSentryWarning(source, message, ...args)
        : actual.sentryLogger(source, severity),
  };
});

// Loaded after the mocks above so the cron module captures the mocked Sentry logger.
const runKiloPassYearlyMonthlyBaseCron: typeof RunYearlyMonthlyBaseCron = async (...args) => {
  const cron = await import('@/lib/kilo-pass/yearly-monthly-base-cron');
  return await cron.runKiloPassYearlyMonthlyBaseCron(...args);
};

jest.mock('@/lib/kilo-pass/posthog-tracking', () => ({
  runAfterResponse: async (work: () => Promise<void>) => {
    await work();
  },
  trackKiloPassPurchaseCompleted: jest.fn(),
}));

const env = process.env;
env.STRIPE_KILO_PASS_TIER_19_MONTHLY_PRICE_ID ||= 'price_test_kilo_pass_tier_19_monthly';
env.STRIPE_KILO_PASS_TIER_19_YEARLY_PRICE_ID ||= 'price_test_kilo_pass_tier_19_yearly';
env.STRIPE_KILO_PASS_TIER_49_MONTHLY_PRICE_ID ||= 'price_test_kilo_pass_tier_49_monthly';
env.STRIPE_KILO_PASS_TIER_49_YEARLY_PRICE_ID ||= 'price_test_kilo_pass_tier_49_yearly';
env.STRIPE_KILO_PASS_TIER_199_MONTHLY_PRICE_ID ||= 'price_test_kilo_pass_tier_199_monthly';
env.STRIPE_KILO_PASS_TIER_199_YEARLY_PRICE_ID ||= 'price_test_kilo_pass_tier_199_yearly';

const STARTER_PAID_AT = '2026-10-09T09:00:00.000Z';
const UPGRADE_AT = '2026-11-09T09:00:00.000Z';
const CRON_AFTER_UPGRADE = new Date('2026-11-09T20:00:00.000Z');
const PRO_PAID_AT = '2026-11-09T20:30:00.000Z';

function unix(iso: string): number {
  return Math.floor(new Date(iso).getTime() / 1000);
}

function iso(value: string | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}

type Incident = {
  kiloUserId: string;
  subscriptionId: string;
  stripeSubscriptionId: string;
  starterInvoiceId: string;
  starterTermStartAt: string;
  scheduledChangeId: string;
};

async function seedYearlyPassWithScheduledChange(params?: {
  status?: 'active' | 'paused';
  paidTier?: KiloPassTier;
  scheduledTier?: KiloPassTier;
  historicalBaseAmountUsd?: number;
  starterTermStartAt?: string;
}): Promise<Incident> {
  const paidTier = params?.paidTier ?? KiloPassTier.Tier19;
  const starterTermStartAt = params?.starterTermStartAt ?? STARTER_PAID_AT;
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const stripeSubscriptionId = `sub_test_yearly_${crypto.randomUUID()}`;
  const starterInvoiceId = `in_starter_${crypto.randomUUID()}`;

  const [row] = await db
    .insert(kilo_pass_subscriptions)
    .values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubscriptionId,
      stripe_subscription_id: stripeSubscriptionId,
      tier: paidTier,
      cadence: KiloPassCadence.Yearly,
      status: params?.status ?? 'active',
      started_at: starterTermStartAt,
      ended_at: null,
      current_streak_months: 0,
      next_yearly_issue_at: UPGRADE_AT,
    })
    .returning({ id: kilo_pass_subscriptions.id });
  if (!row) throw new Error('Failed to insert subscription');

  await db.transaction(async tx => {
    const header = await createOrGetIssuanceHeader(tx, {
      subscriptionId: row.id,
      issueMonth: `${starterTermStartAt.slice(0, 7)}-01`,
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: starterInvoiceId,
    });
    await issueBaseCreditsForIssuance(tx, {
      issuanceId: header.issuanceId,
      subscriptionId: row.id,
      kiloUserId: user.id,
      amountUsd: params?.historicalBaseAmountUsd ?? KILO_PASS_TIER_CONFIG[paidTier].monthlyPriceUsd,
      stripeInvoiceId: starterInvoiceId,
      description: `Kilo Pass base credits (${paidTier}, yearly)`,
      issuedAt: starterTermStartAt,
    });
  });

  const scheduledChangeId = crypto.randomUUID();
  await db.insert(kilo_pass_scheduled_changes).values({
    id: scheduledChangeId,
    kilo_user_id: user.id,
    stripe_subscription_id: stripeSubscriptionId,
    from_tier: paidTier,
    from_cadence: KiloPassCadence.Yearly,
    to_tier: params?.scheduledTier ?? KiloPassTier.Tier49,
    to_cadence: KiloPassCadence.Yearly,
    stripe_schedule_id: `sched_${crypto.randomUUID()}`,
    effective_at: UPGRADE_AT,
    status: KiloPassScheduledChangeStatus.Active,
  });

  return {
    kiloUserId: user.id,
    subscriptionId: row.id,
    stripeSubscriptionId,
    starterInvoiceId,
    starterTermStartAt,
    scheduledChangeId,
  };
}

function proStripeSubscription(
  incident: Incident,
  status: Stripe.Subscription.Status
): Stripe.Subscription {
  return {
    id: incident.stripeSubscriptionId,
    object: 'subscription',
    start_date: unix(incident.starterTermStartAt),
    status,
    cancel_at_period_end: false,
    ended_at: null,
    canceled_at: null,
    pause_collection: null,
    metadata: {
      type: 'kilo-pass',
      kiloUserId: incident.kiloUserId,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
      kiloPassScheduledChangeId: incident.scheduledChangeId,
    },
    items: { object: 'list', data: [], has_more: false, url: '/v1/subscription_items' },
  } as unknown as Stripe.Subscription;
}

async function applyScheduledPhase(
  incident: Incident,
  params?: { status?: Stripe.Subscription.Status; tier?: KiloPassTier }
): Promise<void> {
  const { handleKiloPassSubscriptionEvent } =
    await import('@/lib/kilo-pass/stripe-handlers-subscription-events');
  const subscription = proStripeSubscription(incident, params?.status ?? 'active');
  if (params?.tier) subscription.metadata.tier = params.tier;
  mockStripeSubscriptionsRetrieve.mockResolvedValue(subscription);
  await handleKiloPassSubscriptionEvent({
    eventId: `evt_phase_${crypto.randomUUID()}`,
    eventType: 'customer.subscription.updated',
    subscription,
  });
}

function yearlyLine(params: { priceId: string; periodStartIso: string }): Stripe.InvoiceLineItem {
  const start = unix(params.periodStartIso);
  return {
    id: `il_${crypto.randomUUID()}`,
    object: 'line_item',
    metadata: {},
    pricing: { price_details: { price: params.priceId } },
    parent: {
      type: 'subscription_item_details',
      subscription_item_details: { proration: false },
    },
    period: { start, end: start + 365 * 86_400 },
  } as unknown as Stripe.InvoiceLineItem;
}

async function payUpgradeInvoice(
  incident: Incident,
  params: {
    paidAtIso: string;
    invoiceId: string;
    eventId: string;
    omitScheduledChangeMetadata?: boolean;
    renewal?: { tier: KiloPassTier; termStartAt: string };
    precedingLine?: Stripe.InvoiceLineItem;
  }
): Promise<void> {
  const { handleKiloPassInvoicePaid } =
    await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
  const { getStripePriceIdForKiloPass } =
    await import('@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server');
  const tier = params.renewal?.tier ?? KiloPassTier.Tier49;
  const termStartAt = params.renewal?.termStartAt ?? UPGRADE_AT;
  const priceId = getStripePriceIdForKiloPass({
    tier,
    cadence: KiloPassCadence.Yearly,
  });
  const starterPriceId = getStripePriceIdForKiloPass({
    tier: KiloPassTier.Tier19,
    cadence: KiloPassCadence.Yearly,
  });
  const subscription = proStripeSubscription(incident, 'active');
  if (params.renewal || params.omitScheduledChangeMetadata) {
    delete subscription.metadata.kiloPassScheduledChangeId;
  }
  subscription.metadata.tier = tier;

  const stripe = {
    subscriptions: { retrieve: jest.fn(async () => subscription) },
    subscriptionSchedules: { release: jest.fn(async () => ({})) },
    invoices: {
      list: jest.fn(async () => ({
        data: [
          {
            id: incident.starterInvoiceId,
            lines: {
              has_more: false,
              data: [
                yearlyLine({
                  priceId: starterPriceId,
                  periodStartIso: incident.starterTermStartAt,
                }),
              ],
            },
          },
        ],
      })),
    },
  };

  const invoice = {
    id: params.invoiceId,
    object: 'invoice',
    amount_paid: KILO_PASS_TIER_CONFIG[tier].monthlyPriceUsd * 12 * 100,
    billing_reason: params.renewal ? 'subscription_cycle' : 'subscription_update',
    currency: 'usd',
    livemode: false,
    created: unix(termStartAt),
    period_start: unix(termStartAt),
    status: 'paid',
    status_transitions: { paid_at: unix(params.paidAtIso) },
    discounts: [],
    parent: {
      subscription_details: {
        subscription: incident.stripeSubscriptionId,
        metadata: subscription.metadata,
      },
    },
    lines: {
      object: 'list',
      has_more: false,
      url: `/v1/invoices/${params.invoiceId}/lines`,
      data: [
        ...(params.precedingLine ? [params.precedingLine] : []),
        yearlyLine({ priceId, periodStartIso: termStartAt }),
      ],
    },
  } as unknown as Stripe.Invoice;

  await handleKiloPassInvoicePaid({
    eventId: params.eventId,
    invoice,
    stripe: stripe as unknown as Stripe,
  });
}

async function getBaseIssuances(subscriptionId: string) {
  return await db
    .select({
      issueMonth: kilo_pass_issuances.issue_month,
      source: kilo_pass_issuances.source,
      baseAmountUsd: kilo_pass_issuance_items.amount_usd,
    })
    .from(kilo_pass_issuances)
    .leftJoin(
      kilo_pass_issuance_items,
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, kilo_pass_issuances.id),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Base)
      )
    )
    .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId))
    .orderBy(asc(kilo_pass_issuances.issue_month));
}

async function getCreditTotalUsd(kiloUserId: string): Promise<number> {
  const [row] = await db
    .select({
      total: sql<number>`coalesce(sum(${credit_transactions.amount_microdollars}), 0)::bigint`,
    })
    .from(credit_transactions)
    .where(eq(credit_transactions.kilo_user_id, kiloUserId));
  return Number(row?.total ?? 0) / 1_000_000;
}

async function getCursor(subscriptionId: string): Promise<string | null> {
  const row = await db.query.kilo_pass_subscriptions.findFirst({
    columns: { next_yearly_issue_at: true },
    where: eq(kilo_pass_subscriptions.id, subscriptionId),
  });
  return iso(row?.next_yearly_issue_at);
}

async function getHoldAudits(subscriptionId: string) {
  return await db
    .select({ result: kilo_pass_audit_log.result, payload: kilo_pass_audit_log.payload_json })
    .from(kilo_pass_audit_log)
    .where(
      and(
        eq(kilo_pass_audit_log.kilo_pass_subscription_id, subscriptionId),
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BaseCreditsIssued),
        sql`${kilo_pass_audit_log.payload_json}->>'kind' = 'yearly_monthly_base'`,
        sql`${kilo_pass_audit_log.payload_json}->>'reason' is not null`
      )
    )
    .orderBy(asc(kilo_pass_audit_log.created_at));
}

async function getSubscriptionStartedAuditCount(subscriptionId: string): Promise<number> {
  const rows = await db
    .select({ id: kilo_pass_audit_log.id })
    .from(kilo_pass_audit_log)
    .where(
      and(
        eq(kilo_pass_audit_log.kilo_pass_subscription_id, subscriptionId),
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.YearlyMonthlyBaseCronStarted)
      )
    );
  return rows.length;
}

/** Returns the subscription to the pre-claim state that earlier paid invoices left behind. */
async function unclaimIssuanceHeader(subscriptionId: string, issueMonth: string): Promise<void> {
  await db
    .update(kilo_pass_issuances)
    .set({ source: KiloPassIssuanceSource.Cron, stripe_invoice_id: null })
    .where(
      and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId),
        eq(kilo_pass_issuances.issue_month, issueMonth)
      )
    );
}

async function applyReusedHeaderClaimMigration(): Promise<void> {
  const migration = readFileSync(
    resolve(
      process.cwd(),
      '../../packages/db/src/migrations/0430_kilo_pass_claim_invoice_reused_cron_headers.sql'
    ),
    'utf8'
  );
  await db.execute(sql.raw(migration));
}

async function issueMonthAsLegacyCron(incident: Incident, baseAmountUsd: number): Promise<void> {
  await db.transaction(async tx => {
    const header = await createOrGetIssuanceHeader(tx, {
      subscriptionId: incident.subscriptionId,
      issueMonth: '2026-11-01',
      source: KiloPassIssuanceSource.Cron,
      stripeInvoiceId: null,
    });
    await issueBaseCreditsForIssuance(tx, {
      issuanceId: header.issuanceId,
      subscriptionId: incident.subscriptionId,
      kiloUserId: incident.kiloUserId,
      amountUsd: baseAmountUsd,
      stripeInvoiceId: `kilo-pass-yearly-base:${incident.subscriptionId}:2026-11-01`,
      description: 'Kilo Pass base credits (legacy yearly cron)',
      issuedAt: UPGRADE_AT,
    });
    await tx
      .update(kilo_pass_subscriptions)
      .set({ next_yearly_issue_at: '2026-12-09T09:00:00.000Z' })
      .where(eq(kilo_pass_subscriptions.id, incident.subscriptionId));
  });
}

function monthlyIssuancesThrough(lastMonth: string, amountUsd: number, firstMonth: string) {
  const months: { issueMonth: string; source: string; baseAmountUsd: number }[] = [];
  let cursor = new Date(`${firstMonth}T00:00:00.000Z`);
  const end = new Date(`${lastMonth}T00:00:00.000Z`);
  while (cursor <= end) {
    months.push({
      issueMonth: cursor.toISOString().slice(0, 10),
      source: KiloPassIssuanceSource.Cron,
      baseAmountUsd: amountUsd,
    });
    cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
  }
  return months;
}

beforeEach(async () => {
  await cleanupDbForTest();
  mockStripeSubscriptionsRetrieve.mockReset();
  mockSentryWarning.mockReset();
});

describe('yearly tier upgrade whose annual invoice is not paid', () => {
  test('cron issues nothing at the unpaid tier, even after the effective schedule is released', async () => {
    const incident = await seedYearlyPassWithScheduledChange();
    await applyScheduledPhase(incident);

    const row = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.id, incident.subscriptionId),
    });
    expect(row?.tier).toBe(KiloPassTier.Tier49);
    expect(row?.status).toBe('active');

    const summary = await runKiloPassYearlyMonthlyBaseCron(db, { now: CRON_AFTER_UPGRADE });

    expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
      { issueMonth: '2026-10-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 19 },
    ]);
    expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(19);
    expect(await getCursor(incident.subscriptionId)).toBe(UPGRADE_AT);
    expect(summary).toMatchObject({
      dueSubscriptionCount: 1,
      baseIssuedCount: 0,
      baseHeldForUnpaidTierChangeCount: 1,
      nextYearlyIssueAtAdvancedCount: 0,
    });
    expect(await getHoldAudits(incident.subscriptionId)).toEqual([
      {
        result: KiloPassAuditLogResult.SkippedIdempotent,
        payload: expect.objectContaining({
          reason: 'yearly_upgrade_not_paid',
          issueMonth: '2026-11-01',
          nextYearlyIssueAt: UPGRADE_AT,
          rowTier: KiloPassTier.Tier49,
          upgradeId: incident.scheduledChangeId,
          upgradeIssueMonth: '2026-11-01',
        }),
      },
    ]);

    const { releaseScheduledChangeForSubscription } =
      await import('@/lib/kilo-pass/scheduled-change-release');
    await releaseScheduledChangeForSubscription({
      dbOrTx: db,
      stripe: { subscriptionSchedules: { release: jest.fn(async () => ({})) } },
      stripeSubscriptionId: incident.stripeSubscriptionId,
      reason: 'cancel_scheduled_change',
    });
    const [released] = await db
      .update(kilo_pass_scheduled_changes)
      .set({ deleted_at: '2026-11-12T10:00:00.000Z' })
      .where(
        and(
          eq(kilo_pass_scheduled_changes.id, incident.scheduledChangeId),
          eq(kilo_pass_scheduled_changes.status, KiloPassScheduledChangeStatus.Released)
        )
      )
      .returning({ deletedAt: kilo_pass_scheduled_changes.deleted_at });
    expect(iso(released?.deletedAt)).toBe('2026-11-12T10:00:00.000Z');
    const afterRelease = await runKiloPassYearlyMonthlyBaseCron(db, {
      now: new Date('2026-11-12T11:00:00.000Z'),
    });

    expect(afterRelease.baseHeldForUnpaidTierChangeCount).toBe(1);
    expect(await getBaseIssuances(incident.subscriptionId)).toHaveLength(1);
    expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(19);
    expect(await getCursor(incident.subscriptionId)).toBe(UPGRADE_AT);
    expect(await getHoldAudits(incident.subscriptionId)).toHaveLength(1);
    expect(await getSubscriptionStartedAuditCount(incident.subscriptionId)).toBe(1);
    expect(mockSentryWarning).not.toHaveBeenCalled();
  });

  test('a long hold is audited once and alerts once after 24 hours', async () => {
    const incident = await seedYearlyPassWithScheduledChange();
    await applyScheduledPhase(incident);
    await runKiloPassYearlyMonthlyBaseCron(db, { now: CRON_AFTER_UPGRADE });
    await db
      .update(kilo_pass_audit_log)
      .set({ created_at: CRON_AFTER_UPGRADE.toISOString() })
      .where(
        and(
          eq(kilo_pass_audit_log.kilo_pass_subscription_id, incident.subscriptionId),
          sql`${kilo_pass_audit_log.payload_json}->>'reason' is not null`
        )
      );

    await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-11-10T19:00:00.000Z') });
    expect(await getHoldAudits(incident.subscriptionId)).toHaveLength(1);
    expect(mockSentryWarning).not.toHaveBeenCalled();

    await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-11-10T21:00:00.000Z') });
    await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-11-10T22:00:00.000Z') });

    const holds = await getHoldAudits(incident.subscriptionId);
    expect(holds).toHaveLength(2);
    expect(holds[1]?.payload).toMatchObject({
      reason: 'yearly_upgrade_not_paid',
      issueMonth: '2026-11-01',
      longHold: true,
      heldSince: CRON_AFTER_UPGRADE.toISOString(),
    });
    expect(mockSentryWarning).toHaveBeenCalledTimes(1);
    expect(mockSentryWarning).toHaveBeenCalledWith(
      'kilo-pass-yearly-monthly-base-cron',
      'Kilo Pass yearly base issuance held for over 24 hours',
      {
        kiloPassSubscriptionId: incident.subscriptionId,
        reason: 'yearly_upgrade_not_paid',
        issueMonth: '2026-11-01',
        heldSince: CRON_AFTER_UPGRADE.toISOString(),
      }
    );
    expect(await getSubscriptionStartedAuditCount(incident.subscriptionId)).toBe(1);
    expect(await getCursor(incident.subscriptionId)).toBe(UPGRADE_AT);
  });

  test('the effective phase holds while the subscription row is still at the old tier', async () => {
    const incident = await seedYearlyPassWithScheduledChange();
    const log = jest.spyOn(console, 'info').mockImplementation(() => {});

    try {
      const summary = await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date(UPGRADE_AT) });
      expect(summary).toMatchObject({
        baseIssuedCount: 0,
        baseHeldForUnpaidTierChangeCount: 1,
        nextYearlyIssueAtAdvancedCount: 0,
      });
      expect(log).toHaveBeenCalledWith(expect.stringContaining('kilo_pass_yearly_base_held'));
      const [line] =
        log.mock.calls.find(([line]) => String(line).includes('kilo_pass_yearly_base_held')) ?? [];
      expect(JSON.parse(String(line))).toMatchObject({
        event: 'kilo_pass_yearly_base_held',
        reason: 'yearly_upgrade_not_paid',
        issueMonth: '2026-11-01',
      });
    } finally {
      log.mockRestore();
    }

    expect(await getBaseIssuances(incident.subscriptionId)).toHaveLength(1);
    expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(19);
    expect(await getCursor(incident.subscriptionId)).toBe(UPGRADE_AT);
    expect(await getHoldAudits(incident.subscriptionId)).toEqual([
      {
        result: KiloPassAuditLogResult.SkippedIdempotent,
        payload: expect.objectContaining({
          reason: 'yearly_upgrade_not_paid',
          rowTier: KiloPassTier.Tier19,
          upgradeId: incident.scheduledChangeId,
          upgradeToTier: KiloPassTier.Tier49,
        }),
      },
    ]);

    await applyScheduledPhase(incident);
    await payUpgradeInvoice(incident, {
      paidAtIso: PRO_PAID_AT,
      invoiceId: `in_pro_${crypto.randomUUID()}`,
      eventId: `evt_pro_paid_${crypto.randomUUID()}`,
    });
    await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-12-09T21:00:00.000Z') });

    expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
      { issueMonth: '2026-10-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 19 },
      { issueMonth: '2026-11-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 49 },
      { issueMonth: '2026-12-01', source: KiloPassIssuanceSource.Cron, baseAmountUsd: 49 },
    ]);
  });

  test('a terminal phase at the effective instant holds twice, then payment resumes at the new tier', async () => {
    const incident = await seedYearlyPassWithScheduledChange();
    const { reconcileKiloPassScheduledChangeTerminalStatus } =
      await import('@/lib/kilo-pass/scheduled-change-release');
    expect(
      await reconcileKiloPassScheduledChangeTerminalStatus({
        dbOrTx: db,
        scheduledChangeId: incident.scheduledChangeId,
        status: KiloPassScheduledChangeStatus.Completed,
      })
    ).toBe(true);
    await db
      .update(kilo_pass_scheduled_changes)
      .set({ deleted_at: UPGRADE_AT })
      .where(eq(kilo_pass_scheduled_changes.id, incident.scheduledChangeId));

    for (const now of [new Date(UPGRADE_AT), CRON_AFTER_UPGRADE]) {
      const summary = await runKiloPassYearlyMonthlyBaseCron(db, { now });
      expect(summary).toMatchObject({
        baseIssuedCount: 0,
        baseHeldForUnpaidTierChangeCount: 1,
        nextYearlyIssueAtAdvancedCount: 0,
      });
      expect(await getCursor(incident.subscriptionId)).toBe(UPGRADE_AT);
      expect(await getBaseIssuances(incident.subscriptionId)).toHaveLength(1);
      expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(19);
    }
    expect(await getHoldAudits(incident.subscriptionId)).toHaveLength(1);

    await payUpgradeInvoice(incident, {
      paidAtIso: PRO_PAID_AT,
      invoiceId: `in_pro_${crypto.randomUUID()}`,
      eventId: `evt_pro_paid_${crypto.randomUUID()}`,
    });
    const resumed = await runKiloPassYearlyMonthlyBaseCron(db, {
      now: new Date('2026-12-09T21:00:00.000Z'),
    });
    expect(resumed).toMatchObject({ baseIssuedCount: 1, baseHeldForUnpaidTierChangeCount: 0 });
    expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
      { issueMonth: '2026-10-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 19 },
      { issueMonth: '2026-11-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 49 },
      { issueMonth: '2026-12-01', source: KiloPassIssuanceSource.Cron, baseAmountUsd: 49 },
    ]);
  });

  test('upgrade paid after the cron held: invoice owns the month and the new tier runs through year end', async () => {
    const incident = await seedYearlyPassWithScheduledChange();
    await applyScheduledPhase(incident);
    await runKiloPassYearlyMonthlyBaseCron(db, { now: CRON_AFTER_UPGRADE });

    const proInvoiceId = `in_pro_${crypto.randomUUID()}`;
    const proPaidEventId = `evt_pro_paid_${crypto.randomUUID()}`;
    await payUpgradeInvoice(incident, {
      paidAtIso: PRO_PAID_AT,
      invoiceId: proInvoiceId,
      eventId: proPaidEventId,
    });
    await payUpgradeInvoice(incident, {
      paidAtIso: PRO_PAID_AT,
      invoiceId: proInvoiceId,
      eventId: proPaidEventId,
    });

    const row = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.id, incident.subscriptionId),
    });
    expect(row?.tier).toBe(KiloPassTier.Tier49);
    expect(await getCursor(incident.subscriptionId)).toBe('2026-12-09T20:30:00.000Z');
    expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
      { issueMonth: '2026-10-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 19 },
      { issueMonth: '2026-11-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 49 },
    ]);
    const remaining = await db.query.credit_transactions.findFirst({
      where: eq(
        credit_transactions.stripe_payment_id,
        `kilo-pass-yearly-remaining:${incident.scheduledChangeId}`
      ),
    });
    expect(remaining?.amount_microdollars).toBe(11 * 19 * 1_000_000);
    expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(19 + 49 + 11 * 19);

    await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-11-09T21:00:00.000Z') });
    expect(await getBaseIssuances(incident.subscriptionId)).toHaveLength(2);

    const yearEnd = new Date('2027-11-10T00:00:00.000Z');
    await runKiloPassYearlyMonthlyBaseCron(db, { now: yearEnd });
    await runKiloPassYearlyMonthlyBaseCron(db, { now: yearEnd });

    expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
      { issueMonth: '2026-10-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 19 },
      { issueMonth: '2026-11-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 49 },
      ...monthlyIssuancesThrough('2027-10-01', 49, '2026-12-01'),
    ]);
    expect(await getCursor(incident.subscriptionId)).toBe('2027-12-09T20:30:00.000Z');
    expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(19 + 12 * 49 + 11 * 19);
  });

  test('a lingering scheduled-change row does not hold after payment', async () => {
    const incident = await seedYearlyPassWithScheduledChange();
    await applyScheduledPhase(incident);
    await payUpgradeInvoice(incident, {
      paidAtIso: '2026-11-09T10:15:00.000Z',
      invoiceId: `in_pro_${crypto.randomUUID()}`,
      eventId: `evt_pro_paid_${crypto.randomUUID()}`,
      omitScheduledChangeMetadata: true,
    });
    const change = await db.query.kilo_pass_scheduled_changes.findFirst({
      where: eq(kilo_pass_scheduled_changes.id, incident.scheduledChangeId),
    });
    expect(change?.deleted_at).toBeNull();

    const firstRun = await runKiloPassYearlyMonthlyBaseCron(db, { now: CRON_AFTER_UPGRADE });
    expect(firstRun.dueSubscriptionCount).toBe(0);

    await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-12-09T20:00:00.000Z') });

    expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
      { issueMonth: '2026-10-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 19 },
      { issueMonth: '2026-11-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 49 },
      { issueMonth: '2026-12-01', source: KiloPassIssuanceSource.Cron, baseAmountUsd: 49 },
    ]);
    expect(await getHoldAudits(incident.subscriptionId)).toEqual([]);
  });

  test('past_due upgrade is skipped until paid, then the cron resumes from the new cursor', async () => {
    const incident = await seedYearlyPassWithScheduledChange();
    await applyScheduledPhase(incident, { status: 'past_due' });

    const pastDueRun = await runKiloPassYearlyMonthlyBaseCron(db, {
      now: new Date('2026-11-09T21:00:00.000Z'),
    });
    expect(pastDueRun.dueSubscriptionCount).toBe(0);
    expect(await getBaseIssuances(incident.subscriptionId)).toHaveLength(1);

    await payUpgradeInvoice(incident, {
      paidAtIso: '2026-11-12T10:00:00.000Z',
      invoiceId: `in_pro_${crypto.randomUUID()}`,
      eventId: `evt_pro_paid_${crypto.randomUUID()}`,
    });
    const row = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.id, incident.subscriptionId),
    });
    expect(row?.status).toBe('active');
    expect(await getCursor(incident.subscriptionId)).toBe('2026-12-12T10:00:00.000Z');

    await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-12-12T11:00:00.000Z') });

    expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
      { issueMonth: '2026-10-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 19 },
      { issueMonth: '2026-11-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 49 },
      { issueMonth: '2026-12-01', source: KiloPassIssuanceSource.Cron, baseAmountUsd: 49 },
    ]);
  });

  test('usage bonus during the hold creates no future-month issuance', async () => {
    const { maybeIssueKiloPassBonusFromUsageThreshold } =
      await import('@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus');
    const incident = await seedYearlyPassWithScheduledChange();
    await applyScheduledPhase(incident);
    await runKiloPassYearlyMonthlyBaseCron(db, { now: CRON_AFTER_UPGRADE });

    await db
      .update(kilocode_users)
      .set({ microdollars_used: 19_000_000, kilo_pass_threshold: 19_000_000 })
      .where(eq(kilocode_users.id, incident.kiloUserId));
    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: incident.kiloUserId,
      nowIso: '2026-11-09T20:30:00.000Z',
    });

    expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
      { issueMonth: '2026-10-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 19 },
    ]);
    expect(await getCursor(incident.subscriptionId)).toBe(UPGRADE_AT);
  });

  test('selects the latest effective yearly upgrade and compares payment by UTC issue month', async () => {
    const incident = await seedYearlyPassWithScheduledChange();
    await db
      .update(kilo_pass_scheduled_changes)
      .set({
        effective_at: '2026-10-31T20:30:00-04:00',
        deleted_at: UPGRADE_AT,
        status: KiloPassScheduledChangeStatus.Completed,
      })
      .where(eq(kilo_pass_scheduled_changes.id, incident.scheduledChangeId));
    await db.insert(kilo_pass_scheduled_changes).values({
      kilo_user_id: incident.kiloUserId,
      stripe_subscription_id: incident.stripeSubscriptionId,
      from_tier: KiloPassTier.Tier19,
      from_cadence: KiloPassCadence.Yearly,
      to_tier: KiloPassTier.Tier49,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: `sched_${crypto.randomUUID()}`,
      effective_at: '2026-10-01T00:00:00.000Z',
      deleted_at: '2026-10-02T00:00:00.000Z',
      status: KiloPassScheduledChangeStatus.Completed,
    });

    const summary = await runKiloPassYearlyMonthlyBaseCron(db, { now: CRON_AFTER_UPGRADE });
    expect(summary).toMatchObject({ baseIssuedCount: 0, baseHeldForUnpaidTierChangeCount: 1 });
    expect(await getCursor(incident.subscriptionId)).toBe(UPGRADE_AT);
    expect(await getBaseIssuances(incident.subscriptionId)).toHaveLength(1);
    expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(19);
    expect((await getHoldAudits(incident.subscriptionId))[0]?.payload).toMatchObject({
      upgradeId: incident.scheduledChangeId,
      upgradeIssueMonth: '2026-11-01',
      upgradeEffectiveAt: '2026-11-01T00:30:00.000Z',
    });
  });
});

describe('paid invoice for a month that already has a cron header', () => {
  const novemberHeader = async (subscriptionId: string) =>
    (
      await db
        .select({
          source: kilo_pass_issuances.source,
          stripeInvoiceId: kilo_pass_issuances.stripe_invoice_id,
        })
        .from(kilo_pass_issuances)
        .where(
          and(
            eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId),
            eq(kilo_pass_issuances.issue_month, '2026-11-01')
          )
        )
    )[0];

  test.each([
    { renewalTier: KiloPassTier.Tier19, renewalPaidAt: '2026-11-07T09:00:00.000Z' },
    { renewalTier: KiloPassTier.Tier49, renewalPaidAt: '2026-11-09T19:00:00.000Z' },
  ])(
    'an earlier term billed at $renewalTier cannot settle the upgrade, even in the same month',
    async ({ renewalTier, renewalPaidAt }) => {
      const incident = await seedYearlyPassWithScheduledChange({
        starterTermStartAt: '2025-11-07T09:00:00.000Z',
      });
      const renewalInvoiceId = `in_renewal_${crypto.randomUUID()}`;
      await payUpgradeInvoice(incident, {
        invoiceId: renewalInvoiceId,
        eventId: `evt_renewal_${crypto.randomUUID()}`,
        paidAtIso: renewalPaidAt,
        renewal: { tier: renewalTier, termStartAt: '2026-11-07T09:00:00.000Z' },
      });
      await applyScheduledPhase(incident);

      const now = new Date('2026-12-10T00:00:00.000Z');
      const cursorBefore = await getCursor(incident.subscriptionId);
      const issuancesBefore = await getBaseIssuances(incident.subscriptionId);
      const creditsBefore = await getCreditTotalUsd(incident.kiloUserId);
      expect(issuancesBefore).toHaveLength(2);
      expect(await novemberHeader(incident.subscriptionId)).toEqual({
        source: KiloPassIssuanceSource.StripeInvoice,
        stripeInvoiceId: renewalInvoiceId,
      });

      expect(await runKiloPassYearlyMonthlyBaseCron(db, { now })).toMatchObject({
        baseHeldForUnpaidTierChangeCount: 1,
        baseIssuedCount: 0,
        nextYearlyIssueAtAdvancedCount: 0,
      });
      expect(await getCursor(incident.subscriptionId)).toBe(cursorBefore);
      expect(await getBaseIssuances(incident.subscriptionId)).toEqual(issuancesBefore);
      expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(creditsBefore);

      const paidUpgrade = {
        invoiceId: `in_upgrade_${crypto.randomUUID()}`,
        eventId: `evt_upgrade_${crypto.randomUUID()}`,
        paidAtIso: PRO_PAID_AT,
        omitScheduledChangeMetadata: true,
        precedingLine: yearlyLine({
          priceId: 'price_test_other_product',
          periodStartIso: '2026-11-07T09:00:00.000Z',
        }),
      };
      await payUpgradeInvoice(incident, paidUpgrade);
      await payUpgradeInvoice(incident, paidUpgrade);
      expect(await novemberHeader(incident.subscriptionId)).toEqual({
        source: KiloPassIssuanceSource.StripeInvoice,
        stripeInvoiceId: renewalInvoiceId,
      });
      expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(creditsBefore);
      expect(await getCursor(incident.subscriptionId)).toBe('2026-12-09T20:30:00.000Z');

      expect(await runKiloPassYearlyMonthlyBaseCron(db, { now })).toMatchObject({
        baseHeldForUnpaidTierChangeCount: 0,
        baseIssuedCount: 1,
      });
      expect(await runKiloPassYearlyMonthlyBaseCron(db, { now })).toMatchObject({
        baseHeldForUnpaidTierChangeCount: 0,
        baseIssuedCount: 0,
      });
      expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
        ...issuancesBefore,
        { issueMonth: '2026-12-01', source: KiloPassIssuanceSource.Cron, baseAmountUsd: 49 },
      ]);
      expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(creditsBefore + 49);
    }
  );

  async function payUpgradeAfterLegacyCron(baseAmountUsd: number): Promise<{
    incident: Incident;
    proInvoiceId: string;
  }> {
    const incident = await seedYearlyPassWithScheduledChange();
    if (baseAmountUsd === 49) await applyScheduledPhase(incident);
    await issueMonthAsLegacyCron(incident, baseAmountUsd);
    const proInvoiceId = `in_pro_${crypto.randomUUID()}`;
    await payUpgradeInvoice(incident, {
      paidAtIso: PRO_PAID_AT,
      invoiceId: proInvoiceId,
      eventId: `evt_pro_paid_${crypto.randomUUID()}`,
    });
    return { incident, proInvoiceId };
  }

  const issuedThroughDecember = (baseAmountUsd: number) => [
    { issueMonth: '2026-10-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 19 },
    { issueMonth: '2026-11-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd },
    { issueMonth: '2026-12-01', source: KiloPassIssuanceSource.Cron, baseAmountUsd: 49 },
  ];

  test.each([19, 49])(
    'the invoice claims a $%i cron header and the paid tier keeps issuing',
    async amount => {
      const { incident, proInvoiceId } = await payUpgradeAfterLegacyCron(amount);

      expect(await novemberHeader(incident.subscriptionId)).toEqual({
        source: KiloPassIssuanceSource.StripeInvoice,
        stripeInvoiceId: proInvoiceId,
      });
      expect(await getCursor(incident.subscriptionId)).toBe('2026-12-09T20:30:00.000Z');

      const summary = await runKiloPassYearlyMonthlyBaseCron(db, {
        now: new Date('2026-12-09T21:00:00.000Z'),
      });

      expect(summary).toMatchObject({ baseIssuedCount: 1, baseHeldForUnpaidTierChangeCount: 0 });
      expect(await getBaseIssuances(incident.subscriptionId)).toEqual(
        issuedThroughDecember(amount)
      );
      expect(await getHoldAudits(incident.subscriptionId)).toEqual([]);
    }
  );

  test.each([19, 49])(
    'the migration claims a $%i cron header without altering its credits',
    async amount => {
      const { incident, proInvoiceId } = await payUpgradeAfterLegacyCron(amount);
      await db
        .update(kilo_pass_audit_log)
        .set({
          payload_json: sql`${kilo_pass_audit_log.payload_json} - 'yearlyInvoicePeriodStart'`,
          created_at: PRO_PAID_AT,
        })
        .where(
          and(
            eq(kilo_pass_audit_log.stripe_invoice_id, proInvoiceId),
            eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.KiloPassInvoicePaidHandled)
          )
        );
      await unclaimIssuanceHeader(incident.subscriptionId, '2026-11-01');
      const totalBefore = await getCreditTotalUsd(incident.kiloUserId);
      const cursorBefore = await getCursor(incident.subscriptionId);
      const issuancesBefore = await getBaseIssuances(incident.subscriptionId);

      const held = await runKiloPassYearlyMonthlyBaseCron(db, {
        now: new Date('2026-12-09T21:00:00.000Z'),
      });
      expect(held).toMatchObject({ baseIssuedCount: 0, baseHeldForUnpaidTierChangeCount: 1 });
      expect(await getCursor(incident.subscriptionId)).toBe(cursorBefore);
      expect(await getBaseIssuances(incident.subscriptionId)).toEqual(issuancesBefore);
      expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(totalBefore);

      await applyReusedHeaderClaimMigration();

      expect(await novemberHeader(incident.subscriptionId)).toEqual({
        source: KiloPassIssuanceSource.StripeInvoice,
        stripeInvoiceId: proInvoiceId,
      });
      expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(totalBefore);
      const resumed = await runKiloPassYearlyMonthlyBaseCron(db, {
        now: new Date('2026-12-09T22:00:00.000Z'),
      });
      expect(resumed).toMatchObject({ baseIssuedCount: 1, baseHeldForUnpaidTierChangeCount: 0 });
      expect(await getBaseIssuances(incident.subscriptionId)).toEqual(
        issuedThroughDecember(amount)
      );

      const yearEnd = new Date('2027-11-10T00:00:00.000Z');
      const catchup = await runKiloPassYearlyMonthlyBaseCron(db, { now: yearEnd });
      const replay = await runKiloPassYearlyMonthlyBaseCron(db, { now: yearEnd });
      expect(catchup).toMatchObject({ baseIssuedCount: 10, baseSkippedIdempotentCount: 1 });
      expect(replay.baseIssuedCount).toBe(0);
      expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
        ...issuedThroughDecember(amount),
        ...monthlyIssuancesThrough('2027-10-01', 49, '2027-01-01'),
      ]);
      expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(totalBefore + 11 * 49);
    }
  );

  test('the migration leaves a header alone when its invoice already owns another header', async () => {
    const { incident, proInvoiceId } = await payUpgradeAfterLegacyCron(19);
    await unclaimIssuanceHeader(incident.subscriptionId, '2026-11-01');
    await db
      .update(kilo_pass_issuances)
      .set({ stripe_invoice_id: proInvoiceId })
      .where(
        and(
          eq(kilo_pass_issuances.kilo_pass_subscription_id, incident.subscriptionId),
          eq(kilo_pass_issuances.issue_month, '2026-10-01')
        )
      );

    await applyReusedHeaderClaimMigration();

    expect(await novemberHeader(incident.subscriptionId)).toEqual({
      source: KiloPassIssuanceSource.Cron,
      stripeInvoiceId: null,
    });
    const summary = await runKiloPassYearlyMonthlyBaseCron(db, {
      now: new Date('2026-12-09T21:00:00.000Z'),
    });
    expect(summary).toMatchObject({ baseIssuedCount: 0, baseHeldForUnpaidTierChangeCount: 1 });
    expect(await getCursor(incident.subscriptionId)).toBe('2026-12-09T20:30:00.000Z');
  });

  test('the migration leaves a cron header without a paid invoice alone', async () => {
    const incident = await seedYearlyPassWithScheduledChange();
    await db
      .delete(kilo_pass_scheduled_changes)
      .where(eq(kilo_pass_scheduled_changes.id, incident.scheduledChangeId));
    await runKiloPassYearlyMonthlyBaseCron(db, { now: CRON_AFTER_UPGRADE });

    await applyReusedHeaderClaimMigration();

    expect(await novemberHeader(incident.subscriptionId)).toEqual({
      source: KiloPassIssuanceSource.Cron,
      stripeInvoiceId: null,
    });
  });
});

describe('yearly subscription at its paid tier', () => {
  test('an invoice-free yearly downgrade issues at the new row tier', async () => {
    const incident = await seedYearlyPassWithScheduledChange({
      paidTier: KiloPassTier.Tier49,
      scheduledTier: KiloPassTier.Tier19,
    });
    await applyScheduledPhase(incident, { tier: KiloPassTier.Tier19 });
    const summary = await runKiloPassYearlyMonthlyBaseCron(db, { now: CRON_AFTER_UPGRADE });

    expect(summary).toMatchObject({ baseIssuedCount: 1, baseHeldForUnpaidTierChangeCount: 0 });
    expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
      { issueMonth: '2026-10-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 49 },
      { issueMonth: '2026-11-01', source: KiloPassIssuanceSource.Cron, baseAmountUsd: 19 },
    ]);
    expect(await getCreditTotalUsd(incident.kiloUserId)).toBe(49 + 19);
    expect(await getCursor(incident.subscriptionId)).toBe('2026-12-09T09:00:00.000Z');
  });

  test.each(['cancelled', 'replaced'] as const)(
    'an upgrade %s before effectiveness does not hold its original due step',
    async outcome => {
      const incident = await seedYearlyPassWithScheduledChange();
      await db
        .update(kilo_pass_scheduled_changes)
        .set({
          deleted_at: '2026-11-09T08:59:59.999Z',
          status:
            outcome === 'cancelled'
              ? KiloPassScheduledChangeStatus.Canceled
              : KiloPassScheduledChangeStatus.Released,
        })
        .where(eq(kilo_pass_scheduled_changes.id, incident.scheduledChangeId));
      if (outcome === 'replaced') {
        await db.insert(kilo_pass_scheduled_changes).values({
          kilo_user_id: incident.kiloUserId,
          stripe_subscription_id: incident.stripeSubscriptionId,
          from_tier: KiloPassTier.Tier19,
          from_cadence: KiloPassCadence.Yearly,
          to_tier: KiloPassTier.Tier199,
          to_cadence: KiloPassCadence.Yearly,
          stripe_schedule_id: `sched_${crypto.randomUUID()}`,
          effective_at: '2026-11-09T09:00:00.001Z',
          status: KiloPassScheduledChangeStatus.Active,
        });
      }

      const summary = await runKiloPassYearlyMonthlyBaseCron(db, { now: CRON_AFTER_UPGRADE });
      expect(summary).toMatchObject({ baseIssuedCount: 1, baseHeldForUnpaidTierChangeCount: 0 });
      expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
        {
          issueMonth: '2026-10-01',
          source: KiloPassIssuanceSource.StripeInvoice,
          baseAmountUsd: 19,
        },
        { issueMonth: '2026-11-01', source: KiloPassIssuanceSource.Cron, baseAmountUsd: 19 },
      ]);
      expect(await getCursor(incident.subscriptionId)).toBe('2026-12-09T09:00:00.000Z');
    }
  );

  test('a historical invoice amount different from the current price does not cause a hold', async () => {
    const incident = await seedYearlyPassWithScheduledChange({ historicalBaseAmountUsd: 17 });
    await db
      .delete(kilo_pass_scheduled_changes)
      .where(eq(kilo_pass_scheduled_changes.id, incident.scheduledChangeId));

    const summary = await runKiloPassYearlyMonthlyBaseCron(db, { now: CRON_AFTER_UPGRADE });
    expect(summary).toMatchObject({ baseIssuedCount: 1, baseHeldForUnpaidTierChangeCount: 0 });
    expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
      { issueMonth: '2026-10-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 17 },
      { issueMonth: '2026-11-01', source: KiloPassIssuanceSource.Cron, baseAmountUsd: 19 },
    ]);
  });

  test('paused row issues the paid tier as before', async () => {
    const incident = await seedYearlyPassWithScheduledChange({ status: 'paused' });
    await db
      .delete(kilo_pass_scheduled_changes)
      .where(eq(kilo_pass_scheduled_changes.id, incident.scheduledChangeId));

    const summary = await runKiloPassYearlyMonthlyBaseCron(db, { now: CRON_AFTER_UPGRADE });

    expect(summary).toMatchObject({ baseIssuedCount: 1, baseHeldForUnpaidTierChangeCount: 0 });
    expect(await getBaseIssuances(incident.subscriptionId)).toEqual([
      { issueMonth: '2026-10-01', source: KiloPassIssuanceSource.StripeInvoice, baseAmountUsd: 19 },
      { issueMonth: '2026-11-01', source: KiloPassIssuanceSource.Cron, baseAmountUsd: 19 },
    ]);
    expect(await getCursor(incident.subscriptionId)).toBe('2026-12-09T09:00:00.000Z');
  });
});
