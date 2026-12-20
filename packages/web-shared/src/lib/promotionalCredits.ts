import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { captureException } from '@sentry/nextjs';
import { getCustomerInfo } from './customerInfo';
import type { User, Organization } from '@kilocode/db/schema';
import { credit_transactions, kilocode_users, organizations } from '@kilocode/db/schema';
import { and, count, eq, sql } from 'drizzle-orm';
import { createAuditLog } from './organizations/organization-audit-logs';
import { getPromoCreditCategory } from './promoCreditCategories';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import type { PromoCreditCategoryConfig } from './PromoCreditCategoryConfig';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { millisecondsInHour } from 'date-fns/constants';
import { successResult, type CustomResult } from '@kilocode/web-shared/lib/maybe-result';
import { reconcileCreditExpirationsInTransaction } from '@kilocode/db/credit-expiration';
import { resolvePaidCreditPolicy } from './paidCreditPolicy';
import { getPaidCreditTerms } from './paidCreditPolicy.server';
import { recordRefundDebtRepayment } from '@kilocode/db/credit-refund-repayments';

export type CreditEntity = { user: User; organization: Organization | null };

export type DbOrTx = typeof db | DrizzleTransaction;

export type GrantCreditOptions = Pick<PromoCreditCategoryConfig, 'credit_category'> & {
  counts_as_selfservice: boolean;
  creditKind?: 'paid' | 'promotional';
  /**
   * Optional transaction handle.
   *
   * When provided, all DB writes are executed on this transaction. Passing a
   * non-transactional `db` handle is not supported: the grant flow (cap check,
   * insert, balance updates) must commit atomically.
   */
  dbOrTx?: DrizzleTransaction;
  created_by_kilo_user_id?: User['id'];
} & Partial<
    Pick<
      PromoCreditCategoryConfig,
      'amount_usd' | 'description' | 'credit_expiry_date' | 'expiry_hours'
    >
  >;

type GrantCreditResult = CustomResult<
  {
    message: string;
    amount_usd: number;
    credit_transaction_id: string;
  },
  { message: string }
>;

/**
 * Substrings embedded in the failure `message` of `GrantCreditResult` that
 * callers (like `grantCreditCampaignBonus` in credit-campaigns.ts) branch
 * on to recover from expected race/idempotency outcomes. Exporting as
 * named constants so the message text and the caller stay pinned to the
 * same source of truth — changing the message below will break callers
 * at compile/test time rather than silently routing to the generic error
 * branch.
 */
export const GRANT_MSG_ALREADY_APPLIED = 'has already been applied';
export const GRANT_MSG_CAP_REACHED = 'reached its redemption limit';
/**
 * User-facing text returned when a grant fails unexpectedly.
 */
export const GRANT_MSG_UNEXPECTED_FAILURE =
  'The promotional credit could not be applied. Please try again later.';

/**
 * Count redemptions of a promo category without scanning every historical row.
 * The query stops as soon as `cap` matching rows are found, so PostgreSQL can
 * use the credit_category index and stop early even when the category has far
 * more than `cap` rows.
 */
async function getBoundedRedemptionCount(
  dbOrTx: DbOrTx,
  promoCreditCategory: string,
  cap: number
): Promise<number> {
  const limit = Math.max(1, Math.ceil(cap));
  const bounded = dbOrTx
    .select({ one: sql`1` })
    .from(credit_transactions)
    .where(eq(credit_transactions.credit_category, promoCreditCategory))
    .limit(limit)
    .as('bounded');
  const [row] = await dbOrTx.select({ count: count() }).from(bounded);
  return row?.count ?? 0;
}

export const PROMO_CAP_CACHE_MAX_ENTRIES = 128;
export const PROMO_CAP_CACHE_TTL_MS = 60_000;

type PromoCapCacheEntry = {
  reachedCap: number;
  expiresAt: number;
};

