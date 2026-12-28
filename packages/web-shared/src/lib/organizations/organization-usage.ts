import type { Organization, OrganizationUserLimitType, User } from '@kilocode/db/schema';
import type { CoreUsage } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import type { OrganizationPlan } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  organization_user_limits,
  organizations,
  organization_memberships,
  microdollar_usage,
  sharedCliSessions,
  cloud_agent_code_reviews,
  kilocode_users,
} from '@kilocode/db/schema';
import type { DrizzleConnection, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, sql, gte, lte, not, inArray, count, exists } from 'drizzle-orm';
import type { AnyColumn } from 'drizzle-orm';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import { getBalanceForUser } from '@kilocode/web-shared/lib/user/balance';
import { processOrganizationExpirations } from '@kilocode/web-shared/lib/creditExpiration';
import { startInactiveSpan } from '@sentry/nextjs';
import { AUTOCOMPLETE_MODEL } from '@kilocode/web-shared/lib/constants';
import { sendBalanceAlertEmail } from '@kilocode/web-shared/lib/email';
import { dispatchLowBalancePush } from '@kilocode/web-shared/lib/notifications-worker-client';
import { after } from 'next/server';
import { subHours } from 'date-fns';
import {
  MAX_DAILY_LIMIT_USD,
  MAX_MONTHLY_LIMIT_USD,
} from '@kilocode/web-shared/lib/organizations/constants';

import {
  maybePerformAutoTopUp,
  maybePerformOrganizationAutoTopUp,
} from '@kilocode/web-shared/lib/autoTopUp';
import {
  accountBalanceMicrodollars,
  findOrganizationMemberBalanceRow,
  findOrganizationMemberDisplayBalanceRow,
  organizationMemberBalance,
  type OrganizationMemberDisplayBalanceRow,
} from '@kilocode/worker-utils/account-access';

export {
  findOrganizationMemberDisplayBalanceWithAccessRow,
  type OrganizationMemberDisplayBalanceRow,
  type OrganizationMemberDisplayBalanceWithAccess,
} from '@kilocode/worker-utils/account-access';

/**
 * The paying account's row as the balance check read it: the user for a personal request, the
 * organization for an org request. The top-level facts are always the payer's own, so the guardrail
 * admission reads them as that organization's balance. An organization payer also carries the
 * organization family that bouncer reports.
 */
export type BalancePayer = {
  createdAt: string;
  microdollarsUsed: number;
  totalMicrodollarsAcquired: number;
  /**
   * The organization family bouncer reports for an org payer: the root organization, with the sums
   * over it and its children. Absent for a personal payer.
   */
  bouncer?: {
    rootOrganizationId: string;
    createdAt: string;
    microdollarsUsed: number;
    totalMicrodollarsAcquired: number;
    /** Whether the family is an established paying organization rather than a trial. */
    trustedOrganization: boolean;
  };
};

export type BalanceAndOrgSettings = {
  balance: number;
  settings?: OrganizationSettings;
  plan?: OrganizationPlan;
  balanceLimitedByUserAllowance?: boolean;
  /** Absent when the user is not a member of the organization. */
  payer?: BalancePayer;
};

/**
 * @param fromDb - Database instance to use (defaults to primary db, pass readDb for replica)
 */
export async function getBalanceAndOrgSettings(
  organizationId: string | undefined,
  user: User,
  fromDb: typeof db = db,
  funding?: 'usage',
  /** An organization bot key pays from the organization balance, never a member's allowance. */
  organizationBot = false
): Promise<BalanceAndOrgSettings> {
  const balanceSpan = startInactiveSpan({ name: 'balance-check' });
  let result: BalanceAndOrgSettings;
  if (organizationId) {
    result = await getBalanceForOrganizationUser(organizationId, user.id, {
      fromDb,
      funding,
      ...(organizationBot && { ignoreUserAllowance: true }),
    });
  } else {
    const { balance, microdollars_used, total_microdollars_acquired } =
      await getBalanceForUser(user);
    result = {
      balance,
      balanceLimitedByUserAllowance: false,
      payer: {
        createdAt: user.created_at,
        microdollarsUsed: microdollars_used,
        totalMicrodollarsAcquired: total_microdollars_acquired,
      },
    };
    if (funding === 'usage' && user.auto_top_up_enabled) {
      after(() =>
        maybePerformAutoTopUp({
          ...user,
          microdollars_used,
          total_microdollars_acquired,
        })
      );
    }
  }
  balanceSpan.end();
  return result;
}

