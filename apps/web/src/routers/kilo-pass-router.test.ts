import type * as BouncerClient from '@kilocode/web-shared/lib/bouncer/client';
import type * as KiloPassPriceIds from '@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server';
import { describe, expect, it, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';

import { cleanupDbForTest, db, Client } from '@kilocode/web-shared/lib/drizzle';
import {
  cloud_billing_sku,
  compute_usage_charge,
  credit_transactions,
  exa_usage_log,
  kilo_pass_audit_log,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_pause_events,
  impact_referral_conversions,
  impact_referral_reward_decisions,
  impact_referral_rewards,
  kilo_pass_scheduled_changes,
  kilo_pass_store_purchases,
  kilo_pass_subscriptions,
  kiloclaw_instances,
  kiloclaw_subscription_change_log,
  kiloclaw_subscriptions,
  kilocode_users,
  microdollar_usage,
  user_affiliate_attributions,
} from '@kilocode/db/schema';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassCadence,
  KiloPassIssuanceItemKind,
  KiloPassIssuanceSource,
  KiloPassPaymentProvider,
  KiloPassScheduledChangeStatus,
  KiloPassTier,
  KiloPassWelcomePromoEligibilityReason,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  ImpactReferralBeneficiaryRole,
  ImpactReferralDecisionOutcome,
  ImpactReferralPaymentProvider,
  ImpactReferralProduct,
  ImpactReferralRewardKind,
  ImpactReferralRewardStatus,
  ImpactReferralWinningTouchType,
} from '@kilocode/db/schema-types';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import crypto from 'crypto';
import {
  computeMonthlyCadenceBonusPercent,
  computeYearlyCadenceMonthlyBonusUsd,
  getMonthlyPriceUsd,
} from '@kilocode/web-shared/lib/kilo-pass/bonus';
import {
  KILO_PASS_FIRST_MONTH_PROMO_BONUS_PERCENT,
  KILO_PASS_MONTHLY_WELCOME_PROMO_SECOND_MONTH_CUTOFF,
  KILO_PASS_WELCOME_PROMO_FINGERPRINT_POLICY_ROLLOUT,
} from '@kilocode/web-shared/lib/kilo-pass/constants';

import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { recommendKiloPassTierFromAverageMonthlyUsageUsd } from '@/lib/kilo-pass/recommend-tier';
import { clearUsageCoverageCacheForTest, getUsageCoverage } from '@/lib/usage-analytics/coverage';
import { rebuildUsageDailyDay } from '@/lib/usage-daily-rollup';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import {
  provisionUsageDailyPartitions,
  provisionUsageHourlyPartitions,
} from '@/lib/usage-partitions';
import { withUsageReadScope } from '@/lib/usage-analytics/read-scope';
import { insertUsageDaily, recordUsageDays } from '@/tests/helpers/usage-daily.helper';
import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import type { BillingHistoryEntry } from '@/lib/subscriptions/subscription-center';
import type Stripe from 'stripe';
import type dayjsType from 'dayjs';
import type utcType from 'dayjs/plugin/utc';
import type * as Sentry from '@sentry/nextjs';
import type {
  CreatePersonalKiloPassCheckoutSession,
  kiloPassRouter as KiloPassRouterType,
} from '@/routers/kilo-pass-router';
import type { RouterCaller, UtsBearerCallerForRouterOptions } from '@/routers/router-test-caller';
import type * as PaidHosting from '@kilocode/db/kiloclaw-paid-hosting';
import type {
  ServiceFeeAssessmentRecord,
  ServiceFeeAssessmentStore,
} from '@kilocode/web-shared/lib/service-fees/assessments';
import {
  SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
  SERVICE_FEE_DESCRIPTION,
  SERVICE_FEE_METADATA_TYPE,
  SERVICE_FEE_RATE_BASIS_POINTS,
  SERVICE_FEE_VERSION,
} from '@kilocode/web-shared/lib/service-fees/constants';
import {
  SERVICE_FEE_FAILURE_APPLICATION,
  type CheckoutSessionLike,
  type ServiceFeeCheckoutDependencies,
} from '@kilocode/web-shared/lib/service-fees/checkout';
import { buildInheritedInlineServiceFeeTaxInput } from '@kilocode/web-shared/lib/service-fees/tax';

// The charge gate asks bouncer before checkout. The stub answers "unavailable" by default, which
// fails open; a test that states a verdict overrides it.
type ChargeVerdict = { enforced: boolean; code?: 'charge_blocked'; flags: unknown[] };
const mockChargeDecide = jest
  .fn<(request: unknown) => Promise<ChargeVerdict | null>>()
  .mockResolvedValue(null);
jest.mock('@kilocode/db/kiloclaw-paid-hosting', () => ({
  isKiloClawPaidHostingAvailable: jest.fn(() => true),
}));

jest.mock('@kilocode/web-shared/lib/bouncer/client', () => {
  const actual = jest.requireActual<typeof BouncerClient>(
    '@kilocode/web-shared/lib/bouncer/client'
  );
  return { __esModule: true, ...actual, chargeDecide: mockChargeDecide };
});
let mockKiloPassNowIso: string | null = null;

type StripeMock = {
  subscriptions: {
    list: ReturnType<typeof jest.fn>;
    retrieve: ReturnType<typeof jest.fn>;
    update: ReturnType<typeof jest.fn>;
  };
  subscriptionSchedules: {
    create: ReturnType<typeof jest.fn>;
    update: ReturnType<typeof jest.fn>;
    release: ReturnType<typeof jest.fn>;
    retrieve: ReturnType<typeof jest.fn>;
  };
  checkout: {
    sessions: {
      create: ReturnType<typeof jest.fn>;
      expire: ReturnType<typeof jest.fn>;
      list: ReturnType<typeof jest.fn>;
      retrieve: ReturnType<typeof jest.fn>;
      listLineItems: ReturnType<typeof jest.fn>;
    };
  };
  billingPortal: {
    sessions: {
      create: ReturnType<typeof jest.fn>;
    };
  };
  invoices: {
    list: ReturnType<typeof jest.fn>;
    update: ReturnType<typeof jest.fn>;
    voidInvoice: ReturnType<typeof jest.fn>;
    retrieve: ReturnType<typeof jest.fn>;
  };
  prices: {
    retrieve: ReturnType<typeof jest.fn>;
  };
};

type SentryMock = {
  captureException: ReturnType<typeof jest.fn>;
};

function getStripeMock(): StripeMock {
  const mod: { __stripeMock: StripeMock } = jest.requireMock(
    '@kilocode/web-shared/lib/stripe-client'
  );
  return mod.__stripeMock;
}

function getSentryMock(): SentryMock {
  return jest.requireMock('@sentry/nextjs') as SentryMock;
}

type KiloPassCaller = {
  getPurchasePresentation: (input: {
    platform?: 'android' | 'ios' | null;
    storefront?: 'app_store' | 'play' | 'web' | null;
    product: 'credits' | 'kilo_pass';
    program?: string | null;
  }) => Promise<{
    kind: 'web_management' | 'unavailable';
    statusClass: 'healthy' | 'pending' | 'retryable' | 'terminal' | 'inactive';
    reason:
      | 'credits_not_sold_on_ios'
      | 'kilo_pass_not_sold_in_app'
      | 'unsupported_combination'
      | null;
    cta: { label: string | null; action: 'none' | 'open_web' };
    webUrl: string | null;
    program: string | null;
  }>;
  getState: (input?: { includeAverageMonthlyUsageLast3Months?: boolean }) => Promise<{
    subscription: {
      stripeSubscriptionId: string | null;
      paymentProvider: KiloPassPaymentProvider;
      providerSubscriptionId: string | null;
      tier: KiloPassTier;
      cadence: KiloPassCadence;
      status: Stripe.Subscription.Status;
      cancelAtPeriodEnd: boolean;
      currentStreakMonths: number;
      nextYearlyIssueAt: string | null;
      nextBonusCreditsUsd: number | null;
      nextBillingAt: string | null;

      currentPeriodBaseCreditsUsd: number;
      currentPeriodUsageUsd: number;
      currentPeriodHostingCostUsd: number;
      currentPeriodBonusCreditsUsd: number | null;
      currentPeriodBonus: {
        status: 'available' | 'issued';
        kind: KiloPassIssuanceItemKind | null;
        actualAmountUsd: number | null;
        projectedAmountUsd: number | null;
      };
      isBonusUnlocked: boolean;
      isBonusAvailableToUnlock: boolean;
      refillAt: string | null;
      scheduledChange: {
        id: string;
        fromTier: KiloPassTier;
        fromCadence: KiloPassCadence;
        toTier: KiloPassTier;
        toCadence: KiloPassCadence;
        effectiveAt: string;
        status: KiloPassScheduledChangeStatus;
      } | null;
    } | null;
    isEligibleForFirstMonthPromo: boolean;
    averageMonthlyUsageUsd?: number | null;
  }>;
  getAverageMonthlyUsageLast3Months: () => Promise<{
    averageMonthlyUsageUsd: number;
  }>;
  getCheckoutReturnState: (input: { sessionId: string }) => Promise<{
    subscription: {
      stripeSubscriptionId: string | null;
      tier: KiloPassTier;
      cadence: KiloPassCadence;
      status: Stripe.Subscription.Status;
      cancelAtPeriodEnd: boolean;
      currentStreakMonths: number;
      nextYearlyIssueAt: string | null;
    } | null;
    creditsAwarded: boolean;
    hostingIntent: 'none' | 'expired_commit' | 'standard' | 'commit';
    welcomePromoIneligibleDueToReusedFingerprint: boolean;
  }>;
  activateCheckoutHosting: (input: { sessionId: string }) => Promise<
    | { outcome: 'activated'; hostingIntent: 'standard' | 'commit' }
    | { outcome: 'not_requested'; hostingIntent: 'none' }
    | {
        outcome: 'retryable_failure';
        hostingIntent: 'standard' | 'commit';
        reason: 'credits_not_settled' | 'enrollment_failed';
      }
    | {
        outcome: 'action_required';
        hostingIntent: 'standard' | 'commit' | 'expired_commit';
        reason:
          | 'invalid_intent'
          | 'stale_intent'
          | 'missing_instance'
          | 'destroyed_instance'
          | 'requires_reprovision'
          | 'signup_unavailable'
          | 'hosting_ended'
          | 'insufficient_credits'
          | 'expired_commit'
          | 'unexpected_error';
      }
  >;
  getCustomerPortalUrl: (input: { returnUrl?: string }) => Promise<{ url: string }>;
  getChurnkeyAuthHash: () => Promise<{ hash: string; customerId: string }>;
  cancelSubscription: () => Promise<{ success: boolean }>;
  resumeCancelledSubscription: () => Promise<{ success: boolean }>;
  resumePausedSubscription: () => Promise<{ success: boolean }>;
  scheduleChange: (input: {
    targetTier: KiloPassTier;
    targetCadence: KiloPassCadence;
  }) => Promise<{ scheduledChangeId: string; effectiveAt: string }>;
  getScheduledChange: () => Promise<{
    scheduledChange: {
      id: string;
      status: KiloPassScheduledChangeStatus;
    } | null;
  }>;
  cancelScheduledChange: () => Promise<{ success: boolean }>;
  createCheckoutSession: (input: {
    tier: KiloPassTier;
    cadence: KiloPassCadence;
    platform?: 'android' | 'ios' | null;
    storefront?: 'app_store' | 'play' | 'web' | null;
    product?: 'credits' | 'kilo_pass' | null;
    program?: string | null;
  }) => Promise<{ url: string | null }>;
  getBillingHistory: (input: { cursor?: string }) => Promise<{
    entries: BillingHistoryEntry[];
    hasMore: boolean;
    cursor: string | null;
  }>;
  getCreditHistory: (input: { cursor?: string | null; limit?: number }) => Promise<{
    entries: Array<{
      id: string;
      date: string;
      amountUsd: number;
      kind: KiloPassIssuanceItemKind;
      description: string;
      expiryDate: string | null;
    }>;
    hasMore: boolean;
    cursor: string | null;
  }>;
  getReferralRewardSummary: () => Promise<{
    subscriptionContext: {
      status: string;
      cadence: KiloPassCadence;
      cancelAtPeriodEnd: boolean;
    } | null;
    totals: {
      totalRewards: number;
      pendingRewards: number;
      appliedRewards: number;
      totalRewardAmountUsd: number;
      pendingRewardAmountUsd: number;
      appliedRewardAmountUsd: number;
    };
    referrerCap: {
      grantedRewards: number;
      limit: number;
      reached: boolean;
    };
    rewards: Array<{
      role: 'referrer' | 'referee';
      status: string;
      rewardAmountUsd: number;
      earnedAt: string;
      appliedAt: string | null;
      expiresAt: string | null;
      sourceTier: string | null;
      reviewReason: string | null;
    }>;
  }>;
};

type Caller = { kiloPass: KiloPassCaller };

type KiloPassRouterCaller = { kiloPass: RouterCaller<typeof KiloPassRouterType> };
let createCallerForUser: (userId: string) => Promise<Caller>;
let createUtsBearerCallerForUser: (
  userId: string,
  opts?: UtsBearerCallerForRouterOptions
) => Promise<KiloPassRouterCaller>;
let createPersonalKiloPassCheckoutSession: CreatePersonalKiloPassCheckoutSession;
let kiloPassRouter: typeof KiloPassRouterType;

function freezeKiloPassClock(nowIso: string): void {
  mockKiloPassNowIso = nowIso;
}

async function measureQueryCount<T>(
  action: () => Promise<T>
): Promise<{ result: T; queryCount: number }> {
  const querySpy = jest.spyOn(Client.prototype, 'query');
  try {
    querySpy.mockClear();
    const result = await action();
    return { result, queryCount: querySpy.mock.calls.length };
  } finally {
    querySpy.mockRestore();
  }
}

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
    async update(assessmentKey, patch) {
      const existing = rows.get(assessmentKey);
      if (!existing) throw new Error(`missing ${assessmentKey}`);
      const next = {
        ...existing,
        ...patch,
        metadata: { ...existing.metadata, ...(patch.metadata ?? {}) },
      };
      rows.set(assessmentKey, next);
      return { ...next };
    },
  };
  return store;
}

type PersonalKiloPassCheckoutTestDeps = ServiceFeeCheckoutDependencies & {
  createSession?: (params: Stripe.Checkout.SessionCreateParams) => Promise<CheckoutSessionLike>;
};

function checkoutFeeLine(assessmentKey: string): Stripe.LineItem {
  return {
    id: 'li_kilo_pass_fee',
    price: {
      id: 'price_kilo_pass_fee',
      product: {
        id: 'prod_kilo_pass_fee',
        metadata: {
          type: SERVICE_FEE_METADATA_TYPE,
          serviceFeeVersion: SERVICE_FEE_VERSION,
          serviceFeeAssessmentKey: assessmentKey,
          serviceFeeRateBasisPoints: String(SERVICE_FEE_RATE_BASIS_POINTS),
        },
      },
    },
  } as unknown as Stripe.LineItem;
}

function kiloPassCheckoutDeps(
  store: ServiceFeeAssessmentStore,
  overrides: Partial<PersonalKiloPassCheckoutTestDeps> = {}
): PersonalKiloPassCheckoutTestDeps {
  return {
    store,
    now: new Date(SERVICE_FEE_ACTIVATION_UNIX_SECONDS * 1000),
    sendAlert: jest.fn(async () => undefined),
    stripe: {
      prices: {
        retrieve: async () => ({
          id: 'price_test_kilo_pass',
          currency: 'usd',
          unit_amount: 4900,
          tax_behavior: 'unspecified',
        }),
      },
    },
    ...overrides,
  };
}

jest.mock('@kilocode/web-shared/lib/kilo-pass/dayjs', () => {
  const realDayjs = jest.requireActual<typeof dayjsType>('dayjs');
  const utc = jest.requireActual<typeof utcType>('dayjs/plugin/utc');

  realDayjs.extend(utc);

  const controlledDayjs = ((...args: Parameters<typeof realDayjs>) => {
    if (args.length === 0 && mockKiloPassNowIso) {
      return realDayjs(mockKiloPassNowIso);
    }
    return realDayjs(...args);
  }) as typeof realDayjs;

  Object.assign(controlledDayjs, realDayjs);

  return { dayjs: controlledDayjs };
});

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const stripeMock = {
    subscriptions: {
      list: jest.fn(),
      retrieve: jest.fn(),
      update: jest.fn(),
    },
    subscriptionSchedules: {
      create: jest.fn(),
      update: jest.fn(),
      release: jest.fn(),
      retrieve: jest.fn(),
    },
    checkout: {
      sessions: {
        create: jest.fn(),
        expire: jest.fn(),
        list: jest.fn(),
        retrieve: jest.fn(),
        listLineItems: jest.fn(),
      },
    },
    billingPortal: {
      sessions: {
        create: jest.fn(),
      },
    },
    invoices: {
      list: jest.fn(),
      update: jest.fn(),
      voidInvoice: jest.fn(),
      retrieve: jest.fn(),
    },
    prices: {
      retrieve: jest.fn(),
    },
  };

  return {
    getStripeClient: async () => stripeMock,
    __stripeMock: stripeMock,
  };
});

jest.mock('@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server', () => {
  const actual = jest.requireActual<typeof KiloPassPriceIds>(
    '@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server'
  );
  return {
    ...actual,
    getStripePriceIdForKiloPass: jest.fn(() => 'price_test_kilo_pass'),
  };
});

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<typeof Sentry>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

jest.mock('@/lib/kilo-pass/posthog-tracking', () => ({
  runAfterResponse: async (work: () => Promise<void>) => {
    await work();
  },
  trackKiloPassPurchaseCompleted: jest.fn(),
}));

async function insertSubscription(params: {
  kiloUserId: string;
  stripeSubscriptionId?: string | null;
  paymentProvider?: KiloPassPaymentProvider;
  providerSubscriptionId?: string | null;
  tier: KiloPassTier;
  cadence: KiloPassCadence;
  status: Stripe.Subscription.Status;
  cancelAtPeriodEnd?: boolean;
  currentStreakMonths?: number;
  nextYearlyIssueAt?: string | null;
  startedAt?: string | null;
}) {
  const now = new Date().toISOString();
  const isEnded =
    params.status === 'canceled' ||
    params.status === 'unpaid' ||
    params.status === 'incomplete_expired';

  const startedAt = params.startedAt === undefined ? '2026-06-01T00:00:00.000Z' : params.startedAt;
  const paymentProvider = params.paymentProvider ?? KiloPassPaymentProvider.Stripe;
  const stripeSubscriptionId = params.stripeSubscriptionId ?? null;
  const providerSubscriptionId =
    params.providerSubscriptionId ??
    (paymentProvider === KiloPassPaymentProvider.Stripe ? stripeSubscriptionId : null);

  const inserted = await db
    .insert(kilo_pass_subscriptions)
    .values({
      kilo_user_id: params.kiloUserId,
      payment_provider: paymentProvider,
      provider_subscription_id: providerSubscriptionId,
      stripe_subscription_id: stripeSubscriptionId,
      tier: params.tier,
      cadence: params.cadence,
      status: params.status,
      cancel_at_period_end: params.cancelAtPeriodEnd ?? false,
      current_streak_months: params.currentStreakMonths ?? 0,
      next_yearly_issue_at: params.nextYearlyIssueAt ?? null,
      started_at: startedAt,
      ended_at: isEnded ? now : null,
    })
    .returning({ id: kilo_pass_subscriptions.id });

  const row = inserted[0];
  if (!row) {
    throw new Error('Failed to insert kilo_pass_subscriptions row for test');
  }

  return { id: row.id };
}

function expectNoStripeManagementCalls(stripeMock: StripeMock): void {
  expect(stripeMock.billingPortal.sessions.create).not.toHaveBeenCalled();
  expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
  expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
  expect(stripeMock.subscriptionSchedules.create).not.toHaveBeenCalled();
  expect(stripeMock.subscriptionSchedules.update).not.toHaveBeenCalled();
  expect(stripeMock.subscriptionSchedules.release).not.toHaveBeenCalled();
  expect(stripeMock.invoices.list).not.toHaveBeenCalled();
  expect(stripeMock.invoices.update).not.toHaveBeenCalled();
  expect(stripeMock.invoices.voidInvoice).not.toHaveBeenCalled();
  expect(stripeMock.invoices.retrieve).not.toHaveBeenCalled();
}

async function insertBaseCreditsIssuance(params: {
  subscriptionId: string;
  kiloUserId: string;
  welcomePromoEligibilityReason?: KiloPassWelcomePromoEligibilityReason;
  issueMonth?: string;
  stripeInvoiceId?: string;
  createdAt?: string;
  usageBaselineMicrodollars?: number | null;
  kiloPassThreshold?: number | null;
  bonusKind?:
    | KiloPassIssuanceItemKind.Bonus
    | KiloPassIssuanceItemKind.PromoFirstMonth50Pct
    | KiloPassIssuanceItemKind.ReferralBonus;
  bonusAmountUsd?: number;
  bonusCreatedAt?: string;
}): Promise<void> {
  const issuedMonth = new Date().toISOString().slice(0, 7);
  const issueMonth = params.issueMonth ?? `${issuedMonth}-01`;

  const [issuance] = await db
    .insert(kilo_pass_issuances)
    .values({
      kilo_pass_subscription_id: params.subscriptionId,
      issue_month: issueMonth,
      source: KiloPassIssuanceSource.StripeInvoice,
      stripe_invoice_id: params.stripeInvoiceId ?? `in_test_${Date.now()}`,
      initial_welcome_promo_eligibility_reason: params.welcomePromoEligibilityReason,
      created_at: params.createdAt,
    })
    .returning({ id: kilo_pass_issuances.id });

  if (!issuance) {
    throw new Error('Failed to insert kilo_pass_issuances row for test');
  }

  const [creditTxn] = await db
    .insert(credit_transactions)
    .values({
      id: crypto.randomUUID(),
      kilo_user_id: params.kiloUserId,
      amount_microdollars: 1_000_000,
      is_free: false,
      description: `kilo-pass-base-test-${Date.now()}`,
      original_baseline_microdollars_used: params.usageBaselineMicrodollars,
      created_at: params.createdAt,
    })
    .returning({ id: credit_transactions.id });

  if (!creditTxn) {
    throw new Error('Failed to insert credit_transactions row for test');
  }

  const [issuanceItem] = await db
    .insert(kilo_pass_issuance_items)
    .values({
      kilo_pass_issuance_id: issuance.id,
      kind: KiloPassIssuanceItemKind.Base,
      credit_transaction_id: creditTxn.id,
      amount_usd: 10,
      bonus_percent_applied: null,
      created_at: params.createdAt,
    })
    .returning({ id: kilo_pass_issuance_items.id });

  if (!issuanceItem) {
    throw new Error('Failed to insert kilo_pass_issuance_items row for test');
  }

  if (params.bonusKind) {
    const [bonusCreditTxn] = await db
      .insert(credit_transactions)
      .values({
        id: crypto.randomUUID(),
        kilo_user_id: params.kiloUserId,
        amount_microdollars: 500_000,
        is_free: true,
        description: `kilo-pass-bonus-test-${Date.now()}`,
        created_at: params.bonusCreatedAt ?? params.createdAt,
      })
      .returning({ id: credit_transactions.id });

    if (!bonusCreditTxn) {
      throw new Error('Failed to insert bonus credit transaction for test');
    }

    await db.insert(kilo_pass_issuance_items).values({
      kilo_pass_issuance_id: issuance.id,
      kind: params.bonusKind,
      credit_transaction_id: bonusCreditTxn.id,
      amount_usd: params.bonusAmountUsd ?? 5,
      bonus_percent_applied: 0.5,
      created_at: params.bonusCreatedAt ?? params.createdAt,
    });
  }

  await db
    .update(kilocode_users)
    .set({
      kilo_pass_threshold:
        params.kiloPassThreshold === undefined ? 19_000_000 : params.kiloPassThreshold,
    })
    .where(eq(kilocode_users.id, params.kiloUserId));
}

async function insertKiloPassReferralReward(params: {
  beneficiaryUserId: string;
  role: ImpactReferralBeneficiaryRole;
  status: ImpactReferralRewardStatus;
  rewardAmountUsd: number;
  sourceTier: KiloPassTier;
  earnedAt: string;
  appliedAt?: string | null;
  expiresAt?: string | null;
  sourcePaymentId?: string;
}): Promise<void> {
  const otherUser = await insertTestUser();
  const isReferrerReward = params.role === ImpactReferralBeneficiaryRole.Referrer;
  const [conversion] = await db
    .insert(impact_referral_conversions)
    .values({
      product: ImpactReferralProduct.KiloPass,
      referee_user_id: isReferrerReward ? otherUser.id : params.beneficiaryUserId,
      referrer_user_id: isReferrerReward ? params.beneficiaryUserId : otherUser.id,
      winning_touch_type: ImpactReferralWinningTouchType.Referral,
      payment_provider: ImpactReferralPaymentProvider.Stripe,
      source_payment_id: params.sourcePaymentId ?? `in_referral_${crypto.randomUUID()}`,
      qualified: true,
      converted_at: params.earnedAt,
    })
    .returning({ id: impact_referral_conversions.id });

  if (!conversion) {
    throw new Error('Failed to insert impact_referral_conversions row for test');
  }

  const [decision] = await db
    .insert(impact_referral_reward_decisions)
    .values({
      product: ImpactReferralProduct.KiloPass,
      conversion_id: conversion.id,
      beneficiary_user_id: params.beneficiaryUserId,
      beneficiary_role: params.role,
      outcome: ImpactReferralDecisionOutcome.Granted,
      reward_kind: ImpactReferralRewardKind.KiloPassBonus,
      months_granted: 0,
      reward_percent: 0.5,
      source_tier: params.sourceTier,
      reward_amount_usd: params.rewardAmountUsd,
    })
    .returning({ id: impact_referral_reward_decisions.id });

  if (!decision) {
    throw new Error('Failed to insert impact_referral_reward_decisions row for test');
  }

  await db.insert(impact_referral_rewards).values({
    product: ImpactReferralProduct.KiloPass,
    conversion_id: conversion.id,
    decision_id: decision.id,
    beneficiary_user_id: params.beneficiaryUserId,
    beneficiary_role: params.role,
    reward_kind: ImpactReferralRewardKind.KiloPassBonus,
    months_granted: 0,
    reward_percent: 0.5,
    source_tier: params.sourceTier,
    reward_amount_usd: params.rewardAmountUsd,
    status: params.status,
    earned_at: params.earnedAt,
    applied_at: params.appliedAt ?? null,
    expires_at: params.expiresAt ?? null,
  });
}