/**
 * Categories whose committed redemptions have reached their cap. Bounded by a
 * maximum entry count (LRU eviction) and TTL. Entries are written only after
 * an owned transaction commits, so rolled-back attempts never suppress later
 * grants.
 */
const promoCapCache = new Map<string, PromoCapCacheEntry>();

export function invalidatePromoCapCache(creditCategory?: string): void {
  if (creditCategory === undefined) {
    promoCapCache.clear();
    return;
  }
  promoCapCache.delete(creditCategory);
}

globalThis.__kilocodeInvalidatePromoCapCache = invalidatePromoCapCache;

function getCachedReachedCap(creditCategory: string, cap: number): number | null {
  const entry = promoCapCache.get(creditCategory);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    promoCapCache.delete(creditCategory);
    return null;
  }
  if (cap > entry.reachedCap) {
    // The cap was raised above the cached floor, so the category may have room
    // again. Bypass the cache instead of waiting for TTL expiry.
    promoCapCache.delete(creditCategory);
    return null;
  }
  // Refresh insertion order so eviction is least-recently-used.
  promoCapCache.delete(creditCategory);
  promoCapCache.set(creditCategory, entry);
  return entry.reachedCap;
}

function setCachedReachedCap(creditCategory: string, reachedCap: number): void {
  promoCapCache.delete(creditCategory);
  promoCapCache.set(creditCategory, {
    reachedCap,
    expiresAt: Date.now() + PROMO_CAP_CACHE_TTL_MS,
  });
  while (promoCapCache.size > PROMO_CAP_CACHE_MAX_ENTRIES) {
    const oldest = promoCapCache.keys().next().value;
    if (oldest === undefined) break;
    promoCapCache.delete(oldest);
  }
}

type SelfServiceRedemptionResult = CustomResult<
  { message: string; creditAmount: number; expiryDate?: string },
  { message: string }
>;

/**
 * Kill switch for every user-typed promo code. While false, a redeem attempt
 * fails before any credit is granted or counted. Set to true to restore
 * redemption.
 */
const selfServicePromoRedemptionEnabled: boolean = false;

export const SELF_SERVICE_PROMO_REDEMPTION_DISABLED_MESSAGE =
  'Promotional code redemption is temporarily unavailable. Please try again later.';

export async function redeemSelfServicePromoCode(
  user: User,
  credit_category: string
): Promise<SelfServiceRedemptionResult> {
  if (!selfServicePromoRedemptionEnabled) {
    return {
      success: false,
      message: SELF_SERVICE_PROMO_REDEMPTION_DISABLED_MESSAGE,
    };
  }
  const promotion = await getPromoCreditCategory(credit_category);
  if (!promotion) {
    return { success: false, message: `Category ${credit_category} not found` };
  }
  const result = await grantCreditForCategoryConfig(
    { user, organization: null },
    { credit_category, counts_as_selfservice: true },
    promotion
  );
  if (!result.success) return result;
  return {
    success: true,
    message: result.message,
    creditAmount: result.amount_usd,
    expiryDate: promotion.credit_expiry_date?.toISOString(),
  };
}

export function grantCreditForCategory(
  user: User,
  options: GrantCreditOptions
): Promise<GrantCreditResult> {
  return grantEntityCreditForCategory({ organization: null, user }, options);
}

export async function grantEntityCreditForCategory(
  entity: CreditEntity,
  options: GrantCreditOptions
): Promise<GrantCreditResult> {
  const promotion = await getPromoCreditCategory(options.credit_category);

  if (!promotion) {
    return {
      success: false,
      message: `Category ${options.credit_category} not found`,
    };
  }
  return await grantCreditForCategoryConfig(entity, options, promotion);
}

