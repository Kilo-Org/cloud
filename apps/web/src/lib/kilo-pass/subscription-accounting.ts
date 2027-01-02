import { kilo_pass_issuances, kilocode_users } from '@kilocode/db/schema';
import { and, desc, eq, lte, sql } from 'drizzle-orm';

import type { DrizzleConnection, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import { getPausedMonthSet } from '@kilocode/web-shared/lib/kilo-pass/pause-events';
import { getPreviousIssueMonth } from '@kilocode/web-shared/lib/kilo-pass/issue-month';
import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { isKiloPassSubscriptionEndedStatus } from '@kilocode/worker-utils/kilo-pass-bonus-projection';

export const ENDED_KILO_PASS_STREAK_MONTHS = 0;

export function getEndedKiloPassStreakFields(): { current_streak_months: number } {
  return { current_streak_months: ENDED_KILO_PASS_STREAK_MONTHS };
}

export async function updateKiloPassThresholdAfterBaseCredits(
  tx: DrizzleTransaction,
  params: {
    kiloUserId: string;
    baseAmountUsd: number;
  }
): Promise<void> {
  await tx
    .update(kilocode_users)
    .set({
      kilo_pass_threshold: sql`LEAST(${kilocode_users.microdollars_used} + ${toMicrodollars(
        params.baseAmountUsd
      )}, ${kilocode_users.total_microdollars_acquired})`,
    })
    .where(eq(kilocode_users.id, params.kiloUserId));
}

export async function resolveKiloPassStreakMonths(
  tx: DrizzleTransaction,
  params: {
    subscriptionId: string;
    cadence: KiloPassCadence;
    status: string;
    priorStatus?: string | null;
    issueMonth: string;
  }
): Promise<number> {
  if (params.cadence !== KiloPassCadence.Monthly) {
    return ENDED_KILO_PASS_STREAK_MONTHS;
  }
  if (isKiloPassSubscriptionEndedStatus(params.status)) {
    return ENDED_KILO_PASS_STREAK_MONTHS;
  }
  if (params.priorStatus != null && isKiloPassSubscriptionEndedStatus(params.priorStatus)) {
    return 1;
  }
  return Math.max(
    1,
    await computeMonthlyKiloPassStreak(tx, {
      subscriptionId: params.subscriptionId,
      issueMonth: params.issueMonth,
    })
  );
}

export async function computeMonthlyKiloPassStreak(
  dbOrTx: DrizzleConnection,
  params: {
    subscriptionId: string;
    issueMonth: string;
    maxMonthsBack?: number;
    assumeIssueMonthIssued?: boolean;
  }
): Promise<number> {
  const maxMonthsBack = params.maxMonthsBack ?? 36;
  const monthlyIssuanceMonths = await dbOrTx
    .select({ issueMonth: kilo_pass_issuances.issue_month })
    .from(kilo_pass_issuances)
    .where(
      and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, params.subscriptionId),
        lte(kilo_pass_issuances.issue_month, params.issueMonth)
      )
    )
    .orderBy(desc(kilo_pass_issuances.issue_month))
    .limit(maxMonthsBack);

  const issueMonthSet = new Set(monthlyIssuanceMonths.map(row => row.issueMonth));
  if (params.assumeIssueMonthIssued) {
    issueMonthSet.add(params.issueMonth);
  }
  const pausedMonthSet = await getPausedMonthSet(dbOrTx, {
    kiloPassSubscriptionId: params.subscriptionId,
    fromIssueMonth: params.issueMonth,
    maxMonthsBack,
  });

  let computedStreak = 0;
  let cursor = params.issueMonth;
  let iterations = 0;
  while (iterations < maxMonthsBack) {
    if (issueMonthSet.has(cursor)) {
      computedStreak += 1;
      cursor = getPreviousIssueMonth(cursor);
    } else if (pausedMonthSet.has(cursor)) {
      cursor = getPreviousIssueMonth(cursor);
    } else {
      break;
    }
    iterations += 1;
  }

  return Math.max(1, computedStreak);
}
