import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { captureException } from '@sentry/nextjs';
import { getCustomerInfo } from './customerInfo';
import type { User, Organization } from '@kilocode/db/schema';
import { credit_transactions, kilocode_users, organizations } from '@kilocode/db/schema';
import { and, asc, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { createAuditLog } from './organizations/organization-audit-logs';
import { getPromoCreditCategory } from './promoCreditCategories';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import type { PromoCreditCategoryConfig } from './PromoCreditCategoryConfig';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { millisecondsInHour } from 'date-fns/constants';
import { successResult, type CustomResult } from '@kilocode/web-shared/lib/maybe-result';
import {
  CREDIT_EXPIRATION_CLOSURE_CATEGORIES,
  computeExpiration,
  earliestUnexpiredExpiry,
  reconcileCreditExpirationsInTransaction,
  type ExpiringTransaction,
} from '@kilocode/db/credit-expiration';
import { resolvePaidCreditPolicy } from './paidCreditPolicy';
import { getPaidCreditTerms } from './paidCreditPolicy.server';
import { recordRefundDebtRepayment } from '@kilocode/db/credit-refund-repayments';
import { adminAuditErrorCode } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  isPromoRedemptionErrorCode,
  PROMO_REDEMPTION_ERROR_CODES,
  type PromoRedemptionErrorCode,
} from '@kilocode/web-shared/lib/promo-redemption-error-codes';

export type CreditEntity = { user: User; organization: Organization | null };

export type DbOrTx = typeof db | DrizzleTransaction;

export type GrantCreditOptions = Pick<PromoCreditCategoryConfig, 'credit_category'> & {
  counts_as_selfservice: boolean;
  creditKind?: 'paid' | 'promotional';
  never_expire?: boolean;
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
    expiry_date?: string | null;
  },
  { message: string; errorCode?: string }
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
 * Bounded existence check: stops scanning as soon as the cap-th row is found
 * instead of counting every row for the category.
 */
async function hasReachedRedemptionCap(
  dbOrTx: DbOrTx,
  promoCreditCategory: string,
  cap: number
): Promise<boolean> {
  if (cap <= 0) return true;
  const result = await dbOrTx
    .select({ one: sql<number>`1` })
    .from(credit_transactions)
    .where(eq(credit_transactions.credit_category, promoCreditCategory))
    .limit(1)
    .offset(cap - 1);

  return result.length > 0;
}

const PROMO_CAP_CACHE_MAX_ENTRIES = 1000;
const PROMO_CAP_CACHE_TTL_MS = 60_000;

type PromoCapCacheEntry = { cap: number; expiresAt: number };

/**
 * Remembers categories whose redemption cap is exhausted so self-managed grant
 * attempts can reject without opening a transaction or taking the advisory
 * lock. Bounded by entry count and TTL; callers must invalidate when a
 * campaign's cap is changed.
 */
const promoCapExhaustedCache = new Map<string, PromoCapCacheEntry>();

export async function hasUserRedeemedPromoCategory(
  userId: string,
  promoCreditCategory: string,
  dbOrTx: DbOrTx = db
): Promise<boolean> {
  const rows = await dbOrTx
    .select({ id: credit_transactions.id })
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.kilo_user_id, userId),
        eq(credit_transactions.credit_category, promoCreditCategory)
      )
    )
    .limit(1);

  return rows.length > 0;
}

export function invalidatePromoCapCache(promoCreditCategory?: string): void {
  if (promoCreditCategory === undefined) {
    promoCapExhaustedCache.clear();
    return;
  }
  promoCapExhaustedCache.delete(promoCreditCategory);
}

function isPromoCapCachedExhausted(promoCreditCategory: string, cap: number): boolean {
  const entry = promoCapExhaustedCache.get(promoCreditCategory);
  if (!entry) return false;
  if (entry.expiresAt <= Date.now()) {
    promoCapExhaustedCache.delete(promoCreditCategory);
    return false;
  }
  // A raised cap above the cached exhausted cap requires a fresh DB check.
  return entry.cap >= cap;
}