export async function grantCreditForCategoryConfig(
  entity: CreditEntity,
  options: GrantCreditOptions,
  promotion: PromoCreditCategoryConfig
): Promise<GrantCreditResult> {
  const user = entity.user;
  if (options.counts_as_selfservice && !promotion.is_user_selfservicable) {
    return { success: false, message: 'Invalid promotional code' };
  }

  if (promotion.promotion_ends_at && new Date() > promotion.promotion_ends_at) {
    return { success: false, message: 'This promotional code has expired' };
  }

  const amount_usd = options.amount_usd ?? promotion.amount_usd;
  if (amount_usd === undefined) {
    return {
      success: false,
      message: `Missing required amount_usd for credit category ${promotion.credit_category}`,
    };
  }

  const redemptionCap = promotion.total_redemptions_allowed;
  if (typeof redemptionCap === 'number' && redemptionCap <= 0) {
    return { success: false, message: `This promotional code ${GRANT_MSG_CAP_REACHED}` };
  }
  if (
    typeof redemptionCap === 'number' &&
    !options.dbOrTx &&
    getCachedReachedCap(promotion.credit_category, redemptionCap) !== null
  ) {
    return { success: false, message: `This promotional code ${GRANT_MSG_CAP_REACHED}` };
  }

  try {
    if (promotion.organization_requirement) {
      if (entity.organization == null)
        return {
          success: false,
          message: `Promo ${promotion.credit_category} applies to organizations only.`,
        };
      const requirementCheck = await promotion.organization_requirement(entity.organization);
      if (!requirementCheck.success) {
        logExceptInTest(
          `Organization requirement not met for ${promotion.credit_category}: ${requirementCheck.error}`
        );
        return { success: false, message: requirementCheck.error };
      }
    }

    if (promotion.customer_requirement) {
      if (entity.organization != null)
        return {
          success: false,
          message: `Promo ${promotion.credit_category} applies to individuals only.`,
        };
      const customerInfo = await getCustomerInfo(user, {});

      const requirementCheck = await promotion.customer_requirement(customerInfo);
      if (!requirementCheck.success) return { success: false, message: requirementCheck.error };
    }

    const capped = typeof redemptionCap === 'number';
    if (options.dbOrTx) {
      if (capped) {
        await takePromoCapLock(options.dbOrTx, promotion.credit_category);
      }
      const outcome = await executeGrant({
        entity,
        options,
        promotion,
        dbOrTx: options.dbOrTx,
        amount_usd,
      });
      if (outcome.analytics) capturePromoGrantAnalytics(outcome.analytics);
      return outcome.result;
    }
    const outcome = await db.transaction(async tx => {
      if (capped) {
        await takePromoCapLock(tx, promotion.credit_category);
      }
      return await executeGrant({ entity, options, promotion, dbOrTx: tx, amount_usd });
    });
    if (outcome.exhaustedCap !== undefined) {
      setCachedReachedCap(promotion.credit_category, outcome.exhaustedCap);
    }
    if (outcome.analytics) capturePromoGrantAnalytics(outcome.analytics);
    return outcome.result;
  } catch (error: unknown) {
    captureException(error, {
      tags: { source: 'promotional_credits_grant' },
      extra: {
        credit_category: promotion.credit_category,
        kilo_user_id: user.id,
        organization_id: entity.organization?.id ?? null,
      },
    });
    return { success: false, message: GRANT_MSG_UNEXPECTED_FAILURE };
  }
}

const PROMO_CAP_LOCK_NAMESPACE = 'promo-credit-cap';

/**
 * Serialize redemptions of one capped credit category for the duration of the
 * caller's transaction. The lock key is namespaced so it cannot contend with
 * other features' advisory locks. Released automatically on commit/rollback.
 */