type OrganizationBalanceTotals = {
  microdollars_used: number;
  total_microdollars_acquired: number;
};

/**
 * Applies lazy credit expiry when the organization's next expiry is due at or before
 * `expireBefore`, returning the totals the balance calculation must use. Shared by the full
 * and profile-display organization balance paths so both expire identically.
 */
async function organizationTotalsAfterExpiry(
  organizationId: Organization['id'],
  row: OrganizationBalanceTotals & { next_credit_expiration_at: string | null },
  expireBefore: Date
): Promise<OrganizationBalanceTotals> {
  const needsExpirationComputation =
    row.next_credit_expiration_at && expireBefore >= new Date(row.next_credit_expiration_at);
  if (!needsExpirationComputation) {
    return {
      microdollars_used: row.microdollars_used,
      total_microdollars_acquired: row.total_microdollars_acquired,
    };
  }
  const expiryResult = await processOrganizationExpirations(organizationId, expireBefore);
  return {
    microdollars_used: expiryResult.microdollars_used,
    total_microdollars_acquired: expiryResult.total_microdollars_acquired,
  };
}

export async function getBalanceForOrganizationUser(
  organizationId: Organization['id'],
  userId: User['id'],
  options: {
    /** Limit type to check (defaults to 'daily') */
    limitType?: OrganizationUserLimitType;
    /** Database instance to use (defaults to primary db, pass readDb for replica) */
    fromDb?: typeof db;
    funding?: 'usage';
    /** Instant the expiry cut-off is measured from. Defaults to the current time. */
    now?: Date;
    /** How many hours the cut-off trails `now` by. Defaults to no jitter. */
    expiryJitterHours?: number;
    /** Read the organization balance alone: a member's daily/monthly allowance does not apply. */
    ignoreUserAllowance?: boolean;
  } = {}
): Promise<BalanceAndOrgSettings> {
  const {
    limitType = 'daily',
    fromDb = db,
    funding,
    now = new Date(),
    expiryJitterHours = 0,
    ignoreUserAllowance = false,
  } = options;
  const startTime = performance.now();
  logExceptInTest(
    `[getBalanceForOrganizationUser] Starting balance check for user ${userId} in org ${organizationId}`
  );

  const row = await findOrganizationMemberBalanceRow(fromDb, organizationId, userId, limitType);

  if (!row) {
    const endTime = performance.now();
    const duration = endTime - startTime;
    logExceptInTest(
      `[getBalanceForOrganizationUser] Completed balance check for user ${userId} in org ${organizationId} in ${duration.toFixed(2)}ms - balance: 0 (not a member)`
    );

    return { balance: 0, settings: {}, balanceLimitedByUserAllowance: false };
  }

  const {
    microdollar_limit,
    microdollar_usage,
    settings,
    require_seats,
    plan,
    auto_top_up_enabled,
    next_credit_expiration_at,
  } = row;

  // Lazy credit expiry check (mirrors user pattern in getBalanceForUser)
  const expireBefore = subHours(now, expiryJitterHours);
  const { microdollars_used, total_microdollars_acquired } = await organizationTotalsAfterExpiry(
    organizationId,
    { ...row, next_credit_expiration_at },
    expireBefore
  );

  const withinDailyAllowance =
    microdollar_limit == null || microdollar_limit > (microdollar_usage || 0);
  const withinMonthlyAllowance =
    !row.is_bot ||
    row.monthly_microdollar_limit == null ||
    row.monthly_microdollar_limit > (row.monthly_microdollar_usage || 0);
  if (
    funding === 'usage' &&
    auto_top_up_enabled &&
    ((require_seats && !row.is_bot) ||
      ignoreUserAllowance ||
      (withinDailyAllowance && withinMonthlyAllowance))
  ) {
    after(() =>
      maybePerformOrganizationAutoTopUp({
        id: organizationId,
        auto_top_up_enabled,
        total_microdollars_acquired,
        microdollars_used,
      })
    );
  }

  // The family sums were read before any expiry above; the bouncer facts swap in this
  // organization's current totals.
  const payer: BalancePayer = {
    createdAt: row.created_at,
    microdollarsUsed: microdollars_used,
    totalMicrodollarsAcquired: total_microdollars_acquired,
    bouncer: {
      rootOrganizationId: row.payerRootOrganizationId,
      createdAt: row.payerRootCreatedAt,
      microdollarsUsed: row.payerMicrodollarsUsed - row.microdollars_used + microdollars_used,
      totalMicrodollarsAcquired:
        row.payerTotalMicrodollarsAcquired -
        row.total_microdollars_acquired +
        total_microdollars_acquired,
      trustedOrganization: row.payerTrustedOrganization,
    },
  };

  const organization_balance = accountBalanceMicrodollars({
    total_microdollars_acquired,
    microdollars_used,
  });
  const { balanceMicrodollars, limitedByUserAllowance } = organizationMemberBalance({
    ...row,
    total_microdollars_acquired,
    microdollars_used,
  });

  const endTime = performance.now();
  const duration = endTime - startTime;
  const detail = require_seats
    ? 'require_seats: ignoring limits'
    : microdollar_limit == null
      ? 'no limits'
      : `allowance: ${fromMicrodollars(microdollar_limit - (microdollar_usage ?? 0))}, org balance: ${fromMicrodollars(organization_balance)}`;
  logExceptInTest(
    `[getBalanceForOrganizationUser] Completed balance check for user ${userId} in org ${organizationId} in ${duration.toFixed(2)}ms - balance: ${fromMicrodollars(balanceMicrodollars)} (${detail})`
  );

  return {
    // An organization bot key pays from the organization balance: the account balance, not the
    // member allowance, and the allowance flag stays false so no retry rule reads it.
    balance: fromMicrodollars(ignoreUserAllowance ? organization_balance : balanceMicrodollars),
    settings,
    plan,
    balanceLimitedByUserAllowance: ignoreUserAllowance ? false : limitedByUserAllowance,
    payer,
  };
}