function cachePromoCapExhausted(promoCreditCategory: string, cap: number): void {
  const now = Date.now();
  for (const [key, entry] of promoCapExhaustedCache) {
    if (entry.expiresAt <= now) promoCapExhaustedCache.delete(key);
  }
  if (!promoCapExhaustedCache.has(promoCreditCategory)) {
    while (promoCapExhaustedCache.size >= PROMO_CAP_CACHE_MAX_ENTRIES) {
      const oldest = promoCapExhaustedCache.keys().next().value;
      if (oldest === undefined) break;
      promoCapExhaustedCache.delete(oldest);
    }
  }
  promoCapExhaustedCache.set(promoCreditCategory, {
    cap,
    expiresAt: now + PROMO_CAP_CACHE_TTL_MS,
  });
}

type SelfServiceRedemptionResult = CustomResult<
  { message: string; creditAmount: number; expiryDate?: string },
  { message: string; errorCode?: PromoRedemptionErrorCode }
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
      errorCode: PROMO_REDEMPTION_ERROR_CODES.disabled,
    };
  }
  const promotion = await getPromoCreditCategory(credit_category);
  if (!promotion) {
    return {
      success: false,
      message: `Category ${credit_category} not found`,
      errorCode: PROMO_REDEMPTION_ERROR_CODES.not_found,
    };
  }
  const result = await grantCreditForCategoryConfig(
    { user, organization: null },
    { credit_category, counts_as_selfservice: true },
    promotion
  );
  if (!result.success) {
    return {
      success: false,
      message: result.message,
      errorCode: isPromoRedemptionErrorCode(result.errorCode) ? result.errorCode : undefined,
    };
  }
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
      errorCode: PROMO_REDEMPTION_ERROR_CODES.not_found,
    };
  }
  return await grantCreditForCategoryConfig(entity, options, promotion);
}

type PromoGrantValidation =
  | { success: true; amount_usd: number; promoCap: number | undefined }
  | {
      success: false;
      result: { success: false; message: string; errorCode: PromoRedemptionErrorCode };
    };

function validatePromoGrant(
  options: GrantCreditOptions,
  promotion: PromoCreditCategoryConfig
): PromoGrantValidation {
  if (options.counts_as_selfservice && !promotion.is_user_selfservicable) {
    return {
      success: false,
      result: {
        success: false,
        message: 'Invalid promotional code',
        errorCode: PROMO_REDEMPTION_ERROR_CODES.invalid,
      },
    };
  }

  if (promotion.promotion_ends_at && new Date() > promotion.promotion_ends_at) {
    return {
      success: false,
      result: {
        success: false,
        message: 'This promotional code has expired',
        errorCode: PROMO_REDEMPTION_ERROR_CODES.expired,
      },
    };
  }

  const amount_usd = options.amount_usd ?? promotion.amount_usd;
  if (amount_usd === undefined) {
    return {
      success: false,
      result: {
        success: false,
        message: `Missing required amount_usd for credit category ${promotion.credit_category}`,
        errorCode: PROMO_REDEMPTION_ERROR_CODES.missing_amount,
      },
    };
  }

  const promoCap = promotion.total_redemptions_allowed;
  if (typeof promoCap === 'number' && promoCap <= 0) {
    return {
      success: false,
      result: {
        success: false,
        message: `This promotional code ${GRANT_MSG_CAP_REACHED}`,
        errorCode: PROMO_REDEMPTION_ERROR_CODES.cap_reached,
      },
    };
  }

  return { success: true, amount_usd, promoCap };
}