describe('kiloPassRouter', () => {
  beforeAll(async () => {
    // Delay importing the tRPC caller factory until after mocks are registered,
    // otherwise router imports will capture the real Stripe client.
    const [callers, trpc, kiloPass] = await Promise.all([
      import('@/routers/router-test-caller'),
      import('@kilocode/web-shared/lib/trpc/init'),
      import('@/routers/kilo-pass-router'),
    ]);
    ({ createPersonalKiloPassCheckoutSession, kiloPassRouter } = kiloPass);
    const testRouter = trpc.createTRPCRouter({ kiloPass: kiloPassRouter });
    createCallerForUser = (userId: string) => callers.createCallerForRouter(testRouter, userId);
    createUtsBearerCallerForUser = (userId, opts) =>
      callers.createUtsBearerCallerForRouter(testRouter, userId, opts);
  });

  beforeEach(() => {
    const stripeMock = getStripeMock();
    mockChargeDecide.mockReset();
    mockChargeDecide.mockResolvedValue(null);
    stripeMock.subscriptions.list.mockReset();
    stripeMock.subscriptions.list.mockResolvedValue({ data: [], has_more: false });
    stripeMock.subscriptions.retrieve.mockReset();
    stripeMock.subscriptions.update.mockReset();
    stripeMock.subscriptionSchedules.create.mockReset();
    stripeMock.subscriptionSchedules.update.mockReset();
    stripeMock.subscriptionSchedules.release.mockReset();
    stripeMock.subscriptionSchedules.retrieve.mockReset();
    stripeMock.checkout.sessions.create.mockReset();
    stripeMock.checkout.sessions.expire.mockReset();
    stripeMock.checkout.sessions.expire.mockResolvedValue({});
    stripeMock.checkout.sessions.list.mockReset();
    stripeMock.checkout.sessions.list.mockResolvedValue({ data: [] });
    stripeMock.checkout.sessions.retrieve.mockReset();
    stripeMock.checkout.sessions.listLineItems.mockReset();
    stripeMock.billingPortal.sessions.create.mockReset();
    stripeMock.invoices.list.mockReset();
    stripeMock.invoices.list.mockResolvedValue({ data: [], has_more: false });
    stripeMock.invoices.update.mockReset();
    stripeMock.invoices.voidInvoice.mockReset();
    stripeMock.invoices.retrieve.mockReset();
    stripeMock.prices.retrieve.mockReset();
    stripeMock.prices.retrieve.mockResolvedValue({
      id: 'price_test_kilo_pass',
      currency: 'usd',
      unit_amount: 4900,
      tax_behavior: 'unspecified',
    });
    stripeMock.checkout.sessions.listLineItems.mockResolvedValue({
      data: [],
      has_more: false,
    });
    getSentryMock().captureException.mockReset();
  });

  afterEach(() => {
    mockKiloPassNowIso = null;
  });

  describe('getPurchasePresentation', () => {
    it('returns unavailable for iOS App Store Kilo Pass', async () => {
      const user = await insertTestUser();
      const caller = await createCallerForUser(user.id);

      const result = await caller.kiloPass.getPurchasePresentation({
        platform: 'ios',
        storefront: 'app_store',
        product: 'kilo_pass',
      });

      expect(result.kind).toBe('unavailable');
      expect(result.statusClass).toBe('inactive');
      expect(result.reason).toBe('kilo_pass_not_sold_in_app');
      expect(result.cta).toEqual({ label: null, action: 'none' });
      expect(result.webUrl).toBeNull();
    });

    it.each([
      ['ios', 'app_store', 'credits', 'unavailable'],
      ['ios', 'play', 'kilo_pass', 'unavailable'],
      ['ios', 'web', 'kilo_pass', 'unavailable'],
      ['android', 'app_store', 'kilo_pass', 'unavailable'],
      ['android', 'play', 'kilo_pass', 'unavailable'],
      ['android', 'web', 'kilo_pass', 'unavailable'],
      ['android', 'app_store', 'credits', 'web_management'],
      ['android', 'play', 'credits', 'web_management'],
      ['android', 'web', 'credits', 'web_management'],
    ] as const)('maps %s/%s/%s to kind %s', async (platform, storefront, product, kind) => {
      const user = await insertTestUser();
      const caller = await createCallerForUser(user.id);

      const result = await caller.kiloPass.getPurchasePresentation({
        platform,
        storefront,
        product,
      });

      expect(result.kind).toBe(kind);
    });

    it('maps Android credits to web_management with an absolute web URL', async () => {
      const user = await insertTestUser();
      const caller = await createCallerForUser(user.id);

      const result = await caller.kiloPass.getPurchasePresentation({
        platform: 'android',
        storefront: 'play',
        product: 'credits',
      });

      expect(result.kind).toBe('web_management');
      expect(result.cta).toEqual({ label: 'Manage', action: 'open_web' });
      expect(result.webUrl).toMatch(/^https?:\/\//);
      expect(result.webUrl).toContain('/credits');
    });

    it('maps Android Kilo Pass to web_management when a live Stripe sub exists', async () => {
      const user = await insertTestUser();
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_presentation_stripe',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });
      const caller = await createCallerForUser(user.id);

      const result = await caller.kiloPass.getPurchasePresentation({
        platform: 'android',
        storefront: 'play',
        product: 'kilo_pass',
      });

      expect(result.kind).toBe('web_management');
      expect(result.statusClass).toBe('healthy');
      expect(result.cta).toEqual({ label: 'Manage', action: 'open_web' });
      expect(result.webUrl).toContain('/subscriptions/kilo-pass');
    });

    it('returns unavailable for Android Play Kilo Pass without a live subscription', async () => {
      const user = await insertTestUser();
      const caller = await createCallerForUser(user.id);

      const result = await caller.kiloPass.getPurchasePresentation({
        platform: 'android',
        storefront: 'play',
        product: 'kilo_pass',
      });

      expect(result.kind).toBe('unavailable');
      expect(result.reason).toBe('kilo_pass_not_sold_in_app');
    });
  });

  describe('getState', () => {
    it('returns null subscription when user has no Kilo Pass subscription', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-empty@example.com',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      expect(result).toEqual({
        subscription: null,
        isEligibleForFirstMonthPromo: true,
      });
    });

    it('includes the scheduled change on an active Stripe subscription state', async () => {
      freezeKiloPassClock('2026-07-14T12:00:00.000Z');
      const stripeMock = getStripeMock();
      const stripeSubscriptionId = `sub_get_state_scheduled_${crypto.randomUUID()}`;
      const periodStartSeconds = Math.floor(Date.parse('2026-07-10T00:00:00.000Z') / 1000);
      const periodEndSeconds = Math.floor(Date.parse('2026-08-10T00:00:00.000Z') / 1000);
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: stripeSubscriptionId,
        status: 'active',
        items: {
          data: [
            {
              current_period_start: periodStartSeconds,
              current_period_end: periodEndSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-scheduled@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });
      const scheduledChangeId = crypto.randomUUID();
      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubscriptionId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Monthly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: `sched_get_state_${crypto.randomUUID()}`,
        effective_at: '2026-07-20T00:00:00.000Z',
        status: KiloPassScheduledChangeStatus.Active,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      expect(result.subscription?.scheduledChange).toEqual({
        id: scheduledChangeId,
        fromTier: KiloPassTier.Tier19,
        fromCadence: KiloPassCadence.Monthly,
        toTier: KiloPassTier.Tier49,
        toCadence: KiloPassCadence.Yearly,
        effectiveAt: '2026-07-20T00:00:00.000Z',
        status: KiloPassScheduledChangeStatus.Active,
      });
      expect(stripeMock.subscriptionSchedules.retrieve).not.toHaveBeenCalled();
    });

    it('applies a scheduled change to nextBonusCreditsUsd using server welcome-promo eligibility', async () => {
      freezeKiloPassClock('2026-11-15T12:00:00.000Z');
      const stripeMock = getStripeMock();
      const stripeSubscriptionId = `sub_get_state_scheduled_bonus_${crypto.randomUUID()}`;
      const periodStartSeconds = Math.floor(Date.parse('2026-11-10T00:00:00.000Z') / 1000);
      const periodEndSeconds = Math.floor(Date.parse('2026-12-10T00:00:00.000Z') / 1000);
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: stripeSubscriptionId,
        status: 'active',
        items: {
          data: [
            {
              current_period_start: periodStartSeconds,
              current_period_end: periodEndSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-scheduled-bonus@example.com',
      });
      const startedAt = '2026-10-15T00:00:00.000Z';
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
        startedAt,
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        welcomePromoEligibilityReason:
          KiloPassWelcomePromoEligibilityReason.FingerprintPreviouslyClaimed,
      });
      await db.insert(kilo_pass_scheduled_changes).values({
        id: crypto.randomUUID(),
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubscriptionId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Monthly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Monthly,
        stripe_schedule_id: `sched_get_state_bonus_${crypto.randomUUID()}`,
        effective_at: '2026-11-20T00:00:00.000Z',
        status: KiloPassScheduledChangeStatus.Active,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      const nextTier = KiloPassTier.Tier49;
      const expectedBonusPercent = computeMonthlyCadenceBonusPercent({
        tier: nextTier,
        streakMonths: 2,
        isFirstTimeSubscriberEver: false,
        subscriptionStartedAtIso: startedAt,
      });
      const expectedBonusUsd =
        Math.round(Math.round(getMonthlyPriceUsd(nextTier) * 100) * expectedBonusPercent) / 100;
      expect(result.subscription?.nextBonusCreditsUsd).toBe(expectedBonusUsd);
      expect(result.subscription?.nextBonusCreditsUsd).not.toBe(
        Math.round(getMonthlyPriceUsd(nextTier) * KILO_PASS_FIRST_MONTH_PROMO_BONUS_PERCENT * 100) /
          100
      );
    });

    it('derives the projected streak from issuance history when a yearly plan switches to monthly', async () => {
      freezeKiloPassClock('2026-11-05T12:00:00.000Z');
      const stripeMock = getStripeMock();
      const stripeSubscriptionId = `sub_get_state_yearly_to_monthly_${crypto.randomUUID()}`;
      const periodStartSeconds = Math.floor(Date.parse('2025-11-10T00:00:00.000Z') / 1000);
      const periodEndSeconds = Math.floor(Date.parse('2026-11-10T00:00:00.000Z') / 1000);
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: stripeSubscriptionId,
        status: 'active',
        items: {
          data: [
            {
              current_period_start: periodStartSeconds,
              current_period_end: periodEndSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-yearly-to-monthly-bonus@example.com',
      });
      const startedAt = '2025-11-10T00:00:00.000Z';
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        currentStreakMonths: 0,
        nextYearlyIssueAt: '2026-11-10T00:00:00.000Z',
        startedAt,
      });
      for (let index = 0; index < 12; index++) {
        const month = new Date(Date.UTC(2025, 10 + index, 1));
        const issueMonthMonth = String(month.getUTCMonth() + 1).padStart(2, '0');
        const issueMonth = `${month.getUTCFullYear()}-${issueMonthMonth}-01`;
        await insertBaseCreditsIssuance({
          subscriptionId,
          kiloUserId: user.id,
          issueMonth,
          stripeInvoiceId: `in_yearly_to_monthly_${index}_${crypto.randomUUID()}`,
        });
      }
      await db.insert(kilo_pass_scheduled_changes).values({
        id: crypto.randomUUID(),
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubscriptionId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Monthly,
        stripe_schedule_id: `sched_get_state_yearly_to_monthly_${crypto.randomUUID()}`,
        effective_at: '2026-11-10T00:00:00.000Z',
        status: KiloPassScheduledChangeStatus.Active,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      const nextTier = KiloPassTier.Tier49;
      const expectedBonusPercent = computeMonthlyCadenceBonusPercent({
        tier: nextTier,
        streakMonths: 13,
        isFirstTimeSubscriberEver: false,
        subscriptionStartedAtIso: startedAt,
      });
      const expectedBonusUsd =
        Math.round(Math.round(getMonthlyPriceUsd(nextTier) * 100) * expectedBonusPercent) / 100;
      expect(expectedBonusPercent).toBe(0.4);
      expect(result.subscription?.nextBonusCreditsUsd).toBe(expectedBonusUsd);
      expect(result.subscription?.nextBonusCreditsUsd).not.toBe(
        Math.round(Math.round(getMonthlyPriceUsd(nextTier) * 100) * 0.05) / 100
      );
    });

    it('answers an ended pass from stored state without reading the provider', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-ended@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_ended_read',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'canceled',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      expect(result.subscription).toEqual(
        expect.objectContaining({
          status: 'canceled',
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Monthly,
          endedAt: expect.any(String),
          currentPeriodUsageUsd: 0,
        })
      );
      // A lapsed pass must resolve even when the provider read would fail: the
      // stored status and end date are the whole answer.
      expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
    });

    it('reports no end date when the provider ends a pass without a timestamp', async () => {
      const stripeMock = getStripeMock();
      // A terminal provider status can reach a row whose webhook never landed,
      // and Stripe does not always report an end date for such a subscription.
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_provider_ended_no_date',
        status: 'unpaid',
        ended_at: null,
        canceled_at: null,
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-provider-ended-no-date@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_provider_ended_no_date',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      expect(result.subscription).toEqual(
        expect.objectContaining({
          status: 'unpaid',
          endedAt: null,
        })
      );
    });

    it('reports the provider canceled_at date when the provider has no ended_at', async () => {
      const stripeMock = getStripeMock();
      const canceledAtSeconds = 1_760_000_000;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_provider_ended_canceled_at',
        status: 'unpaid',
        ended_at: null,
        canceled_at: canceledAtSeconds,
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-provider-ended-canceled-at@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_provider_ended_canceled_at',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      expect(result.subscription).toEqual(
        expect.objectContaining({
          status: 'unpaid',
          endedAt: new Date(canceledAtSeconds * 1000).toISOString(),
        })
      );
    });

    it('throws BAD_REQUEST when subscription exists but user has no stripe customer', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-no-stripe@example.com',
        stripe_customer_id: '',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_missing_customer',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.getState()).rejects.toThrow('Missing Stripe customer for user.');
    });

    it('computes yearly cadence nextBoostCreditsUsd', async () => {
      const stripeMock = getStripeMock();
      const currentPeriodEndSeconds = 1_700_000_000;
      const currentPeriodStartSeconds = currentPeriodEndSeconds - 2_592_000;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_yearly',
        status: 'active',
        items: {
          data: [
            {
              current_period_end: currentPeriodEndSeconds,
              current_period_start: currentPeriodStartSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-yearly@example.com',
        kilo_pass_threshold: 49_000_000,
      });
      const nextYearlyIssueAt = new Date('2030-01-01T00:00:00.000Z').toISOString();
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_yearly',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        currentStreakMonths: 12,
        nextYearlyIssueAt,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      const expectedNextBillingAt = new Date(currentPeriodEndSeconds * 1000).toISOString();
      const expectedUsd = computeYearlyCadenceMonthlyBonusUsd(KiloPassTier.Tier49);
      const expectedRoundedUsd = Math.round(expectedUsd * 100) / 100;
      const expectedBaseAmountUsd = getMonthlyPriceUsd(KiloPassTier.Tier49);

      expect(result.subscription).toEqual(
        expect.objectContaining({
          stripeSubscriptionId: 'sub_test_yearly',
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Yearly,
          status: 'active',
          cancelAtPeriodEnd: false,
          currentStreakMonths: 12,
          nextYearlyIssueAt,
          nextBillingAt: expectedNextBillingAt,
          nextBonusCreditsUsd: expectedRoundedUsd,

          currentPeriodBaseCreditsUsd: expectedBaseAmountUsd,
          currentPeriodUsageUsd: 0,
          currentPeriodBonusCreditsUsd: expectedRoundedUsd,
          isBonusUnlocked: false,
          refillAt: nextYearlyIssueAt,
        })
      );
    });

    it('throws when item-level billing period end is absent (even if subscription-level is present)', async () => {
      const stripeMock = getStripeMock();
      const currentPeriodEndSeconds = 1_700_000_123;
      const currentPeriodStartSeconds = currentPeriodEndSeconds - 2_592_000;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_yearly_subscription_level_period_end',
        status: 'active',
        current_period_end: currentPeriodEndSeconds,
        current_period_start: currentPeriodStartSeconds,
        items: {
          data: [{}],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-subscription-level-period-end@example.com',
      });

      const nextYearlyIssueAt = new Date('2030-01-01T00:00:00.000Z').toISOString();
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_yearly_subscription_level_period_end',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        currentStreakMonths: 12,
        nextYearlyIssueAt,
      });

      const caller = await createCallerForUser(user.id);

      await expect(caller.kiloPass.getState()).rejects.toThrow(
        'Stripe subscription missing billing period end'
      );
    });

    it('computes monthly cadence nextBoostCreditsUsd from Stripe billing period end', async () => {
      const stripeMock = getStripeMock();
      const currentPeriodEndSeconds = 1_700_123_456;
      const currentPeriodStartSeconds = currentPeriodEndSeconds - 2_592_000;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_monthly',
        status: 'active',
        items: {
          data: [
            {
              current_period_end: currentPeriodEndSeconds,
              current_period_start: currentPeriodStartSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-monthly@example.com',
      });
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_monthly',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 0,
        startedAt: new Date(currentPeriodStartSeconds * 1000).toISOString(),
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        stripeInvoiceId: 'in_test_monthly_initial',
        welcomePromoEligibilityReason:
          KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      const expectedNextBillingAt = new Date(currentPeriodEndSeconds * 1000).toISOString();
      const baseAmountUsd = getMonthlyPriceUsd(KiloPassTier.Tier19);

      expect(result.subscription?.nextBillingAt).toBe(expectedNextBillingAt);
      expect(result.subscription?.nextBonusCreditsUsd).toBe(9.5);
      expect(result.subscription?.currentPeriodBaseCreditsUsd).toBe(baseAmountUsd);
      expect(result.subscription?.currentPeriodUsageUsd).toBe(0);
      expect(result.subscription?.isBonusUnlocked).toBe(false);
      expect(result.subscription?.isBonusAvailableToUnlock).toBe(true);
      expect(result.subscription?.refillAt).toBe(expectedNextBillingAt);
    });

    it('does not project a reachable current bonus when the threshold is null', async () => {
      const stripeMock = getStripeMock();
      const currentPeriodEndSeconds = 1_700_123_456;
      const currentPeriodStartSeconds = currentPeriodEndSeconds - 2_592_000;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_monthly_no_threshold',
        status: 'active',
        items: {
          data: [
            {
              current_period_end: currentPeriodEndSeconds,
              current_period_start: currentPeriodStartSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-no-threshold@example.com',
      });
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_monthly_no_threshold',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        kiloPassThreshold: null,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      expect(result.subscription).toEqual(
        expect.objectContaining({
          status: 'active',
          currentPeriodBonusCreditsUsd: null,
          isBonusUnlocked: false,
          isBonusAvailableToUnlock: false,
        })
      );
    });

    it('keeps unlocked state when a bonus-like item exists and the threshold is null', async () => {
      freezeKiloPassClock('2026-06-15T12:00:00.000Z');
      const stripeMock = getStripeMock();
      const currentPeriodEndSeconds = Date.parse('2026-07-01T00:00:00.000Z') / 1000;
      const currentPeriodStartSeconds = Date.parse('2026-06-01T00:00:00.000Z') / 1000;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_monthly_bonus_issued',
        status: 'active',
        items: {
          data: [
            {
              current_period_end: currentPeriodEndSeconds,
              current_period_start: currentPeriodStartSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-bonus-issued@example.com',
      });
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_monthly_bonus_issued',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        kiloPassThreshold: null,
        issueMonth: '2026-06-01',
        createdAt: '2026-06-01T00:00:00.000Z',
        bonusKind: KiloPassIssuanceItemKind.Bonus,
        bonusCreatedAt: '2026-06-02T00:00:00.000Z',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      expect(result.subscription?.currentPeriodBonusCreditsUsd).toBeGreaterThan(0);
      expect(result.subscription?.isBonusUnlocked).toBe(true);
      expect(result.subscription?.isBonusAvailableToUnlock).toBe(false);
      if (!result.subscription) {
        throw new Error('Expected an active subscription state');
      }
      expect(result.subscription?.currentPeriodBonus).toEqual({
        status: 'issued',
        kind: KiloPassIssuanceItemKind.Bonus,
        actualAmountUsd: 5,
        projectedAmountUsd: result.subscription.currentPeriodBonusCreditsUsd,
      });
    });

    it.each([
      {
        label: 'lower',
        amountUsd: 0.5,
        compare: (actual: number, projected: number) => actual < projected,
      },
      {
        label: 'higher',
        amountUsd: 8,
        compare: (actual: number, projected: number) => actual > projected,
      },
    ])(
      'reports the actual referral bonus amount when it is $label than projection',
      async ({ amountUsd, compare }) => {
        const stripeMock = getStripeMock();
        const currentPeriodEndSeconds = 1_700_123_456;
        stripeMock.subscriptions.retrieve.mockResolvedValue({
          id: `sub_test_referral_${amountUsd}`,
          status: 'active',
          items: {
            data: [
              {
                current_period_end: currentPeriodEndSeconds,
                current_period_start: currentPeriodEndSeconds - 2_592_000,
              },
            ],
          },
        });

        const user = await insertTestUser({
          google_user_email: `kilo-pass-get-state-referral-${amountUsd}@example.com`,
        });
        const { id: subscriptionId } = await insertSubscription({
          kiloUserId: user.id,
          stripeSubscriptionId: `sub_test_referral_${amountUsd}`,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status: 'active',
          currentStreakMonths: 1,
        });
        await insertBaseCreditsIssuance({
          subscriptionId,
          kiloUserId: user.id,
          bonusKind: KiloPassIssuanceItemKind.ReferralBonus,
          bonusAmountUsd: amountUsd,
        });

        const result = await (await createCallerForUser(user.id)).kiloPass.getState();
        const projectedAmountUsd = result.subscription?.currentPeriodBonusCreditsUsd;

        expect(result.subscription?.currentPeriodBonus).toEqual({
          status: 'issued',
          kind: KiloPassIssuanceItemKind.ReferralBonus,
          actualAmountUsd: amountUsd,
          projectedAmountUsd,
        });
        expect(typeof projectedAmountUsd).toBe('number');
        expect(compare(amountUsd, projectedAmountUsd ?? 0)).toBe(true);
        expect(result.subscription?.isBonusUnlocked).toBe(true);
        expect(result.subscription?.isBonusAvailableToUnlock).toBe(false);
      }
    );

    it.each([
      { startedAt: '2026-10-08T23:59:59.999Z', currentPercent: 0.5, nextPercent: 0.1 },
      { startedAt: '2026-10-09T00:00:00.000Z', currentPercent: 0.1, nextPercent: 0.5 },
      { startedAt: '2026-10-09T00:00:00.001Z', currentPercent: 0.1, nextPercent: 0.5 },
      { startedAt: null, currentPercent: 0.5, nextPercent: 0.1 },
    ])(
      'projects monthly bonuses using the welcome cutoff for start $startedAt',
      async ({ startedAt, currentPercent, nextPercent }) => {
        const stripeMock = getStripeMock();
        const stripeSubscriptionId = `sub_test_monthly_cutoff_${startedAt}`;
        const currentPeriodEndSeconds = 1_700_123_456;
        const currentPeriodStartSeconds = currentPeriodEndSeconds - 2_592_000;
        stripeMock.subscriptions.retrieve.mockResolvedValue({
          id: stripeSubscriptionId,
          status: 'active',
          items: {
            data: [
              {
                current_period_end: currentPeriodEndSeconds,
                current_period_start: currentPeriodStartSeconds,
              },
            ],
          },
        });

        const user = await insertTestUser({
          google_user_email: `kilo-pass-cutoff-${startedAt}@example.com`,
        });
        const { id: subscriptionId } = await insertSubscription({
          kiloUserId: user.id,
          stripeSubscriptionId,
          tier: KiloPassTier.Tier199,
          cadence: KiloPassCadence.Monthly,
          status: 'active',
          currentStreakMonths: 1,
          startedAt,
        });
        await insertBaseCreditsIssuance({
          subscriptionId,
          kiloUserId: user.id,
          welcomePromoEligibilityReason:
            KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
        });

        const caller = await createCallerForUser(user.id);
        const result = await caller.kiloPass.getState();

        const baseAmountUsd = getMonthlyPriceUsd(KiloPassTier.Tier199);
        expect(result.subscription?.currentPeriodBonusCreditsUsd).toBe(
          Math.round(baseAmountUsd * currentPercent * 100) / 100
        );
        expect(result.subscription?.nextBonusCreditsUsd).toBe(
          Math.round(baseAmountUsd * nextPercent * 100) / 100
        );
      }
    );

    it('uses the month-2 ramp for reused cards', async () => {
      const stripeMock = getStripeMock();
      const currentPeriodEndSeconds = 1_700_123_456;
      const currentPeriodStartSeconds = currentPeriodEndSeconds - 2_592_000;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_monthly_reused_card_month2_current_bonus',
        status: 'active',
        items: {
          data: [
            {
              current_period_end: currentPeriodEndSeconds,
              current_period_start: currentPeriodStartSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-reused-card-month2-current-bonus@example.com',
      });
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_monthly_reused_card_month2_current_bonus',
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 2,
        startedAt: '2026-10-09T00:00:00.000Z',
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: '2026-01-01',
        stripeInvoiceId: 'in_test_reused_card_month1',
        welcomePromoEligibilityReason:
          KiloPassWelcomePromoEligibilityReason.FingerprintPreviouslyClaimed,
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: '2026-02-01',
        stripeInvoiceId: 'in_test_reused_card_month2',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      const baseAmountUsd = getMonthlyPriceUsd(KiloPassTier.Tier199);
      const rampBonusPercent = computeMonthlyCadenceBonusPercent({
        tier: KiloPassTier.Tier199,
        streakMonths: 2,
        isFirstTimeSubscriberEver: false,
        subscriptionStartedAtIso: '2026-10-09T00:00:00.000Z',
      });
      const expectedCurrentBonusUsd = Math.round(baseAmountUsd * rampBonusPercent * 100) / 100;

      expect(result.subscription?.currentPeriodBonusCreditsUsd).toBe(expectedCurrentBonusUsd);
      expect(result.subscription?.currentPeriodBonusCreditsUsd).not.toBe(
        Math.round(baseAmountUsd * KILO_PASS_FIRST_MONTH_PROMO_BONUS_PERCENT * 100) / 100
      );
    });

    it('reports qualifying credit spend from the base-credit usage baseline', async () => {
      freezeKiloPassClock('2026-02-15T12:00:00.000Z');

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-app-store-period@example.com',
      });
      const providerSubscriptionId = 'orig_get_state_app_store_period';
      const purchasedAt = '2026-01-31T00:00:00.000Z';
      const baseCreditsIssuedAt = '2026-01-31T01:00:00.000Z';
      const expiresAt = '2026-02-28T00:00:00.000Z';
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: null,
        paymentProvider: KiloPassPaymentProvider.AppStore,
        providerSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
      });

      await db.insert(kilo_pass_store_purchases).values({
        kilo_pass_subscription_id: subscriptionId,
        kilo_user_id: user.id,
        payment_provider: KiloPassPaymentProvider.AppStore,
        product_id: 'kilo_pass_tier_19_monthly',
        provider_subscription_id: providerSubscriptionId,
        provider_transaction_id: 'tx_get_state_app_store_period',
        provider_original_transaction_id: providerSubscriptionId,
        app_account_token: user.app_store_account_token,
        environment: 'Sandbox',
        purchased_at: purchasedAt,
        expires_at: expiresAt,
        raw_payload_json: {},
      });

      const [issuance] = await db
        .insert(kilo_pass_issuances)
        .values({
          kilo_pass_subscription_id: subscriptionId,
          issue_month: '2026-01-01',
          source: KiloPassIssuanceSource.AppStoreTransaction,
          created_at: baseCreditsIssuedAt,
        })
        .returning({ id: kilo_pass_issuances.id });

      if (!issuance) {
        throw new Error('Failed to insert App Store issuance for getState test');
      }

      const [baseCreditTransaction] = await db
        .insert(credit_transactions)
        .values({
          id: crypto.randomUUID(),
          kilo_user_id: user.id,
          amount_microdollars: 19_000_000,
          is_free: false,
          description: 'Kilo Pass base credits (tier_19, monthly)',
          credit_category: 'kilo-pass-store-test-base',
          original_baseline_microdollars_used: 10_000_000,
          created_at: baseCreditsIssuedAt,
        })
        .returning({ id: credit_transactions.id });

      if (!baseCreditTransaction) {
        throw new Error('Failed to insert App Store base credit transaction for getState test');
      }

      await db.insert(kilo_pass_issuance_items).values({
        kilo_pass_issuance_id: issuance.id,
        kind: KiloPassIssuanceItemKind.Base,
        credit_transaction_id: baseCreditTransaction.id,
        amount_usd: 19,
        bonus_percent_applied: null,
        created_at: baseCreditsIssuedAt,
      });

      await db.insert(microdollar_usage).values([
        {
          kilo_user_id: user.id,
          organization_id: null,
          cost: 12_000_000,
          input_tokens: 0,
          output_tokens: 0,
          cache_write_tokens: 0,
          cache_hit_tokens: 0,
          created_at: '2026-01-31T00:30:00.000Z',
        },
        {
          kilo_user_id: user.id,
          organization_id: null,
          cost: 5_250_000,
          input_tokens: 0,
          output_tokens: 0,
          cache_write_tokens: 0,
          cache_hit_tokens: 0,
          created_at: '2026-02-10T00:00:00.000Z',
        },
      ]);

      await db.insert(credit_transactions).values({
        id: crypto.randomUUID(),
        kilo_user_id: user.id,
        amount_microdollars: -1_500_000,
        is_free: true,
        description: 'KiloClaw hosting test deduction',
        credit_category: 'kiloclaw-subscription:test-get-state',
        created_at: '2026-02-10T00:00:00.000Z',
      });

      await db.insert(credit_transactions).values([
        {
          id: crypto.randomUUID(),
          kilo_user_id: user.id,
          amount_microdollars: -2_500_000,
          is_free: false,
          description: 'Coding plan test deduction',
          credit_category: 'coding-plan:test-get-state',
          original_baseline_microdollars_used: 16_750_000,
          created_at: '2026-02-11T00:00:00.000Z',
        },
        {
          id: crypto.randomUUID(),
          kilo_user_id: user.id,
          amount_microdollars: -4_000_000,
          is_free: false,
          description: 'Balance-neutral test deduction',
          credit_category: 'balance-neutral:test-get-state',
          original_baseline_microdollars_used: 19_250_000,
          created_at: '2026-02-12T00:00:00.000Z',
        },
      ]);

      await db
        .update(kilocode_users)
        .set({ microdollars_used: 19_250_000, kilo_pass_threshold: 19_000_000 })
        .where(eq(kilocode_users.id, user.id));

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      const baseAmountUsd = getMonthlyPriceUsd(KiloPassTier.Tier19);
      const currentBonusPercent = computeMonthlyCadenceBonusPercent({
        tier: KiloPassTier.Tier19,
        streakMonths: 1,
        isFirstTimeSubscriberEver: true,
        subscriptionStartedAtIso: '2026-01-01T00:00:00.000Z',
      });
      const currentBonusUsd = Math.round(baseAmountUsd * currentBonusPercent * 100) / 100;

      expect(result.subscription).toEqual(
        expect.objectContaining({
          stripeSubscriptionId: null,
          paymentProvider: KiloPassPaymentProvider.AppStore,
          providerSubscriptionId,
          nextBillingAt: expiresAt,
          refillAt: expiresAt,
          currentPeriodBaseCreditsUsd: baseAmountUsd,
          currentPeriodUsageUsd: 9.25,
          currentPeriodHostingCostUsd: 1.5,
          currentPeriodBonusCreditsUsd: currentBonusUsd,
        })
      );
    });

    it('starts App Store upgrade period usage at the replacement base credit transaction', async () => {
      freezeKiloPassClock('2026-05-20T12:00:00.000Z');

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-app-store-upgrade-usage@example.com',
      });
      const providerSubscriptionId = 'orig_get_state_app_store_upgrade_usage';
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: null,
        paymentProvider: KiloPassPaymentProvider.AppStore,
        providerSubscriptionId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
        startedAt: '2026-05-01T00:00:00.000Z',
      });

      await db.insert(kilo_pass_store_purchases).values([
        {
          kilo_pass_subscription_id: subscriptionId,
          kilo_user_id: user.id,
          payment_provider: KiloPassPaymentProvider.AppStore,
          product_id: 'kilo_pass_tier_19_monthly',
          provider_subscription_id: providerSubscriptionId,
          provider_transaction_id: 'tx_get_state_app_store_upgrade_usage_original',
          provider_original_transaction_id: providerSubscriptionId,
          app_account_token: user.app_store_account_token,
          environment: 'Sandbox',
          purchased_at: '2026-05-01T00:00:00.000Z',
          expires_at: '2026-05-31T00:00:00.000Z',
          raw_payload_json: {},
        },
        {
          kilo_pass_subscription_id: subscriptionId,
          kilo_user_id: user.id,
          payment_provider: KiloPassPaymentProvider.AppStore,
          product_id: 'kilo_pass_tier_49_monthly',
          provider_subscription_id: providerSubscriptionId,
          provider_transaction_id: 'tx_get_state_app_store_upgrade_usage_replacement',
          provider_original_transaction_id: providerSubscriptionId,
          app_account_token: user.app_store_account_token,
          environment: 'Sandbox',
          purchased_at: '2026-05-16T00:00:00.000Z',
          expires_at: '2026-06-16T00:00:00.000Z',
          raw_payload_json: {},
        },
      ]);

      const [issuance] = await db
        .insert(kilo_pass_issuances)
        .values({
          kilo_pass_subscription_id: subscriptionId,
          issue_month: '2026-05-01',
          source: KiloPassIssuanceSource.AppStoreTransaction,
          created_at: '2026-05-01T00:00:00.000Z',
        })
        .returning({ id: kilo_pass_issuances.id });

      if (!issuance) {
        throw new Error('Failed to insert App Store issuance for upgrade usage test');
      }

      const [replacementBaseCredit] = await db
        .insert(credit_transactions)
        .values({
          id: crypto.randomUUID(),
          kilo_user_id: user.id,
          amount_microdollars: 49_000_000,
          is_free: false,
          description: 'Kilo Pass upgrade base credits (tier_49, monthly)',
          credit_category:
            'kilo-pass-upgrade-base:app_store:tx_get_state_app_store_upgrade_usage_replacement',
          original_baseline_microdollars_used: 7_000_000,
          created_at: '2026-05-16T00:00:00.000Z',
        })
        .returning({ id: credit_transactions.id });

      if (!replacementBaseCredit) {
        throw new Error('Failed to insert replacement base credit for upgrade usage test');
      }

      await db.insert(kilo_pass_issuance_items).values({
        kilo_pass_issuance_id: issuance.id,
        kind: KiloPassIssuanceItemKind.Base,
        credit_transaction_id: replacementBaseCredit.id,
        amount_usd: 49,
        bonus_percent_applied: null,
        created_at: '2026-05-01T00:00:00.000Z',
      });

      await db.insert(microdollar_usage).values([
        {
          kilo_user_id: user.id,
          organization_id: null,
          cost: 7_000_000,
          input_tokens: 0,
          output_tokens: 0,
          cache_write_tokens: 0,
          cache_hit_tokens: 0,
          created_at: '2026-05-10T00:00:00.000Z',
        },
        {
          kilo_user_id: user.id,
          organization_id: null,
          cost: 3_000_000,
          input_tokens: 0,
          output_tokens: 0,
          cache_write_tokens: 0,
          cache_hit_tokens: 0,
          created_at: '2026-05-17T00:00:00.000Z',
        },
      ]);

      await db
        .update(kilocode_users)
        .set({ microdollars_used: 10_000_000 })
        .where(eq(kilocode_users.id, user.id));

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      expect(result.subscription?.currentPeriodUsageUsd).toBe(3);
    });

    it('treats an active App Store subscription as ended when the latest purchase is expired', async () => {
      freezeKiloPassClock('2026-03-01T00:00:00.000Z');

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-app-store-expired@example.com',
      });
      const providerSubscriptionId = 'orig_get_state_app_store_expired';
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: null,
        paymentProvider: KiloPassPaymentProvider.AppStore,
        providerSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
      });

      await db.insert(kilo_pass_store_purchases).values({
        kilo_pass_subscription_id: subscriptionId,
        kilo_user_id: user.id,
        payment_provider: KiloPassPaymentProvider.AppStore,
        product_id: 'kilo_pass_tier_19_monthly',
        provider_subscription_id: providerSubscriptionId,
        provider_transaction_id: 'tx_get_state_app_store_expired',
        provider_original_transaction_id: providerSubscriptionId,
        app_account_token: user.app_store_account_token,
        environment: 'Sandbox',
        purchased_at: '2026-01-31T00:00:00.000Z',
        expires_at: '2026-02-28T00:00:00.000Z',
        raw_payload_json: {},
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      expect(result.subscription).toEqual(
        expect.objectContaining({
          paymentProvider: KiloPassPaymentProvider.AppStore,
          status: 'canceled',
          nextBillingAt: null,
          refillAt: null,
        })
      );

      // Historical store rows stay unchanged: getState derives canceled from the
      // last recorded purchase expiry without persisting cancellation.
      const subscriptionRow = await db.query.kilo_pass_subscriptions.findFirst({
        where: eq(kilo_pass_subscriptions.id, subscriptionId),
      });
      expect(subscriptionRow).toEqual(
        expect.objectContaining({
          status: 'active',
          ended_at: null,
        })
      );
    });

    it('keeps an App Store subscription active when the latest purchase expires in the future', async () => {
      freezeKiloPassClock('2026-02-15T00:00:00.000Z');

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-app-store-future-expiry@example.com',
      });
      const providerSubscriptionId = 'orig_get_state_app_store_future_expiry';
      const expiresAt = '2026-03-01T00:00:00.000Z';
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: null,
        paymentProvider: KiloPassPaymentProvider.AppStore,
        providerSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
      });

      await db.insert(kilo_pass_store_purchases).values({
        kilo_pass_subscription_id: subscriptionId,
        kilo_user_id: user.id,
        payment_provider: KiloPassPaymentProvider.AppStore,
        product_id: 'kilo_pass_tier_19_monthly',
        provider_subscription_id: providerSubscriptionId,
        provider_transaction_id: 'tx_get_state_app_store_future_expiry',
        provider_original_transaction_id: providerSubscriptionId,
        app_account_token: user.app_store_account_token,
        environment: 'Sandbox',
        purchased_at: '2026-02-01T00:00:00.000Z',
        expires_at: expiresAt,
        raw_payload_json: {},
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      expect(result.subscription).toEqual(
        expect.objectContaining({
          paymentProvider: KiloPassPaymentProvider.AppStore,
          status: 'active',
          nextBillingAt: expiresAt,
          refillAt: expiresAt,
        })
      );
    });

    it('uses App Store month-2 normal ramp after a May 1 subscription start', async () => {
      freezeKiloPassClock('2026-06-15T00:00:00.000Z');

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-app-store-grandfathered-renewal@example.com',
      });
      const providerSubscriptionId = 'orig_get_state_app_store_grandfathered_renewal';
      const renewalExpiresAt = '2026-07-01T00:00:00.000Z';
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: null,
        paymentProvider: KiloPassPaymentProvider.AppStore,
        providerSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 2,
        startedAt: '2026-05-01T00:00:00.000Z',
      });

      await db.insert(kilo_pass_store_purchases).values([
        {
          kilo_pass_subscription_id: subscriptionId,
          kilo_user_id: user.id,
          payment_provider: KiloPassPaymentProvider.AppStore,
          product_id: 'kilo_pass_tier_19_monthly',
          provider_subscription_id: providerSubscriptionId,
          provider_transaction_id: 'tx_get_state_app_store_grandfathered_initial',
          provider_original_transaction_id: providerSubscriptionId,
          app_account_token: user.app_store_account_token,
          environment: 'Sandbox',
          purchased_at: '2026-05-01T00:00:00.000Z',
          expires_at: '2026-06-01T00:00:00.000Z',
          raw_payload_json: {},
        },
        {
          kilo_pass_subscription_id: subscriptionId,
          kilo_user_id: user.id,
          payment_provider: KiloPassPaymentProvider.AppStore,
          product_id: 'kilo_pass_tier_19_monthly',
          provider_subscription_id: providerSubscriptionId,
          provider_transaction_id: 'tx_get_state_app_store_grandfathered_renewal',
          provider_original_transaction_id: providerSubscriptionId,
          app_account_token: user.app_store_account_token,
          environment: 'Sandbox',
          purchased_at: '2026-06-01T00:00:00.000Z',
          expires_at: renewalExpiresAt,
          raw_payload_json: {},
        },
      ]);

      await db
        .update(kilocode_users)
        .set({ kilo_pass_threshold: 19_000_000 })
        .where(eq(kilocode_users.id, user.id));

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      const baseAmountUsd = getMonthlyPriceUsd(KiloPassTier.Tier19);
      const expectedCurrentBonusUsd = Math.round(Math.round(baseAmountUsd * 100) * 0.1) / 100;

      expect(result.subscription).toEqual(
        expect.objectContaining({
          paymentProvider: KiloPassPaymentProvider.AppStore,
          currentStreakMonths: 2,
          nextBillingAt: renewalExpiresAt,
          refillAt: renewalExpiresAt,
          currentPeriodBonusCreditsUsd: expectedCurrentBonusUsd,
        })
      );
    });

    it('predicts monthly nextBonusCreditsUsd as 10% before cutoff (streak=1 -> predicted=2)', async () => {
      const stripeMock = getStripeMock();
      const currentPeriodEndSeconds = 1_700_123_456;
      const currentPeriodStartSeconds = currentPeriodEndSeconds - 2_592_000;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_monthly_grandfathered_month2_next',
        status: 'active',
        items: {
          data: [
            {
              current_period_end: currentPeriodEndSeconds,
              current_period_start: currentPeriodStartSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-monthly-grandfathered-month2-next@example.com',
      });

      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_monthly_grandfathered_month2_next',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: '2026-01-01',
        stripeInvoiceId: 'in_test_monthly_grandfathered_month2_next_initial',
        welcomePromoEligibilityReason:
          KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      const baseAmountUsd = getMonthlyPriceUsd(KiloPassTier.Tier19);
      const baseCents = Math.round(baseAmountUsd * 100);
      const expectedNextBonusUsd = Math.round(baseCents * 0.1) / 100;

      expect(result.subscription?.nextBonusCreditsUsd).toBe(expectedNextBonusUsd);
    });

    it.each([
      {
        label: 'before the fingerprint-policy rollout',
        issuanceCreatedAt: new Date(
          KILO_PASS_WELCOME_PROMO_FINGERPRINT_POLICY_ROLLOUT.valueOf() - 1
        ).toISOString(),
        expectedCurrentPercent: 0.5,
        expectedNextPercent: 0.1,
      },
      {
        label: 'at the fingerprint-policy rollout',
        issuanceCreatedAt: KILO_PASS_WELCOME_PROMO_FINGERPRINT_POLICY_ROLLOUT.toISOString(),
        expectedCurrentPercent: 0.05,
        expectedNextPercent: 0.1,
      },
    ])(
      'projects Stripe bonuses from initial issuance policy $label',
      async ({ issuanceCreatedAt, expectedCurrentPercent, expectedNextPercent }) => {
        const stripeMock = getStripeMock();
        const currentPeriodEndSeconds = 1_700_123_456;
        const currentPeriodStartSeconds = currentPeriodEndSeconds - 2_592_000;
        const suffix = issuanceCreatedAt.replaceAll(/[^0-9]/g, '');
        const stripeSubscriptionId = `sub_test_welcome_policy_${suffix}`;
        stripeMock.subscriptions.retrieve.mockResolvedValue({
          id: stripeSubscriptionId,
          status: 'active',
          items: {
            data: [
              {
                current_period_end: currentPeriodEndSeconds,
                current_period_start: currentPeriodStartSeconds,
              },
            ],
          },
        });

        const user = await insertTestUser({
          google_user_email: `kilo-pass-welcome-policy-${suffix}@example.com`,
        });
        const { id: subscriptionId } = await insertSubscription({
          kiloUserId: user.id,
          stripeSubscriptionId,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status: 'active',
          currentStreakMonths: 1,
          startedAt: '2026-01-01T00:00:00.000Z',
        });
        await insertBaseCreditsIssuance({
          subscriptionId,
          kiloUserId: user.id,
          issueMonth: '2026-01-01',
          stripeInvoiceId: `in_test_welcome_policy_${suffix}`,
          createdAt: issuanceCreatedAt,
        });

        const caller = await createCallerForUser(user.id);
        const result = await caller.kiloPass.getState();
        const baseAmountUsd = getMonthlyPriceUsd(KiloPassTier.Tier19);

        expect(result.subscription).toEqual(
          expect.objectContaining({
            currentPeriodBonusCreditsUsd:
              Math.round(baseAmountUsd * expectedCurrentPercent * 100) / 100,
            nextBonusCreditsUsd: Math.round(baseAmountUsd * expectedNextPercent * 100) / 100,
          })
        );
      }
    );

    it('predicts monthly nextBonusCreditsUsd with ramp for reused-card month 2', async () => {
      const stripeMock = getStripeMock();
      const currentPeriodEndSeconds = 1_700_123_456;
      const currentPeriodStartSeconds = currentPeriodEndSeconds - 2_592_000;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_monthly_reused_card_month2_next',
        status: 'active',
        items: {
          data: [
            {
              current_period_end: currentPeriodEndSeconds,
              current_period_start: currentPeriodStartSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-reused-card-month2-next@example.com',
      });

      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_monthly_reused_card_month2_next',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
        startedAt: '2026-10-09T00:00:00.000Z',
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: '2026-01-01',
        stripeInvoiceId: 'in_test_reused_card_month2_next_initial',
        welcomePromoEligibilityReason:
          KiloPassWelcomePromoEligibilityReason.FingerprintPreviouslyClaimed,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      const baseAmountUsd = getMonthlyPriceUsd(KiloPassTier.Tier19);
      const expectedPercent = computeMonthlyCadenceBonusPercent({
        tier: KiloPassTier.Tier19,
        streakMonths: 2,
        isFirstTimeSubscriberEver: false,
        subscriptionStartedAtIso: '2026-10-09T00:00:00.000Z',
      });
      const expectedNextBonusUsd = Math.round(baseAmountUsd * expectedPercent * 100) / 100;

      expect(result.subscription?.nextBonusCreditsUsd).toBe(expectedNextBonusUsd);
      expect(result.subscription?.nextBonusCreditsUsd).not.toBe(
        Math.round(baseAmountUsd * KILO_PASS_FIRST_MONTH_PROMO_BONUS_PERCENT * 100) / 100
      );
    });

    it('computes monthly currentPeriodBonusCreditsUsd as 10% before cutoff (streak=2)', async () => {
      const stripeMock = getStripeMock();
      const currentPeriodEndSeconds = 1_700_123_456;
      const currentPeriodStartSeconds = currentPeriodEndSeconds - 2_592_000;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_monthly_grandfathered_month2_current',
        status: 'active',
        items: {
          data: [
            {
              current_period_end: currentPeriodEndSeconds,
              current_period_start: currentPeriodStartSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-monthly-grandfathered-month2-current@example.com',
      });

      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_monthly_grandfathered_month2_current',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 2,
        startedAt: '2026-01-01T00:00:00.000Z',
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: '2026-01-01',
        stripeInvoiceId: 'in_test_grandfathered_month2_current_initial',
        welcomePromoEligibilityReason:
          KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: '2026-02-01',
        stripeInvoiceId: 'in_test_grandfathered_month2_current_current',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      const baseAmountUsd = getMonthlyPriceUsd(KiloPassTier.Tier19);
      const expectedCurrentBonusUsd = Math.round(Math.round(baseAmountUsd * 100) * 0.1) / 100;

      expect(result.subscription?.currentPeriodBonusCreditsUsd).toBe(expectedCurrentBonusUsd);
    });

    it('applies 50% month-2 promo when started_at is at cutoff (streak=2)', async () => {
      const stripeMock = getStripeMock();
      const currentPeriodEndSeconds = 1_700_123_456;
      const currentPeriodStartSeconds = currentPeriodEndSeconds - 2_592_000;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_monthly_grandfathered_month2_cutoff_ineligible',
        status: 'active',
        items: {
          data: [
            {
              current_period_end: currentPeriodEndSeconds,
              current_period_start: currentPeriodStartSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-monthly-grandfathered-month2-cutoff@example.com',
      });

      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_monthly_grandfathered_month2_cutoff_ineligible',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 2,
        startedAt: KILO_PASS_MONTHLY_WELCOME_PROMO_SECOND_MONTH_CUTOFF.toISOString(),
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: '2026-01-01',
        stripeInvoiceId: 'in_test_grandfathered_month2_cutoff_initial',
        welcomePromoEligibilityReason:
          KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: '2026-02-01',
        stripeInvoiceId: 'in_test_grandfathered_month2_cutoff_current',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      const baseAmountUsd = getMonthlyPriceUsd(KiloPassTier.Tier19);
      const expectedPercent = computeMonthlyCadenceBonusPercent({
        tier: KiloPassTier.Tier19,
        streakMonths: 2,
        isFirstTimeSubscriberEver: true,
        subscriptionStartedAtIso: KILO_PASS_MONTHLY_WELCOME_PROMO_SECOND_MONTH_CUTOFF.toISOString(),
      });
      const expectedCurrentBonusUsd = Math.round(baseAmountUsd * expectedPercent * 100) / 100;

      expect(result.subscription?.currentPeriodBonusCreditsUsd).toBe(expectedCurrentBonusUsd);
      expect(result.subscription?.currentPeriodBonusCreditsUsd).toBe(
        Math.round(Math.round(baseAmountUsd * 100) * KILO_PASS_FIRST_MONTH_PROMO_BONUS_PERCENT) /
          100
      );
    });

    it('keeps month 3+ bonus ramp unchanged for pre-cutoff subscriptions (streak=3)', async () => {
      const stripeMock = getStripeMock();
      const currentPeriodEndSeconds = 1_700_123_456;
      const currentPeriodStartSeconds = currentPeriodEndSeconds - 2_592_000;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_monthly_grandfathered_month3_regression',
        status: 'active',
        items: {
          data: [
            {
              current_period_end: currentPeriodEndSeconds,
              current_period_start: currentPeriodStartSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-monthly-grandfathered-month3@example.com',
      });

      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_monthly_grandfathered_month3_regression',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 3,
        startedAt: '2026-01-01T00:00:00.000Z',
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: '2026-01-01',
        stripeInvoiceId: 'in_test_grandfathered_month3_initial',
        welcomePromoEligibilityReason:
          KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: '2026-03-01',
        stripeInvoiceId: 'in_test_grandfathered_month3_current',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      const baseAmountUsd = getMonthlyPriceUsd(KiloPassTier.Tier19);
      const expectedPercent = computeMonthlyCadenceBonusPercent({
        tier: KiloPassTier.Tier19,
        streakMonths: 3,
        isFirstTimeSubscriberEver: true,
      });
      const expectedCurrentBonusUsd = Math.round(baseAmountUsd * expectedPercent * 100) / 100;

      expect(result.subscription?.currentPeriodBonusCreditsUsd).toBe(expectedCurrentBonusUsd);
    });

    it('throws when Stripe retrieve fails', async () => {
      const stripeMock = getStripeMock();
      stripeMock.subscriptions.retrieve.mockRejectedValue(new Error('stripe unavailable'));

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-stripe-fails@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_stripe_fail',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        currentStreakMonths: 3,
        nextYearlyIssueAt: null,
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.getState()).rejects.toThrow('stripe unavailable');
    });

    it('yearly cadence: computes currentPeriodUsageUsd using the monthly bonus window (next_yearly_issue_at - 1 month)', async () => {
      const stripeMock = getStripeMock();
      const currentPeriodEndSeconds = 1_800_000_000;
      const currentPeriodStartSeconds = currentPeriodEndSeconds - 31_536_000;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_yearly_usage_window',
        status: 'active',
        items: {
          data: [
            {
              current_period_end: currentPeriodEndSeconds,
              current_period_start: currentPeriodStartSeconds,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-yearly-usage-window@example.com',
      });

      const nowIso = new Date().toISOString();
      const nextYearlyIssueAtIso = new Date(Date.now() + 1000 * 60 * 60 * 24).toISOString();

      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_yearly_usage_window',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        currentStreakMonths: 0,
        nextYearlyIssueAt: nextYearlyIssueAtIso,
        startedAt: nowIso,
      });

      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: nowIso.slice(0, 7) + '-01',
        stripeInvoiceId: 'in_test_yearly_usage_window',
        createdAt: new Date(Date.now() - 1000 * 60 * 60 * 24 * 10).toISOString(),
        usageBaselineMicrodollars: 10_000_000,
      });

      // Outside monthly bonus window
      await db.insert(microdollar_usage).values({
        kilo_user_id: user.id,
        organization_id: null,
        cost: 10_000_000,
        input_tokens: 0,
        output_tokens: 0,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        created_at: new Date(Date.now() - 1000 * 60 * 60 * 24 * 70).toISOString(),
      });

      // Inside monthly bonus window (counts)
      await db.insert(microdollar_usage).values({
        kilo_user_id: user.id,
        organization_id: null,
        cost: 5_000_000,
        input_tokens: 0,
        output_tokens: 0,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        created_at: new Date(Date.now() - 1000 * 60 * 60 * 24 * 10).toISOString(),
      });

      await db
        .update(kilocode_users)
        .set({ microdollars_used: 15_000_000 })
        .where(eq(kilocode_users.id, user.id));

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      // The current monthly base baseline excludes the earlier $10 and includes the later $5.
      expect(result.subscription?.currentPeriodUsageUsd).toBe(5);
    });

    it.each([
      {
        scenario: 'counts inference, hosting, Exa and compute but excludes Coding Plan debits',
        inference: 4_000_000,
        hosting: 1_500_000,
        exa: 1_000_000,
        compute: 2_000_000,
        expectedUsd: 8.5,
      },
      {
        scenario: 'rounds the combined fractional-cent usage once',
        inference: 4_000,
        hosting: 1_000,
        exa: 2_000,
        compute: 1_000,
        expectedUsd: 0.01,
      },
    ])(
      'when the latest base issuance predates the period, $scenario',
      async ({ inference, hosting, exa, compute, expectedUsd }) => {
        freezeKiloPassClock('2026-06-15T12:00:00.000Z');
        const stripeMock = getStripeMock();
        const stripeSubscriptionId = `sub_test_${crypto.randomUUID()}`;
        stripeMock.subscriptions.retrieve.mockResolvedValue({
          id: stripeSubscriptionId,
          status: 'active',
          items: {
            data: [
              {
                current_period_start: Date.parse('2026-06-01T00:00:00.000Z') / 1000,
                current_period_end: Date.parse('2026-07-01T00:00:00.000Z') / 1000,
              },
            ],
          },
        });

        const user = await insertTestUser();
        const { id: subscriptionId } = await insertSubscription({
          kiloUserId: user.id,
          stripeSubscriptionId,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status: 'active',
          currentStreakMonths: 1,
          startedAt: '2026-01-01T00:00:00.000Z',
        });
        await insertBaseCreditsIssuance({
          subscriptionId,
          kiloUserId: user.id,
          issueMonth: '2026-05-01',
          stripeInvoiceId: `in_test_${crypto.randomUUID()}`,
          createdAt: '2026-05-01T00:00:00.000Z',
          usageBaselineMicrodollars: 10_000_000,
        });
        await db.insert(microdollar_usage).values([
          {
            kilo_user_id: user.id,
            organization_id: null,
            cost: 10_000_000,
            input_tokens: 0,
            output_tokens: 0,
            cache_write_tokens: 0,
            cache_hit_tokens: 0,
            created_at: '2026-05-15T00:00:00.000Z',
          },
          {
            kilo_user_id: user.id,
            organization_id: null,
            cost: inference,
            input_tokens: 0,
            output_tokens: 0,
            cache_write_tokens: 0,
            cache_hit_tokens: 0,
            created_at: '2026-06-10T00:00:00.000Z',
          },
        ]);
        const codingPlanDebit = 6_000_000;
        await db.insert(credit_transactions).values([
          {
            id: crypto.randomUUID(),
            kilo_user_id: user.id,
            amount_microdollars: -hosting,
            is_free: true,
            description: 'KiloClaw hosting test deduction',
            credit_category: `kiloclaw-subscription:${user.id}`,
            created_at: '2026-06-11T00:00:00.000Z',
          },
          {
            id: crypto.randomUUID(),
            kilo_user_id: user.id,
            amount_microdollars: -codingPlanDebit,
            is_free: false,
            description: 'Coding Plan test deduction',
            credit_category: `coding-plan:test:${user.id}`,
            created_at: '2026-06-12T00:00:00.000Z',
          },
        ]);
        await db
          .update(kilocode_users)
          .set({
            microdollars_used: 21_000_000 + inference + hosting + exa + compute + codingPlanDebit,
          })
          .where(eq(kilocode_users.id, user.id));

        // The test harness provisions rolling partitions, not the frozen June window.
        for (const partitionedTable of ['exa_usage_log', 'compute_usage_charge']) {
          await db.execute(
            sql.raw(
              `CREATE TABLE IF NOT EXISTS "${partitionedTable}_2026_06" PARTITION OF "${partitionedTable}" FOR VALUES FROM ('2026-06-01') TO ('2026-07-01')`
            )
          );
        }
        await db.insert(exa_usage_log).values([
          {
            kilo_user_id: user.id,
            path: '/search',
            cost_microdollars: exa,
            charged_to_balance: true,
            created_at: '2026-06-05T00:00:00.000Z',
          },
          {
            kilo_user_id: user.id,
            path: '/search',
            cost_microdollars: 1_000_000,
            charged_to_balance: true,
            created_at: '2026-05-20T00:00:00.000Z',
          },
          {
            kilo_user_id: user.id,
            path: '/search',
            cost_microdollars: 2_000_000,
            charged_to_balance: false,
            created_at: '2026-06-06T00:00:00.000Z',
          },
        ]);
        await db
          .insert(cloud_billing_sku)
          .values({
            id: 'kilo-pass-test-compute-sku',
            name: 'Kilo Pass test compute',
            unit: 'second',
            rate_cents_per_unit: '1',
          })
          .onConflictDoNothing();
        await db.insert(compute_usage_charge).values({
          usage_source: 'container_usage_segment',
          usage_source_id: user.id,
          user_id: user.id,
          cloud_billing_sku_id: 'kilo-pass-test-compute-sku',
          quantity: '600',
          rate_cents_per_unit: '1',
          amount_microdollars: compute,
          created_at: '2026-06-08T00:00:00.000Z',
        });

        const result = await (await createCallerForUser(user.id)).kiloPass.getState();

        expect(result.subscription?.currentPeriodUsageUsd).toBe(expectedUsd);
      }
    );

    it('keeps counter-delta usage when the base issuance is in the current period', async () => {
      freezeKiloPassClock('2026-06-15T12:00:00.000Z');
      const stripeMock = getStripeMock();
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_current_base_issuance',
        status: 'active',
        items: {
          data: [
            {
              current_period_start: Date.parse('2026-06-01T00:00:00.000Z') / 1000,
              current_period_end: Date.parse('2026-07-01T00:00:00.000Z') / 1000,
            },
          ],
        },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-current-base-issuance@example.com',
      });
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_current_base_issuance',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: '2026-06-01',
        stripeInvoiceId: 'in_test_current_base_issuance',
        createdAt: '2026-06-02T00:00:00.000Z',
        usageBaselineMicrodollars: 10_000_000,
      });
      await db.insert(microdollar_usage).values({
        kilo_user_id: user.id,
        organization_id: null,
        cost: 2_000_000,
        input_tokens: 0,
        output_tokens: 0,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        created_at: '2026-06-10T00:00:00.000Z',
      });
      await db
        .update(kilocode_users)
        .set({ microdollars_used: 13_000_000 })
        .where(eq(kilocode_users.id, user.id));

      const result = await (await createCallerForUser(user.id)).kiloPass.getState();

      expect(result.subscription?.currentPeriodUsageUsd).toBe(3);
    });

    it.each([
      ['before', '2026-05-01T00:00:00.000Z'],
      ['after', '2026-06-02T00:00:00.000Z'],
    ])(
      'does not report a bonus on a previous-period base as issued when added %s renewal',
      async (timing, bonusCreatedAt) => {
        freezeKiloPassClock('2026-06-15T12:00:00.000Z');
        const stripeMock = getStripeMock();
        const stripeSubscriptionId = `sub_test_stale_bonus_item_${timing}`;
        stripeMock.subscriptions.retrieve.mockResolvedValue({
          id: stripeSubscriptionId,
          status: 'active',
          items: {
            data: [
              {
                current_period_start: Date.parse('2026-06-01T00:00:00.000Z') / 1000,
                current_period_end: Date.parse('2026-07-01T00:00:00.000Z') / 1000,
              },
            ],
          },
        });

        const user = await insertTestUser();
        const { id: subscriptionId } = await insertSubscription({
          kiloUserId: user.id,
          stripeSubscriptionId,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status: 'active',
          currentStreakMonths: 1,
          startedAt: '2026-01-01T00:00:00.000Z',
        });
        await insertBaseCreditsIssuance({
          subscriptionId,
          kiloUserId: user.id,
          issueMonth: '2026-05-01',
          stripeInvoiceId: `in_test_stale_bonus_item_${timing}`,
          createdAt: '2026-05-01T00:00:00.000Z',
          bonusKind: KiloPassIssuanceItemKind.Bonus,
          bonusAmountUsd: 5,
          bonusCreatedAt,
          usageBaselineMicrodollars: 10_000_000,
        });

        const result = await (await createCallerForUser(user.id)).kiloPass.getState();

        expect(result.subscription?.isBonusUnlocked).toBe(false);
        expect(result.subscription?.isBonusAvailableToUnlock).toBe(true);
        expect(result.subscription?.currentPeriodBonus).toEqual({
          status: 'available',
          kind: null,
          actualAmountUsd: null,
          projectedAmountUsd: expect.any(Number),
        });
      }
    );

    it('reads the current bonus in one issuance query window', async () => {
      freezeKiloPassClock('2026-06-15T12:00:00.000Z');
      const stripeMock = getStripeMock();
      const periodStartSeconds = Date.parse('2026-06-01T00:00:00.000Z') / 1000;
      const periodEndSeconds = Date.parse('2026-07-01T00:00:00.000Z') / 1000;
      const withIssuanceProviderId = 'sub_test_bonus_window_with_issuance';
      const withoutIssuanceProviderId = 'sub_test_bonus_window_without_issuance';

      const stripeSubscription = (id: string) => ({
        id,
        status: 'active',
        items: {
          data: [
            {
              current_period_start: periodStartSeconds,
              current_period_end: periodEndSeconds,
            },
          ],
        },
      });

      const withIssuanceUser = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-bonus-window-with-issuance@example.com',
        kilo_pass_threshold: 19_000_000,
      });
      const { id: withIssuanceSubscriptionId } = await insertSubscription({
        kiloUserId: withIssuanceUser.id,
        stripeSubscriptionId: withIssuanceProviderId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
      });
      await insertBaseCreditsIssuance({
        subscriptionId: withIssuanceSubscriptionId,
        kiloUserId: withIssuanceUser.id,
        issueMonth: '2026-05-01',
        stripeInvoiceId: 'in_test_bonus_window_older',
        createdAt: '2026-05-01T00:00:00.000Z',
        bonusKind: KiloPassIssuanceItemKind.Bonus,
        bonusAmountUsd: 5,
        bonusCreatedAt: '2026-05-02T00:00:00.000Z',
      });
      await insertBaseCreditsIssuance({
        subscriptionId: withIssuanceSubscriptionId,
        kiloUserId: withIssuanceUser.id,
        issueMonth: '2026-06-01',
        stripeInvoiceId: 'in_test_bonus_window_newer',
        createdAt: '2026-06-02T00:00:00.000Z',
        bonusKind: KiloPassIssuanceItemKind.PromoFirstMonth50Pct,
        bonusAmountUsd: 9.5,
        bonusCreatedAt: '2026-06-03T00:00:00.000Z',
      });
      await db.insert(microdollar_usage).values([
        {
          kilo_user_id: withIssuanceUser.id,
          organization_id: null,
          cost: 4_000_000,
          input_tokens: 0,
          output_tokens: 0,
          cache_write_tokens: 0,
          cache_hit_tokens: 0,
          created_at: '2026-06-01T12:00:00.000Z',
        },
        {
          kilo_user_id: withIssuanceUser.id,
          organization_id: null,
          cost: 2_000_000,
          input_tokens: 0,
          output_tokens: 0,
          cache_write_tokens: 0,
          cache_hit_tokens: 0,
          created_at: '2026-06-10T12:00:00.000Z',
        },
      ]);

      const withoutIssuanceUser = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-bonus-window-without-issuance@example.com',
        kilo_pass_threshold: 19_000_000,
      });
      await insertSubscription({
        kiloUserId: withoutIssuanceUser.id,
        stripeSubscriptionId: withoutIssuanceProviderId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
      });

      const withIssuanceCaller = await createCallerForUser(withIssuanceUser.id);
      const withoutIssuanceCaller = await createCallerForUser(withoutIssuanceUser.id);

      stripeMock.subscriptions.retrieve.mockImplementation(async (id: string) =>
        stripeSubscription(id)
      );

      const { result: withIssuanceResult, queryCount: withIssuanceQueryCount } =
        await measureQueryCount(() => withIssuanceCaller.kiloPass.getState());
      const { result: withoutIssuanceResult, queryCount: withoutIssuanceQueryCount } =
        await measureQueryCount(() => withoutIssuanceCaller.kiloPass.getState());

      expect(withIssuanceResult.subscription).toEqual(
        expect.objectContaining({
          currentPeriodBonus: {
            status: 'issued',
            kind: KiloPassIssuanceItemKind.PromoFirstMonth50Pct,
            actualAmountUsd: 9.5,
            projectedAmountUsd: expect.any(Number),
          },
          isBonusUnlocked: true,
          isBonusAvailableToUnlock: false,
          currentPeriodUsageUsd: 2,
        })
      );
      expect(withoutIssuanceResult.subscription).toEqual(
        expect.objectContaining({
          currentPeriodBonus: {
            status: 'available',
            kind: null,
            actualAmountUsd: null,
            projectedAmountUsd: expect.any(Number),
          },
          isBonusUnlocked: false,
          isBonusAvailableToUnlock: true,
        })
      );
      expect(withIssuanceQueryCount).toBe(withoutIssuanceQueryCount);
    });

    it('overlaps pure subscription DB reads with stripe.subscriptions.retrieve and reads kilocode_users once', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-get-state-overlap-stripe@example.com',
        kilo_pass_threshold: 19_000_000,
        microdollars_used: 12_500_000,
      });
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_overlap_stripe_reads',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: '2026-06-01',
        stripeInvoiceId: 'in_test_overlap_stripe_base',
        createdAt: '2026-06-02T00:00:00.000Z',
        usageBaselineMicrodollars: 10_000_000,
      });

      const stripeGate = Promise.withResolvers<Record<string, unknown>>();
      const stripeStarted = Promise.withResolvers<void>();
      stripeMock.subscriptions.retrieve.mockImplementationOnce(async () => {
        stripeStarted.resolve();
        return stripeGate.promise;
      });

      const caller = await createCallerForUser(user.id);
      const queriesWhileStripePending: string[] = [];
      const allQueries: string[] = [];
      const overlappedReadsIssued = Promise.withResolvers<void>();
      let stripeResolved = false;
      const clientQuery = Client.prototype.query;
      const querySpy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
        this: unknown,
        ...args: unknown[]
      ) {
        const first = args[0];
        const text =
          typeof first === 'string'
            ? first
            : typeof first === 'object' && first !== null && 'text' in first
              ? String(first.text ?? '')
              : '';
        allQueries.push(text);
        if (!stripeResolved) {
          queriesWhileStripePending.push(text);
          if (
            queriesWhileStripePending.some(q => q.includes('kilo_pass_issuance_items')) &&
            queriesWhileStripePending.some(q => q.includes('"kilocode_users"'))
          ) {
            overlappedReadsIssued.resolve();
          }
        }
        return Reflect.apply(clientQuery, this, args);
      });

      try {
        const pending = caller.kiloPass.getState();
        await Promise.all([stripeStarted.promise, overlappedReadsIssued.promise]);

        expect(queriesWhileStripePending.some(q => q.includes('kilo_pass_issuance_items'))).toBe(
          true
        );
        expect(queriesWhileStripePending.some(q => q.includes('"kilocode_users"'))).toBe(true);

        stripeResolved = true;
        stripeGate.resolve({
          id: 'sub_test_overlap_stripe_reads',
          status: 'active',
          items: {
            data: [
              {
                current_period_start: Math.floor(Date.parse('2026-06-01T00:00:00.000Z') / 1000),
                current_period_end: Math.floor(Date.parse('2026-07-01T00:00:00.000Z') / 1000),
              },
            ],
          },
        });

        const result = await pending;
        expect(result.subscription?.currentPeriodUsageUsd).toBe(2.5);
        expect(result.subscription?.isBonusAvailableToUnlock).toBe(true);
        const userReads = allQueries.filter(q => q.includes('"kilocode_users"'));
        expect(userReads).toHaveLength(1);
      } finally {
        querySpy.mockRestore();
      }
    });

    it('reads built usage rollups for inference spend when the base usage baseline is null', async () => {
      await cleanupDbForTest();
      freezeKiloPassClock('2026-06-15T12:30:00.000Z');
      const stripeMock = getStripeMock();
      const stripeSubscriptionId = `sub_test_usage_rollup_${crypto.randomUUID()}`;
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: stripeSubscriptionId,
        status: 'active',
        items: {
          data: [
            {
              current_period_start: Date.parse('2026-06-01T00:00:00.000Z') / 1000,
              current_period_end: Date.parse('2026-07-01T00:00:00.000Z') / 1000,
            },
          ],
        },
      });

      const user = await insertTestUser();
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        currentStreakMonths: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
      });
      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        issueMonth: '2026-06-01',
        stripeInvoiceId: `in_test_${crypto.randomUUID()}`,
        createdAt: '2026-06-05T01:30:00.000Z',
        usageBaselineMicrodollars: null,
      });

      expect(
        (await provisionUsageHourlyPartitions(db, new Date('2026-06-10T00:00:00.000Z'))).errors
      ).toEqual([]);
      expect(
        (await provisionUsageDailyPartitions(db, new Date('2026-06-10T00:00:00.000Z'))).errors
      ).toEqual([]);

      const covered = await db
        .insert(microdollar_usage)
        .values(
          [
            { created_at: '2026-06-05T02:10:00.000Z', cost: 1_000_000 },
            { created_at: '2026-06-10T12:10:00.000Z', cost: 4_000_000 },
            { created_at: '2026-06-15T10:10:00.000Z', cost: 2_000_000 },
          ].map(row => ({
            kilo_user_id: user.id,
            organization_id: null,
            cost: row.cost,
            input_tokens: 0,
            output_tokens: 0,
            cache_write_tokens: 0,
            cache_hit_tokens: 0,
            created_at: row.created_at,
          }))
        )
        .returning({ id: microdollar_usage.id });
      await db.insert(microdollar_usage).values([
        {
          kilo_user_id: user.id,
          organization_id: null,
          cost: 500_000,
          input_tokens: 0,
          output_tokens: 0,
          cache_write_tokens: 0,
          cache_hit_tokens: 0,
          created_at: '2026-06-15T12:10:00.000Z',
        },
        {
          kilo_user_id: user.id,
          organization_id: null,
          cost: 90_000_000,
          input_tokens: 0,
          output_tokens: 0,
          cache_write_tokens: 0,
          cache_hit_tokens: 0,
          created_at: '2026-06-15T12:45:00.000Z',
        },
      ]);

      await rebuildUsageHourlyHour('2026-06-05T02:00:00.000Z', { db });
      await recordUsageHours('2026-06-10T00:00:00.000Z', '2026-06-11T00:00:00.000Z');
      await rebuildUsageHourlyHour('2026-06-10T12:00:00.000Z', { db });
      await rebuildUsageDailyDay('2026-06-10', { db });
      await rebuildUsageHourlyHour('2026-06-15T10:00:00.000Z', { db });

      // A raw scan would see only the 500_000 live tail and report $0.50.
      await db.delete(microdollar_usage).where(
        inArray(
          microdollar_usage.id,
          covered.map(row => row.id)
        )
      );

      const result = await (await createCallerForUser(user.id)).kiloPass.getState();
      expect(result.subscription?.currentPeriodUsageUsd).toBe(7.5);
      await cleanupDbForTest();
    });
  });

  describe('isEligibleForFirstMonthPromo in getState', () => {
    it('returns isEligibleForFirstMonthPromo=true when user has no subscriptions', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-promo-eligible-no-sub@example.com',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      expect(result.isEligibleForFirstMonthPromo).toBe(true);
      expect(result.subscription).toBeNull();
    });

    it('returns isEligibleForFirstMonthPromo=false when user has a canceled subscription', async () => {
      const stripeMock = getStripeMock();
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_prior_yearly_canceled',
        status: 'canceled',
        items: { data: [] },
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-promo-ineligible-canceled@example.com',
      });

      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_prior_yearly_canceled',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'canceled',
        currentStreakMonths: 0,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState();

      expect(result.isEligibleForFirstMonthPromo).toBe(false);
      expect(result.subscription).not.toBeNull();
    });
  });

  describe('getAverageMonthlyUsageLast3Months', () => {
    const cutoff = '2026-02-28T00:00:00Z';
    const builtEnd = '2026-05-31T11:00:00Z';

    beforeEach(async () => {
      await cleanupDbForTest();
      clearUsageCoverageCacheForTest();
      freezeKiloPassClock('2026-05-31T15:30:00Z');
    });

    it('keeps the zero-usage recommendation when the whole window is covered', async () => {
      const user = await insertTestUser();
      await recordUsageHours(cutoff, builtEnd);

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getAverageMonthlyUsageLast3Months();

      expect(result).toEqual({ averageMonthlyUsageUsd: 0 });
      expect(recommendKiloPassTierFromAverageMonthlyUsageUsd(result)).toBe(KiloPassTier.Tier49);
    });

    it('includes the month-end cutoff day and recent built hours, then rounds the average', async () => {
      const user = await insertTestUser();
      const userNumericId = user.user_numeric_id;
      const previousHour = '2026-02-27T23:00:00Z';
      await recordUsageHours(previousHour, builtEnd);
      await recordUsageDays('2026-02-28', '2026-03-01');
      await insertUsageHourly({ userNumericId, hour: previousHour, cost: 90_000_000 });
      await insertUsageDaily({ userNumericId, day: '2026-02-28', cost: 147_000_000 });
      await insertUsageHourly({ userNumericId, hour: '2026-05-31T10:00:00Z', cost: 20_000 });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getAverageMonthlyUsageLast3Months();

      expect(result).toEqual({ averageMonthlyUsageUsd: 49.01 });
      expect(recommendKiloPassTierFromAverageMonthlyUsageUsd(result)).toBe(KiloPassTier.Tier199);
    });

    it("counts only the caller's charged personal cost", async () => {
      const user = await insertTestUser();
      const other = await insertTestUser();
      const userNumericId = user.user_numeric_id;
      await recordUsageHours(cutoff, builtEnd);
      await insertUsageHourly({
        userNumericId,
        hour: cutoff,
        cost: 30_000_000,
        marketCost: 150_000_000,
      });
      await insertUsageHourly({
        userNumericId,
        hour: cutoff,
        organizationNumericId: 1,
        cost: 60_000_000,
      });
      await insertUsageHourly({
        userNumericId: other.user_numeric_id,
        hour: cutoff,
        cost: 90_000_000,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getAverageMonthlyUsageLast3Months();

      expect(result).toEqual({ averageMonthlyUsageUsd: 10 });
      expect(recommendKiloPassTierFromAverageMonthlyUsageUsd(result)).toBe(KiloPassTier.Tier19);
    });

    it.each([
      { history: 'missing', start: null, end: builtEnd },
      { history: 'incomplete', start: '2026-02-28T01:00:00Z', end: builtEnd },
      { history: 'stale', start: cutoff, end: '2026-05-30T00:00:00Z' },
    ])('does not report zero spend for $history history', async ({ start, end }) => {
      const user = await insertTestUser();
      if (start) await recordUsageHours(start, end);

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.getAverageMonthlyUsageLast3Months()).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
    });

    it('rejects with TIMEOUT when the usage read deadline has elapsed', async () => {
      const user = await insertTestUser();
      const caller = await createCallerForUser(user.id);

      await expect(
        withUsageReadScope(() => caller.kiloPass.getAverageMonthlyUsageLast3Months(), {
          deadlineAt: Date.now() - 1,
        })
      ).rejects.toMatchObject({ code: 'TIMEOUT' });
    });

    it('rejects with TIMEOUT at a future deadline while a usage read is in flight', async () => {
      const user = await insertTestUser();
      const caller = await createCallerForUser(user.id);
      clearUsageCoverageCacheForTest();
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = db.transaction(async tx => {
        await tx.execute(sql`LOCK TABLE usage_hourly_hours IN ACCESS EXCLUSIVE MODE`);
        locked.resolve();
        await release.promise;
      });

      try {
        await locked.promise;
        const startedAt = Date.now();
        await expect(
          withUsageReadScope(() => caller.kiloPass.getAverageMonthlyUsageLast3Months(), {
            deadlineAt: startedAt + 100,
          })
        ).rejects.toMatchObject({ code: 'TIMEOUT' });
        expect(Date.now() - startedAt).toBeLessThan(2000);
      } finally {
        release.resolve();
        await holder;
        await getUsageCoverage();
      }
    });
  });

  describe('getState usage recommendation', () => {
    const cutoff = '2026-02-28T00:00:00Z';
    const builtEnd = '2026-05-31T11:00:00Z';

    beforeEach(async () => {
      await cleanupDbForTest();
      clearUsageCoverageCacheForTest();
      freezeKiloPassClock('2026-05-31T15:30:00Z');
    });

    afterEach(() => {
      clearUsageCoverageCacheForTest();
    });

    it('keeps the legacy response shape and skips usage reads when the option is absent', async () => {
      const user = await insertTestUser();
      const caller = await createCallerForUser(user.id);

      const { result, queryCount } = await measureQueryCount(() => caller.kiloPass.getState());

      expect(result).toEqual({
        subscription: null,
        isEligibleForFirstMonthPromo: true,
      });
      expect(result).not.toHaveProperty('averageMonthlyUsageUsd');
      expect(queryCount).toBe(1);
      expect(getSentryMock().captureException).not.toHaveBeenCalled();
    });

    it('returns the recommendation with state for a user without a subscription', async () => {
      const user = await insertTestUser();
      await recordUsageHours(cutoff, builtEnd);
      await insertUsageHourly({
        userNumericId: user.user_numeric_id,
        hour: cutoff,
        cost: 30_000_000,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState({
        includeAverageMonthlyUsageLast3Months: true,
      });

      expect(result).toEqual({
        subscription: null,
        isEligibleForFirstMonthPromo: true,
        averageMonthlyUsageUsd: 10,
      });
      expect(getSentryMock().captureException).not.toHaveBeenCalled();
    });

    it('returns the recommendation for an ended stored subscription without a provider read', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser();
      await recordUsageHours(cutoff, builtEnd);
      await insertUsageHourly({
        userNumericId: user.user_numeric_id,
        hour: cutoff,
        cost: 30_000_000,
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_usage_ended_stored',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'canceled',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState({
        includeAverageMonthlyUsageLast3Months: true,
      });

      expect(result.subscription).toEqual(
        expect.objectContaining({ status: 'canceled', tier: KiloPassTier.Tier19 })
      );
      expect(result.isEligibleForFirstMonthPromo).toBe(false);
      expect(result.averageMonthlyUsageUsd).toBe(10);
      expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
    });

    it('returns the recommendation when the provider reports an ended subscription', async () => {
      const stripeMock = getStripeMock();
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_usage_provider_ended',
        status: 'unpaid',
        ended_at: null,
        canceled_at: null,
      });
      const user = await insertTestUser();
      await recordUsageHours(cutoff, builtEnd);
      await insertUsageHourly({
        userNumericId: user.user_numeric_id,
        hour: cutoff,
        cost: 30_000_000,
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_usage_provider_ended',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getState({
        includeAverageMonthlyUsageLast3Months: true,
      });

      expect(result.subscription).toEqual(expect.objectContaining({ status: 'unpaid' }));
      expect(result.averageMonthlyUsageUsd).toBe(10);
    });

    it('skips the usage query for active subscriptions even when requested', async () => {
      const stripeMock = getStripeMock();
      const periodStartSeconds = Math.floor(Date.parse('2026-05-10T00:00:00.000Z') / 1000);
      const periodEndSeconds = Math.floor(Date.parse('2026-06-10T00:00:00.000Z') / 1000);
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_usage_active',
        status: 'active',
        items: {
          data: [
            {
              current_period_start: periodStartSeconds,
              current_period_end: periodEndSeconds,
            },
          ],
        },
      });
      const user = await insertTestUser();
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_usage_active',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      const { result: withFlag, queryCount: withFlagQueryCount } = await measureQueryCount(() =>
        caller.kiloPass.getState({ includeAverageMonthlyUsageLast3Months: true })
      );
      const { result: withoutFlag, queryCount: withoutFlagQueryCount } = await measureQueryCount(
        () => caller.kiloPass.getState()
      );

      expect(withFlag).toEqual(withoutFlag);
      expect(withFlag).not.toHaveProperty('averageMonthlyUsageUsd');
      expect(withFlag.subscription).toEqual(expect.objectContaining({ status: 'active' }));
      expect(withFlagQueryCount).toBe(withoutFlagQueryCount);
      expect(getSentryMock().captureException).not.toHaveBeenCalled();
    });

    it('degrades to null without reporting when usage coverage is unavailable', async () => {
      const user = await insertTestUser();
      const caller = await createCallerForUser(user.id);

      const result = await caller.kiloPass.getState({
        includeAverageMonthlyUsageLast3Months: true,
      });

      expect(result).toEqual({
        subscription: null,
        isEligibleForFirstMonthPromo: true,
        averageMonthlyUsageUsd: null,
      });
      expect(getSentryMock().captureException).not.toHaveBeenCalled();
    });

    it('reports unexpected usage failures and still returns subscription state', async () => {
      const user = await insertTestUser();
      await recordUsageHours(cutoff, builtEnd);
      await getUsageCoverage();
      const caller = await createCallerForUser(user.id);
      const failure = new Error('profile usage failed');
      const clientQuery = Client.prototype.query;
      const querySpy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
        this: unknown,
        ...args: unknown[]
      ) {
        const first = args[0];
        const text =
          typeof first === 'string'
            ? first
            : typeof first === 'object' && first !== null && 'text' in first
              ? String(first.text ?? '')
              : '';
        if (text.includes('usage_daily_days') || text.includes('usage_hourly')) {
          return Promise.reject(failure);
        }
        return Reflect.apply(clientQuery, this, args);
      });
      try {
        const result = await caller.kiloPass.getState({
          includeAverageMonthlyUsageLast3Months: true,
        });

        expect(result).toEqual({
          subscription: null,
          isEligibleForFirstMonthPromo: true,
          averageMonthlyUsageUsd: null,
        });
        expect(getSentryMock().captureException).toHaveBeenCalledWith(expect.any(TRPCError));
      } finally {
        querySpy.mockRestore();
      }
    });

    it('omits the user id and error message from usage logs for a UTS bearer', async () => {
      const user = await insertTestUser();
      await recordUsageHours(cutoff, builtEnd);
      await getUsageCoverage();
      const caller = await createUtsBearerCallerForUser(user.id);
      const failure = new Error(`profile usage failed for ${user.id}`);
      const clientQuery = Client.prototype.query;
      const querySpy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
        this: unknown,
        ...args: unknown[]
      ) {
        const first = args[0];
        const text =
          typeof first === 'string'
            ? first
            : typeof first === 'object' && first !== null && 'text' in first
              ? String(first.text ?? '')
              : '';
        if (text.includes('usage_daily_days') || text.includes('usage_hourly')) {
          return Promise.reject(failure);
        }
        return Reflect.apply(clientQuery, this, args);
      });
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      let result: Awaited<ReturnType<typeof caller.kiloPass.getState>> | undefined;
      let errorCalls: string[] = [];
      try {
        result = await caller.kiloPass.getState({
          includeAverageMonthlyUsageLast3Months: true,
        });
      } finally {
        querySpy.mockRestore();
        errorCalls = errorSpy.mock.calls.map(call => String(call[0]));
        errorSpy.mockRestore();
        logSpy.mockRestore();
      }

      expect(result?.averageMonthlyUsageUsd).toBeNull();
      const entries = errorCalls
        .map(entry => {
          try {
            return JSON.parse(entry) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter(entry => entry?.type === 'usage_query_error');
      expect(errorCalls.join('\n')).not.toContain(user.id);
      expect(entries).toContainEqual({
        type: 'usage_query_error',
        route: 'kiloPass.getState',
        queryLabel: 'kilo_pass_avg_3mo_usage',
        scope: 'user',
        period: '3months',
        reason: 'query_failed',
      });
    });

    it('returns state with a null recommendation when the usage read deadline elapses', async () => {
      const user = await insertTestUser();
      await recordUsageHours(cutoff, builtEnd);
      await getUsageCoverage();
      const caller = await createCallerForUser(user.id);
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      let result: Awaited<ReturnType<typeof caller.kiloPass.getState>> | undefined;
      try {
        result = await withUsageReadScope(
          () =>
            caller.kiloPass.getState({
              includeAverageMonthlyUsageLast3Months: true,
            }),
          { deadlineAt: Date.now() - 1 }
        );
      } finally {
        errorSpy.mockRestore();
        logSpy.mockRestore();
      }

      expect(result).toEqual({
        subscription: null,
        isEligibleForFirstMonthPromo: true,
        averageMonthlyUsageUsd: null,
      });
      expect(getSentryMock().captureException).not.toHaveBeenCalled();
    });

    it('returns state when the usage coverage lookup outlasts the read deadline', async () => {
      const user = await insertTestUser();
      const caller = await createCallerForUser(user.id);
      const clientQuery = Client.prototype.query;
      let releaseCoverage: (() => void) | undefined;
      const querySpy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
        this: unknown,
        ...args: unknown[]
      ) {
        const first = args[0];
        const text =
          typeof first === 'string'
            ? first
            : typeof first === 'object' && first !== null && 'text' in first
              ? String(first.text ?? '')
              : '';
        if (text.includes('usage_hourly_hours')) {
          return new Promise(resolve => {
            releaseCoverage = () => resolve({ rows: [] });
          });
        }
        return Reflect.apply(clientQuery, this, args);
      });
      let result: Awaited<ReturnType<typeof caller.kiloPass.getState>> | undefined;
      try {
        result = await withUsageReadScope(
          () =>
            caller.kiloPass.getState({
              includeAverageMonthlyUsageLast3Months: true,
            }),
          { deadlineAt: Date.now() + 100 }
        );
      } finally {
        querySpy.mockRestore();
        releaseCoverage?.();
      }

      expect(result).toEqual({
        subscription: null,
        isEligibleForFirstMonthPromo: true,
        averageMonthlyUsageUsd: null,
      });
      expect(getSentryMock().captureException).not.toHaveBeenCalled();
    });
  });

  describe('getCheckoutReturnState', () => {
    it('returns creditsAwarded=false when no subscription exists', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-checkout-return-no-sub@example.com',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getCheckoutReturnState({
        sessionId: 'cs_no_subscription',
      });

      expect(result).toEqual({
        subscription: null,
        creditsAwarded: false,
        hostingIntent: 'none',
        welcomePromoIneligibleDueToReusedFingerprint: false,
      });
    });

    it('returns creditsAwarded=false when subscription exists but no issuance items exist yet', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-checkout-return-no-credits@example.com',
      });

      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_return_no_credits',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        subscription: 'sub_test_return_no_credits',
        metadata: {},
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getCheckoutReturnState({
        sessionId: 'cs_no_credits',
      });

      expect(result.creditsAwarded).toBe(false);
      expect(result.welcomePromoIneligibleDueToReusedFingerprint).toBe(false);
      expect(result.subscription?.stripeSubscriptionId).toBe('sub_test_return_no_credits');
    });

    it('retains verified hosting intent while Kilo Pass settlement is pending', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-checkout-return-pending-hosting@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_return_pending_hosting',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
      });
      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        subscription: 'sub_test_return_pending_hosting',
        metadata: { kiloclawHostingPlan: 'standard' },
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getCheckoutReturnState({
        sessionId: 'cs_pending_hosting',
      });

      expect(result.creditsAwarded).toBe(false);
      expect(result.hostingIntent).toBe('standard');
    });

    it('preserves expired Commit intent so the client can surface recovery', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-checkout-return-expired-commit@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_return_expired_commit',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
      });
      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        subscription: 'sub_test_return_expired_commit',
        metadata: { kiloclawHostingPlan: 'commit' },
      });
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_return_expired_commit',
        created: Math.floor(new Date('2026-06-06T00:00:00.000Z').getTime() / 1000),
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getCheckoutReturnState({
        sessionId: 'cs_expired_commit',
      });

      expect(result.hostingIntent).toBe('expired_commit');
    });

    it('returns creditsAwarded=true once base credits have been issued for the current subscription', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-checkout-return-credits-issued@example.com',
      });

      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_return_credits',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
      });

      await insertBaseCreditsIssuance({ subscriptionId, kiloUserId: user.id });

      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        subscription: 'sub_test_return_credits',
        metadata: {},
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getCheckoutReturnState({
        sessionId: 'cs_credits',
      });

      expect(result.creditsAwarded).toBe(true);
      expect(result.welcomePromoIneligibleDueToReusedFingerprint).toBe(false);
      expect(result.subscription?.stripeSubscriptionId).toBe('sub_test_return_credits');
    });

    it('returns the reused-fingerprint introductory-offer warning state after base issuance', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-checkout-return-reused-card@example.com',
      });
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_return_reused_card',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      await insertBaseCreditsIssuance({
        subscriptionId,
        kiloUserId: user.id,
        welcomePromoEligibilityReason:
          KiloPassWelcomePromoEligibilityReason.FingerprintPreviouslyClaimed,
      });

      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        subscription: 'sub_test_return_reused_card',
        metadata: {},
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getCheckoutReturnState({
        sessionId: 'cs_reused_card',
      });

      expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledWith('cs_reused_card');
      expect(result.creditsAwarded).toBe(true);
      expect(result.welcomePromoIneligibleDueToReusedFingerprint).toBe(true);
    });
  });

  describe('activateCheckoutHosting', () => {
    it.each(['trialing', 'active'] as const)(
      'blocks new hosting but preserves replay after end of life (%s)',
      async status => {
        const { isKiloClawPaidHostingAvailable } =
          await import('@kilocode/db/kiloclaw-paid-hosting');
        const { isKiloClawPaidHostingAvailable: actual } = jest.requireActual<typeof PaidHosting>(
          '@kilocode/db/kiloclaw-paid-hosting'
        );
        const user = await insertTestUser({ total_microdollars_acquired: 199_000_000 });
        const instanceId = crypto.randomUUID();
        const stripeSubscriptionId = `sub_paid_hosting_${status}`;
        await db
          .insert(kiloclaw_instances)
          .values({ id: instanceId, user_id: user.id, sandbox_id: `test-${instanceId}` });
        await db.insert(kiloclaw_subscriptions).values({
          instance_id: instanceId,
          user_id: user.id,
          status,
          plan: status === 'active' ? 'standard' : 'trial',
          payment_source: 'credits',
          kiloclaw_price_version: '2026-05-10',
        });
        const { id: subscriptionId } = await insertSubscription({
          kiloUserId: user.id,
          stripeSubscriptionId,
          tier: KiloPassTier.Tier199,
          cadence: KiloPassCadence.Monthly,
          status: 'active',
        });
        await insertBaseCreditsIssuance({ subscriptionId, kiloUserId: user.id });
        const stripeMock = getStripeMock();
        stripeMock.checkout.sessions.retrieve.mockResolvedValue({
          status: 'complete',
          subscription: stripeSubscriptionId,
          metadata: {
            type: 'kilo-pass',
            kiloUserId: user.id,
            kiloclawHostingPlan: 'standard',
            kiloclawInstanceId: instanceId,
            kiloclawPriceVersion: '2026-05-10',
          },
        });
        stripeMock.subscriptions.retrieve.mockResolvedValue({
          id: stripeSubscriptionId,
          created: Math.floor(Date.parse('2026-11-20T00:00:00Z') / 1000),
        });
        const caller = await createCallerForUser(user.id);

        await jest.mocked(isKiloClawPaidHostingAvailable).withImplementation(actual, async () => {
          await expect(
            caller.kiloPass.activateCheckoutHosting({ sessionId: 'cs_paid_hosting' })
          ).resolves.toEqual(
            status === 'active'
              ? { outcome: 'activated', hostingIntent: 'standard' }
              : { outcome: 'action_required', hostingIntent: 'standard', reason: 'hosting_ended' }
          );
        });
        const [hosting] = await db
          .select()
          .from(kiloclaw_subscriptions)
          .where(eq(kiloclaw_subscriptions.instance_id, instanceId));
        expect(hosting?.status).toBe(status);
        const [updatedUser] = await db
          .select({ used: kilocode_users.microdollars_used })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, user.id));
        expect(updatedUser?.used).toBe(0);
      }
    );
    it('does not let a completed stale checkout create a first KiloClaw subscription', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-stale-first-kiloclaw@example.com',
        total_microdollars_acquired: 199_000_000,
      });
      const instanceId = crypto.randomUUID();
      await db.insert(kiloclaw_instances).values({
        id: instanceId,
        user_id: user.id,
        sandbox_id: `test-${instanceId}`,
      });
      const { id: kiloPassSubscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_stale_first_kiloclaw',
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });
      await insertBaseCreditsIssuance({
        subscriptionId: kiloPassSubscriptionId,
        kiloUserId: user.id,
      });

      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        status: 'complete',
        subscription: 'sub_stale_first_kiloclaw',
        metadata: {
          type: 'kilo-pass',
          kiloUserId: user.id,
          kiloclawHostingPlan: 'standard',
          kiloclawInstanceId: instanceId,
          kiloclawPriceVersion: '2026-05-10',
        },
      });
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_stale_first_kiloclaw',
        created: Math.floor(new Date('2026-06-10T15:00:00.000Z').getTime() / 1000),
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.activateCheckoutHosting({
          sessionId: 'cs_stale_first_kiloclaw',
        })
      ).resolves.toEqual({
        outcome: 'action_required',
        hostingIntent: 'standard',
        reason: 'signup_unavailable',
      });

      const hostingRows = await db
        .select()
        .from(kiloclaw_subscriptions)
        .where(eq(kiloclaw_subscriptions.user_id, user.id));
      expect(hostingRows).toHaveLength(0);
    });

    it('preserves canceled legacy lineage and requires reprovision after Kilo Pass credits settle', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-canceled-legacy-hosting@example.com',
        total_microdollars_acquired: 199_000_000,
      });
      const instanceId = crypto.randomUUID();
      await db.insert(kiloclaw_instances).values({
        id: instanceId,
        user_id: user.id,
        sandbox_id: `test-${instanceId}`,
      });
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        instance_id: instanceId,
        payment_source: 'credits',
        plan: 'standard',
        status: 'canceled',
        kiloclaw_price_version: '2026-03-19',
        stripe_subscription_id: 'sub_deleted_legacy_hosting',
      });
      const { id: kiloPassSubscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_kilo_pass_canceled_legacy_hosting',
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });
      await insertBaseCreditsIssuance({
        subscriptionId: kiloPassSubscriptionId,
        kiloUserId: user.id,
      });

      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        status: 'complete',
        subscription: 'sub_kilo_pass_canceled_legacy_hosting',
        metadata: {
          type: 'kilo-pass',
          kiloUserId: user.id,
          kiloclawHostingPlan: 'standard',
          kiloclawInstanceId: instanceId,
          kiloclawPriceVersion: '2026-05-10',
        },
      });
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_kilo_pass_canceled_legacy_hosting',
        created: Math.floor(new Date('2026-06-10T15:00:00.000Z').getTime() / 1000),
      });

      const caller = await createCallerForUser(user.id);
      const expectedResult = {
        outcome: 'action_required',
        hostingIntent: 'standard',
        reason: 'requires_reprovision',
      };
      await expect(
        Promise.all([
          caller.kiloPass.activateCheckoutHosting({
            sessionId: 'cs_kilo_pass_canceled_legacy_hosting',
          }),
          caller.kiloPass.activateCheckoutHosting({
            sessionId: 'cs_kilo_pass_canceled_legacy_hosting',
          }),
        ])
      ).resolves.toEqual([expectedResult, expectedResult]);
      await expect(
        caller.kiloPass.activateCheckoutHosting({
          sessionId: 'cs_kilo_pass_canceled_legacy_hosting',
        })
      ).resolves.toEqual(expectedResult);

      const [hosting] = await db
        .select()
        .from(kiloclaw_subscriptions)
        .where(eq(kiloclaw_subscriptions.instance_id, instanceId))
        .limit(1);
      expect(hosting).toEqual(
        expect.objectContaining({
          status: 'canceled',
          plan: 'standard',
          payment_source: 'credits',
          kiloclaw_price_version: '2026-03-19',
          stripe_subscription_id: 'sub_deleted_legacy_hosting',
          transferred_to_subscription_id: null,
        })
      );
      const hostingRows = await db
        .select()
        .from(kiloclaw_subscriptions)
        .where(eq(kiloclaw_subscriptions.user_id, user.id));
      expect(hostingRows).toHaveLength(1);

      const changeLog = await db
        .select()
        .from(kiloclaw_subscription_change_log)
        .where(eq(kiloclaw_subscription_change_log.subscription_id, hosting?.id ?? ''));
      expect(changeLog).toHaveLength(0);

      const hostingDeductions = await db
        .select()
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.kilo_user_id, user.id),
            eq(credit_transactions.amount_microdollars, -55_000_000)
          )
        );
      expect(hostingDeductions).toHaveLength(0);

      const [updatedUser] = await db
        .select({ microdollarsUsed: kilocode_users.microdollars_used })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, user.id));
      expect(updatedUser?.microdollarsUsed).toBe(0);
    });

    it('rejects hosting activation until Kilo Pass base credits have settled', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-hosting-awaits-settlement@example.com',
        total_microdollars_acquired: 60_000_000,
      });
      const instanceId = crypto.randomUUID();
      await db.insert(kiloclaw_instances).values({
        id: instanceId,
        user_id: user.id,
        sandbox_id: `test-${instanceId}`,
      });
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        instance_id: instanceId,
        plan: 'trial',
        status: 'trialing',
        kiloclaw_price_version: '2026-05-10',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_kilo_pass_hosting_pending_settlement',
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        status: 'complete',
        subscription: 'sub_kilo_pass_hosting_pending_settlement',
        metadata: {
          type: 'kilo-pass',
          kiloUserId: user.id,
          kiloclawHostingPlan: 'standard',
          kiloclawInstanceId: instanceId,
          kiloclawPriceVersion: '2026-05-10',
        },
      });
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_kilo_pass_hosting_pending_settlement',
        created: Math.floor(new Date('2026-06-10T15:00:00.000Z').getTime() / 1000),
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.activateCheckoutHosting({
          sessionId: 'cs_kilo_pass_hosting_pending_settlement',
        })
      ).resolves.toEqual({
        outcome: 'retryable_failure',
        hostingIntent: 'standard',
        reason: 'credits_not_settled',
      });

      const deductions = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, user.id));
      expect(deductions).toHaveLength(0);
    });

    it('returns non-retryable recovery when settled credits cannot cover hosting', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-hosting-insufficient-credits@example.com',
      });
      const instanceId = crypto.randomUUID();
      await db.insert(kiloclaw_instances).values({
        id: instanceId,
        user_id: user.id,
        sandbox_id: `test-${instanceId}`,
      });
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        instance_id: instanceId,
        plan: 'trial',
        status: 'trialing',
        kiloclaw_price_version: '2026-05-10',
      });
      const { id: kiloPassSubscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_kilo_pass_hosting_insufficient_credits',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });
      await insertBaseCreditsIssuance({
        subscriptionId: kiloPassSubscriptionId,
        kiloUserId: user.id,
      });

      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        status: 'complete',
        subscription: 'sub_kilo_pass_hosting_insufficient_credits',
        metadata: {
          type: 'kilo-pass',
          kiloUserId: user.id,
          kiloclawHostingPlan: 'standard',
          kiloclawInstanceId: instanceId,
          kiloclawPriceVersion: '2026-05-10',
        },
      });
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_kilo_pass_hosting_insufficient_credits',
        created: Math.floor(new Date('2026-06-10T15:00:00.000Z').getTime() / 1000),
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.activateCheckoutHosting({
          sessionId: 'cs_kilo_pass_hosting_insufficient_credits',
        })
      ).resolves.toEqual({
        outcome: 'action_required',
        hostingIntent: 'standard',
        reason: 'insufficient_credits',
      });
    });

    it('rejects a stale checkout price version before credit enrollment', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-stale-hosting-intent@example.com',
        total_microdollars_acquired: 60_000_000,
      });
      const instanceId = crypto.randomUUID();
      await db.insert(kiloclaw_instances).values({
        id: instanceId,
        user_id: user.id,
        sandbox_id: `test-${instanceId}`,
      });
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        instance_id: instanceId,
        plan: 'trial',
        status: 'trialing',
        kiloclaw_price_version: '2026-05-10',
      });
      const { id: kiloPassSubscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_kilo_pass_stale_hosting_intent',
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });
      await insertBaseCreditsIssuance({
        subscriptionId: kiloPassSubscriptionId,
        kiloUserId: user.id,
      });

      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        status: 'complete',
        subscription: 'sub_kilo_pass_stale_hosting_intent',
        metadata: {
          type: 'kilo-pass',
          kiloUserId: user.id,
          kiloclawHostingPlan: 'standard',
          kiloclawInstanceId: instanceId,
          kiloclawPriceVersion: '2026-03-19',
        },
      });
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_kilo_pass_stale_hosting_intent',
        created: Math.floor(new Date('2026-06-10T15:00:00.000Z').getTime() / 1000),
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.activateCheckoutHosting({
          sessionId: 'cs_stale_hosting_intent',
        })
      ).resolves.toEqual({
        outcome: 'action_required',
        hostingIntent: 'standard',
        reason: 'stale_intent',
      });

      const deductions = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, user.id));
      expect(deductions).toHaveLength(1);
      expect(deductions[0]?.amount_microdollars).toBe(1_000_000);
    });

    it('rejects an unknown checkout price version at the metadata boundary', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-invalid-hosting-price-version@example.com',
      });
      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        status: 'complete',
        subscription: 'sub_kilo_pass_invalid_hosting_price_version',
        metadata: {
          type: 'kilo-pass',
          kiloUserId: user.id,
          kiloclawHostingPlan: 'standard',
          kiloclawInstanceId: crypto.randomUUID(),
          kiloclawPriceVersion: '2099-01-01',
        },
      });
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_kilo_pass_invalid_hosting_price_version',
        created: Math.floor(new Date('2026-06-10T15:00:00.000Z').getTime() / 1000),
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.activateCheckoutHosting({
          sessionId: 'cs_invalid_hosting_price_version',
        })
      ).resolves.toEqual({
        outcome: 'action_required',
        hostingIntent: 'standard',
        reason: 'invalid_intent',
      });
    });

    it('returns permanent recovery when checkout instance is missing', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-missing-hosting-instance@example.com',
      });
      const { id: kiloPassSubscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_kilo_pass_missing_hosting_instance',
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });
      await insertBaseCreditsIssuance({
        subscriptionId: kiloPassSubscriptionId,
        kiloUserId: user.id,
      });

      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        status: 'complete',
        subscription: 'sub_kilo_pass_missing_hosting_instance',
        metadata: {
          type: 'kilo-pass',
          kiloUserId: user.id,
          kiloclawHostingPlan: 'standard',
          kiloclawInstanceId: crypto.randomUUID(),
          kiloclawPriceVersion: '2026-05-10',
        },
      });
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_kilo_pass_missing_hosting_instance',
        created: Math.floor(new Date('2026-06-10T15:00:00.000Z').getTime() / 1000),
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.activateCheckoutHosting({
          sessionId: 'cs_missing_hosting_instance',
        })
      ).resolves.toEqual({
        outcome: 'action_required',
        hostingIntent: 'standard',
        reason: 'missing_instance',
      });
    });

    it('returns permanent recovery for a destroyed hosting anchor', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-destroyed-hosting-anchor@example.com',
        total_microdollars_acquired: 60_000_000,
      });
      const instanceId = crypto.randomUUID();
      await db.insert(kiloclaw_instances).values({
        id: instanceId,
        user_id: user.id,
        sandbox_id: `test-${instanceId}`,
        destroyed_at: new Date().toISOString(),
      });
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        instance_id: instanceId,
        plan: 'standard',
        status: 'canceled',
        kiloclaw_price_version: '2026-05-10',
      });
      const { id: kiloPassSubscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_kilo_pass_destroyed_hosting_anchor',
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });
      await insertBaseCreditsIssuance({
        subscriptionId: kiloPassSubscriptionId,
        kiloUserId: user.id,
      });

      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        status: 'complete',
        subscription: 'sub_kilo_pass_destroyed_hosting_anchor',
        metadata: {
          type: 'kilo-pass',
          kiloUserId: user.id,
          kiloclawHostingPlan: 'standard',
          kiloclawInstanceId: instanceId,
          kiloclawPriceVersion: '2026-05-10',
        },
      });
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_kilo_pass_destroyed_hosting_anchor',
        created: Math.floor(new Date('2026-06-10T15:00:00.000Z').getTime() / 1000),
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.activateCheckoutHosting({
          sessionId: 'cs_destroyed_hosting_anchor',
        })
      ).resolves.toEqual({
        outcome: 'action_required',
        hostingIntent: 'standard',
        reason: 'destroyed_instance',
      });

      const deductions = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, user.id));
      expect(deductions).toHaveLength(1);
      expect(deductions[0]?.amount_microdollars).toBe(1_000_000);
    });

    it('activates verified pre-cutoff Commit hosting after cutoff as checkout-qualified', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-qualified-commit-hosting@example.com',
        total_microdollars_acquired: 400_000_000,
      });
      const instanceId = crypto.randomUUID();
      await db.insert(kiloclaw_instances).values({
        id: instanceId,
        user_id: user.id,
        sandbox_id: `test-${instanceId}`,
      });
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        instance_id: instanceId,
        plan: 'trial',
        status: 'trialing',
        kiloclaw_price_version: '2026-05-10',
      });
      const { id: kiloPassSubscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_qualified_commit_hosting',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
      });
      await insertBaseCreditsIssuance({
        subscriptionId: kiloPassSubscriptionId,
        kiloUserId: user.id,
      });

      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        status: 'complete',
        subscription: 'sub_qualified_commit_hosting',
        metadata: {
          type: 'kilo-pass',
          kiloUserId: user.id,
          kiloclawHostingPlan: 'commit',
          kiloclawInstanceId: instanceId,
          kiloclawPriceVersion: '2026-05-10',
        },
      });
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_qualified_commit_hosting',
        created: Math.floor(new Date('2026-06-05T23:59:59.000Z').getTime() / 1000),
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.activateCheckoutHosting({
          sessionId: 'cs_qualified_commit_hosting',
        })
      ).resolves.toEqual({ outcome: 'activated', hostingIntent: 'commit' });

      const [hosting] = await db
        .select()
        .from(kiloclaw_subscriptions)
        .where(eq(kiloclaw_subscriptions.instance_id, instanceId))
        .limit(1);
      expect(hosting).toMatchObject({
        plan: 'commit',
      });
    });

    it('expires Commit hosting intent confirmed at the cutoff from verified Stripe metadata', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-expired-commit-hosting@example.com',
      });
      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.retrieve.mockResolvedValue({
        status: 'complete',
        subscription: 'sub_expired_commit_hosting',
        metadata: {
          type: 'kilo-pass',
          kiloUserId: user.id,
          kiloclawHostingPlan: 'commit',
          kiloclawInstanceId: crypto.randomUUID(),
          kiloclawPriceVersion: '2026-05-10',
        },
      });
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_expired_commit_hosting',
        created: Math.floor(new Date('2026-06-06T00:00:00.000Z').getTime() / 1000),
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.activateCheckoutHosting({
          sessionId: 'cs_expired_commit_hosting',
        })
      ).resolves.toEqual({
        outcome: 'action_required',
        hostingIntent: 'expired_commit',
        reason: 'expired_commit',
      });
    });
  });

  describe('getCustomerPortalUrl', () => {
    it('throws BAD_REQUEST when stripe customer id is missing', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-portal-no-stripe@example.com',
        stripe_customer_id: '',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.getCustomerPortalUrl({})).rejects.toThrow(
        'Missing Stripe customer for user.'
      );
    });

    it('creates billing portal session with provided returnUrl', async () => {
      const stripeMock = getStripeMock();
      stripeMock.billingPortal.sessions.create.mockResolvedValue({
        url: 'https://stripe.example.test/portal',
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-portal-ok@example.com',
      });

      const caller = await createCallerForUser(user.id);
      const returnUrl = 'https://example.test/return';
      const result = await caller.kiloPass.getCustomerPortalUrl({ returnUrl });

      expect(result).toEqual({ url: 'https://stripe.example.test/portal' });
      expect(stripeMock.billingPortal.sessions.create).toHaveBeenCalledWith({
        customer: user.stripe_customer_id,
        return_url: returnUrl,
      });
    });

    it('rejects active App Store subscriptions without opening the Stripe portal', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-portal-app-store@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        paymentProvider: KiloPassPaymentProvider.AppStore,
        providerSubscriptionId: 'app-store-original-portal',
        stripeSubscriptionId: null,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.getCustomerPortalUrl({})).rejects.toThrow(
        'Manage this Kilo Pass subscription through the mobile app store.'
      );
      expectNoStripeManagementCalls(stripeMock);
    });

    it('rejects active Google Play subscriptions without opening the Stripe portal', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-portal-google-play@example.com',
        stripe_customer_id: 'cus_google_play_portal',
      });
      await insertSubscription({
        kiloUserId: user.id,
        paymentProvider: KiloPassPaymentProvider.GooglePlay,
        providerSubscriptionId: 'google-play-original-portal',
        stripeSubscriptionId: null,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.getCustomerPortalUrl({})).rejects.toThrow(
        'Manage this Kilo Pass subscription through the mobile app store.'
      );
      expectNoStripeManagementCalls(stripeMock);
    });
  });

  describe('getChurnkeyAuthHash', () => {
    let originalChurnkeyApiSecret: string | undefined;

    beforeEach(() => {
      originalChurnkeyApiSecret = process.env.CHURNKEY_API_SECRET;
    });

    afterEach(() => {
      if (originalChurnkeyApiSecret === undefined) {
        delete process.env.CHURNKEY_API_SECRET;
      } else {
        process.env.CHURNKEY_API_SECRET = originalChurnkeyApiSecret;
      }
    });

    it('throws when stripe customer id is missing', async () => {
      process.env.CHURNKEY_API_SECRET = 'test_churnkey_secret';
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-churnkey-no-stripe@example.com',
        stripe_customer_id: '',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.getChurnkeyAuthHash()).rejects.toThrow(
        'Missing Stripe customer for user.'
      );
    });

    it('returns the stripe customer id and expected HMAC-SHA256 hash', async () => {
      process.env.CHURNKEY_API_SECRET = 'test_churnkey_secret';
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-churnkey-hash@example.com',
        stripe_customer_id: 'cus_churnkey_hash_test',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getChurnkeyAuthHash();

      const expectedHash = crypto
        .createHmac('sha256', 'test_churnkey_secret')
        .update('cus_churnkey_hash_test')
        .digest('hex');
      expect(result).toEqual({
        customerId: 'cus_churnkey_hash_test',
        hash: expectedHash,
      });
    });

    it('throws when CHURNKEY_API_SECRET is missing', async () => {
      delete process.env.CHURNKEY_API_SECRET;
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-churnkey-no-secret@example.com',
        stripe_customer_id: 'cus_churnkey_no_secret',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.getChurnkeyAuthHash()).rejects.toThrow(
        'CHURNKEY_API_SECRET is not configured'
      );
    });

    it('rejects active Google Play subscriptions without creating Churnkey Stripe auth', async () => {
      const stripeMock = getStripeMock();
      process.env.CHURNKEY_API_SECRET = 'test_churnkey_secret';
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-churnkey-google-play@example.com',
        stripe_customer_id: 'cus_google_play_churnkey',
      });
      await insertSubscription({
        kiloUserId: user.id,
        paymentProvider: KiloPassPaymentProvider.GooglePlay,
        providerSubscriptionId: 'google-play-original-churnkey',
        stripeSubscriptionId: null,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.getChurnkeyAuthHash()).rejects.toThrow(
        'Manage this Kilo Pass subscription through the mobile app store.'
      );
      expectNoStripeManagementCalls(stripeMock);
    });
  });

  describe('organization scope enforcement', () => {
    let originalChurnkeyApiSecret: string | undefined;

    beforeEach(() => {
      originalChurnkeyApiSecret = process.env.CHURNKEY_API_SECRET;
      process.env.CHURNKEY_API_SECRET = 'test_churnkey_secret';
    });

    afterEach(() => {
      if (originalChurnkeyApiSecret === undefined) {
        delete process.env.CHURNKEY_API_SECRET;
      } else {
        process.env.CHURNKEY_API_SECRET = originalChurnkeyApiSecret;
      }
    });

    it('rejects organization-bound credentials across every kiloPass procedure while keeping personal credentials working', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-org-scope@example.com',
        stripe_customer_id: 'cus_kilo_pass_org_scope',
      });
      const sub = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_kilo_pass_org_scope',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const orgCaller = await createUtsBearerCallerForUser(user.id, {
        signedOrganizationId: crypto.randomUUID(),
      });

      const calls: Array<{ name: string; run: () => Promise<unknown> }> = [
        {
          name: 'getPurchasePresentation',
          run: () => orgCaller.kiloPass.getPurchasePresentation({ product: 'kilo_pass' }),
        },
        {
          name: 'getAverageMonthlyUsageLast3Months',
          run: () => orgCaller.kiloPass.getAverageMonthlyUsageLast3Months(),
        },
        {
          name: 'getSidebarPromoEligibility',
          run: () => orgCaller.kiloPass.getSidebarPromoEligibility(),
        },
        {
          name: 'getReferralRewardSummary',
          run: () => orgCaller.kiloPass.getReferralRewardSummary(),
        },
        { name: 'getState', run: () => orgCaller.kiloPass.getState() },
        {
          name: 'getCheckoutReturnState',
          run: () => orgCaller.kiloPass.getCheckoutReturnState({ sessionId: 'cs_org_scope' }),
        },
        {
          name: 'activateCheckoutHosting',
          run: () => orgCaller.kiloPass.activateCheckoutHosting({ sessionId: 'cs_org_scope' }),
        },
        {
          name: 'getCustomerPortalUrl',
          run: () => orgCaller.kiloPass.getCustomerPortalUrl({}),
        },
        {
          name: 'cancelSubscription',
          run: () => orgCaller.kiloPass.cancelSubscription(),
        },
        {
          name: 'resumeCancelledSubscription',
          run: () => orgCaller.kiloPass.resumeCancelledSubscription(),
        },
        {
          name: 'resumePausedSubscription',
          run: () => orgCaller.kiloPass.resumePausedSubscription(),
        },
        {
          name: 'getScheduledChange',
          run: () => orgCaller.kiloPass.getScheduledChange(),
        },
        {
          name: 'scheduleChange',
          run: () =>
            orgCaller.kiloPass.scheduleChange({
              targetTier: KiloPassTier.Tier199,
              targetCadence: KiloPassCadence.Monthly,
            }),
        },
        {
          name: 'cancelScheduledChange',
          run: () => orgCaller.kiloPass.cancelScheduledChange(),
        },
        {
          name: 'getBillingHistory',
          run: () => orgCaller.kiloPass.getBillingHistory({}),
        },
        {
          name: 'getCreditHistory',
          run: () => orgCaller.kiloPass.getCreditHistory({}),
        },
        {
          name: 'createCheckoutSession',
          run: () =>
            orgCaller.kiloPass.createCheckoutSession({
              tier: KiloPassTier.Tier49,
              cadence: KiloPassCadence.Monthly,
            }),
        },
        {
          name: 'getChurnkeyAuthHash',
          run: () => orgCaller.kiloPass.getChurnkeyAuthHash(),
        },
      ];

      expect(calls.map(entry => entry.name).sort()).toEqual(
        Object.keys(kiloPassRouter._def.procedures).sort()
      );

      for (const entry of calls) {
        await expect(entry.run()).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Organization does not match the credential',
        });
      }

      expectNoStripeManagementCalls(stripeMock);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
      expect(stripeMock.checkout.sessions.retrieve).not.toHaveBeenCalled();

      const storedSub = await db.query.kilo_pass_subscriptions.findFirst({
        where: eq(kilo_pass_subscriptions.id, sub.id),
      });
      expect(storedSub?.cancel_at_period_end).toBe(false);

      const personalCaller = await createCallerForUser(user.id);
      const expectedHash = crypto
        .createHmac('sha256', 'test_churnkey_secret')
        .update('cus_kilo_pass_org_scope')
        .digest('hex');
      await expect(personalCaller.kiloPass.getChurnkeyAuthHash()).resolves.toEqual({
        customerId: 'cus_kilo_pass_org_scope',
        hash: expectedHash,
      });
    });
  });

  describe('cancelSubscription', () => {
    it('throws when no Kilo Pass subscription exists', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-no-subscription@example.com',
      });
      const caller = await createCallerForUser(user.id);

      await expect(caller.kiloPass.cancelSubscription()).rejects.toThrow(
        'No Kilo Pass subscription found.'
      );
    });

    it('throws when subscription is already pending cancellation', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-not-active@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_pending_cancel',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancelAtPeriodEnd: true,
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.cancelSubscription()).rejects.toThrow(
        'Kilo Pass subscription is not currently active.'
      );
    });

    it('allows cancelling a past_due subscription', async () => {
      const stripeMock = getStripeMock();
      stripeMock.subscriptions.update.mockResolvedValue({});
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-past-due@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_cancel_past_due',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'past_due',
        cancelAtPeriodEnd: false,
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.cancelSubscription()).resolves.toEqual({ success: true });

      expect(stripeMock.subscriptions.update).toHaveBeenCalledWith('sub_test_cancel_past_due', {
        cancel_at_period_end: true,
      });
      const updated = await db.query.kilo_pass_subscriptions.findFirst({
        columns: { cancel_at_period_end: true },
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_test_cancel_past_due'),
      });
      expect(updated?.cancel_at_period_end).toBe(true);
    });

    it('cancels a paused subscription, clears pause_collection, and closes the open pause event', async () => {
      const stripeMock = getStripeMock();
      stripeMock.subscriptions.update.mockResolvedValue({});
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-paused@example.com',
      });
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_cancel_paused',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'paused',
        cancelAtPeriodEnd: false,
      });
      await db.insert(kilo_pass_pause_events).values({
        kilo_pass_subscription_id: subscriptionId,
        paused_at: '2026-02-01T00:00:00.000Z',
        resumes_at: null,
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.cancelSubscription()).resolves.toEqual({ success: true });

      expect(stripeMock.subscriptions.update).toHaveBeenCalledWith('sub_test_cancel_paused', {
        cancel_at_period_end: true,
        pause_collection: '',
      });
      const updated = await db.query.kilo_pass_subscriptions.findFirst({
        columns: { cancel_at_period_end: true, status: true },
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_test_cancel_paused'),
      });
      expect(updated?.cancel_at_period_end).toBe(true);
      expect(updated?.status).toBe('active');
      const openPauseEvents = await db
        .select()
        .from(kilo_pass_pause_events)
        .where(
          and(
            eq(kilo_pass_pause_events.kilo_pass_subscription_id, subscriptionId),
            isNull(kilo_pass_pause_events.resumed_at)
          )
        );
      expect(openPauseEvents).toHaveLength(0);
    });

    it.each(['canceled', 'unpaid', 'incomplete_expired'] as const)(
      'rejects cancelling an ended %s subscription',
      async status => {
        const stripeMock = getStripeMock();
        const user = await insertTestUser({
          google_user_email: `kilo-pass-cancel-ended-${status}@example.com`,
        });
        await insertSubscription({
          kiloUserId: user.id,
          stripeSubscriptionId: `sub_test_cancel_ended_${status}`,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status,
          cancelAtPeriodEnd: false,
        });

        const caller = await createCallerForUser(user.id);
        await expect(caller.kiloPass.cancelSubscription()).rejects.toThrow(
          'Kilo Pass subscription is not currently active.'
        );
        expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
      }
    );

    it('sets cancel_at_period_end on Stripe and updates DB cancel_at_period_end to true', async () => {
      const stripeMock = getStripeMock();
      stripeMock.subscriptions.update.mockResolvedValue({});

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-success@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_cancel_me',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancelAtPeriodEnd: false,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.cancelSubscription();

      expect(result).toEqual({ success: true });
      expect(stripeMock.subscriptions.update).toHaveBeenCalledWith('sub_test_cancel_me', {
        cancel_at_period_end: true,
      });
      expect(stripeMock.invoices.list).toHaveBeenCalledWith({
        subscription: 'sub_test_cancel_me',
        status: 'open',
        limit: 100,
      });
      expect(stripeMock.invoices.list).toHaveBeenCalledWith({
        subscription: 'sub_test_cancel_me',
        status: 'draft',
        limit: 100,
      });

      const updated = await db.query.kilo_pass_subscriptions.findFirst({
        columns: { status: true, cancel_at_period_end: true },
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_test_cancel_me'),
      });
      expect(updated?.status).toBe('active');
      expect(updated?.cancel_at_period_end).toBe(true);
    });

    it('voids open invoices and disables auto-advance on draft invoices so Stripe stops collection', async () => {
      const stripeMock = getStripeMock();
      stripeMock.subscriptions.update.mockResolvedValue({});
      stripeMock.invoices.list.mockImplementation(async (params: { status?: string }) => {
        if (params.status === 'open') {
          return { data: [{ id: 'in_open_failed', status: 'open' }], has_more: false };
        }
        if (params.status === 'draft') {
          return { data: [{ id: 'in_draft_pending', status: 'draft' }], has_more: false };
        }
        return { data: [], has_more: false };
      });
      stripeMock.invoices.update.mockResolvedValue({});
      stripeMock.invoices.voidInvoice.mockResolvedValue({});

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-void-invoices@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_cancel_void',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancelAtPeriodEnd: false,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.cancelSubscription();

      expect(result).toEqual({ success: true });
      expect(stripeMock.invoices.voidInvoice).toHaveBeenCalledWith('in_open_failed');
      expect(stripeMock.invoices.update).toHaveBeenCalledWith('in_draft_pending', {
        auto_advance: false,
      });
      expect(stripeMock.invoices.voidInvoice).not.toHaveBeenCalledWith('in_draft_pending');
      expect(stripeMock.subscriptions.update).toHaveBeenCalledWith('sub_test_cancel_void', {
        cancel_at_period_end: true,
      });

      const updated = await db.query.kilo_pass_subscriptions.findFirst({
        columns: { cancel_at_period_end: true },
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_test_cancel_void'),
      });
      expect(updated?.cancel_at_period_end).toBe(true);
    });

    it('does not persist cancellation when voiding collectible invoices fails', async () => {
      const stripeMock = getStripeMock();
      stripeMock.subscriptions.update.mockResolvedValue({});
      stripeMock.invoices.list.mockImplementation(async (params: { status?: string }) => {
        if (params.status === 'open') {
          return { data: [{ id: 'in_open_failed', status: 'open' }], has_more: false };
        }
        return { data: [], has_more: false };
      });
      stripeMock.invoices.voidInvoice.mockRejectedValue(new Error('stripe void failed'));
      stripeMock.invoices.retrieve.mockResolvedValue({ status: 'open' });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-void-fails@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_cancel_void_fail',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancelAtPeriodEnd: false,
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.cancelSubscription()).rejects.toThrow('stripe void failed');
      expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();

      const updated = await db.query.kilo_pass_subscriptions.findFirst({
        columns: { cancel_at_period_end: true },
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_test_cancel_void_fail'),
      });
      expect(updated?.cancel_at_period_end).toBe(false);
    });

    it('rejects active Google Play subscriptions without canceling in Stripe', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-google-play@example.com',
        stripe_customer_id: 'cus_google_play_cancel',
      });
      await insertSubscription({
        kiloUserId: user.id,
        paymentProvider: KiloPassPaymentProvider.GooglePlay,
        providerSubscriptionId: 'google-play-original-cancel',
        stripeSubscriptionId: null,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.cancelSubscription()).rejects.toThrow(
        'Manage this Kilo Pass subscription through the mobile app store.'
      );
      expectNoStripeManagementCalls(stripeMock);
    });
  });

  describe('resumeCancelledSubscription', () => {
    it('throws when subscription is not pending cancellation', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-resume-not-pending@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_active_no_resume',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancelAtPeriodEnd: false,
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.resumeCancelledSubscription()).rejects.toThrow(
        'Kilo Pass subscription is not pending cancellation.'
      );
    });

    it('clears cancel_at_period_end on Stripe and updates DB cancel_at_period_end to false', async () => {
      const stripeMock = getStripeMock();
      stripeMock.subscriptions.update.mockResolvedValue({});

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-resume-success@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_resume_me',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancelAtPeriodEnd: true,
      });

      // Ensure ended_at is non-null so the router's update clears it.
      await db
        .update(kilo_pass_subscriptions)
        .set({ ended_at: new Date('2032-01-01T00:00:00.000Z').toISOString() })
        .where(eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_test_resume_me'));

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.resumeCancelledSubscription();

      expect(result).toEqual({ success: true });
      expect(stripeMock.subscriptions.update).toHaveBeenCalledWith('sub_test_resume_me', {
        cancel_at_period_end: false,
      });

      const updated = await db.query.kilo_pass_subscriptions.findFirst({
        columns: { status: true, cancel_at_period_end: true, ended_at: true },
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_test_resume_me'),
      });
      expect(updated?.status).toBe('active');
      expect(updated?.cancel_at_period_end).toBe(false);
      expect(updated?.ended_at).toBeNull();
    });

    it('rejects pending-cancel Google Play subscriptions without resuming in Stripe', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-resume-google-play@example.com',
        stripe_customer_id: 'cus_google_play_resume',
      });
      await insertSubscription({
        kiloUserId: user.id,
        paymentProvider: KiloPassPaymentProvider.GooglePlay,
        providerSubscriptionId: 'google-play-original-resume',
        stripeSubscriptionId: null,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancelAtPeriodEnd: true,
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.resumeCancelledSubscription()).rejects.toThrow(
        'Manage this Kilo Pass subscription through the mobile app store.'
      );
      expectNoStripeManagementCalls(stripeMock);
    });
  });

  describe('resumePausedSubscription', () => {
    it('clears pause_collection on Stripe and closes the pause event in DB', async () => {
      const stripeMock = getStripeMock();
      stripeMock.subscriptions.update.mockResolvedValue({});

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-resume-paused-success@example.com',
      });
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_resume_paused',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'paused',
      });

      // Insert an open pause event for the subscription
      await db.insert(kilo_pass_pause_events).values({
        kilo_pass_subscription_id: subscriptionId,
        paused_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
        resumes_at: null,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.resumePausedSubscription();

      expect(result).toEqual({ success: true });
      expect(stripeMock.subscriptions.update).toHaveBeenCalledWith('sub_test_resume_paused', {
        pause_collection: '',
      });

      // Verify the pause event was closed (resumed_at is set)
      const openEvent = await db
        .select()
        .from(kilo_pass_pause_events)
        .where(
          and(
            eq(kilo_pass_pause_events.kilo_pass_subscription_id, subscriptionId),
            isNull(kilo_pass_pause_events.resumed_at)
          )
        );
      expect(openEvent).toHaveLength(0);
    });

    it('throws when subscription is not paused', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-resume-paused-not-paused@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_resume_paused_active',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.resumePausedSubscription()).rejects.toThrow(
        'Subscription is not paused.'
      );
    });

    it('throws when user has no subscription', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-resume-paused-no-sub@example.com',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.resumePausedSubscription()).rejects.toThrow(
        'No Kilo Pass subscription found.'
      );
    });

    it('rejects paused Google Play subscriptions without resuming in Stripe', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-resume-paused-google-play@example.com',
        stripe_customer_id: 'cus_google_play_resume_paused',
      });
      await insertSubscription({
        kiloUserId: user.id,
        paymentProvider: KiloPassPaymentProvider.GooglePlay,
        providerSubscriptionId: 'google-play-original-resume-paused',
        stripeSubscriptionId: null,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'paused',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.resumePausedSubscription()).rejects.toThrow(
        'Manage this Kilo Pass subscription through the mobile app store.'
      );
      expectNoStripeManagementCalls(stripeMock);
    });
  });

  describe('getScheduledChange', () => {
    async function insertPendingScheduledChange(params: {
      email: string;
      effectiveAt: string;
      status?: KiloPassScheduledChangeStatus;
    }) {
      const user = await insertTestUser({ google_user_email: params.email });
      const stripeSubscriptionId = `sub_read_${crypto.randomUUID()}`;
      const scheduleId = `sched_read_${crypto.randomUUID()}`;
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });
      const scheduledChangeId = crypto.randomUUID();
      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubscriptionId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Monthly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Monthly,
        stripe_schedule_id: scheduleId,
        effective_at: params.effectiveAt,
        status: params.status ?? KiloPassScheduledChangeStatus.Active,
      });
      return { user, scheduleId, scheduledChangeId };
    }

    it('does not retrieve Stripe state for a non-overdue pending change', async () => {
      freezeKiloPassClock('2026-07-14T12:00:00.000Z');
      const stripeMock = getStripeMock();
      const { user, scheduledChangeId } = await insertPendingScheduledChange({
        email: 'kilo-pass-scheduled-read-future@example.com',
        effectiveAt: '2026-07-15T12:00:00.000Z',
      });

      const result = await (await createCallerForUser(user.id)).kiloPass.getScheduledChange();

      expect(result.scheduledChange?.id).toBe(scheduledChangeId);
      expect(stripeMock.subscriptionSchedules.retrieve).not.toHaveBeenCalled();
    });

    it('keeps an overdue change pending while the Stripe schedule remains active', async () => {
      freezeKiloPassClock('2026-07-14T12:00:00.000Z');
      const stripeMock = getStripeMock();
      stripeMock.subscriptionSchedules.retrieve.mockResolvedValue({
        status: 'active',
      });
      const { user, scheduleId, scheduledChangeId } = await insertPendingScheduledChange({
        email: 'kilo-pass-scheduled-read-active@example.com',
        effectiveAt: '2026-07-14T11:00:00.000Z',
      });

      const result = await (await createCallerForUser(user.id)).kiloPass.getScheduledChange();

      expect(result.scheduledChange?.id).toBe(scheduledChangeId);
      expect(stripeMock.subscriptionSchedules.retrieve).toHaveBeenCalledWith(scheduleId);
      const row = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
      });
      expect(row?.deleted_at).toBeNull();
      expect(row?.status).toBe(KiloPassScheduledChangeStatus.Active);
    });

    it.each([
      KiloPassScheduledChangeStatus.Released,
      KiloPassScheduledChangeStatus.Canceled,
      KiloPassScheduledChangeStatus.Completed,
    ])('reconciles an overdue change when Stripe reports %s', async providerStatus => {
      freezeKiloPassClock('2026-07-14T12:00:00.000Z');
      getStripeMock().subscriptionSchedules.retrieve.mockResolvedValue({
        status: providerStatus,
      });
      const { user, scheduledChangeId } = await insertPendingScheduledChange({
        email: `kilo-pass-scheduled-read-${providerStatus}@example.com`,
        effectiveAt: '2026-07-14T11:00:00.000Z',
      });

      const result = await (await createCallerForUser(user.id)).kiloPass.getScheduledChange();

      expect(result).toEqual({ scheduledChange: null });
      const row = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
      });
      expect(row?.status).toBe(providerStatus);
      expect(row?.deleted_at).not.toBeNull();
    });
  });

  describe('scheduleChange', () => {
    it('monthly cadence: creates a Stripe subscription schedule and inserts a pending scheduled change row', async () => {
      const stripeMock = getStripeMock();
      const now = new Date('2026-01-01T00:00:00.000Z');
      const stripePeriodEndSeconds = 1_767_225_600; // 2026-01-01T00:00:00Z

      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_schedule_change_monthly',
        status: 'active',
        items: {
          data: [{ current_period_end: stripePeriodEndSeconds }],
        },
      });

      const scheduleId = `sched_${Math.random()}`;
      stripeMock.subscriptionSchedules.create.mockResolvedValue({
        id: scheduleId,
        phases: [{ start_date: stripePeriodEndSeconds - 2_592_000 }],
        current_phase: { start_date: stripePeriodEndSeconds - 2_592_000 },
      });
      stripeMock.subscriptionSchedules.update.mockResolvedValue({
        id: scheduleId,
        status: KiloPassScheduledChangeStatus.NotStarted,
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-schedule-change-monthly@example.com',
      });

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: 'sub_test_schedule_change_monthly',
        stripe_subscription_id: 'sub_test_schedule_change_monthly',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        current_streak_months: 3,
        started_at: now.toISOString(),
        ended_at: null,
        next_yearly_issue_at: null,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.scheduleChange({
        targetTier: KiloPassTier.Tier49,
        targetCadence: KiloPassCadence.Yearly,
      });

      expect(result.scheduledChangeId).toBeTruthy();
      expect(result.effectiveAt).toBe(new Date(stripePeriodEndSeconds * 1000).toISOString());

      expect(stripeMock.subscriptionSchedules.create).toHaveBeenCalledWith({
        from_subscription: 'sub_test_schedule_change_monthly',
      });

      expect(stripeMock.subscriptionSchedules.update).toHaveBeenCalledWith(
        scheduleId,
        expect.objectContaining({
          phases: expect.arrayContaining([
            expect.objectContaining({
              end_date: stripePeriodEndSeconds,
            }),
            expect.objectContaining({
              start_date: stripePeriodEndSeconds,
            }),
          ]),
        })
      );

      const rows = await db.query.kilo_pass_scheduled_changes.findMany({
        where: eq(
          kilo_pass_scheduled_changes.stripe_subscription_id,
          'sub_test_schedule_change_monthly'
        ),
      });
      expect(rows).toHaveLength(1);
      const row = rows[0];
      if (!row) throw new Error('Expected at least one scheduled change row');
      expect(row.status).toBe(KiloPassScheduledChangeStatus.NotStarted);
      expect(row.stripe_schedule_id).toBe(scheduleId);
      expect(new Date(row.effective_at).toISOString()).toBe(
        new Date(stripePeriodEndSeconds * 1000).toISOString()
      );
    });

    it('preserves active discounts, default tax rates, and automatic tax on both schedule phases', async () => {
      const stripeMock = getStripeMock();
      const now = new Date('2026-01-01T00:00:00.000Z');
      const stripePeriodEndSeconds = 1_767_225_600;
      const stripeSubscriptionId = `sub_test_schedule_preserve_${Math.random()}`;

      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: stripeSubscriptionId,
        status: 'active',
        items: {
          data: [{ current_period_end: stripePeriodEndSeconds }],
        },
      });

      const scheduleId = `sched_preserve_${Math.random()}`;
      stripeMock.subscriptionSchedules.create.mockResolvedValue({
        id: scheduleId,
        phases: [
          {
            start_date: stripePeriodEndSeconds - 2_592_000,
            discounts: [{ discount: 'di_preserve_test' }],
            default_tax_rates: [{ id: 'txr_preserve_test' }],
            automatic_tax: { enabled: false, liability: { type: 'account' as const } },
          },
        ],
        current_phase: { start_date: stripePeriodEndSeconds - 2_592_000 },
      });
      stripeMock.subscriptionSchedules.update.mockResolvedValue({
        id: scheduleId,
        status: KiloPassScheduledChangeStatus.NotStarted,
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-schedule-change-preserve-settings@example.com',
      });

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubscriptionId,
        stripe_subscription_id: stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        current_streak_months: 3,
        started_at: now.toISOString(),
        ended_at: null,
        next_yearly_issue_at: null,
      });

      const caller = await createCallerForUser(user.id);
      await caller.kiloPass.scheduleChange({
        targetTier: KiloPassTier.Tier49,
        targetCadence: KiloPassCadence.Monthly,
      });

      const updateCall = stripeMock.subscriptionSchedules.update.mock.calls[0];
      if (!updateCall) throw new Error('Expected subscriptionSchedules.update to have been called');
      const updateArgs = updateCall[1];
      if (!updateArgs) throw new Error('Expected update call to have a second argument');
      const preserved = {
        discounts: [{ discount: 'di_preserve_test' }],
        default_tax_rates: ['txr_preserve_test'],
        automatic_tax: { enabled: false, liability: { type: 'account' } },
      };

      expect(updateArgs.phases?.[0]).toMatchObject(preserved);
      expect(updateArgs.phases?.[1]).toMatchObject(preserved);
    });

    it('clears discount and tax phase settings when the current phase has none', async () => {
      const stripeMock = getStripeMock();
      const now = new Date('2026-01-01T00:00:00.000Z');
      const stripePeriodEndSeconds = 1_767_225_600;
      const stripeSubscriptionId = `sub_test_schedule_clear_${Math.random()}`;

      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: stripeSubscriptionId,
        status: 'active',
        items: {
          data: [{ current_period_end: stripePeriodEndSeconds }],
        },
      });

      const scheduleId = `sched_clear_${Math.random()}`;
      stripeMock.subscriptionSchedules.create.mockResolvedValue({
        id: scheduleId,
        phases: [
          {
            start_date: stripePeriodEndSeconds - 2_592_000,
            discounts: [],
            default_tax_rates: [],
            automatic_tax: { enabled: false },
          },
        ],
        current_phase: { start_date: stripePeriodEndSeconds - 2_592_000 },
      });
      stripeMock.subscriptionSchedules.update.mockResolvedValue({
        id: scheduleId,
        status: KiloPassScheduledChangeStatus.NotStarted,
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-schedule-change-clear-settings@example.com',
      });

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubscriptionId,
        stripe_subscription_id: stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        current_streak_months: 3,
        started_at: now.toISOString(),
        ended_at: null,
        next_yearly_issue_at: null,
      });

      const caller = await createCallerForUser(user.id);
      await caller.kiloPass.scheduleChange({
        targetTier: KiloPassTier.Tier49,
        targetCadence: KiloPassCadence.Monthly,
      });

      const updateCall = stripeMock.subscriptionSchedules.update.mock.calls[0];
      if (!updateCall) throw new Error('Expected subscriptionSchedules.update to have been called');
      const updateArgs = updateCall[1];
      if (!updateArgs) throw new Error('Expected update call to have a second argument');

      const phases = updateArgs.phases ?? [];
      expect(phases).toHaveLength(2);
      for (const phase of phases) {
        expect(phase.discounts).toBe('');
        expect(phase.default_tax_rates).toBe('');
        expect(phase.automatic_tax).toEqual({ enabled: false });
      }
    });

    it('yearly cadence downtier uses billing cycle end for effectiveAt', async () => {
      const stripeMock = getStripeMock();
      const stripePeriodEndSeconds = 1_767_225_600;
      const now = new Date('2026-01-01T00:00:00.000Z');

      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_schedule_change_yearly_downtier',
        status: 'active',
        items: {
          data: [{ current_period_end: stripePeriodEndSeconds }],
        },
      });

      const scheduleId = `sched_${Math.random()}`;
      stripeMock.subscriptionSchedules.create.mockResolvedValue({
        id: scheduleId,
        phases: [{ start_date: stripePeriodEndSeconds - 31_536_000 }],
        current_phase: { start_date: stripePeriodEndSeconds - 31_536_000 },
      });
      stripeMock.subscriptionSchedules.update.mockResolvedValue({
        id: scheduleId,
        status: KiloPassScheduledChangeStatus.NotStarted,
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-schedule-change-yearly-downtier@example.com',
      });

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: 'sub_test_schedule_change_yearly_downtier',
        stripe_subscription_id: 'sub_test_schedule_change_yearly_downtier',
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        current_streak_months: 1,
        started_at: now.toISOString(),
        ended_at: null,
        next_yearly_issue_at: new Date('2027-01-01T00:00:00.000Z').toISOString(),
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.scheduleChange({
        targetTier: KiloPassTier.Tier49,
        targetCadence: KiloPassCadence.Yearly,
      });

      expect(result.effectiveAt).toBe(new Date(stripePeriodEndSeconds * 1000).toISOString());
      expect(stripeMock.subscriptions.retrieve).toHaveBeenCalledWith(
        'sub_test_schedule_change_yearly_downtier'
      );
    });

    it('yearly cadence uptier uses nextYearlyIssueAt for effectiveAt', async () => {
      freezeKiloPassClock('2026-06-01T00:00:00.000Z');
      const stripeMock = getStripeMock();
      const now = new Date('2026-01-01T00:00:00.000Z');
      const nextYearlyIssueAt = new Date('2027-01-01T00:00:00.000Z').toISOString();

      const scheduleId = `sched_${Math.random()}`;
      stripeMock.subscriptionSchedules.create.mockResolvedValue({
        id: scheduleId,
        phases: [{ start_date: 1_704_067_200 }],
        current_phase: { start_date: 1_704_067_200 },
      });
      stripeMock.subscriptionSchedules.update.mockResolvedValue({
        id: scheduleId,
        status: KiloPassScheduledChangeStatus.NotStarted,
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-schedule-change-yearly-uptier@example.com',
      });

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: 'sub_test_schedule_change_yearly_uptier',
        stripe_subscription_id: 'sub_test_schedule_change_yearly_uptier',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        current_streak_months: 1,
        started_at: now.toISOString(),
        ended_at: null,
        next_yearly_issue_at: nextYearlyIssueAt,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.scheduleChange({
        targetTier: KiloPassTier.Tier49,
        targetCadence: KiloPassCadence.Yearly,
      });

      expect(result.effectiveAt).toBe(nextYearlyIssueAt);
      expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
    });

    it('releases an existing pending scheduled change before attempting to schedule a new one', async () => {
      const stripeMock = getStripeMock();
      const now = new Date('2026-01-01T00:00:00.000Z');
      const stripePeriodEndSeconds = 1_767_225_600;

      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_schedule_change_replace',
        status: 'active',
        items: {
          data: [{ current_period_end: stripePeriodEndSeconds }],
        },
      });

      const oldScheduleId = `sched_old_${Math.random()}`;
      stripeMock.subscriptionSchedules.release.mockResolvedValue({});

      const newScheduleId = `sched_new_${Math.random()}`;
      stripeMock.subscriptionSchedules.create.mockResolvedValue({
        id: newScheduleId,
        phases: [{ start_date: stripePeriodEndSeconds - 2_592_000 }],
        current_phase: { start_date: stripePeriodEndSeconds - 2_592_000 },
      });
      stripeMock.subscriptionSchedules.update.mockResolvedValue({
        id: newScheduleId,
        status: KiloPassScheduledChangeStatus.NotStarted,
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-schedule-change-replace@example.com',
      });

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: 'sub_test_schedule_change_replace',
        stripe_subscription_id: 'sub_test_schedule_change_replace',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        current_streak_months: 1,
        started_at: now.toISOString(),
        ended_at: null,
        next_yearly_issue_at: null,
      });

      const [existing] = await db
        .insert(kilo_pass_scheduled_changes)
        .values({
          id: crypto.randomUUID(),
          kilo_user_id: user.id,
          stripe_subscription_id: 'sub_test_schedule_change_replace',
          from_tier: KiloPassTier.Tier19,
          from_cadence: KiloPassCadence.Monthly,
          to_tier: KiloPassTier.Tier49,
          to_cadence: KiloPassCadence.Yearly,
          stripe_schedule_id: oldScheduleId,
          effective_at: new Date(stripePeriodEndSeconds * 1000).toISOString(),
          status: KiloPassScheduledChangeStatus.NotStarted,
        })
        .returning({ id: kilo_pass_scheduled_changes.id });

      expect(existing).toBeTruthy();
      if (!existing) throw new Error('Expected existing scheduled change row to be inserted');

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.scheduleChange({
        targetTier: KiloPassTier.Tier199,
        targetCadence: KiloPassCadence.Yearly,
      });

      // Existing pending scheduled change should be released (soft-deleted) and replaced.
      expect(result.scheduledChangeId).toBeTruthy();
      expect(result.scheduledChangeId).not.toBe(existing.id);

      expect(stripeMock.subscriptionSchedules.release).toHaveBeenCalledWith(oldScheduleId);

      const oldRow = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, existing.id),
      });
      expect(oldRow).toBeTruthy();
      expect(oldRow?.deleted_at).not.toBeNull();
      expect(oldRow?.status).toBe(KiloPassScheduledChangeStatus.Released);

      const rows = await db.query.kilo_pass_scheduled_changes.findMany({
        where: eq(
          kilo_pass_scheduled_changes.stripe_subscription_id,
          'sub_test_schedule_change_replace'
        ),
      });

      // We keep historical rows, but enforce a single active scheduled change per subscription.
      const active = rows.filter(r => r.deleted_at === null);
      expect(active).toHaveLength(1);
      expect(active[0]?.stripe_schedule_id).toBe(newScheduleId);
    });

    it('yearly tier upgrade resets billing cycle anchor and does not prorate (remaining credits issued separately)', async () => {
      freezeKiloPassClock('2026-06-01T00:00:00.000Z');
      const stripeMock = getStripeMock();
      const now = new Date('2026-01-01T00:00:00.000Z');
      const nextYearlyIssueAt = new Date('2027-01-01T00:00:00.000Z').toISOString();

      const scheduleId = `sched_${Math.random()}`;
      stripeMock.subscriptionSchedules.create.mockResolvedValue({
        id: scheduleId,
        phases: [{ start_date: 1_704_067_200 }],
        current_phase: { start_date: 1_704_067_200 },
      });
      stripeMock.subscriptionSchedules.update.mockResolvedValue({
        id: scheduleId,
        status: KiloPassScheduledChangeStatus.NotStarted,
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-schedule-change-yearly-upgrade@example.com',
      });

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: 'sub_test_schedule_change_yearly_upgrade',
        stripe_subscription_id: 'sub_test_schedule_change_yearly_upgrade',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        current_streak_months: 1,
        started_at: now.toISOString(),
        ended_at: null,
        next_yearly_issue_at: nextYearlyIssueAt,
      });

      const caller = await createCallerForUser(user.id);
      await caller.kiloPass.scheduleChange({
        targetTier: KiloPassTier.Tier49,
        targetCadence: KiloPassCadence.Yearly,
      });

      const updateCall = stripeMock.subscriptionSchedules.update.mock.calls[0];
      if (!updateCall) throw new Error('Expected subscriptionSchedules.update to have been called');
      const updateArgs = updateCall[1];
      if (!updateArgs) throw new Error('Expected update call to have a second argument');
      const phases = updateArgs.phases;
      const newPhase = phases?.[1];

      // Yearly tier upgrades should NOT prorate — remaining credits at the old tier
      // are issued via maybeIssueYearlyRemainingCredits when the new invoice is paid.
      expect(newPhase).toMatchObject({
        proration_behavior: 'none',
        billing_cycle_anchor: 'phase_start',
      });
    });

    it('monthly-to-yearly cadence change anchors billing to phase start so Stripe generates an invoice', async () => {
      const stripeMock = getStripeMock();
      const now = new Date('2026-01-01T00:00:00.000Z');
      const stripePeriodEndSeconds = 1_767_225_600; // 2026-01-01T00:00:00Z

      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_test_schedule_change_monthly_to_yearly',
        status: 'active',
        items: {
          data: [{ current_period_end: stripePeriodEndSeconds }],
        },
      });

      const scheduleId = `sched_${Math.random()}`;
      stripeMock.subscriptionSchedules.create.mockResolvedValue({
        id: scheduleId,
        phases: [{ start_date: stripePeriodEndSeconds - 2_592_000 }],
        current_phase: { start_date: stripePeriodEndSeconds - 2_592_000 },
      });
      stripeMock.subscriptionSchedules.update.mockResolvedValue({
        id: scheduleId,
        status: KiloPassScheduledChangeStatus.NotStarted,
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-schedule-change-monthly-to-yearly@example.com',
      });

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: 'sub_test_schedule_change_monthly_to_yearly',
        stripe_subscription_id: 'sub_test_schedule_change_monthly_to_yearly',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        current_streak_months: 3,
        started_at: now.toISOString(),
        ended_at: null,
        next_yearly_issue_at: null,
      });

      const caller = await createCallerForUser(user.id);
      await caller.kiloPass.scheduleChange({
        targetTier: KiloPassTier.Tier19,
        targetCadence: KiloPassCadence.Yearly,
      });

      const updateCall = stripeMock.subscriptionSchedules.update.mock.calls[0];
      if (!updateCall) throw new Error('Expected subscriptionSchedules.update to have been called');
      const updateArgs = updateCall[1];
      if (!updateArgs) throw new Error('Expected update call to have a second argument');
      const phases = updateArgs.phases;
      const newPhase = phases?.[1];

      // Cadence changes (monthly→yearly) must reset the billing anchor so Stripe
      // generates an invoice for the new yearly subscription at the transition point.
      expect(newPhase).toMatchObject({
        billing_cycle_anchor: 'phase_start',
      });
    });

    it('rejects active Google Play subscriptions without creating a Stripe schedule', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-schedule-change-google-play@example.com',
        stripe_customer_id: 'cus_google_play_schedule',
      });
      await insertSubscription({
        kiloUserId: user.id,
        paymentProvider: KiloPassPaymentProvider.GooglePlay,
        providerSubscriptionId: 'google-play-original-schedule',
        stripeSubscriptionId: null,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.scheduleChange({
          targetTier: KiloPassTier.Tier49,
          targetCadence: KiloPassCadence.Monthly,
        })
      ).rejects.toThrow('Manage this Kilo Pass subscription through the mobile app store.');
      expectNoStripeManagementCalls(stripeMock);
    });

    it('rejects a plan change while cancellation is pending, without touching Stripe', async () => {
      const stripeMock = getStripeMock();
      const stripeSubscriptionId = 'sub_test_schedule_while_cancelling';
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-schedule-while-cancelling@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancelAtPeriodEnd: true,
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.scheduleChange({
          targetTier: KiloPassTier.Tier49,
          targetCadence: KiloPassCadence.Monthly,
        })
      ).rejects.toThrow('Resume your subscription before changing plans.');

      expectNoStripeManagementCalls(stripeMock);
      const rows = await db.query.kilo_pass_scheduled_changes.findMany({
        where: eq(kilo_pass_scheduled_changes.stripe_subscription_id, stripeSubscriptionId),
      });
      expect(rows).toHaveLength(0);
      const row = await db.query.kilo_pass_subscriptions.findFirst({
        columns: { cancel_at_period_end: true },
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubscriptionId),
      });
      expect(row?.cancel_at_period_end).toBe(true);
    });

    it('abandons draft/uncollectible invoices before replacing an already-effective scheduled change', async () => {
      freezeKiloPassClock('2026-12-10T08:55:00.000Z');
      const stripeMock = getStripeMock();
      const stripeSubId = `sub_replace_draft_${crypto.randomUUID()}`;
      const priorScheduleId = `sched_replace_old_${crypto.randomUUID()}`;
      const newScheduleId = `sched_replace_new_${crypto.randomUUID()}`;
      const priorScheduledChangeId = crypto.randomUUID();
      const periodEndSeconds = Math.floor(Date.parse('2027-12-10T08:50:43.000Z') / 1000);

      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: stripeSubId,
        status: 'active',
        items: { data: [{ current_period_end: periodEndSeconds }] },
      });
      stripeMock.subscriptionSchedules.release.mockResolvedValue({});
      stripeMock.subscriptionSchedules.create.mockResolvedValue({
        id: newScheduleId,
        phases: [{ start_date: periodEndSeconds - 31_536_000 }],
        current_phase: { start_date: periodEndSeconds - 31_536_000 },
      });
      stripeMock.subscriptionSchedules.update.mockResolvedValue({
        id: newScheduleId,
        status: 'active',
      });
      stripeMock.invoices.update.mockResolvedValue({});
      stripeMock.invoices.voidInvoice.mockResolvedValue({});
      stripeMock.invoices.list.mockImplementation(async (params: { status?: string }) => {
        if (params.status === 'draft') {
          return { data: [{ id: 'in_replace_draft', status: 'draft' }], has_more: false };
        }
        if (params.status === 'uncollectible') {
          return {
            data: [
              {
                id: 'in_replace_uncollectible',
                status: 'uncollectible',
                parent: {
                  subscription_details: {
                    metadata: {
                      type: 'kilo-pass',
                      kiloUserId: 'ignored',
                      tier: KiloPassTier.Tier49,
                      cadence: KiloPassCadence.Yearly,
                      kiloPassScheduledChangeId: priorScheduledChangeId,
                    },
                  },
                },
              },
            ],
            has_more: false,
          };
        }
        return { data: [], has_more: false };
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-replace-effective-draft@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: stripeSubId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        nextYearlyIssueAt: '2026-12-10T08:50:43.000Z',
      });
      await db.insert(kilo_pass_scheduled_changes).values({
        id: priorScheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: priorScheduleId,
        effective_at: '2026-12-10T08:50:43.000Z',
        status: KiloPassScheduledChangeStatus.Active,
      });

      await (
        await createCallerForUser(user.id)
      ).kiloPass.scheduleChange({
        targetTier: KiloPassTier.Tier19,
        targetCadence: KiloPassCadence.Yearly,
      });

      expect(stripeMock.invoices.update).toHaveBeenCalledWith('in_replace_draft', {
        auto_advance: false,
      });
      expect(stripeMock.invoices.voidInvoice).toHaveBeenCalledWith('in_replace_uncollectible');
      expect(stripeMock.subscriptionSchedules.release).toHaveBeenCalledWith(priorScheduleId);
    });

    it('refuses replacing an already-effective scheduled change if the invoice settles during abandon', async () => {
      freezeKiloPassClock('2026-12-10T09:50:00.000Z');
      const stripeMock = getStripeMock();
      const stripeSubId = `sub_replace_settled_${crypto.randomUUID()}`;
      const priorScheduleId = `sched_replace_settled_${crypto.randomUUID()}`;
      const priorScheduledChangeId = crypto.randomUUID();
      const periodEndSeconds = Math.floor(Date.parse('2027-12-10T08:50:43.000Z') / 1000);

      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: stripeSubId,
        status: 'active',
        items: { data: [{ current_period_end: periodEndSeconds }] },
      });
      stripeMock.invoices.voidInvoice.mockRejectedValue(new Error('Invoice is already paid'));
      stripeMock.invoices.retrieve.mockResolvedValue({ id: 'in_raced_open', status: 'paid' });

      let paidCheckCount = 0;
      stripeMock.invoices.list.mockImplementation(async (params: { status?: string }) => {
        if (params.status === 'open') {
          return { data: [{ id: 'in_raced_open', status: 'open' }], has_more: false };
        }
        if (params.status === 'paid') {
          paidCheckCount += 1;
          if (paidCheckCount === 1) {
            return { data: [], has_more: false };
          }
          return {
            data: [
              {
                id: 'in_raced_open',
                status: 'paid',
                parent: {
                  subscription_details: {
                    metadata: {
                      type: 'kilo-pass',
                      kiloUserId: 'ignored',
                      tier: KiloPassTier.Tier49,
                      cadence: KiloPassCadence.Yearly,
                      kiloPassScheduledChangeId: priorScheduledChangeId,
                    },
                  },
                },
              },
            ],
            has_more: false,
          };
        }
        return { data: [], has_more: false };
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-replace-settled-race@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: stripeSubId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        nextYearlyIssueAt: '2026-12-10T08:50:43.000Z',
      });
      await db.insert(kilo_pass_scheduled_changes).values({
        id: priorScheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: priorScheduleId,
        effective_at: '2026-12-10T08:50:43.000Z',
        status: KiloPassScheduledChangeStatus.Active,
      });

      await expect(
        (await createCallerForUser(user.id)).kiloPass.scheduleChange({
          targetTier: KiloPassTier.Tier19,
          targetCadence: KiloPassCadence.Yearly,
        })
      ).rejects.toThrow(
        'Scheduled change has already been paid and cannot be replaced until processed.'
      );
      expect(stripeMock.subscriptionSchedules.release).not.toHaveBeenCalled();
    });

    it('advances stale past next_yearly_issue_at to the next future refill when replacing an effective unpaid yearly change with an uptier', async () => {
      freezeKiloPassClock('2026-12-10T08:55:00.000Z');
      const stripeMock = getStripeMock();
      const stripeSubId = `sub_replace_uptier_${crypto.randomUUID()}`;
      const priorScheduleId = `sched_replace_uptier_old_${crypto.randomUUID()}`;
      const newScheduleId = `sched_replace_uptier_new_${crypto.randomUUID()}`;
      const periodEndSeconds = Math.floor(Date.parse('2027-12-10T08:50:43.000Z') / 1000);

      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: stripeSubId,
        status: 'active',
        items: { data: [{ current_period_end: periodEndSeconds }] },
      });
      stripeMock.subscriptionSchedules.release.mockResolvedValue({});
      stripeMock.subscriptionSchedules.create.mockResolvedValue({
        id: newScheduleId,
        phases: [{ start_date: periodEndSeconds - 31_536_000 }],
        current_phase: { start_date: periodEndSeconds - 31_536_000 },
      });
      stripeMock.subscriptionSchedules.update.mockResolvedValue({
        id: newScheduleId,
        status: 'active',
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-replace-uptier-future@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: stripeSubId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        // Cron deliberately left next_yearly_issue_at at the past effective_at during deferral.
        nextYearlyIssueAt: '2026-12-10T08:50:43.000Z',
      });
      await db.insert(kilo_pass_scheduled_changes).values({
        id: crypto.randomUUID(),
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: priorScheduleId,
        effective_at: '2026-12-10T08:50:43.000Z',
        status: KiloPassScheduledChangeStatus.Active,
      });

      await (
        await createCallerForUser(user.id)
      ).kiloPass.scheduleChange({
        targetTier: KiloPassTier.Tier199,
        targetCadence: KiloPassCadence.Yearly,
      });

      const updateCall = stripeMock.subscriptionSchedules.update.mock.calls[0];
      const updateArgs = updateCall?.[1];
      const newPhase = updateArgs?.phases?.[1];
      const expectedFutureUnix = Math.floor(Date.parse('2027-01-10T08:50:43.000Z') / 1000);
      expect(newPhase?.start_date).toBe(expectedFutureUnix);
    });
  });

  describe('cancelScheduledChange', () => {
    it('releases the Stripe schedule and deletes the scheduled change row', async () => {
      const stripeMock = getStripeMock();
      stripeMock.subscriptionSchedules.release.mockResolvedValue({});

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-scheduled-change@example.com',
      });

      const stripeSubId = `sub_cancel_scheduled_${Math.random()}`;
      const scheduleId = `sched_cancel_${Math.random()}`;

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        current_streak_months: 1,
        started_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
        ended_at: null,
        next_yearly_issue_at: null,
      });

      const [pending] = await db
        .insert(kilo_pass_scheduled_changes)
        .values({
          id: crypto.randomUUID(),
          kilo_user_id: user.id,
          stripe_subscription_id: stripeSubId,
          from_tier: KiloPassTier.Tier19,
          from_cadence: KiloPassCadence.Monthly,
          to_tier: KiloPassTier.Tier49,
          to_cadence: KiloPassCadence.Yearly,
          stripe_schedule_id: scheduleId,
          effective_at: new Date('2026-02-01T00:00:00.000Z').toISOString(),
          status: KiloPassScheduledChangeStatus.NotStarted,
        })
        .returning({ id: kilo_pass_scheduled_changes.id });

      expect(pending).toBeTruthy();
      if (!pending) throw new Error('Expected pending scheduled change row to be inserted');

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.cancelScheduledChange();
      expect(result).toEqual({ success: true });

      expect(stripeMock.subscriptionSchedules.release).toHaveBeenCalledWith(scheduleId);

      const updated = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, pending.id),
      });

      // releaseScheduledChangeForSubscription synchronously soft-deletes the row and marks it
      // Released before releasing the Stripe schedule.
      expect(updated?.status).toBe(KiloPassScheduledChangeStatus.Released);
      expect(updated?.deleted_at).not.toBeNull();
    });

    it('reconciles and succeeds when Stripe reports the schedule was already released', async () => {
      const stripeMock = getStripeMock();
      stripeMock.subscriptionSchedules.release.mockRejectedValue(
        new Error('The subscription schedule is already released')
      );
      stripeMock.subscriptionSchedules.retrieve.mockResolvedValue({
        status: 'released',
      });
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-already-released@example.com',
      });
      const stripeSubId = `sub_cancel_released_${crypto.randomUUID()}`;
      const scheduleId = `sched_cancel_released_${crypto.randomUUID()}`;
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });
      const scheduledChangeId = crypto.randomUUID();
      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Monthly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Monthly,
        stripe_schedule_id: scheduleId,
        effective_at: '2026-08-01T00:00:00.000Z',
        status: KiloPassScheduledChangeStatus.Active,
      });

      const result = await (await createCallerForUser(user.id)).kiloPass.cancelScheduledChange();

      expect(result).toEqual({ success: true });
      expect(stripeMock.subscriptionSchedules.retrieve).toHaveBeenCalledWith(scheduleId);
      const row = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
      });
      expect(row?.status).toBe(KiloPassScheduledChangeStatus.Released);
      expect(row?.deleted_at).not.toBeNull();
    });

    it('restores the pending row when release fails and Stripe remains active', async () => {
      const stripeMock = getStripeMock();
      stripeMock.subscriptionSchedules.release.mockRejectedValue(new Error('Stripe unavailable'));
      stripeMock.subscriptionSchedules.retrieve.mockResolvedValue({
        status: 'active',
      });
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-still-active@example.com',
      });
      const stripeSubId = `sub_cancel_active_${crypto.randomUUID()}`;
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });
      const scheduledChangeId = crypto.randomUUID();
      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Monthly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Monthly,
        stripe_schedule_id: `sched_cancel_active_${crypto.randomUUID()}`,
        effective_at: '2026-08-01T00:00:00.000Z',
        status: KiloPassScheduledChangeStatus.Active,
      });

      await expect(
        (await createCallerForUser(user.id)).kiloPass.cancelScheduledChange()
      ).rejects.toThrow('Stripe unavailable');
      const row = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
      });
      expect(row?.status).toBe(KiloPassScheduledChangeStatus.Active);
      expect(row?.deleted_at).toBeNull();
    });

    it('rejects active Google Play subscriptions without releasing a Stripe schedule', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-scheduled-google-play@example.com',
        stripe_customer_id: 'cus_google_play_cancel_schedule',
      });
      await insertSubscription({
        kiloUserId: user.id,
        paymentProvider: KiloPassPaymentProvider.GooglePlay,
        providerSubscriptionId: 'google-play-original-cancel-schedule',
        stripeSubscriptionId: null,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.cancelScheduledChange()).rejects.toThrow(
        'Manage this Kilo Pass subscription through the mobile app store.'
      );
      expectNoStripeManagementCalls(stripeMock);
    });

    it('abandons collectible draft/open invoices before releasing when effective_at has passed', async () => {
      freezeKiloPassClock('2026-12-10T08:55:00.000Z');
      const stripeMock = getStripeMock();
      stripeMock.subscriptionSchedules.release.mockResolvedValue({});
      stripeMock.invoices.update.mockResolvedValue({});
      stripeMock.invoices.voidInvoice.mockResolvedValue({});
      stripeMock.invoices.list.mockImplementation(async (params: { status?: string }) => {
        if (params.status === 'draft') {
          return { data: [{ id: 'in_draft_upgrade', status: 'draft' }], has_more: false };
        }
        if (params.status === 'open') {
          return { data: [{ id: 'in_open_upgrade', status: 'open' }], has_more: false };
        }
        return { data: [], has_more: false };
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-effective-draft@example.com',
      });
      const stripeSubId = `sub_cancel_draft_${crypto.randomUUID()}`;
      const scheduleId = `sched_cancel_draft_${crypto.randomUUID()}`;
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: stripeSubId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        nextYearlyIssueAt: '2026-12-10T08:50:43.000Z',
      });
      await db.insert(kilo_pass_scheduled_changes).values({
        id: crypto.randomUUID(),
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: scheduleId,
        effective_at: '2026-12-10T08:50:43.000Z',
        status: KiloPassScheduledChangeStatus.Active,
      });

      const result = await (await createCallerForUser(user.id)).kiloPass.cancelScheduledChange();
      expect(result).toEqual({ success: true });
      expect(stripeMock.invoices.update).toHaveBeenCalledWith('in_draft_upgrade', {
        auto_advance: false,
      });
      expect(stripeMock.invoices.voidInvoice).toHaveBeenCalledWith('in_open_upgrade');
      expect(stripeMock.subscriptionSchedules.release).toHaveBeenCalledWith(scheduleId);
    });

    it('refuses cancelScheduledChange when effective_at has passed and the scheduled change invoice is already paid', async () => {
      freezeKiloPassClock('2026-12-10T09:52:00.000Z');
      const stripeMock = getStripeMock();
      const scheduledChangeId = crypto.randomUUID();
      stripeMock.invoices.list.mockImplementation(async (params: { status?: string }) => {
        if (params.status === 'paid') {
          return {
            data: [
              {
                id: 'in_already_paid_upgrade',
                status: 'paid',
                parent: {
                  subscription_details: {
                    metadata: {
                      type: 'kilo-pass',
                      kiloUserId: 'ignored-user',
                      tier: KiloPassTier.Tier49,
                      cadence: KiloPassCadence.Yearly,
                      kiloPassScheduledChangeId: scheduledChangeId,
                    },
                  },
                },
              },
            ],
            has_more: false,
          };
        }
        return { data: [], has_more: false };
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-already-paid@example.com',
      });
      const stripeSubId = `sub_cancel_paid_${crypto.randomUUID()}`;
      const scheduleId = `sched_cancel_paid_${crypto.randomUUID()}`;
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: stripeSubId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        nextYearlyIssueAt: '2026-12-10T08:50:43.000Z',
      });
      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: scheduleId,
        effective_at: '2026-12-10T08:50:43.000Z',
        status: KiloPassScheduledChangeStatus.Active,
      });

      await expect(
        (await createCallerForUser(user.id)).kiloPass.cancelScheduledChange()
      ).rejects.toThrow('Scheduled change has already been paid and cannot be canceled.');
      expect(stripeMock.subscriptionSchedules.release).not.toHaveBeenCalled();

      const row = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
      });
      expect(row?.deleted_at).toBeNull();
    });

    it('paginates Stripe paid invoice lookups past page 1 before allowing cancelScheduledChange', async () => {
      freezeKiloPassClock('2026-12-10T09:52:00.000Z');
      const stripeMock = getStripeMock();
      const scheduledChangeId = crypto.randomUUID();
      stripeMock.invoices.list.mockImplementation(
        async (params: { status?: string; starting_after?: string }) => {
          if (params.status === 'paid' && !params.starting_after) {
            return {
              data: [{ id: 'in_page1_unrelated', status: 'paid', metadata: {} }],
              has_more: true,
            };
          }
          if (params.status === 'paid' && params.starting_after === 'in_page1_unrelated') {
            return {
              data: [
                {
                  id: 'in_page2_paid_upgrade',
                  status: 'paid',
                  parent: {
                    subscription_details: {
                      metadata: {
                        type: 'kilo-pass',
                        kiloUserId: 'ignored',
                        tier: KiloPassTier.Tier49,
                        cadence: KiloPassCadence.Yearly,
                        kiloPassScheduledChangeId: scheduledChangeId,
                      },
                    },
                  },
                },
              ],
              has_more: false,
            };
          }
          return { data: [], has_more: false };
        }
      );

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-cancel-paginated-paid@example.com',
      });
      const stripeSubId = `sub_cancel_page2_${crypto.randomUUID()}`;
      const scheduleId = `sched_cancel_page2_${crypto.randomUUID()}`;
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: stripeSubId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        nextYearlyIssueAt: '2026-12-10T08:50:43.000Z',
      });
      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: scheduleId,
        effective_at: '2026-12-10T08:50:43.000Z',
        status: KiloPassScheduledChangeStatus.Active,
      });

      await expect(
        (await createCallerForUser(user.id)).kiloPass.cancelScheduledChange()
      ).rejects.toThrow('Scheduled change has already been paid and cannot be canceled.');
      expect(stripeMock.subscriptionSchedules.release).not.toHaveBeenCalled();
    });
  });

  describe('getBillingHistory', () => {
    it('returns empty entries when user has no kilo pass subscription', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-billing-history-no-sub@example.com',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getBillingHistory({});

      expect(result).toEqual({ entries: [], hasMore: false, cursor: null });
    });

    it('rejects active Google Play subscriptions without listing Stripe invoices', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-billing-history-google-play@example.com',
        stripe_customer_id: 'cus_google_play_billing_history',
      });
      await insertSubscription({
        kiloUserId: user.id,
        paymentProvider: KiloPassPaymentProvider.GooglePlay,
        providerSubscriptionId: 'google-play-original-billing-history',
        stripeSubscriptionId: null,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.getBillingHistory({})).rejects.toThrow(
        'Manage this Kilo Pass subscription through the mobile app store.'
      );
      expectNoStripeManagementCalls(stripeMock);
    });

    it('rejects active App Store subscriptions without listing Stripe invoices', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-billing-history-app-store@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        paymentProvider: KiloPassPaymentProvider.AppStore,
        providerSubscriptionId: 'app-store-original-billing-history',
        stripeSubscriptionId: null,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.kiloPass.getBillingHistory({})).rejects.toThrow(
        'Manage this Kilo Pass subscription through the mobile app store.'
      );
      expectNoStripeManagementCalls(stripeMock);
    });

    it('returns mapped invoices scoped to the kilo pass subscription', async () => {
      const stripeMock = getStripeMock();
      const invoiceCreatedTs = Math.floor(Date.now() / 1000) - 86400;
      stripeMock.invoices.list.mockResolvedValue({
        data: [
          {
            id: 'in_test_1',
            created: invoiceCreatedTs,
            amount_due: 1900,
            billing_reason: 'subscription_cycle',
            currency: 'usd',
            status: 'paid',
            hosted_invoice_url: 'https://stripe.example.test/invoice/1',
            invoice_pdf: 'https://stripe.example.test/invoice/1.pdf',
            lines: {
              data: [
                {
                  description: 'Kilo Pass Tier 19',
                  pricing: { price_details: { price: 'price_test_tier_19_monthly' } },
                },
              ],
            },
          },
        ],
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-billing-history-ok@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_billing_history_test',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getBillingHistory({});

      expect(stripeMock.invoices.list).toHaveBeenCalledWith(
        expect.objectContaining({ subscription: 'sub_billing_history_test' })
      );
      expect(result.entries).toHaveLength(1);
      const entry = result.entries[0];
      if (!entry) throw new Error('Expected at least one billing history entry');
      expect(entry.kind).toBe('stripe');
      if (entry.kind !== 'stripe') throw new Error('Expected stripe entry');
      expect(entry.id).toBe('in_test_1');
      expect(entry.amountCents).toBe(1900);
      expect(entry.currency).toBe('usd');
      expect(entry.status).toBe('paid');
      expect(entry.line).toEqual({ kind: 'renewal', tier: 'tier_19' });
      expect(result.hasMore).toBe(false);
      expect(result.cursor).toBeNull();
    });

    it('lists the invoices of a canceled pass', async () => {
      const stripeMock = getStripeMock();
      const invoiceCreatedTs = Math.floor(Date.now() / 1000) - 86400;
      stripeMock.invoices.list.mockResolvedValue({
        data: [
          {
            id: 'in_canceled_1',
            created: invoiceCreatedTs,
            amount_due: 4900,
            billing_reason: 'subscription_create',
            currency: 'usd',
            status: 'paid',
            hosted_invoice_url: 'https://stripe.example.test/invoice/canceled',
            invoice_pdf: 'https://stripe.example.test/invoice/canceled.pdf',
            lines: {
              data: [
                {
                  description: 'Kilo Pass Tier 49',
                  pricing: { price_details: { price: 'price_test_tier_49_monthly' } },
                },
              ],
            },
          },
        ],
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-billing-history-canceled@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_ended_history_test',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'canceled',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getBillingHistory({});

      // A lapsed pass keeps its receipts, so the read still answers for it.
      expect(stripeMock.invoices.list).toHaveBeenCalledWith(
        expect.objectContaining({ subscription: 'sub_ended_history_test' })
      );
      expect(result.entries).toHaveLength(1);
      const entry = result.entries[0];
      if (!entry) throw new Error('Expected at least one billing history entry');
      expect(entry.kind).toBe('stripe');
      if (entry.kind !== 'stripe') throw new Error('Expected stripe entry');
      expect(entry.id).toBe('in_canceled_1');
      expect(entry.amountCents).toBe(4900);
      expect(entry.currency).toBe('usd');
      expect(entry.status).toBe('paid');
      expect(entry.line).toEqual({ kind: 'initial', tier: 'tier_49' });
      expect(result.hasMore).toBe(false);
      expect(result.cursor).toBeNull();
    });

    it('maps a zero-amount first invoice to a trial line', async () => {
      const stripeMock = getStripeMock();
      const invoiceCreatedTs = Math.floor(Date.now() / 1000) - 86400;
      stripeMock.invoices.list.mockResolvedValue({
        data: [
          {
            id: 'in_trial_1',
            created: invoiceCreatedTs,
            amount_due: 0,
            subtotal: 0,
            billing_reason: 'subscription_create',
            currency: 'usd',
            status: 'paid',
            hosted_invoice_url: 'https://stripe.example.test/invoice/trial',
            invoice_pdf: 'https://stripe.example.test/invoice/trial.pdf',
            lines: {
              data: [
                {
                  description: 'Free trial for 1 × Kilo Pass (Pro)',
                  pricing: { price_details: { price: 'price_test_tier_49_monthly' } },
                },
              ],
            },
          },
        ],
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-billing-history-trial@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_trial_history_test',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getBillingHistory({});

      expect(result.entries).toHaveLength(1);
      const entry = result.entries[0];
      if (!entry) throw new Error('Expected at least one billing history entry');
      if (entry.kind !== 'stripe') throw new Error('Expected stripe entry');
      expect(entry.id).toBe('in_trial_1');
      expect(entry.amountCents).toBe(0);
      expect(entry.line).toEqual({ kind: 'trial', tier: 'tier_49' });
    });

    it('maps a promotion-covered first invoice to an initial line', async () => {
      const stripeMock = getStripeMock();
      const invoiceCreatedTs = Math.floor(Date.now() / 1000) - 86400;
      stripeMock.invoices.list.mockResolvedValue({
        data: [
          {
            id: 'in_promo_1',
            created: invoiceCreatedTs,
            amount_due: 0,
            subtotal: 4900,
            billing_reason: 'subscription_create',
            currency: 'usd',
            status: 'paid',
            hosted_invoice_url: 'https://stripe.example.test/invoice/promo',
            invoice_pdf: 'https://stripe.example.test/invoice/promo.pdf',
            lines: {
              data: [
                {
                  description: 'Kilo Pass subscription (tier_49) with a 100% off promotion code',
                  pricing: { price_details: { price: 'price_test_tier_49_monthly' } },
                },
              ],
            },
          },
        ],
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-billing-history-promo@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_promo_history_test',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getBillingHistory({});

      expect(result.entries).toHaveLength(1);
      const entry = result.entries[0];
      if (!entry) throw new Error('Expected at least one billing history entry');
      if (entry.kind !== 'stripe') throw new Error('Expected stripe entry');
      expect(entry.id).toBe('in_promo_1');
      expect(entry.amountCents).toBe(0);
      expect(entry.line).toEqual({ kind: 'initial', tier: 'tier_49' });
    });
  });

  describe('getCreditHistory', () => {
    async function insertAuditLinkedBaseTopUp(params: {
      userId: string;
      subscriptionId: string;
      id: string;
      amountMicrodollars: number;
      description: string;
      createdAt: string;
    }): Promise<void> {
      await db.insert(credit_transactions).values({
        id: params.id,
        kilo_user_id: params.userId,
        is_free: false,
        amount_microdollars: params.amountMicrodollars,
        stripe_payment_id: `kilo-pass-base-upgrade-topup:${params.id}`,
        description: params.description,
        created_at: params.createdAt,
      });
      await db.insert(kilo_pass_audit_log).values({
        action: KiloPassAuditLogAction.BaseCreditsIssued,
        result: KiloPassAuditLogResult.Success,
        kilo_user_id: params.userId,
        kilo_pass_subscription_id: params.subscriptionId,
        related_credit_transaction_id: params.id,
      });
    }
    it('returns issuance items for the current subscription', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-credit-history-ok@example.com',
      });

      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_credit_history',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      await insertBaseCreditsIssuance({ subscriptionId, kiloUserId: user.id });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getCreditHistory({});

      expect(result.entries.length).toBeGreaterThanOrEqual(1);
      const entry = result.entries[0];
      if (!entry) throw new Error('Expected at least one credit history entry');
      expect(entry.kind).toBe('base');
      expect(entry.amountUsd).toBe(10);
    });

    it('returns issuance items for a canceled pass', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-credit-history-canceled@example.com',
      });

      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_ended_history_credit_test',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'canceled',
      });

      await insertBaseCreditsIssuance({ subscriptionId, kiloUserId: user.id });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getCreditHistory({});

      // A lapsed pass keeps the credits it issued, so the ledger still answers.
      expect(result.entries.length).toBeGreaterThanOrEqual(1);
      const entry = result.entries[0];
      if (!entry) throw new Error('Expected at least one credit history entry');
      expect(entry.kind).toBe('base');
      expect(entry.amountUsd).toBe(10);
    });

    it('returns the full same-period App Store upgrade ledger history', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-credit-history-app-store-upgrade@example.com',
      });
      const providerSubscriptionId = 'orig_credit_history_current_upgrade';
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: null,
        paymentProvider: KiloPassPaymentProvider.AppStore,
        providerSubscriptionId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      await db.insert(kilo_pass_store_purchases).values([
        {
          kilo_pass_subscription_id: subscriptionId,
          kilo_user_id: user.id,
          payment_provider: KiloPassPaymentProvider.AppStore,
          product_id: 'kilo_pass_tier_19_monthly',
          provider_subscription_id: providerSubscriptionId,
          provider_transaction_id: 'tx_history_upgrade_original',
          provider_original_transaction_id: providerSubscriptionId,
          app_account_token: user.app_store_account_token,
          environment: 'Sandbox',
          purchased_at: '2026-05-01T00:00:00.000Z',
          expires_at: '2026-05-31T00:00:00.000Z',
          raw_payload_json: {},
        },
        {
          kilo_pass_subscription_id: subscriptionId,
          kilo_user_id: user.id,
          payment_provider: KiloPassPaymentProvider.AppStore,
          product_id: 'kilo_pass_tier_49_monthly',
          provider_subscription_id: providerSubscriptionId,
          provider_transaction_id: 'tx_history_upgrade_current',
          provider_original_transaction_id: providerSubscriptionId,
          app_account_token: user.app_store_account_token,
          environment: 'Sandbox',
          purchased_at: '2026-05-16T00:00:00.000Z',
          expires_at: '2026-06-16T00:00:00.000Z',
          raw_payload_json: {},
        },
      ]);

      const creditRows = await db
        .insert(credit_transactions)
        .values([
          {
            id: crypto.randomUUID(),
            kilo_user_id: user.id,
            amount_microdollars: 19_000_000,
            is_free: false,
            description: 'Kilo Pass base credits (tier_19, monthly)',
            stripe_payment_id: 'kilo-pass:app_store:tx_history_upgrade_original',
            created_at: '2026-05-01T00:00:00.000Z',
          },
          {
            id: crypto.randomUUID(),
            kilo_user_id: user.id,
            amount_microdollars: -9_500_000,
            is_free: false,
            description: 'Kilo Pass upgrade refund clawback (tier_19)',
            credit_category: 'kilo-pass-upgrade-refund:app_store:tx_history_upgrade_current',
            created_at: '2026-05-16T00:00:00.000Z',
          },
          {
            id: crypto.randomUUID(),
            kilo_user_id: user.id,
            amount_microdollars: -9_500_000,
            is_free: true,
            description: 'Kilo Pass upgrade bonus clawback',
            credit_category:
              'kilo-pass-upgrade-bonus-reversal:app_store:tx_history_upgrade_current:bonus:item_bonus',
            created_at: '2026-05-16T00:00:01.000Z',
          },
          {
            id: crypto.randomUUID(),
            kilo_user_id: user.id,
            amount_microdollars: -4_750_000,
            is_free: true,
            description: 'Kilo Pass upgrade promo clawback',
            credit_category:
              'kilo-pass-upgrade-bonus-reversal:app_store:tx_history_upgrade_current:promo_first_month_50pct:item_promo',
            created_at: '2026-05-16T00:00:02.000Z',
          },
          {
            id: crypto.randomUUID(),
            kilo_user_id: user.id,
            amount_microdollars: -99_000_000,
            is_free: false,
            description: 'Unrelated upgrade refund clawback',
            credit_category: 'kilo-pass-upgrade-refund:app_store:tx_history_unrelated',
            created_at: '2026-05-16T00:00:03.000Z',
          },
          {
            id: crypto.randomUUID(),
            kilo_user_id: user.id,
            amount_microdollars: 49_000_000,
            is_free: false,
            description: 'Kilo Pass upgrade base credits (tier_49, monthly)',
            credit_category: 'kilo-pass-upgrade-base:app_store:tx_history_upgrade_current',
            created_at: '2026-05-16T00:00:04.000Z',
          },
        ])
        .returning({ id: credit_transactions.id });
      const [oldBaseCredit, , , , , upgradedBaseCredit] = creditRows;

      if (!oldBaseCredit) {
        throw new Error('Expected old base credit transaction');
      }
      if (!upgradedBaseCredit) {
        throw new Error('Expected upgraded base credit transaction');
      }

      const [issuance] = await db
        .insert(kilo_pass_issuances)
        .values({
          kilo_pass_subscription_id: subscriptionId,
          issue_month: '2026-05-01',
          source: KiloPassIssuanceSource.AppStoreTransaction,
          created_at: '2026-05-01T00:00:00.000Z',
        })
        .returning({ id: kilo_pass_issuances.id });

      if (!issuance) {
        throw new Error('Expected issuance row');
      }

      await db.insert(kilo_pass_issuance_items).values({
        kilo_pass_issuance_id: issuance.id,
        kind: KiloPassIssuanceItemKind.Base,
        credit_transaction_id: upgradedBaseCredit.id,
        amount_usd: 49,
        bonus_percent_applied: null,
        created_at: '2026-05-16T00:00:01.000Z',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getCreditHistory({});

      expect(result.entries.map(entry => entry.description)).toEqual([
        'Kilo Pass upgrade base credits (tier_49, monthly)',
        'Kilo Pass upgrade promo clawback',
        'Kilo Pass upgrade bonus clawback',
        'Kilo Pass upgrade refund clawback (tier_19)',
        'Kilo Pass base credits (tier_19, monthly)',
      ]);
      expect(
        result.entries.map(entry => ({
          amountUsd: entry.amountUsd,
          kind: entry.kind,
        }))
      ).toEqual([
        { amountUsd: 49, kind: KiloPassIssuanceItemKind.Base },
        {
          amountUsd: -4.75,
          kind: KiloPassIssuanceItemKind.PromoFirstMonth50Pct,
        },
        { amountUsd: -9.5, kind: KiloPassIssuanceItemKind.Bonus },
        { amountUsd: -9.5, kind: KiloPassIssuanceItemKind.Base },
        { amountUsd: 19, kind: KiloPassIssuanceItemKind.Base },
      ]);
    });

    it('includes audit-linked Stripe base upgrade top-ups as distinct rows with their own description and expiry', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-history-base-topup@example.com',
      });
      const stripeSubId = `sub_history_topup_${crypto.randomUUID()}`;
      const [subscription] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Yearly,
          status: 'active',
          cancel_at_period_end: false,
          current_streak_months: 1,
          started_at: '2026-10-10T08:50:43.000Z',
          next_yearly_issue_at: '2027-01-10T08:50:43.000Z',
        })
        .returning({ id: kilo_pass_subscriptions.id });
      if (!subscription) throw new Error('Expected subscription');

      const [issuance] = await db
        .insert(kilo_pass_issuances)
        .values({
          kilo_pass_subscription_id: subscription.id,
          issue_month: '2026-12-01',
          source: KiloPassIssuanceSource.StripeInvoice,
          stripe_invoice_id: `in_history_topup_${crypto.randomUUID()}`,
        })
        .returning({ id: kilo_pass_issuances.id });
      if (!issuance) throw new Error('Expected issuance');

      const [cronBaseCredit] = await db
        .insert(credit_transactions)
        .values({
          kilo_user_id: user.id,
          is_free: false,
          amount_microdollars: 19_000_000,
          stripe_payment_id: `kilo-pass-yearly-base:${subscription.id}:2026-12-01`,
          description: 'Kilo Pass monthly base credits (tier19, yearly)',
          expiry_date: null,
          created_at: '2026-12-10T09:00:00.000Z',
          original_baseline_microdollars_used: 0,
        })
        .returning({ id: credit_transactions.id });
      if (!cronBaseCredit) throw new Error('Expected cronBaseCredit');

      await db.insert(kilo_pass_issuance_items).values({
        kilo_pass_issuance_id: issuance.id,
        kind: KiloPassIssuanceItemKind.Base,
        credit_transaction_id: cronBaseCredit.id,
        amount_usd: 19,
        created_at: '2026-12-10T09:00:00.000Z',
      });

      const [topUpCredit] = await db
        .insert(credit_transactions)
        .values({
          kilo_user_id: user.id,
          is_free: false,
          amount_microdollars: 30_000_000,
          stripe_payment_id: `kilo-pass-base-upgrade-topup:in_history_${crypto.randomUUID()}:2026-12-01`,
          description: 'Kilo Pass base credit top-up (tier49, yearly, 2026-12-01)',
          paid_credit_policy: 'one_year',
          expiry_date: '2027-12-11T09:00:00.000Z',
          created_at: '2026-12-11T09:00:00.000Z',
          original_baseline_microdollars_used: 0,
        })
        .returning({ id: credit_transactions.id });
      if (!topUpCredit) throw new Error('Expected topUpCredit');

      await db.insert(kilo_pass_audit_log).values({
        action: KiloPassAuditLogAction.BaseCreditsIssued,
        result: KiloPassAuditLogResult.Success,
        kilo_user_id: user.id,
        kilo_pass_subscription_id: subscription.id,
        stripe_subscription_id: stripeSubId,
        related_credit_transaction_id: topUpCredit.id,
        related_monthly_issuance_id: issuance.id,
        payload_json: { kind: 'base_upgrade_topup' },
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getCreditHistory({});

      expect(result.entries).toHaveLength(2);
      expect(result.entries[0]).toMatchObject({
        amountUsd: 30,
        kind: KiloPassIssuanceItemKind.Base,
        description: 'Kilo Pass base credit top-up (tier49, yearly, 2026-12-01)',
      });
      expect(new Date(result.entries[0]?.expiryDate ?? '').toISOString()).toBe(
        '2027-12-11T09:00:00.000Z'
      );
      expect(result.entries[1]).toMatchObject({
        amountUsd: 19,
        kind: KiloPassIssuanceItemKind.Base,
        description: 'Kilo Pass monthly base credits (tier19, yearly)',
        expiryDate: null,
      });
    });

    it('keyset-pages mixed issuance and audit top-up rows across tied timestamps and concurrent head inserts', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-credit-history-keyset@example.com',
      });
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_credit_history_keyset',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const issuanceItemIds = {
        base: '00000000-0000-4000-8000-000000000001',
        bonus: '00000000-0000-4000-8000-000000000002',
      };
      const issuanceTransactionIds = {
        base: '00000000-0000-4000-8000-000000000011',
        bonus: '00000000-0000-4000-8000-000000000012',
      };
      const topUpIds = {
        tiedWithBonus: '00000000-0000-4000-8000-000000000003',
        olderTieHigh: '00000000-0000-4000-8000-000000000005',
        olderTieLow: '00000000-0000-4000-8000-000000000004',
        newerHead: '00000000-0000-4000-8000-000000000006',
      };

      const [issuance] = await db
        .insert(kilo_pass_issuances)
        .values({
          kilo_pass_subscription_id: subscriptionId,
          issue_month: '2026-05-01',
          source: KiloPassIssuanceSource.StripeInvoice,
          stripe_invoice_id: 'in_test_credit_history_keyset',
          created_at: '2026-05-01T00:00:00.000Z',
        })
        .returning({ id: kilo_pass_issuances.id });
      if (!issuance) throw new Error('Expected issuance');

      await db.insert(credit_transactions).values([
        {
          id: issuanceTransactionIds.base,
          kilo_user_id: user.id,
          amount_microdollars: 10_000_000,
          is_free: false,
          description: 'Kilo Pass base credits (keyset)',
          created_at: '2026-05-01T00:00:02.000001Z',
        },
        {
          id: issuanceTransactionIds.bonus,
          kilo_user_id: user.id,
          amount_microdollars: 5_000_000,
          is_free: true,
          description: 'Kilo Pass bonus credits (keyset)',
          created_at: '2026-05-01T00:00:02.000000Z',
        },
      ]);
      await db.insert(kilo_pass_issuance_items).values([
        {
          id: issuanceItemIds.base,
          kilo_pass_issuance_id: issuance.id,
          kind: KiloPassIssuanceItemKind.Base,
          credit_transaction_id: issuanceTransactionIds.base,
          amount_usd: 10,
          created_at: '2026-05-01T00:00:02.000001Z',
        },
        {
          id: issuanceItemIds.bonus,
          kilo_pass_issuance_id: issuance.id,
          kind: KiloPassIssuanceItemKind.Bonus,
          credit_transaction_id: issuanceTransactionIds.bonus,
          amount_usd: 5,
          created_at: '2026-05-01T00:00:02.000000Z',
        },
      ]);

      await insertAuditLinkedBaseTopUp({
        userId: user.id,
        subscriptionId,
        id: topUpIds.tiedWithBonus,
        amountMicrodollars: 3_000_000,
        description: 'Kilo Pass top-up 3',
        createdAt: '2026-05-01T00:00:02.000000Z',
      });
      await insertAuditLinkedBaseTopUp({
        userId: user.id,
        subscriptionId,
        id: topUpIds.olderTieLow,
        amountMicrodollars: 4_000_000,
        description: 'Kilo Pass top-up 4',
        createdAt: '2026-05-01T00:00:01.500000Z',
      });
      await insertAuditLinkedBaseTopUp({
        userId: user.id,
        subscriptionId,
        id: topUpIds.olderTieHigh,
        amountMicrodollars: 5_000_000,
        description: 'Kilo Pass top-up 5',
        createdAt: '2026-05-01T00:00:01.500000Z',
      });

      const caller = await createCallerForUser(user.id);
      const firstPage = await caller.kiloPass.getCreditHistory({ limit: 2 });

      expect(firstPage.entries.map(entry => entry.id)).toEqual([
        issuanceItemIds.base,
        topUpIds.tiedWithBonus,
      ]);
      expect(firstPage.entries.map(entry => entry.amountUsd)).toEqual([10, 3]);
      expect(firstPage.hasMore).toBe(true);
      expect(firstPage.cursor).toContain(`|${topUpIds.tiedWithBonus}`);

      // A newer row lands at the head between requests; keyset paging continues
      // from the cursor row instead of shifting later pages.
      await insertAuditLinkedBaseTopUp({
        userId: user.id,
        subscriptionId,
        id: topUpIds.newerHead,
        amountMicrodollars: 6_000_000,
        description: 'Kilo Pass top-up 6',
        createdAt: '2026-05-01T00:00:03.000000Z',
      });

      const secondPage = await caller.kiloPass.getCreditHistory({
        cursor: firstPage.cursor,
        limit: 2,
      });
      expect(secondPage.entries.map(entry => entry.id)).toEqual([
        issuanceItemIds.bonus,
        topUpIds.olderTieHigh,
      ]);
      expect(secondPage.hasMore).toBe(true);
      expect(secondPage.cursor).toContain(`|${topUpIds.olderTieHigh}`);

      const thirdPage = await caller.kiloPass.getCreditHistory({
        cursor: secondPage.cursor,
        limit: 2,
      });
      expect(thirdPage.entries.map(entry => entry.id)).toEqual([topUpIds.olderTieLow]);
      expect(thirdPage.hasMore).toBe(false);
      expect(thirdPage.cursor).toBeNull();

      expect(
        [...firstPage.entries, ...secondPage.entries, ...thirdPage.entries].map(entry => entry.id)
      ).toEqual([
        issuanceItemIds.base,
        topUpIds.tiedWithBonus,
        issuanceItemIds.bonus,
        topUpIds.olderTieHigh,
        topUpIds.olderTieLow,
      ]);
    });

    it('falls back to the first page for malformed, legacy, and stale cursors', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-credit-history-cursor-fallback@example.com',
      });
      const { id: subscriptionId } = await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_credit_history_cursor_fallback',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const entryIds = {
        newer: '00000000-0000-4000-8000-000000000021',
        older: '00000000-0000-4000-8000-000000000022',
      };
      await insertAuditLinkedBaseTopUp({
        userId: user.id,
        subscriptionId,
        id: entryIds.newer,
        amountMicrodollars: 2_000_000,
        description: 'Kilo Pass top-up newer',
        createdAt: '2026-05-02T00:00:00.000Z',
      });
      await insertAuditLinkedBaseTopUp({
        userId: user.id,
        subscriptionId,
        id: entryIds.older,
        amountMicrodollars: 1_000_000,
        description: 'Kilo Pass top-up older',
        createdAt: '2026-05-01T00:00:00.000Z',
      });

      const caller = await createCallerForUser(user.id);
      const firstPage = await caller.kiloPass.getCreditHistory({});
      expect(firstPage.entries.map(entry => entry.id)).toEqual([entryIds.newer, entryIds.older]);
      expect(firstPage.hasMore).toBe(false);
      expect(firstPage.cursor).toBeNull();

      const cursorCandidates = [
        '1',
        '25',
        'not-a-cursor',
        '2026-05-01 00:00:00+00|not-a-uuid',
        '2026-02-30 00:00:00+00|00000000-0000-4000-8000-000000000023',
        '2030-01-01 00:00:00+00|00000000-0000-4000-8000-000000000023',
      ];
      for (const cursor of cursorCandidates) {
        const page = await caller.kiloPass.getCreditHistory({ cursor });
        expect(page.entries.map(entry => entry.id)).toEqual([entryIds.newer, entryIds.older]);
        expect(page.hasMore).toBe(false);
        expect(page.cursor).toBeNull();
      }
    });
  });

  describe('getReferralRewardSummary', () => {
    it('returns an empty Kilo Pass referral summary without KiloClaw fallback state', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-referral-empty@example.com',
      });
      const caller = await createCallerForUser(user.id);

      const result = await caller.kiloPass.getReferralRewardSummary();

      expect(result).toEqual({
        subscriptionContext: null,
        totals: {
          totalRewards: 0,
          pendingRewards: 0,
          appliedRewards: 0,
          totalRewardAmountUsd: 0,
          pendingRewardAmountUsd: 0,
          appliedRewardAmountUsd: 0,
        },
        referrerCap: {
          grantedRewards: 0,
          limit: 5,
          reached: false,
        },
        rewards: [],
      });
    });

    it('projects subscription context for every subscription state without calling Stripe', async () => {
      const stripeMock = getStripeMock();
      const cases: Array<{
        name: string;
        subscription: Parameters<typeof insertSubscription>[0] | null;
        expected: {
          status: string;
          cadence: KiloPassCadence;
          cancelAtPeriodEnd: boolean;
        } | null;
      }> = [
        {
          name: 'none',
          subscription: null,
          expected: null,
        },
        {
          name: 'active monthly',
          subscription: {
            kiloUserId: '',
            stripeSubscriptionId: 'sub_test_referral_active_monthly',
            tier: KiloPassTier.Tier19,
            cadence: KiloPassCadence.Monthly,
            status: 'active',
            cancelAtPeriodEnd: false,
          },
          expected: {
            status: 'active',
            cadence: KiloPassCadence.Monthly,
            cancelAtPeriodEnd: false,
          },
        },
        {
          name: 'active yearly',
          subscription: {
            kiloUserId: '',
            stripeSubscriptionId: 'sub_test_referral_active_yearly',
            tier: KiloPassTier.Tier49,
            cadence: KiloPassCadence.Yearly,
            status: 'active',
            cancelAtPeriodEnd: false,
          },
          expected: {
            status: 'active',
            cadence: KiloPassCadence.Yearly,
            cancelAtPeriodEnd: false,
          },
        },
        {
          name: 'paused',
          subscription: {
            kiloUserId: '',
            stripeSubscriptionId: 'sub_test_referral_paused',
            tier: KiloPassTier.Tier19,
            cadence: KiloPassCadence.Monthly,
            status: 'paused',
            cancelAtPeriodEnd: false,
          },
          expected: {
            status: 'paused',
            cadence: KiloPassCadence.Monthly,
            cancelAtPeriodEnd: false,
          },
        },
        {
          name: 'canceling',
          subscription: {
            kiloUserId: '',
            stripeSubscriptionId: 'sub_test_referral_canceling',
            tier: KiloPassTier.Tier19,
            cadence: KiloPassCadence.Monthly,
            status: 'active',
            cancelAtPeriodEnd: true,
          },
          expected: {
            status: 'active',
            cadence: KiloPassCadence.Monthly,
            cancelAtPeriodEnd: true,
          },
        },
        {
          name: 'ended',
          subscription: {
            kiloUserId: '',
            stripeSubscriptionId: 'sub_test_referral_ended',
            tier: KiloPassTier.Tier19,
            cadence: KiloPassCadence.Monthly,
            status: 'canceled',
            cancelAtPeriodEnd: false,
          },
          expected: {
            status: 'canceled',
            cadence: KiloPassCadence.Monthly,
            cancelAtPeriodEnd: false,
          },
        },
      ];

      for (const [index, testCase] of cases.entries()) {
        const user = await insertTestUser({
          google_user_email: `kilo-pass-referral-context-${index}@example.com`,
        });
        if (testCase.subscription) {
          await insertSubscription({
            ...testCase.subscription,
            kiloUserId: user.id,
          });
        }

        const caller = await createCallerForUser(user.id);
        const result = await caller.kiloPass.getReferralRewardSummary();

        expect(result.subscriptionContext).toEqual(testCase.expected);
      }

      expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
      expect(stripeMock.subscriptions.list).not.toHaveBeenCalled();
    });

    it('derives subscription context within a bounded number of database queries', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-referral-query-count@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_referral_query_count',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      const { result, queryCount } = await measureQueryCount(() =>
        caller.kiloPass.getReferralRewardSummary()
      );

      expect(result.subscriptionContext).toEqual({
        status: 'active',
        cadence: KiloPassCadence.Monthly,
        cancelAtPeriodEnd: false,
      });
      expect(queryCount).toBe(3);
      expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
      expect(stripeMock.subscriptions.list).not.toHaveBeenCalled();
    });

    it('summarizes pending, applied, history, and cap-reached Kilo Pass rewards', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-referral-summary@example.com',
      });

      await insertKiloPassReferralReward({
        beneficiaryUserId: user.id,
        role: ImpactReferralBeneficiaryRole.Referrer,
        status: ImpactReferralRewardStatus.Pending,
        rewardAmountUsd: 24.5,
        sourceTier: KiloPassTier.Tier49,
        earnedAt: '2026-05-10T00:00:00.000Z',
        expiresAt: '2027-05-10T00:00:00.000Z',
      });
      await insertKiloPassReferralReward({
        beneficiaryUserId: user.id,
        role: ImpactReferralBeneficiaryRole.Referee,
        status: ImpactReferralRewardStatus.Applied,
        rewardAmountUsd: 9.5,
        sourceTier: KiloPassTier.Tier19,
        earnedAt: '2026-05-11T00:00:00.000Z',
        appliedAt: '2026-06-01T00:00:00.000Z',
      });
      await insertKiloPassReferralReward({
        beneficiaryUserId: user.id,
        role: ImpactReferralBeneficiaryRole.Referrer,
        status: ImpactReferralRewardStatus.ReviewRequired,
        rewardAmountUsd: 24.5,
        sourceTier: KiloPassTier.Tier49,
        earnedAt: '2026-05-12T00:00:00.000Z',
      });
      await insertKiloPassReferralReward({
        beneficiaryUserId: user.id,
        role: ImpactReferralBeneficiaryRole.Referrer,
        status: ImpactReferralRewardStatus.Expired,
        rewardAmountUsd: 99.5,
        sourceTier: KiloPassTier.Tier199,
        earnedAt: '2026-05-13T00:00:00.000Z',
      });
      await insertKiloPassReferralReward({
        beneficiaryUserId: user.id,
        role: ImpactReferralBeneficiaryRole.Referrer,
        status: ImpactReferralRewardStatus.Canceled,
        rewardAmountUsd: 99.5,
        sourceTier: KiloPassTier.Tier199,
        earnedAt: '2026-05-14T00:00:00.000Z',
      });
      await insertKiloPassReferralReward({
        beneficiaryUserId: user.id,
        role: ImpactReferralBeneficiaryRole.Referrer,
        status: ImpactReferralRewardStatus.Reversed,
        rewardAmountUsd: 0,
        sourceTier: KiloPassTier.Tier19,
        earnedAt: '2026-05-15T00:00:00.000Z',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getReferralRewardSummary();

      expect(result.totals).toEqual({
        totalRewards: 6,
        pendingRewards: 1,
        appliedRewards: 1,
        totalRewardAmountUsd: 257.5,
        pendingRewardAmountUsd: 24.5,
        appliedRewardAmountUsd: 9.5,
      });
      expect(result.referrerCap).toEqual({
        grantedRewards: 5,
        limit: 5,
        reached: true,
      });
      expect(result.rewards.map(reward => reward.status)).toEqual([
        'reversed',
        'canceled',
        'expired',
        'review_required',
        'applied',
        'pending',
      ]);
      expect(result.rewards[1]).toEqual(
        expect.objectContaining({
          role: 'referrer',
          rewardAmountUsd: 99.5,
          sourceTier: 'tier_199',
        })
      );
    });

    it('does not count expired pending rewards as pending future rewards', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-referral-expired-pending@example.com',
      });

      await insertKiloPassReferralReward({
        beneficiaryUserId: user.id,
        role: ImpactReferralBeneficiaryRole.Referrer,
        status: ImpactReferralRewardStatus.Pending,
        rewardAmountUsd: 24.5,
        sourceTier: KiloPassTier.Tier49,
        earnedAt: '2025-01-01T00:00:00.000Z',
        expiresAt: '2025-12-31T00:00:00.000Z',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.getReferralRewardSummary();

      expect(result.totals).toEqual(
        expect.objectContaining({
          totalRewards: 1,
          pendingRewards: 0,
          pendingRewardAmountUsd: 0,
        })
      );
      expect(result.rewards[0]).toEqual(
        expect.objectContaining({
          status: ImpactReferralRewardStatus.Pending,
          expiresAt: '2025-12-31T00:00:00.000Z',
        })
      );
    });
  });

  describe('createCheckoutSession', () => {
    it('refuses a blocked payer before touching Stripe', async () => {
      const stripeMock = getStripeMock();
      mockChargeDecide.mockResolvedValue({
        enforced: true,
        code: 'charge_blocked',
        flags: [{ name: 'card_testing', decision: 'block', enforced: true, until: null }],
      });
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-charge-blocked@example.com',
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.createCheckoutSession({
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
      expect(stripeMock.checkout.sessions.list).not.toHaveBeenCalled();
    });

    it('proceeds when the charge verdict is unavailable', async () => {
      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.create.mockResolvedValue({
        id: 'cs_test_gate_unavailable',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        status: 'open',
        url: 'https://stripe.example.test/checkout/gate-unavailable',
        amount_total: 1900,
        metadata: {},
      });
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-charge-unavailable@example.com',
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.createCheckoutSession({
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
        })
      ).resolves.toEqual({ url: 'https://stripe.example.test/checkout/gate-unavailable' });
      expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
    });

    it('rejects when an active/pending subscription already exists', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-create-session-existing@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_already_active',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancelAtPeriodEnd: false,
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.createCheckoutSession({
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
        })
      ).rejects.toThrow('You already have an active Kilo Pass subscription.');
    });

    it('rejects when an active store subscription already exists', async () => {
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-create-session-store-active@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        paymentProvider: KiloPassPaymentProvider.AppStore,
        providerSubscriptionId: 'app-store-active-subscription',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.createCheckoutSession({
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Monthly,
        })
      ).rejects.toThrow('You already have an active Kilo Pass subscription.');
      expect(getStripeMock().checkout.sessions.list).not.toHaveBeenCalled();
    });

    /** The line items of an open session at the current price; reuse requires them. */
    function currentPassLineItems(tier: KiloPassTier, cadence: KiloPassCadence) {
      const { getStripePriceIdForKiloPass } = jest.requireActual<typeof KiloPassPriceIds>(
        '@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server'
      );
      return {
        data: [{ price: { id: getStripePriceIdForKiloPass({ tier, cadence }) } }],
        has_more: false,
      };
    }

    it('reuses one open Stripe session for concurrent initial checkout requests', async () => {
      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.listLineItems.mockResolvedValue(
        currentPassLineItems(KiloPassTier.Tier19, KiloPassCadence.Monthly)
      );
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-create-session-concurrent@example.com',
      });
      const session = {
        status: 'open',
        url: 'https://stripe.example.test/checkout/concurrent',
        metadata: {
          type: 'kilo-pass',
          kiloUserId: user.id,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          paid_credit_policy: 'one_year',
        },
      };
      stripeMock.checkout.sessions.create.mockResolvedValue(session);
      stripeMock.checkout.sessions.list.mockImplementation(async () => ({
        data: stripeMock.checkout.sessions.create.mock.calls.length > 0 ? [session] : [],
      }));
      const caller = await createCallerForUser(user.id);

      const results = await Promise.all([
        caller.kiloPass.createCheckoutSession({
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
        }),
        caller.kiloPass.createCheckoutSession({
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
        }),
      ]);

      expect(results).toEqual([{ url: session.url }, { url: session.url }]);
      expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
      expect(stripeMock.checkout.sessions.list).toHaveBeenCalledTimes(2);
    });

    it('expires a checkout for another tier before creating the requested product', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-create-session-tier-change@example.com',
      });
      stripeMock.checkout.sessions.list.mockResolvedValue({
        data: [
          {
            id: 'cs_tier_19',
            status: 'open',
            url: 'https://stripe.example.test/checkout/tier-19',
            metadata: {
              type: 'kilo-pass',
              kiloUserId: user.id,
              tier: KiloPassTier.Tier19,
              cadence: KiloPassCadence.Monthly,
            },
          },
        ],
        has_more: false,
      });
      stripeMock.checkout.sessions.create.mockResolvedValue({
        url: 'https://stripe.example.test/checkout/tier-49',
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.createCheckoutSession({
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Yearly,
        })
      ).resolves.toEqual({ url: 'https://stripe.example.test/checkout/tier-49' });
      expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith('cs_tier_19', {
        timeout: 10_000,
      });
      expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
    });

    it('expires a matching checkout without a reusable URL', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-create-session-null-url@example.com',
      });
      stripeMock.checkout.sessions.list.mockResolvedValue({
        data: [
          {
            id: 'cs_null_url',
            status: 'open',
            url: null,
            metadata: {
              type: 'kilo-pass',
              kiloUserId: user.id,
              tier: KiloPassTier.Tier19,
              cadence: KiloPassCadence.Monthly,
              paid_credit_policy: 'one_year',
            },
          },
        ],
        has_more: false,
      });
      stripeMock.checkout.sessions.create.mockResolvedValue({
        url: 'https://stripe.example.test/checkout/replacement',
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.createCheckoutSession({
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
        })
      ).resolves.toEqual({ url: 'https://stripe.example.test/checkout/replacement' });
      expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith('cs_null_url', {
        timeout: 10_000,
      });
    });

    it('finds an open Kilo Pass session on a later Stripe page', async () => {
      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.listLineItems.mockResolvedValue(
        currentPassLineItems(KiloPassTier.Tier19, KiloPassCadence.Monthly)
      );
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-create-session-paginated@example.com',
      });
      stripeMock.checkout.sessions.list
        .mockResolvedValueOnce({
          data: [{ id: 'cs_other', metadata: {}, status: 'open', url: 'https://example.test' }],
          has_more: true,
        })
        .mockResolvedValueOnce({
          data: [
            {
              id: 'cs_kilo_pass',
              metadata: {
                type: 'kilo-pass',
                kiloUserId: user.id,
                tier: KiloPassTier.Tier19,
                cadence: KiloPassCadence.Monthly,
                paid_credit_policy: 'one_year',
              },
              status: 'open',
              url: 'https://stripe.example.test/checkout/existing',
            },
          ],
          has_more: false,
        });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.createCheckoutSession({
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
        })
      ).resolves.toEqual({ url: 'https://stripe.example.test/checkout/existing' });
      expect(stripeMock.checkout.sessions.list).toHaveBeenNthCalledWith(
        2,
        {
          customer: user.stripe_customer_id,
          status: 'open',
          limit: 100,
          starting_after: 'cs_other',
        },
        { timeout: 10_000 }
      );
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('rejects checkout while a live Stripe subscription is awaiting webhook persistence', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-create-session-completed@example.com',
      });
      stripeMock.subscriptions.list.mockResolvedValue({
        data: [
          {
            status: 'active',
            metadata: { type: 'kilo-pass', kiloUserId: user.id },
          },
        ],
        has_more: false,
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.createCheckoutSession({
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
        })
      ).rejects.toThrow('You already have an active Kilo Pass subscription.');
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('finds a live Kilo Pass subscription on a later Stripe page', async () => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-create-session-subscription-page@example.com',
      });
      stripeMock.subscriptions.list
        .mockResolvedValueOnce({
          data: [{ id: 'sub_other', status: 'active', metadata: {} }],
          has_more: true,
        })
        .mockResolvedValueOnce({
          data: [
            {
              id: 'sub_kilo_pass',
              status: 'active',
              metadata: { type: 'kilo-pass', kiloUserId: user.id },
            },
          ],
          has_more: false,
        });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.createCheckoutSession({
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
        })
      ).rejects.toThrow('You already have an active Kilo Pass subscription.');
      expect(stripeMock.subscriptions.list).toHaveBeenNthCalledWith(
        2,
        {
          customer: user.stripe_customer_id,
          status: 'all',
          limit: 100,
          starting_after: 'sub_other',
        },
        { timeout: 10_000 }
      );
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('allows checkout after the Stripe subscription has ended', async () => {
      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.create.mockResolvedValue({
        url: 'https://stripe.example.test/checkout/resubscribe',
      });
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-create-session-resubscribe@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_completed_then_ended',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'canceled',
      });
      stripeMock.subscriptions.list.mockResolvedValue({
        data: [
          {
            status: 'canceled',
            metadata: { type: 'kilo-pass', kiloUserId: user.id },
          },
        ],
        has_more: false,
      });

      const caller = await createCallerForUser(user.id);
      await expect(
        caller.kiloPass.createCheckoutSession({
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Monthly,
        })
      ).resolves.toEqual({ url: 'https://stripe.example.test/checkout/resubscribe' });
      expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
    });

    it('creates a checkout session with empty affiliate metadata when attribution is absent', async () => {
      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.create.mockResolvedValue({
        id: 'cs_test_ok',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        url: 'https://stripe.example.test/checkout',
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-create-session-ok@example.com',
      });
      await insertSubscription({
        kiloUserId: user.id,
        stripeSubscriptionId: 'sub_test_ended_ok',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'canceled',
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.createCheckoutSession({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });

      expect(result).toEqual({ url: 'https://stripe.example.test/checkout' });
      expect(stripeMock.prices.retrieve).toHaveBeenCalledWith('price_test_kilo_pass');
      expect(stripeMock.prices.retrieve).toHaveBeenCalledTimes(1);
      expect(stripeMock.checkout.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'subscription',
          customer: user.stripe_customer_id,
          allow_promotion_codes: true,
          line_items: [{ price: 'price_test_kilo_pass', quantity: 1 }],
          success_url: expect.stringContaining('/payments/kilo-pass/awarding'),
          subscription_data: {
            metadata: {
              type: 'kilo-pass',
              kiloUserId: user.id,
              tier: 'tier_49',
              cadence: 'yearly',
              affiliateTrackingId: '',
              paid_credit_policy: 'one_year',
            },
          },
          metadata: expect.objectContaining({
            type: 'kilo-pass',
            kiloUserId: user.id,
            tier: 'tier_49',
            cadence: 'yearly',
            affiliateTrackingId: '',
            serviceFeeFlow: 'personal_kilo_pass',
            serviceFeePrincipalMinor: '4900',
            serviceFeeVersion: SERVICE_FEE_VERSION,
          }),
        }),
        { timeout: 10_000 }
      );
    });

    it('includes affiliateTrackingId in checkout metadata when attribution exists', async () => {
      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.create.mockResolvedValue({
        id: 'cs_test_attributed',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        url: 'https://stripe.example.test/checkout',
      });

      const user = await insertTestUser({
        google_user_email: 'kilo-pass-create-session-attributed@example.com',
      });
      await db.insert(user_affiliate_attributions).values({
        user_id: user.id,
        provider: 'impact',
        tracking_id: 'impact-click-123',
      });

      const caller = await createCallerForUser(user.id);
      await caller.kiloPass.createCheckoutSession({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });

      expect(stripeMock.checkout.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          allow_promotion_codes: true,
          subscription_data: {
            metadata: {
              type: 'kilo-pass',
              kiloUserId: user.id,
              tier: 'tier_49',
              cadence: 'yearly',
              affiliateTrackingId: 'impact-click-123',
              paid_credit_policy: 'one_year',
            },
          },
          metadata: expect.objectContaining({
            type: 'kilo-pass',
            kiloUserId: user.id,
            tier: 'tier_49',
            cadence: 'yearly',
            affiliateTrackingId: 'impact-click-123',
            serviceFeeFlow: 'personal_kilo_pass',
          }),
        }),
        { timeout: 10_000 }
      );
    });

    it('reuses an open checkout only when it captured the current paid credit terms', async () => {
      const stripeMock = getStripeMock();
      stripeMock.checkout.sessions.listLineItems.mockResolvedValue(
        currentPassLineItems(KiloPassTier.Tier49, KiloPassCadence.Yearly)
      );
      const user = await insertTestUser({
        google_user_email: 'kilo-pass-create-session-terms@example.com',
      });
      const openSession = (id: string, paidCreditPolicy: string) => ({
        id,
        url: `https://stripe.example.test/${id}`,
        metadata: {
          type: 'kilo-pass',
          kiloUserId: user.id,
          tier: 'tier_49',
          cadence: 'yearly',
          paid_credit_policy: paidCreditPolicy,
        },
      });
      stripeMock.checkout.sessions.list.mockResolvedValue({
        data: [
          openSession('cs_legacy_terms', 'legacy'),
          openSession('cs_one_year_terms', 'one_year'),
        ],
        has_more: false,
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.kiloPass.createCheckoutSession({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });

      expect(result).toEqual({ url: 'https://stripe.example.test/cs_one_year_terms' });
      expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith('cs_legacy_terms', {
        timeout: 10_000,
      });
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it.each([
      { platform: 'ios', storefront: 'app_store', product: 'kilo_pass' },
      { platform: 'android', storefront: 'play', product: 'kilo_pass' },
    ] as const)('rejects mobile platform %j', async input => {
      const user = await insertTestUser();
      const caller = await createCallerForUser(user.id);

      await expect(
        caller.kiloPass.createCheckoutSession({
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          ...input,
        })
      ).rejects.toThrow('commerce_not_available');
    });

    it('fails open to a product-only session when fee tax resolution fails', async () => {
      const store = createMemoryAssessmentStore();
      const sendAlert = jest.fn(async () => undefined);
      const createSession = jest.fn(
        async (_params: Stripe.Checkout.SessionCreateParams): Promise<CheckoutSessionLike> => ({
          id: 'cs_missed_tax',
          created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          url: 'https://stripe.example.test/missed',
          line_items: { data: [], has_more: false },
        })
      );

      const session = await createPersonalKiloPassCheckoutSession({
        kiloUserId: 'user_kilo_pass',
        stripeCustomerId: 'cus_kilo_pass',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        affiliateTrackingId: '',
        priceId: 'price_test_kilo_pass',
        deps: kiloPassCheckoutDeps(store, {
          sendAlert,
          createSession,
          resolveTaxInput: async () => {
            throw new Error(SERVICE_FEE_FAILURE_APPLICATION);
          },
        }),
      });

      expect(session.id).toBe('cs_missed_tax');
      expect(createSession).toHaveBeenCalledTimes(1);
      const createParams = createSession.mock.calls[0]?.[0];
      expect(createParams?.allow_promotion_codes).toBe(true);
      expect(createParams?.line_items).toEqual([{ price: 'price_test_kilo_pass', quantity: 1 }]);
      expect(createParams?.metadata).toEqual(
        expect.objectContaining({
          type: 'kilo-pass',
          kiloUserId: 'user_kilo_pass',
          serviceFeeFlow: 'personal_kilo_pass',
          serviceFeePrincipalMinor: '4900',
        })
      );
      const record = await store.findByAssessmentKey(
        String(createParams?.metadata?.serviceFeeAssessmentKey)
      );
      expect(record).toMatchObject({
        flow: 'personal_kilo_pass',
        outcome: 'missed',
        failureCode: SERVICE_FEE_FAILURE_APPLICATION,
        stripeCheckoutSessionId: 'cs_missed_tax',
        eligibleSubtotalMinor: 4900,
        expectedFeeMinor: 245,
        chargedFeeMinor: 0,
        kiloUserId: 'user_kilo_pass',
        stripeCustomerId: 'cus_kilo_pass',
      });
      expect(sendAlert).toHaveBeenCalled();
    });

    it.each([
      { index: 1, taxBehavior: 'exclusive' },
      { index: 2, taxBehavior: 'inclusive' },
    ] as const)(
      'propagates Kilo Pass Price tax_behavior ($taxBehavior) to the fee line with one Price retrieval',
      async ({ index, taxBehavior }) => {
        const store = createMemoryAssessmentStore();
        const assessmentKey = `checkout:22222222-2222-4222-8222-00000000000${index}`;
        const retrieve = jest.fn(async (id: string) => ({
          id,
          currency: 'usd',
          unit_amount: 4900,
          tax_behavior: taxBehavior,
        }));
        const createSession = jest.fn(
          async (_params: Stripe.Checkout.SessionCreateParams): Promise<CheckoutSessionLike> => ({
            id: `cs_tax_${taxBehavior}`,
            created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
            url: `https://stripe.example.test/${taxBehavior}`,
            line_items: { data: [checkoutFeeLine(assessmentKey)], has_more: false },
          })
        );

        const session = await createPersonalKiloPassCheckoutSession({
          kiloUserId: 'user_kilo_pass',
          stripeCustomerId: 'cus_kilo_pass',
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Monthly,
          affiliateTrackingId: '',
          priceId: 'price_test_kilo_pass',
          deps: kiloPassCheckoutDeps(store, {
            createAssessmentKey: () => assessmentKey,
            stripe: { prices: { retrieve } },
            createSession,
          }),
        });

        expect(session.id).toBe(`cs_tax_${taxBehavior}`);
        expect(retrieve).toHaveBeenCalledTimes(1);
        expect(retrieve).toHaveBeenCalledWith('price_test_kilo_pass');
        const createParams = createSession.mock.calls[0]?.[0];
        expect(createParams?.line_items).toHaveLength(2);
        expect(createParams?.line_items?.[1]).toEqual({
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: 245,
            product_data: {
              name: SERVICE_FEE_DESCRIPTION,
              metadata: {
                type: SERVICE_FEE_METADATA_TYPE,
                serviceFeeVersion: SERVICE_FEE_VERSION,
                serviceFeeAssessmentKey: assessmentKey,
                serviceFeeRateBasisPoints: String(SERVICE_FEE_RATE_BASIS_POINTS),
              },
            },
            tax_behavior: taxBehavior,
          },
        });
      }
    );

    it('adds a separate discountable one-time 5% fee line when tax input is injected', async () => {
      const store = createMemoryAssessmentStore();
      const assessmentKey = 'checkout:11111111-1111-4111-8111-111111111111';
      const feeLine = checkoutFeeLine(assessmentKey);
      const createSession = jest.fn(
        async (_params: Stripe.Checkout.SessionCreateParams): Promise<CheckoutSessionLike> => ({
          id: 'cs_with_fee',
          created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          url: 'https://stripe.example.test/fee',
          line_items: { data: [feeLine], has_more: false },
        })
      );

      const session = await createPersonalKiloPassCheckoutSession({
        kiloUserId: 'user_kilo_pass',
        stripeCustomerId: 'cus_kilo_pass',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        affiliateTrackingId: 'impact-click-123',
        priceId: 'price_test_kilo_pass',
        deps: kiloPassCheckoutDeps(store, {
          createAssessmentKey: () => assessmentKey,
          resolveTaxInput: async () => buildInheritedInlineServiceFeeTaxInput(),
          createSession,
        }),
      });

      expect(session.id).toBe('cs_with_fee');
      expect(createSession).toHaveBeenCalledTimes(1);
      const createParams = createSession.mock.calls[0]?.[0];
      expect(createParams?.allow_promotion_codes).toBe(true);
      expect(createParams?.line_items).toHaveLength(2);
      expect(createParams?.line_items?.[0]).toEqual({
        price: 'price_test_kilo_pass',
        quantity: 1,
      });
      expect(createParams?.line_items?.[1]).toEqual({
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: 245,
          product_data: {
            name: SERVICE_FEE_DESCRIPTION,
            metadata: {
              type: SERVICE_FEE_METADATA_TYPE,
              serviceFeeVersion: SERVICE_FEE_VERSION,
              serviceFeeAssessmentKey: assessmentKey,
              serviceFeeRateBasisPoints: String(SERVICE_FEE_RATE_BASIS_POINTS),
            },
          },
        },
      });
      expect(createParams?.line_items?.[1]?.price_data?.recurring).toBeUndefined();
      expect(createParams?.metadata).toEqual(
        expect.objectContaining({
          type: 'kilo-pass',
          kiloUserId: 'user_kilo_pass',
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Monthly,
          affiliateTrackingId: 'impact-click-123',
          serviceFeeAssessmentKey: assessmentKey,
          serviceFeeFlow: 'personal_kilo_pass',
          serviceFeePrincipalMinor: '4900',
        })
      );
      expect(createParams?.subscription_data?.metadata).toEqual({
        type: 'kilo-pass',
        kiloUserId: 'user_kilo_pass',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        affiliateTrackingId: 'impact-click-123',
        paid_credit_policy: 'one_year',
      });

      const record = await store.findByAssessmentKey(assessmentKey);
      expect(record).toMatchObject({
        flow: 'personal_kilo_pass',
        stripeCheckoutSessionId: 'cs_with_fee',
        stripeCheckoutFeeLineItemId: 'li_kilo_pass_fee',
        stripeFeePriceId: 'price_kilo_pass_fee',
        eligibleSubtotalMinor: 4900,
        expectedFeeMinor: 245,
      });
    });

    it('expires and replaces once near the activation boundary and does not replace outside it', async () => {
      const nearStore = createMemoryAssessmentStore();
      const expire = jest.fn(async (_sessionId: string) => undefined);
      const nearCreate = jest
        .fn<(params: Stripe.Checkout.SessionCreateParams) => Promise<CheckoutSessionLike>>()
        .mockResolvedValueOnce({
          id: 'cs_early',
          created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          url: 'https://stripe.example.test/early',
        })
        .mockResolvedValueOnce({
          id: 'cs_replaced',
          created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          url: 'https://stripe.example.test/replaced',
          line_items: {
            data: [
              {
                id: 'li_replaced_fee',
                price: {
                  id: 'price_replaced_fee',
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
        });

      const replaced = await createPersonalKiloPassCheckoutSession({
        kiloUserId: 'user_kilo_pass',
        stripeCustomerId: 'cus_kilo_pass',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        affiliateTrackingId: '',
        priceId: 'price_test_kilo_pass',
        deps: kiloPassCheckoutDeps(nearStore, {
          now: new Date((SERVICE_FEE_ACTIVATION_UNIX_SECONDS - 30) * 1000),
          resolveTaxInput: async () => buildInheritedInlineServiceFeeTaxInput(),
          expireCheckoutSession: expire,
          createSession: nearCreate,
        }),
      });

      expect(expire).toHaveBeenCalledWith('cs_early');
      expect(nearCreate).toHaveBeenCalledTimes(2);
      expect(replaced.id).toBe('cs_replaced');
      expect(nearCreate.mock.calls[0]?.[0]?.line_items).toHaveLength(1);
      expect(nearCreate.mock.calls[1]?.[0]?.line_items).toHaveLength(2);
      expect(nearCreate.mock.calls[1]?.[0]?.allow_promotion_codes).toBe(true);

      const farStore = createMemoryAssessmentStore();
      const farExpire = jest.fn(async () => undefined);
      const farCreate = jest.fn(async () => ({
        id: 'cs_far',
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS + 90,
        url: 'https://stripe.example.test/far',
        line_items: { data: [], has_more: false },
      }));

      const farSession = await createPersonalKiloPassCheckoutSession({
        kiloUserId: 'user_kilo_pass',
        stripeCustomerId: 'cus_kilo_pass',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        affiliateTrackingId: '',
        priceId: 'price_test_kilo_pass',
        deps: kiloPassCheckoutDeps(farStore, {
          now: new Date((SERVICE_FEE_ACTIVATION_UNIX_SECONDS + 120) * 1000),
          resolveTaxInput: async () => buildInheritedInlineServiceFeeTaxInput(),
          expireCheckoutSession: farExpire,
          createSession: farCreate,
        }),
      });

      expect(farSession.id).toBe('cs_far');
      expect(farCreate).toHaveBeenCalledTimes(1);
      expect(farExpire).not.toHaveBeenCalled();
    });
  });
});