/**
 * The balance the profile display shows: the personal balance, or the member's organization
 * balance from the narrow display reader. It performs the same lazy credit expiry and member
 * allowance calculation as `getBalanceForOrganizationUser`, and never triggers auto-top-up.
 */
export async function getProfileBalance(
  organizationId: string | undefined,
  user: User,
  options: {
    fromDb?: typeof db;
    /** Instant the expiry cut-off is measured from. Defaults to the current time. */
    now?: Date;
    /** How many hours the cut-off trails `now` by. Defaults to no jitter. */
    expiryJitterHours?: number;
    /**
     * Display-balance row the caller already read together with membership; `null` means the
     * caller is not eligible for a member balance. When omitted this function reads it itself.
     */
    displayBalanceRow?: OrganizationMemberDisplayBalanceRow | null;
  } = {}
): Promise<number> {
  const balanceSpan = startInactiveSpan({ name: 'balance-check' });
  try {
    if (!organizationId) {
      const { balance } = await getBalanceForUser(user, {
        now: options.now,
        expiryJitterHours: options.expiryJitterHours,
      });
      return balance;
    }
    const { fromDb = db, now = new Date(), expiryJitterHours = 0, displayBalanceRow } = options;
    const startTime = performance.now();
    const row =
      displayBalanceRow !== undefined
        ? displayBalanceRow
        : await findOrganizationMemberDisplayBalanceRow(fromDb, organizationId, user.id);
    if (!row) {
      logExceptInTest(
        `[getProfileBalance] Completed balance check for user ${user.id} in org ${organizationId} in ${(performance.now() - startTime).toFixed(2)}ms - balance: 0 (not a member)`
      );
      return 0;
    }
    const expireBefore = subHours(now, expiryJitterHours);
    const { microdollars_used, total_microdollars_acquired } = await organizationTotalsAfterExpiry(
      organizationId,
      row,
      expireBefore
    );
    const { balanceMicrodollars } = organizationMemberBalance({
      ...row,
      total_microdollars_acquired,
      microdollars_used,
    });
    logExceptInTest(
      `[getProfileBalance] Completed balance check for user ${user.id} in org ${organizationId} in ${(performance.now() - startTime).toFixed(2)}ms - balance: ${fromMicrodollars(balanceMicrodollars)}`
    );
    return fromMicrodollars(balanceMicrodollars);
  } finally {
    balanceSpan.end();
  }
}