export async function grantCreditForCategoryConfig(
  entity: CreditEntity,
  options: GrantCreditOptions,
  promotion: PromoCreditCategoryConfig
): Promise<GrantCreditResult> {
  const user = entity.user;
  const validation = validatePromoGrant(options, promotion);
  if (!validation.success) {
    return validation.result;
  }
  const { amount_usd, promoCap } = validation;
  const capped = typeof promoCap === 'number';
  const useCapCache = !options.dbOrTx;
  if (capped && useCapCache && isPromoCapCachedExhausted(promotion.credit_category, promoCap)) {
    return {
      success: false,
      message: `This promotional code ${GRANT_MSG_CAP_REACHED}`,
      errorCode: PROMO_REDEMPTION_ERROR_CODES.cap_reached,
    };
  }

  try {
    if (promotion.organization_requirement) {
      if (entity.organization == null)
        return {
          success: false,
          message: `Promo ${promotion.credit_category} applies to organizations only.`,
          errorCode: PROMO_REDEMPTION_ERROR_CODES.organization_only,
        };
      const requirementCheck = await promotion.organization_requirement(entity.organization);
      if (!requirementCheck.success) {
        logExceptInTest(
          `Organization requirement not met for ${promotion.credit_category}: ${requirementCheck.error}`
        );
        return {
          success: false,
          message: requirementCheck.error,
          errorCode: PROMO_REDEMPTION_ERROR_CODES.requirement_not_met,
        };
      }
    }

    if (promotion.customer_requirement) {
      if (entity.organization != null)
        return {
          success: false,
          message: `Promo ${promotion.credit_category} applies to individuals only.`,
          errorCode: PROMO_REDEMPTION_ERROR_CODES.individual_only,
        };
      const customerInfo = await getCustomerInfo(user, {});

      const requirementCheck = await promotion.customer_requirement(customerInfo);
      if (!requirementCheck.success)
        return {
          success: false,
          message: requirementCheck.error,
          errorCode: PROMO_REDEMPTION_ERROR_CODES.requirement_not_met,
        };
    }

    if (options.dbOrTx) {
      if (capped) {
        await takePromoCapLock(options.dbOrTx, promotion.credit_category);
      }
      return await executeGrant({
        entity,
        options,
        promotion,
        dbOrTx: options.dbOrTx,
        amount_usd,
      });
    }
    const result = await db.transaction(async tx => {
      if (capped) {
        await takePromoCapLock(tx, promotion.credit_category);
      }
      return await executeGrant({ entity, options, promotion, dbOrTx: tx, amount_usd });
    });
    if (capped && !result.success && result.message.includes(GRANT_MSG_CAP_REACHED)) {
      cachePromoCapExhausted(promotion.credit_category, promoCap);
    }
    return result;
  } catch (error: unknown) {
    captureException(error, {
      tags: { source: 'promotional_credits_grant' },
      extra: {
        credit_category: promotion.credit_category,
        kilo_user_id: user.id,
        organization_id: entity.organization?.id ?? null,
      },
    });
    return {
      success: false,
      message: GRANT_MSG_UNEXPECTED_FAILURE,
      errorCode: PROMO_REDEMPTION_ERROR_CODES.unexpected_failure,
    };
  }
}

const PROMO_CAP_LOCK_NAMESPACE = 'promo-credit-cap';

export const BULK_PROMO_GRANT_BATCH_SIZE = 200;
const BULK_PROMO_GRANT_FALLBACK_CONCURRENCY = 5;