async function takePromoCapLock(
  tx: DrizzleTransaction,
  promoCreditCategory: string
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`${PROMO_CAP_LOCK_NAMESPACE}:${promoCreditCategory}`}))`
  );
}

type PromoGrantAnalytics = Parameters<ReturnType<typeof PostHogClient>['capture']>[0];

type ExecuteGrantOutcome = {
  result: GrantCreditResult;
  /** Set when this committed call leaves the category's cap reached. */
  exhaustedCap?: number;
  analytics?: PromoGrantAnalytics;
};

function capturePromoGrantAnalytics(analytics: PromoGrantAnalytics): void {
  try {
    PostHogClient().capture(analytics);
  } catch {
    // ignore PostHog errors
  }
}

async function executeGrant({
  entity,
  options,
  promotion,
  dbOrTx,
  amount_usd,
}: {
  entity: CreditEntity;
  options: GrantCreditOptions;
  promotion: PromoCreditCategoryConfig;
  dbOrTx: DrizzleTransaction;
  amount_usd: number;
}): Promise<ExecuteGrantOutcome> {
  const user = entity.user;
  const organization_id = entity.organization?.id;
  let exhaustedCap: number | undefined;

  if (typeof promotion.total_redemptions_allowed === 'number') {
    const cap = promotion.total_redemptions_allowed;
    // The bounded count is read on the granting transaction. A failing query
    // means the limit cannot be verified, so no credit is issued.
    let totalRedemptions: number;
    try {
      totalRedemptions = await getBoundedRedemptionCount(dbOrTx, promotion.credit_category, cap);
    } catch (error) {
      captureException(error, {
        tags: { source: 'promotional_credits_redemption_count' },
        extra: { promoCreditCategory: promotion.credit_category },
      });
      return { result: { success: false, message: 'Failed to apply promotional credit' } };
    }
    if (totalRedemptions >= cap) {
      return {
        result: {
          success: false,
          message: `This promotional code ${GRANT_MSG_CAP_REACHED}`,
        },
        exhaustedCap: cap,
      };
    }
    if (totalRedemptions + 1 >= cap) {
      exhaustedCap = cap;
    }
  }

  const entityName = entity.organization?.name ?? user.google_user_email;
  const description = options.description ?? promotion.description;
  const explicit_expiry_date = options.credit_expiry_date ?? promotion.credit_expiry_date;
  const expiry_hours = options.expiry_hours ?? promotion.expiry_hours;
  const expiryFromHours = computeExpiryDateFromHours(expiry_hours);
  const policy =
    options.creditKind === 'paid'
      ? resolvePaidCreditPolicy({
          source: 'admin',
          purchasedAt: new Date(),
          terms: getPaidCreditTerms('admin'),
        })
      : null;
  const credit_expiry_date = policy
    ? policy.expiry_date
      ? new Date(policy.expiry_date)
      : null
    : getEarlierDate(explicit_expiry_date, expiryFromHours);
  const owner = organization_id
    ? { type: 'organization' as const, id: organization_id }
    : { type: 'user' as const, id: user.id };
  const current = await reconcileCreditExpirationsInTransaction(owner, dbOrTx);
  const baseline = Math.min(current.microdollars_used, current.total_microdollars_acquired);
  const new_credit_transaction_id = crypto.randomUUID();
  const insertStatementBase = dbOrTx.insert(credit_transactions).values({
    id: new_credit_transaction_id,
    kilo_user_id: user.id,
    organization_id: organization_id,
    created_by_kilo_user_id: options.created_by_kilo_user_id,
    is_free: options.creditKind !== 'paid',
    credit_source: 'promotion',
    ...policy,
    amount_microdollars: toMicrodollars(amount_usd),
    description: description,
    credit_category: promotion.credit_category,
    expiry_date: credit_expiry_date?.toISOString() || null,
    expiration_baseline_microdollars_used: baseline,
    original_baseline_microdollars_used: current.microdollars_used,
    check_category_uniqueness: promotion.is_idempotent,
  });
  const insertResult = await (promotion.is_idempotent
    ? insertStatementBase.onConflictDoNothing()
    : insertStatementBase);

  if (insertResult.rowCount === 0) {
    return {
      result: {
        success: false,
        message: promotion.is_idempotent
          ? `Code ${promotion.credit_category} ${GRANT_MSG_ALREADY_APPLIED} to ${entityName}.`
          : `FAIL: Code ${promotion.credit_category} not applied to ${entityName}.`,
      },
    };
  }

  if (amount_usd > 0) {
    await recordRefundDebtRepayment(dbOrTx, {
      owner,
      transactionId: new_credit_transaction_id,
      priorAcquired: current.total_microdollars_acquired,
      priorUsed: current.microdollars_used,
      amountMicrodollars: toMicrodollars(amount_usd),
    });
  }
  logExceptInTest(
    !organization_id
      ? `Adding ${amount_usd} promotional credits to user ${user.id}, ID: ${new_credit_transaction_id}`
      : `Granting ${amount_usd} promotional credits to organization ${organization_id} for user ${user.id}, ID: ${new_credit_transaction_id}`
  );

  if (!organization_id) {
    await dbOrTx
      .update(kilocode_users)
      .set({
        total_microdollars_acquired: sql`${kilocode_users.total_microdollars_acquired} + ${toMicrodollars(amount_usd)}`,
        ...(credit_expiry_date && {
          next_credit_expiration_at: sql`COALESCE(LEAST(${kilocode_users.next_credit_expiration_at}, ${credit_expiry_date.toISOString()}), ${credit_expiry_date.toISOString()})`,
        }),
      })
      .where(eq(kilocode_users.id, user.id));
  } else {
    await dbOrTx
      .update(organizations)
      .set({
        total_microdollars_acquired: sql`${organizations.total_microdollars_acquired} + ${toMicrodollars(amount_usd)}`,
        microdollars_balance: sql`${organizations.microdollars_balance} + ${toMicrodollars(amount_usd)}`,
        ...(credit_expiry_date && {
          next_credit_expiration_at: sql`COALESCE(LEAST(${organizations.next_credit_expiration_at}, ${credit_expiry_date.toISOString()}), ${credit_expiry_date.toISOString()})`,
        }),
      })
      .where(eq(organizations.id, organization_id));

    await createAuditLog({
      action: 'organization.promo_credit_granted',
      actor_id: user.id,
      actor_email: user.google_user_email,
      actor_name: user.google_user_name,
      details: { id: 'funds.granted', amount: amount_usd },
      organization_id: organization_id,
      message: `Granted $${amount_usd} promotional credit: ${description}`,
      tx: dbOrTx,
    });
  }

  const org_props = entity.organization
    ? {
        organization_id: organization_id,
        organization_name: entity.organization.name,
      }
    : {};
  const analytics: PromoGrantAnalytics = {
    distinctId: user.google_user_email,
    event: entity.organization
      ? 'organization_promotional_credits_issued'
      : 'promotional_credits_issued',
    properties: {
      credit_amount: amount_usd,
      credit_description: description,
      credit_category: promotion.credit_category,
      user_id: user.id,
      is_idempotent: !!promotion.is_idempotent,
      is_user_selfservicable: !!promotion.is_user_selfservicable,
      has_expiry: !!credit_expiry_date,
      expiry_date: credit_expiry_date?.toISOString(),
      ...org_props,
    },
  };

  return {
    result: successResult({
      message: !entity.organization
        ? `Successfully added $${amount_usd} credits to user ${user.id} (${user.google_user_email})`
        : `Successfully added $${amount_usd} credits to organization ${entity.organization.id} (${entity.organization.name})`,
      amount_usd,
      credit_transaction_id: new_credit_transaction_id,
    }),
    analytics,
    exhaustedCap,
  };
}

/**
 * Check if a user has received a promotional credit category
 */
export async function hasReceivedPromotion(userId: string, promoId: string): Promise<boolean> {
  const result = await db
    .select({ id: credit_transactions.id })
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.kilo_user_id, userId),
        eq(credit_transactions.credit_category, promoId)
      )
    )
    .limit(1);
  return result.length > 0;
}

const computeExpiryDateFromHours = (expiry_hours: number | undefined) =>
  expiry_hours ? new Date(Date.now() + expiry_hours * millisecondsInHour) : null;

const getEarlierDate = (
  date1: Date | null | undefined,
  date2: Date | null | undefined
): Date | null => (!(date1 && date2) ? (date1 ?? date2 ?? null) : date1 < date2 ? date1 : date2);