export {
  mergeOrganizationUsage,
  mutateOrganizationUsage,
} from '@kilocode/worker-utils/organization-usage';
import {
  mutateOrganizationUsage,
  type OrganizationUsageMutationResult,
} from '@kilocode/worker-utils/organization-usage';
export type {
  OrganizationUsageMutationResult,
  OrganizationUsageMutationInput,
} from '@kilocode/worker-utils/organization-usage';

export function scheduleOrganizationLowBalanceAlert(
  organizationId: Organization['id'],
  result: OrganizationUsageMutationResult
): void {
  const { crossedMinimumBalance, minimumBalanceMicrodollars, recipients } = result;
  if (!crossedMinimumBalance || minimumBalanceMicrodollars == null) return;
  after(() =>
    sendOrganizationLowBalanceAlert(organizationId, minimumBalanceMicrodollars, recipients)
  );
}

export async function sendOrganizationLowBalanceAlert(
  organizationId: Organization['id'],
  minimumBalanceMicrodollars: number,
  recipients: string[]
): Promise<void> {
  logExceptInTest(
    `[ingestOrganizationTokenUsage] Balance alert triggered for org ${organizationId}: threshold=${fromMicrodollars(minimumBalanceMicrodollars)} recipients=${recipients.length}`
  );
  await sendBalanceAlertEmail({
    organizationId,
    minimum_balance: fromMicrodollars(minimumBalanceMicrodollars),
    to: recipients,
  }).catch(err => {
    console.error('[ingestOrganizationTokenUsage] Failed to send balance alert email:', err);
  });

  // Best-effort mobile push: never block or fail the email path.
  try {
    const [org] = await db
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1);
    if (!org) {
      console.error(
        `[ingestOrganizationTokenUsage] Skipping low-balance push: org ${organizationId} not found`
      );
      return;
    }

    if (recipients.length === 0) return;

    const memberUsers = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .innerJoin(
        organization_memberships,
        and(
          eq(organization_memberships.kilo_user_id, kilocode_users.id),
          eq(organization_memberships.organization_id, organizationId)
        )
      )
      .where(inArray(kilocode_users.google_user_email, recipients));

    const recipientUserIds = [...new Set(memberUsers.map(u => u.id))];
    if (recipientUserIds.length === 0) return;

    await dispatchLowBalancePush({
      recipientUserIds,
      organizationId,
      organizationName: org.name,
      minimumBalanceUsd: fromMicrodollars(minimumBalanceMicrodollars),
    }).catch(err => {
      console.error('[ingestOrganizationTokenUsage] Failed to dispatch low-balance push:', err);
    });
  } catch (err) {
    console.error('[ingestOrganizationTokenUsage] Failed to dispatch low-balance push:', err);
  }
}
export function scheduleOrganizationUsageAutoTopUp(result: OrganizationUsageMutationResult): void {
  const organization = result.autoTopUpOrganization;
  if (organization) {
    after(() => maybePerformOrganizationAutoTopUp(organization));
  }
}

export async function ingestOrganizationTokenUsage(usage: CoreUsage): Promise<void> {
  if (!usage.organization_id) return;
  const result = await db.transaction(tx => mutateOrganizationUsage(tx, usage));
  scheduleOrganizationLowBalanceAlert(usage.organization_id, result);
  scheduleOrganizationUsageAutoTopUp(result);
}