export type BulkPromoGrantUser = Pick<User, 'id' | 'google_user_email'>;

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) continue;
      results[index] = await fn(item, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

/**
 * Grants one promotional category to many personal accounts. Simple, uncapped,
 * non-idempotent categories are processed in chunked multi-user transactions,
 * locking users in ascending id order and batching expiration reconciliation,
 * inserts, and balance updates. Categories whose semantics require per-user
 * transactions (caps, idempotency, or requirements) fall back to the single-user
 * flow. If a chunk transaction fails, that chunk is retried per user so one bad
 * account cannot fail its neighbors.
 */
export async function grantBulkPersonalCreditsForCategoryConfig(
  users: BulkPromoGrantUser[],
  options: GrantCreditOptions,
  promotion: PromoCreditCategoryConfig
): Promise<GrantCreditResult[]> {
  if (users.length === 0) return [];

  const validation = validatePromoGrant(options, promotion);
  if (!validation.success) {
    return users.map(() => ({ ...validation.result }));
  }
  const { amount_usd, promoCap } = validation;

  const requiresPerUserFlow =
    typeof promoCap === 'number' ||
    promotion.organization_requirement != null ||
    promotion.customer_requirement != null ||
    promotion.is_idempotent === true;

  const grantOne = async (user: BulkPromoGrantUser): Promise<GrantCreditResult> => {
    try {
      const [fullUser] = await db
        .select()
        .from(kilocode_users)
        .where(eq(kilocode_users.id, user.id))
        .limit(1);
      if (!fullUser) {
        return {
          success: false,
          message: `User ${user.id} not found`,
          errorCode: 'user_not_found',
        };
      }
      return await grantCreditForCategoryConfig(
        { user: fullUser, organization: null },
        options,
        promotion
      );
    } catch (error) {
      return {
        success: false,
        message: error instanceof Error ? error.message : GRANT_MSG_UNEXPECTED_FAILURE,
        errorCode: adminAuditErrorCode(error),
      };
    }
  };

  if (requiresPerUserFlow) {
    return mapWithConcurrency(users, BULK_PROMO_GRANT_FALLBACK_CONCURRENCY, grantOne);
  }

  const results = new Array<GrantCreditResult | undefined>(users.length);
  const entries = users
    .map((user, index) => ({ user, index }))
    .sort((a, b) => a.user.id.localeCompare(b.user.id));

  const now = new Date();
  const amountMicrodollars = toMicrodollars(amount_usd);
  const description = options.description ?? promotion.description;
  const policy =
    options.creditKind === 'paid'
      ? resolvePaidCreditPolicy({
          source: 'admin',
          purchasedAt: new Date(),
          terms: getPaidCreditTerms('admin'),
        })
      : null;
  const creditExpiryDate = resolveGrantExpiryDate(options, promotion, policy);
  const expiryIso = creditExpiryDate?.toISOString() ?? null;

  for (let chunkStart = 0; chunkStart < entries.length; chunkStart += BULK_PROMO_GRANT_BATCH_SIZE) {
    const chunk = entries.slice(chunkStart, chunkStart + BULK_PROMO_GRANT_BATCH_SIZE);
    let chunkResults: {
      index: number;
      user: BulkPromoGrantUser;
      transactionId: string;
      result: GrantCreditResult;
    }[];
    try {
      chunkResults = await db.transaction(async tx => {
        const chunkUserIds = chunk.map(entry => entry.user.id);
        const lockedUsers = await tx
          .select({
            id: kilocode_users.id,
            microdollars_used: kilocode_users.microdollars_used,
            total_microdollars_acquired: kilocode_users.total_microdollars_acquired,
            next_credit_expiration_at: kilocode_users.next_credit_expiration_at,
          })
          .from(kilocode_users)
          .where(inArray(kilocode_users.id, chunkUserIds))
          .orderBy(asc(kilocode_users.id))
          .for('no key update');
        if (lockedUsers.length !== chunkUserIds.length) {
          throw new Error('Bulk credit grant user missing at lock time');
        }
        const lockedById = new Map(lockedUsers.map(user => [user.id, user]));

        const closures = alias(credit_transactions, 'processed_expiration');
        const expiredCredits = tx
          .select({
            original_transaction_id: closures.original_transaction_id,
            credit_category: closures.credit_category,
          })
          .from(closures)
          .where(
            and(
              eq(closures.original_transaction_id, credit_transactions.id),
              inArray(closures.credit_category, [...CREDIT_EXPIRATION_CLOSURE_CATEGORIES])
            )
          )
          .limit(1)
          .as('expired_credits');

        const loadOpenLots = (userIds: string[], expiryCondition: SQL) =>
          tx
            .select({
              kilo_user_id: credit_transactions.kilo_user_id,
              id: credit_transactions.id,
              amount_microdollars: credit_transactions.amount_microdollars,
              expiration_baseline_microdollars_used:
                credit_transactions.expiration_baseline_microdollars_used,
              consumed_microdollars: credit_transactions.consumed_microdollars,
              retired_microdollars: credit_transactions.retired_microdollars,
              paid_credit_policy: credit_transactions.paid_credit_policy,
              credit_source: credit_transactions.credit_source,
              source_transaction_id: credit_transactions.source_transaction_id,
              expiry_date: credit_transactions.expiry_date,
              description: credit_transactions.description,
              is_free: credit_transactions.is_free,
            })
            .from(credit_transactions)
            .leftJoinLateral(expiredCredits, sql`true`)
            .where(
              and(
                inArray(credit_transactions.kilo_user_id, userIds),
                isNull(credit_transactions.organization_id),
                sql`${credit_transactions.amount_microdollars} > 0`,
                expiryCondition,
                isNull(expiredCredits.original_transaction_id)
              )
            );

        const expiringLots = await loadOpenLots(
          chunkUserIds,
          isNotNull(credit_transactions.expiry_date)
        );
        const dueUserIds = new Set(
          expiringLots
            .filter(lot => lot.expiry_date !== null && new Date(lot.expiry_date) <= now)
            .map(lot => lot.kilo_user_id)
        );
        const neverExpiringLots =
          dueUserIds.size > 0
            ? await loadOpenLots([...dueUserIds], isNull(credit_transactions.expiry_date))
            : [];
        const lotsByUser = new Map<string, ExpiringTransaction[]>();
        for (const lot of [...expiringLots, ...neverExpiringLots]) {
          const list = lotsByUser.get(lot.kilo_user_id);
          if (list) list.push(lot);
          else lotsByUser.set(lot.kilo_user_id, [lot]);
        }

        const postExpirationState = new Map<
          string,
          {
            id: string;
            microdollars_used: number;
            total_microdollars_acquired: number;
            next_credit_expiration_at: string | null;
          }
        >();
        const expirationRows: (typeof credit_transactions.$inferInsert)[] = [];
        const baselineUpdates: { id: string; baseline: number }[] = [];

        for (const { user } of chunk) {
          const state = lockedById.get(user.id);
          if (!state) throw new Error('Bulk credit grant user missing at lock time');
          const lots = lotsByUser.get(user.id) ?? [];
          const result = computeExpiration(lots, state, now, user.id);
          const expiredIds = new Set(
            result.newTransactions.map(transaction => transaction.original_transaction_id)
          );
          const nextExpiration = earliestUnexpiredExpiry(lots, expiredIds);
          const adjustment = result.newTransactions.reduce(
            (sum, transaction) => sum + (transaction.amount_microdollars ?? 0),
            0
          );
          postExpirationState.set(user.id, {
            ...state,
            total_microdollars_acquired: state.total_microdollars_acquired + adjustment,
            next_credit_expiration_at: nextExpiration,
          });
          expirationRows.push(...result.newTransactions);
          for (const [id, baseline] of result.newBaselines) {
            baselineUpdates.push({ id, baseline });
          }
        }

        for (let offset = 0; offset < expirationRows.length; offset += 1000) {
          await tx.insert(credit_transactions).values(expirationRows.slice(offset, offset + 1000));
        }
        if (baselineUpdates.length > 0) {
          await tx.execute(sql`
            UPDATE ${credit_transactions} AS credit_transaction
            SET expiration_baseline_microdollars_used = update_values.baseline
            FROM jsonb_to_recordset(${JSON.stringify(baselineUpdates)}::jsonb) AS update_values(
              id uuid,
              baseline bigint
            )
            WHERE credit_transaction.id = update_values.id
          `);
        }

        const grantRows: (typeof credit_transactions.$inferInsert)[] = [];
        const grants: {
          index: number;
          user: BulkPromoGrantUser;
          transactionId: string;
          priorState: {
            microdollars_used: number;
            total_microdollars_acquired: number;
            next_credit_expiration_at: string | null;
          };
        }[] = [];

        for (const { user, index } of chunk) {
          const state = postExpirationState.get(user.id);
          if (!state) throw new Error('Bulk credit grant user missing at lock time');
          const transactionId = crypto.randomUUID();
          grantRows.push({
            id: transactionId,
            kilo_user_id: user.id,
            organization_id: null,
            created_by_kilo_user_id: options.created_by_kilo_user_id,
            is_free: options.creditKind !== 'paid',
            credit_source: 'promotion',
            ...policy,
            amount_microdollars: amountMicrodollars,
            description,
            credit_category: promotion.credit_category,
            expiry_date: expiryIso,
            expiration_baseline_microdollars_used: Math.min(
              state.microdollars_used,
              state.total_microdollars_acquired
            ),
            original_baseline_microdollars_used: state.microdollars_used,
            check_category_uniqueness: promotion.is_idempotent,
          });
          grants.push({ index, user, transactionId, priorState: state });
        }
        await tx.insert(credit_transactions).values(grantRows);

        for (const grant of grants) {
          if (
            amountMicrodollars > 0 &&
            grant.priorState.microdollars_used > grant.priorState.total_microdollars_acquired
          ) {
            await recordRefundDebtRepayment(tx, {
              owner: { type: 'user', id: grant.user.id },
              transactionId: grant.transactionId,
              priorAcquired: grant.priorState.total_microdollars_acquired,
              priorUsed: grant.priorState.microdollars_used,
              amountMicrodollars,
            });
          }
        }

        const userUpdates = grants.map(grant => {
          const nextExpiration = getEarlierDate(
            grant.priorState.next_credit_expiration_at
              ? new Date(grant.priorState.next_credit_expiration_at)
              : null,
            creditExpiryDate
          );
          return {
            id: grant.user.id,
            total_microdollars_acquired:
              grant.priorState.total_microdollars_acquired + amountMicrodollars,
            next_credit_expiration_at: nextExpiration?.toISOString() ?? null,
          };
        });
        await tx.execute(sql`
          UPDATE ${kilocode_users} AS user_row
          SET total_microdollars_acquired = update_values.total_microdollars_acquired,
              next_credit_expiration_at = update_values.next_credit_expiration_at
          FROM jsonb_to_recordset(${JSON.stringify(userUpdates)}::jsonb) AS update_values(
            id text,
            total_microdollars_acquired bigint,
            next_credit_expiration_at timestamptz
          )
          WHERE user_row.id = update_values.id
        `);

        return grants.map(grant => ({
          index: grant.index,
          user: grant.user,
          transactionId: grant.transactionId,
          result: successResult({
            message:
              `Successfully added $${amount_usd} credits to user ${grant.user.id} ` +
              `(${grant.user.google_user_email})`,
            amount_usd,
            credit_transaction_id: grant.transactionId,
          }),
        }));
      });
    } catch {
      for (const { user, index } of chunk) {
        results[index] = await grantOne(user);
      }
      continue;
    }

    for (const grant of chunkResults) {
      results[grant.index] = grant.result;
      logExceptInTest(
        `Adding ${amount_usd} promotional credits to user ${grant.user.id}, ` +
          `ID: ${grant.transactionId}`
      );
      try {
        PostHogClient().capture({
          distinctId: grant.user.google_user_email,
          event: 'promotional_credits_issued',
          properties: {
            credit_amount: amount_usd,
            credit_description: description,
            credit_category: promotion.credit_category,
            user_id: grant.user.id,
            is_idempotent: !!promotion.is_idempotent,
            is_user_selfservicable: !!promotion.is_user_selfservicable,
            has_expiry: !!creditExpiryDate,
            expiry_date: expiryIso,
          },
        });
      } catch {
        // ignore PostHog errors
      }
    }
  }

  return results.map(
    result =>
      result ?? {
        success: false,
        message: GRANT_MSG_UNEXPECTED_FAILURE,
      }
  );
}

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
}): Promise<GrantCreditResult> {
  const user = entity.user;
  const organization_id = entity.organization?.id;

  if (typeof promotion.total_redemptions_allowed === 'number') {
    // The cap check is read on the granting transaction. A failing check
    // query means the limit cannot be verified, so no credit is issued.
    let reachedCap: boolean;
    try {
      reachedCap = await hasReachedRedemptionCap(
        dbOrTx,
        promotion.credit_category,
        promotion.total_redemptions_allowed
      );
    } catch (error) {
      captureException(error, {
        tags: { source: 'promotional_credits_redemption_count' },
        extra: { promoCreditCategory: promotion.credit_category },
      });
      return {
        success: false,
        message: 'Failed to apply promotional credit',
        errorCode: PROMO_REDEMPTION_ERROR_CODES.failed_to_apply,
      };
    }
    if (reachedCap) {
      return {
        success: false,
        message: `This promotional code ${GRANT_MSG_CAP_REACHED}`,
        errorCode: PROMO_REDEMPTION_ERROR_CODES.cap_reached,
      };
    }
  }

  const entityName = entity.organization?.name ?? user.google_user_email;
  const description = options.description ?? promotion.description;
  const policy =
    options.creditKind === 'paid'
      ? resolvePaidCreditPolicy({
          source: 'admin',
          purchasedAt: new Date(),
          terms: getPaidCreditTerms('admin'),
        })
      : null;
  const credit_expiry_date = resolveGrantExpiryDate(options, promotion, policy);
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
  const returning = { expiry_date: credit_transactions.expiry_date };
  const insertResult = await (promotion.is_idempotent
    ? insertStatementBase.onConflictDoNothing().returning(returning)
    : insertStatementBase.returning(returning));

  if (insertResult.length === 0) {
    return {
      success: false,
      message: promotion.is_idempotent
        ? `Code ${promotion.credit_category} ${GRANT_MSG_ALREADY_APPLIED} to ${entityName}.`
        : `FAIL: Code ${promotion.credit_category} not applied to ${entityName}.`,
      errorCode: promotion.is_idempotent
        ? PROMO_REDEMPTION_ERROR_CODES.already_applied
        : PROMO_REDEMPTION_ERROR_CODES.failed_to_apply,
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

  try {
    const org_props = entity.organization
      ? {
          organization_id: organization_id,
          organization_name: entity.organization.name,
        }
      : {};
    PostHogClient().capture({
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
    });
  } catch {
    // ignore PostHog errors
  }

  return successResult({
    message: !entity.organization
      ? `Successfully added $${amount_usd} credits to user ${user.id} (${user.google_user_email})`
      : `Successfully added $${amount_usd} credits to organization ${entity.organization.id} (${entity.organization.name})`,
    amount_usd,
    credit_transaction_id: new_credit_transaction_id,
    expiry_date: insertResult[0]?.expiry_date ?? null,
  });
}

const computeExpiryDateFromHours = (expiry_hours: number | undefined) =>
  expiry_hours ? new Date(Date.now() + expiry_hours * millisecondsInHour) : null;

const getEarlierDate = (
  date1: Date | null | undefined,
  date2: Date | null | undefined
): Date | null => (!(date1 && date2) ? (date1 ?? date2 ?? null) : date1 < date2 ? date1 : date2);

const resolveGrantExpiryDate = (
  options: Pick<GrantCreditOptions, 'credit_expiry_date' | 'expiry_hours' | 'never_expire'>,
  promotion: Pick<PromoCreditCategoryConfig, 'credit_expiry_date' | 'expiry_hours'>,
  policy: { expiry_date: string | null } | null
): Date | null => {
  if (policy) return policy.expiry_date ? new Date(policy.expiry_date) : null;
  if (options.never_expire === true) return null;
  const explicitExpiryDate = options.credit_expiry_date ?? promotion.credit_expiry_date;
  const expiryHours = options.expiry_hours ?? promotion.expiry_hours;
  return getEarlierDate(explicitExpiryDate, computeExpiryDateFromHours(expiryHours));
};
