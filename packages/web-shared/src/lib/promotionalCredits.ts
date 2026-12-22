import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { captureException } from '@sentry/nextjs';
import { getCustomerInfo } from './customerInfo';
import type { User, Organization } from '@kilocode/db/schema';
import { credit_transactions, kilocode_users, organizations } from '@kilocode/db/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import { createAuditLog } from './organizations/organization-audit-logs';
import { getPromoCreditCategory } from './promoCreditCategories';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import type { PromoCreditCategoryConfig } from './PromoCreditCategoryConfig';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { millisecondsInHour } from 'date-fns/constants';
import { successResult, type CustomResult } from '@kilocode/web-shared/lib/maybe-result';
import {
  prepareUserCreditExpirationsBatchInTransaction,
  reconcileCreditExpirationsInTransaction,
  updateUserCreditBalancesAndExpirationsInTransaction,
} from '@kilocode/db/credit-expiration';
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

export type GrantCreditResult = CustomResult<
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

  const promoCap = promotion.total_redemptions_allowed;
  const capped = typeof promoCap === 'number';
  if (capped && promoCap <= 0) {
    return {
      success: false,
      message: `This promotional code ${GRANT_MSG_CAP_REACHED}`,
    };
  }
  const useCapCache = !options.dbOrTx;
  if (capped && useCapCache && isPromoCapCachedExhausted(promotion.credit_category, promoCap)) {
    return {
      success: false,
      message: `This promotional code ${GRANT_MSG_CAP_REACHED}`,
    };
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
    return { success: false, message: GRANT_MSG_UNEXPECTED_FAILURE };
  }
}

const BULK_GRANT_CHUNK_SIZE = 100;

type BulkGrantUser = Pick<User, 'id' | 'google_user_email'>;

/**
 * Grants credits for many individual users with batched transactions. Validation
 * and failure messages match `grantCreditForCategoryConfig`; categories that
 * need per-redemption checks fall back to that per-user path.
 */