function maxLimitUsd(limitType: OrganizationUserLimitType): number {
  return limitType === 'monthly' ? MAX_MONTHLY_LIMIT_USD : MAX_DAILY_LIMIT_USD;
}

async function assertMonthlyLimitBotUser(
  dbInstance: DrizzleConnection | DrizzleTransaction,
  userId: User['id'],
  limitType: OrganizationUserLimitType
): Promise<void> {
  if (limitType !== 'monthly') return;
  const [user] = await dbInstance
    .select({ is_bot: kilocode_users.is_bot })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .limit(1);
  if (!user?.is_bot) {
    throw new Error('Monthly usage limits are only supported for bot users');
  }
}

export async function updateOrganizationUserLimit(
  organizationId: Organization['id'],
  userId: User['id'],
  dailyUsageLimitUsd: number | null,
  limitType: OrganizationUserLimitType = 'daily',
  txn?: DrizzleTransaction
): Promise<void> {
  const dbInstance = txn || db;

  if (dailyUsageLimitUsd === null) {
    // Delete existing limit for unlimited usage
    await dbInstance
      .delete(organization_user_limits)
      .where(
        and(
          eq(organization_user_limits.organization_id, organizationId),
          eq(organization_user_limits.kilo_user_id, userId),
          eq(organization_user_limits.limit_type, limitType)
        )
      );
  } else {
    await assertMonthlyLimitBotUser(dbInstance, userId, limitType);
    const maxLimit = maxLimitUsd(limitType);
    if (dailyUsageLimitUsd < 0 || dailyUsageLimitUsd > maxLimit) {
      throw new Error(
        `${limitType === 'monthly' ? 'Monthly' : 'Daily'} usage limit must be between $0 and $${maxLimit}`
      );
    }

    // Insert or update limit (including 0 for no usage allowed)
    const microdollarLimit = toMicrodollars(dailyUsageLimitUsd);
    await dbInstance
      .insert(organization_user_limits)
      .values({
        organization_id: organizationId,
        kilo_user_id: userId,
        limit_type: limitType,
        microdollar_limit: microdollarLimit,
      })
      .onConflictDoUpdate({
        target: [
          organization_user_limits.organization_id,
          organization_user_limits.kilo_user_id,
          organization_user_limits.limit_type,
        ],
        set: { microdollar_limit: microdollarLimit },
      });
  }
}

/**
 * Insert a user's limit only when none exists yet, in one atomic statement: a concurrent
 * insert or an established cap always wins, never a read-then-write race. Returns whether this
 * call inserted the limit (`false` means an existing cap was preserved untouched).
 */
export async function insertOrganizationUserLimitIfAbsent(
  organizationId: Organization['id'],
  userId: User['id'],
  dailyUsageLimitUsd: number,
  limitType: OrganizationUserLimitType = 'daily',
  txn?: DrizzleTransaction
): Promise<boolean> {
  const dbInstance = txn || db;
  await assertMonthlyLimitBotUser(dbInstance, userId, limitType);
  const maxLimit = maxLimitUsd(limitType);
  if (dailyUsageLimitUsd < 0 || dailyUsageLimitUsd > maxLimit) {
    throw new Error(
      `${limitType === 'monthly' ? 'Monthly' : 'Daily'} usage limit must be between $0 and $${maxLimit}`
    );
  }
  const [inserted] = await dbInstance
    .insert(organization_user_limits)
    .values({
      organization_id: organizationId,
      kilo_user_id: userId,
      limit_type: limitType,
      microdollar_limit: toMicrodollars(dailyUsageLimitUsd),
    })
    .onConflictDoNothing({
      target: [
        organization_user_limits.organization_id,
        organization_user_limits.kilo_user_id,
        organization_user_limits.limit_type,
      ],
    })
    .returning({ id: organization_user_limits.id });
  return inserted !== undefined;
}

