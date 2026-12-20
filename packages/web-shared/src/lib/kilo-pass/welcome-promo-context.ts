import 'server-only';

import { kilo_pass_issuances, kilo_pass_subscriptions } from '@kilocode/db/schema';
import { asc, eq, sql } from 'drizzle-orm';

import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  KiloPassPaymentProvider,
  type KiloPassWelcomePromoEligibilityReason,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KILO_PASS_WELCOME_PROMO_FINGERPRINT_POLICY_ROLLOUT } from '@kilocode/web-shared/lib/kilo-pass/constants';
import { dayjs } from '@kilocode/web-shared/lib/kilo-pass/dayjs';

export type KiloPassWelcomePromoPolicy = 'account-history-only' | 'settled-payment-required';

export type InitialWelcomePromoContext = {
  createdAt: string;
  eligibilityReason: KiloPassWelcomePromoEligibilityReason | null;
};

export function getKiloPassWelcomePromoPolicy(params: {
  paymentProvider: KiloPassPaymentProvider;
  initialIssuanceCreatedAt: string | null;
}): KiloPassWelcomePromoPolicy {
  if (params.paymentProvider !== KiloPassPaymentProvider.Stripe) {
    return 'account-history-only';
  }

  if (params.initialIssuanceCreatedAt == null) return 'settled-payment-required';

  const initialIssuanceCreatedAt = dayjs(params.initialIssuanceCreatedAt).utc();
  return initialIssuanceCreatedAt.isValid() &&
    initialIssuanceCreatedAt.isBefore(KILO_PASS_WELCOME_PROMO_FINGERPRINT_POLICY_ROLLOUT)
    ? 'account-history-only'
    : 'settled-payment-required';
}

export async function getInitialWelcomePromoContextForSubscription(
  db: DrizzleConnection,
  params: { subscriptionId: string }
): Promise<InitialWelcomePromoContext | null> {
  const initialIssuance = await db
    .select({
      createdAt: kilo_pass_issuances.created_at,
      eligibilityReason: kilo_pass_issuances.initial_welcome_promo_eligibility_reason,
    })
    .from(kilo_pass_issuances)
    .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, params.subscriptionId))
    .orderBy(asc(kilo_pass_issuances.issue_month))
    .limit(1);

  return initialIssuance[0] ?? null;
}

export type MonthlyWelcomePromoAccountContext = {
  isFirstTimeSubscriberEver: boolean;
  welcomePromoPolicy: KiloPassWelcomePromoPolicy;
  welcomePromoEligibilityReason: KiloPassWelcomePromoEligibilityReason | null;
};

export async function getMonthlyWelcomePromoAccountContext(
  db: DrizzleConnection,
  params: {
    kiloUserId: string;
    subscriptionId: string;
    paymentProvider: KiloPassPaymentProvider;
  }
): Promise<MonthlyWelcomePromoAccountContext> {
  const result = await db.execute<{
    prior_subscription_id: string | null;
    initial_issuance_created_at: string | Date | null;
    initial_welcome_promo_eligibility_reason: KiloPassWelcomePromoEligibilityReason | null;
  }>(sql`
    select
      prior_subscription.id as prior_subscription_id,
      initial_issuance.created_at as initial_issuance_created_at,
      initial_issuance.initial_welcome_promo_eligibility_reason
        as initial_welcome_promo_eligibility_reason
    from ${kilo_pass_subscriptions} as current_subscription
    left join lateral (
      select other_subscription.id
      from ${kilo_pass_subscriptions} as other_subscription
      where other_subscription.kilo_user_id = ${params.kiloUserId}
        and other_subscription.id <> ${params.subscriptionId}
      limit 1
    ) as prior_subscription on true
    left join lateral (
      select
        issuance.created_at,
        issuance.initial_welcome_promo_eligibility_reason
      from ${kilo_pass_issuances} as issuance
      where issuance.kilo_pass_subscription_id = ${params.subscriptionId}
      order by issuance.issue_month asc
      limit 1
    ) as initial_issuance ${
      params.paymentProvider === KiloPassPaymentProvider.Stripe ? sql`on true` : sql`on false`
    }
    where current_subscription.id = ${params.subscriptionId}
    limit 1
  `);
  const row = result.rows[0];
  const initialIssuanceCreatedAt = row?.initial_issuance_created_at ?? null;
  const initialWelcomePromoContext =
    initialIssuanceCreatedAt == null
      ? null
      : {
          createdAt:
            initialIssuanceCreatedAt instanceof Date
              ? initialIssuanceCreatedAt.toISOString()
              : initialIssuanceCreatedAt,
          eligibilityReason: row?.initial_welcome_promo_eligibility_reason ?? null,
        };

  return {
    isFirstTimeSubscriberEver: row?.prior_subscription_id == null,
    welcomePromoPolicy: getKiloPassWelcomePromoPolicy({
      paymentProvider: params.paymentProvider,
      initialIssuanceCreatedAt: initialWelcomePromoContext?.createdAt ?? null,
    }),
    welcomePromoEligibilityReason: initialWelcomePromoContext?.eligibilityReason ?? null,
  };
}