export async function grantBulkUserCreditsForCategoryConfig(
  users: BulkGrantUser[],
  options: GrantCreditOptions,
  promotion: PromoCreditCategoryConfig
): Promise<Map<string, GrantCreditResult>> {
  const results = new Map<string, GrantCreditResult>();
  if (users.length === 0) return results;
  const dedupedUsers: BulkGrantUser[] = [];
  const seenUserIds = new Set<string>();
  for (const user of users) {
    if (seenUserIds.has(user.id)) continue;
    seenUserIds.add(user.id);
    dedupedUsers.push(user);
  }
  const failAll = (message: string) => {
    for (const user of dedupedUsers) {
      results.set(user.id, { success: false, message });
    }
    return results;
  };

  const now = new Date();
  if (options.counts_as_selfservice && !promotion.is_user_selfservicable) {
    return failAll('Invalid promotional code');
  }
  if (promotion.promotion_ends_at && now > promotion.promotion_ends_at) {
    return failAll('This promotional code has expired');
  }
  const amount_usd = options.amount_usd ?? promotion.amount_usd;
  if (amount_usd === undefined) {
    return failAll(`Missing required amount_usd for credit category ${promotion.credit_category}`);
  }
  const promoCap = promotion.total_redemptions_allowed;
  if (typeof promoCap === 'number' && promoCap <= 0) {
    return failAll(`This promotional code ${GRANT_MSG_CAP_REACHED}`);
  }

  const grantPerUser = async (targets: BulkGrantUser[]) => {
    const perUserResults = new Map<string, GrantCreditResult>();
    if (targets.length === 0) return perUserResults;
    const readDb = options.dbOrTx ?? db;
    const fullUsers = await readDb
      .select()
      .from(kilocode_users)
      .where(
        inArray(
          kilocode_users.id,
          targets.map(user => user.id)
        )
      );
    const fullUserById = new Map(fullUsers.map(user => [user.id, user]));
    for (const user of targets) {
      try {
        const fullUser = fullUserById.get(user.id);
        if (!fullUser) throw new Error(`Credit owner not found: user:${user.id}`);
        perUserResults.set(
          user.id,
          await grantCreditForCategoryConfig(
            { organization: null, user: fullUser },
            options,
            promotion
          )
        );
      } catch (error: unknown) {
        captureException(error, {
          tags: { source: 'promotional_credits_grant' },
          extra: {
            credit_category: promotion.credit_category,
            kilo_user_id: user.id,
            organization_id: null,
          },
        });
        perUserResults.set(user.id, { success: false, message: GRANT_MSG_UNEXPECTED_FAILURE });
      }
    }
    return perUserResults;
  };

  const needsPerUserTransaction =
    options.dbOrTx !== undefined ||
    options.creditKind === 'paid' ||
    options.counts_as_selfservice ||
    typeof promoCap === 'number' ||
    promotion.organization_requirement !== undefined ||
    promotion.customer_requirement !== undefined;
  if (needsPerUserTransaction) {
    for (const [id, result] of await grantPerUser(dedupedUsers)) results.set(id, result);
    return results;
  }

  const description = options.description ?? promotion.description;
  const explicitExpiryDate = options.credit_expiry_date ?? promotion.credit_expiry_date;
  const expiryHours = options.expiry_hours ?? promotion.expiry_hours;
  const expiryFromHours = expiryHours
    ? new Date(now.getTime() + expiryHours * millisecondsInHour)
    : null;
  const creditExpiryDate = getEarlierDate(explicitExpiryDate, expiryFromHours);
  const amountMicrodollars = toMicrodollars(amount_usd);

  type BulkGrantEntry = { user: BulkGrantUser; grantId: string };
  type BulkGrantChunkOutcome = {
    chunkResults: Map<string, GrantCreditResult>;
    inserted: BulkGrantEntry[];
  };

  const buildChunkOutcome = (
    entries: BulkGrantEntry[],
    insertedIds: Set<string>
  ): BulkGrantChunkOutcome => {
    const chunkResults = new Map<string, GrantCreditResult>();
    const inserted = entries.filter(entry => insertedIds.has(entry.grantId));
    for (const entry of entries) {
      if (insertedIds.has(entry.grantId)) continue;
      chunkResults.set(entry.user.id, {
        success: false,
        message: promotion.is_idempotent
          ? `Code ${promotion.credit_category} ${GRANT_MSG_ALREADY_APPLIED} to ${entry.user.google_user_email}.`
          : `FAIL: Code ${promotion.credit_category} not applied to ${entry.user.google_user_email}.`,
      });
    }
    for (const entry of inserted) {
      chunkResults.set(entry.user.id, {
        success: true,
        message: `Successfully added $${amount_usd} credits to user ${entry.user.id} (${entry.user.google_user_email})`,
        amount_usd,
        credit_transaction_id: entry.grantId,
      });
    }
    return { chunkResults, inserted };
  };

  const earlierExpiration = (current: string | null, next: Date | null): string | null => {
    if (!next) return current;
    if (!current) return next.toISOString();
    return new Date(current).getTime() <= next.getTime() ? current : next.toISOString();
  };

  const grantChunkInTransaction = (entries: BulkGrantEntry[]) =>
    db.transaction(async tx => {
      const plan = await prepareUserCreditExpirationsBatchInTransaction(
        entries.map(entry => entry.user.id),
        tx,
        now
      );
      const pending = entries.map(entry => {
        const current = plan.states.get(entry.user.id);
        if (!current) throw new Error(`Credit owner not found: user:${entry.user.id}`);
        const baseline = Math.min(current.microdollars_used, current.total_microdollars_acquired);
        return { ...entry, current, baseline };
      });
      const insertRows = pending.map(({ user, current, grantId, baseline }) => ({
        id: grantId,
        kilo_user_id: user.id,
        created_by_kilo_user_id: options.created_by_kilo_user_id,
        is_free: true,
        credit_source: 'promotion',
        amount_microdollars: amountMicrodollars,
        description,
        credit_category: promotion.credit_category,
        expiry_date: creditExpiryDate?.toISOString() || null,
        expiration_baseline_microdollars_used: baseline,
        original_baseline_microdollars_used: current.microdollars_used,
        check_category_uniqueness: promotion.is_idempotent,
      }));
      let insertedIds: Set<string>;
      if (promotion.is_idempotent) {
        const inserted = await tx
          .insert(credit_transactions)
          .values(insertRows)
          .onConflictDoNothing()
          .returning({ id: credit_transactions.id });
        insertedIds = new Set(inserted.map(row => row.id));
      } else {
        await tx.insert(credit_transactions).values(insertRows);
        insertedIds = new Set(pending.map(entry => entry.grantId));
      }

      const outcome = buildChunkOutcome(entries, insertedIds);
      const insertedPending = pending.filter(entry => insertedIds.has(entry.grantId));

      if (amountMicrodollars > 0) {
        for (const entry of insertedPending) {
          if (entry.current.microdollars_used > entry.current.total_microdollars_acquired) {
            await recordRefundDebtRepayment(tx, {
              owner: { type: 'user', id: entry.user.id },
              transactionId: entry.grantId,
              priorAcquired: entry.current.total_microdollars_acquired,
              priorUsed: entry.current.microdollars_used,
              amountMicrodollars,
            });
          }
        }
      }

      const ownerUpdatesById = new Map(plan.ownerUpdates.map(update => [update.id, update]));
      for (const entry of insertedPending) {
        const existing = ownerUpdatesById.get(entry.user.id);
        const baseAcquired = existing
          ? existing.total_microdollars_acquired
          : entry.current.total_microdollars_acquired;
        const baseExpiration = existing
          ? existing.next_credit_expiration_at
          : entry.current.next_credit_expiration_at;
        ownerUpdatesById.set(entry.user.id, {
          id: entry.user.id,
          total_microdollars_acquired: baseAcquired + amountMicrodollars,
          next_credit_expiration_at: earlierExpiration(baseExpiration, creditExpiryDate),
        });
      }
      await updateUserCreditBalancesAndExpirationsInTransaction(tx, [...ownerUpdatesById.values()]);

      return outcome;
    });

  for (let offset = 0; offset < dedupedUsers.length; offset += BULK_GRANT_CHUNK_SIZE) {
    const chunk = dedupedUsers.slice(offset, offset + BULK_GRANT_CHUNK_SIZE);
    const sortedChunk = [...chunk].sort((a, b) => a.id.localeCompare(b.id));
    const entries: BulkGrantEntry[] = sortedChunk.map(user => ({
      user,
      grantId: crypto.randomUUID(),
    }));
    let outcome: BulkGrantChunkOutcome | undefined;
    try {
      outcome = await grantChunkInTransaction(entries);
    } catch (error: unknown) {
      captureException(error, {
        tags: { source: 'promotional_credits_bulk_grant_chunk' },
        extra: {
          credit_category: promotion.credit_category,
          kilo_user_ids: entries.map(entry => entry.user.id),
        },
      });
      let existingIds: Set<string>;
      try {
        const existing = await db
          .select({ id: credit_transactions.id })
          .from(credit_transactions)
          .where(
            inArray(
              credit_transactions.id,
              entries.map(entry => entry.grantId)
            )
          );
        existingIds = new Set(existing.map(row => row.id));
      } catch (recoveryError: unknown) {
        captureException(recoveryError, {
          tags: { source: 'promotional_credits_bulk_grant_recovery' },
          extra: {
            credit_category: promotion.credit_category,
            kilo_user_ids: entries.map(entry => entry.user.id),
          },
        });
        for (const entry of entries) {
          results.set(entry.user.id, { success: false, message: GRANT_MSG_UNEXPECTED_FAILURE });
        }
        continue;
      }
      if (existingIds.size > 0) {
        outcome = buildChunkOutcome(entries, existingIds);
      } else if (promotion.is_idempotent) {
        // Idempotent categories are protected by the uniqueness index, so a
        // per-user retry cannot double-grant.
        for (const [id, result] of await grantPerUser(sortedChunk)) results.set(id, result);
        continue;
      } else {
        // A zero-row probe cannot distinguish rollback from an unknown commit
        // outcome, and non-idempotent grants have no uniqueness guard. Do not
        // re-issue them from this catch.
        for (const entry of entries) {
          results.set(entry.user.id, { success: false, message: GRANT_MSG_UNEXPECTED_FAILURE });
        }
        continue;
      }
    }
    if (!outcome) continue;

    for (const entry of outcome.inserted) {
      logExceptInTest(
        `Adding ${amount_usd} promotional credits to user ${entry.user.id}, ID: ${entry.grantId}`
      );
      try {
        PostHogClient().capture({
          distinctId: entry.user.google_user_email,
          event: 'promotional_credits_issued',
          properties: {
            credit_amount: amount_usd,
            credit_description: description,
            credit_category: promotion.credit_category,
            user_id: entry.user.id,
            is_idempotent: !!promotion.is_idempotent,
            is_user_selfservicable: !!promotion.is_user_selfservicable,
            has_expiry: !!creditExpiryDate,
            expiry_date: creditExpiryDate?.toISOString(),
          },
        });
      } catch {
        // ignore PostHog errors
      }
    }
    for (const [id, result] of outcome.chunkResults) results.set(id, result);
  }

  return results;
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
      return { success: false, message: 'Failed to apply promotional credit' };
    }
    if (reachedCap) {
      return {
        success: false,
        message: `This promotional code ${GRANT_MSG_CAP_REACHED}`,
      };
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
      success: false,
      message: promotion.is_idempotent
        ? `Code ${promotion.credit_category} ${GRANT_MSG_ALREADY_APPLIED} to ${entityName}.`
        : `FAIL: Code ${promotion.credit_category} not applied to ${entityName}.`,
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
  });
}

const computeExpiryDateFromHours = (expiry_hours: number | undefined) =>
  expiry_hours ? new Date(Date.now() + expiry_hours * millisecondsInHour) : null;

const getEarlierDate = (
  date1: Date | null | undefined,
  date2: Date | null | undefined
): Date | null => (!(date1 && date2) ? (date1 ?? date2 ?? null) : date1 < date2 ? date1 : date2);