/**
 * The same members `getOrganizationMembers` reports as active: a membership of the organization
 * held by a non-bot user. Written as a semi-join so the per-day reads need no member id list;
 * the organization filter alone does not exclude former members' usage rows.
 */
export function isActiveHumanMemberOf(
  organizationId: Organization['id'],
  userId: AnyColumn,
  fromDb: DrizzleConnection
) {
  return exists(
    fromDb
      .select({ one: sql`1` })
      .from(organization_memberships)
      .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, userId),
          eq(kilocode_users.is_bot, false)
        )
      )
  );
}

/**
 * Fetch agent interactions (non-autocomplete usage) per UTC day for the organization's active members
 * @param fromDb - Database instance to use (defaults to primary db, pass a replica connection for reads that tolerate lag)
 */
export async function getAgentInteractionsPerDay(
  organizationId: Organization['id'],
  startDate: string,
  endDate: string,
  fromDb: DrizzleConnection = db
) {
  const utcDate = sql<string>`DATE(${microdollar_usage.created_at} AT TIME ZONE 'UTC')`;
  return await fromDb
    .select({
      userId: microdollar_usage.kilo_user_id,
      date: utcDate.as('date'),
      requestCount: count(microdollar_usage.id),
    })
    .from(microdollar_usage)
    .where(
      and(
        eq(microdollar_usage.organization_id, organizationId),
        gte(microdollar_usage.created_at, startDate),
        lte(microdollar_usage.created_at, endDate),
        not(eq(microdollar_usage.model, AUTOCOMPLETE_MODEL)),
        isActiveHumanMemberOf(organizationId, microdollar_usage.kilo_user_id, fromDb)
      )
    )
    .groupBy(microdollar_usage.kilo_user_id, utcDate);
}

/**
 * Fetch shared CLI sessions per day for the organization's active members. Sessions carry no
 * organization, so the count covers each member's sessions wherever they were created.
 * @param fromDb - Database instance to use (defaults to primary db, pass a replica connection for reads that tolerate lag)
 */
export async function getCloudAgentSessionsPerDay(
  organizationId: Organization['id'],
  startDate: string,
  endDate: string,
  fromDb: DrizzleConnection = db
) {
  return await fromDb
    .select({
      userId: sharedCliSessions.kilo_user_id,
      date: sql<string>`DATE(${sharedCliSessions.created_at})`.as('date'),
      sessionCount: count(sharedCliSessions.share_id),
    })
    .from(sharedCliSessions)
    .where(
      and(
        gte(sharedCliSessions.created_at, startDate),
        lte(sharedCliSessions.created_at, endDate),
        isActiveHumanMemberOf(organizationId, sharedCliSessions.kilo_user_id, fromDb)
      )
    )
    .groupBy(sharedCliSessions.kilo_user_id, sql`DATE(${sharedCliSessions.created_at})`);
}

/**
 * Fetch code reviews per day for the organization's active members
 * @param fromDb - Database instance to use (defaults to primary db, pass a replica connection for reads that tolerate lag)
 */
export async function getCodeReviewsPerDay(
  organizationId: Organization['id'],
  startDate: string,
  endDate: string,
  fromDb: DrizzleConnection = db
) {
  return await fromDb
    .select({
      userId: cloud_agent_code_reviews.owned_by_user_id,
      date: sql<string>`DATE(${cloud_agent_code_reviews.created_at})`.as('date'),
      reviewCount: count(cloud_agent_code_reviews.id),
    })
    .from(cloud_agent_code_reviews)
    .where(
      and(
        eq(cloud_agent_code_reviews.owned_by_organization_id, organizationId),
        gte(cloud_agent_code_reviews.created_at, startDate),
        lte(cloud_agent_code_reviews.created_at, endDate),
        isActiveHumanMemberOf(organizationId, cloud_agent_code_reviews.owned_by_user_id, fromDb)
      )
    )
    .groupBy(
      cloud_agent_code_reviews.owned_by_user_id,
      sql`DATE(${cloud_agent_code_reviews.created_at})`
    );
}
