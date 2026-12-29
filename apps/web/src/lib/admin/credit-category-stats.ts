import { db } from '@kilocode/web-shared/lib/drizzle';
import { credit_transactions, kilocode_users } from '@kilocode/db/schema';
import {
  toGuiCreditCategory,
  type GuiCreditCategory,
  type GuiCreditCategoryStatistics,
  type PromoCreditCategoryConfig,
} from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import { sql, eq, isNull } from 'drizzle-orm';

// Virtual category sentinel for paid credits (credit_transactions.credit_category IS NULL).
export const PAID_CREDIT_CATEGORY_KEY = '<null:paid>';
export const PAID_CREDIT_CATEGORY_METADATA: GuiCreditCategory = {
  credit_category: PAID_CREDIT_CATEGORY_KEY,
  adminUI_label: 'Paid Credits',
  description: 'Credits purchased by users',
  customer_requirement_name: undefined,
  organization_requirement_name: undefined,
};

export type CreditCategoryAggregateStats = {
  credit_category: string | null;
  user_count: number;
  credit_count: number;
  total_dollars: number;
  user_count_last_week: number;
  credit_count_last_week: number;
  total_dollars_last_week: number;
  first_used_at: string | null;
  last_used_at: string | null;
  blocked_user_count: number;
};

export function toGuiCreditCategoryStatistics(
  stats: CreditCategoryAggregateStats,
  config: PromoCreditCategoryConfig | undefined
): GuiCreditCategoryStatistics {
  // Shared sentinel for paid credits (credit_transactions.credit_category IS NULL), which
  // have no promo category config.
  const credit_category = stats.credit_category ?? PAID_CREDIT_CATEGORY_KEY;

  return {
    customer_requirement_name: undefined,
    organization_requirement_name: undefined,
    ...(stats.credit_category === null
      ? PAID_CREDIT_CATEGORY_METADATA
      : config && toGuiCreditCategory(config)),
    credit_category,
    user_count: stats.user_count,
    credit_count: stats.credit_count,
    total_dollars: stats.total_dollars,
    user_count_last_week: stats.user_count_last_week,
    credit_count_last_week: stats.credit_count_last_week,
    total_dollars_last_week: stats.total_dollars_last_week,
    first_used_at: stats.first_used_at ? new Date(stats.first_used_at) : null,
    last_used_at: stats.last_used_at ? new Date(stats.last_used_at) : null,
    blocked_user_count: stats.blocked_user_count,
  };
}

export const CREDIT_CATEGORY_STATS_CACHE_TTL_MS = 60_000;
export const CREDIT_CATEGORY_STATS_CACHE_MAX_ENTRIES = 100;

const ALL_CATEGORIES_CACHE_KEY = 'all';
const EXPIRATION_CATEGORY_KEY = 'credits_expired';

type CacheEntry = {
  value: CreditCategoryAggregateStats[];
  expiresAt: number;
};

type InFlightEntry = {
  generation: number;
  promise: Promise<CreditCategoryAggregateStats[]>;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightEntry>();
let cacheGeneration = 0;

function cacheKeyFor(key: string | null): string {
  return key === null ? ALL_CATEGORIES_CACHE_KEY : `key:${key}`;
}

async function queryCreditCategoryStats(
  key: string | null
): Promise<CreditCategoryAggregateStats[]> {
  const oneWeekAgo = new Date();
  oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);
  const oneWeekAgoIso = oneWeekAgo.toISOString();

  const whereCondition = !key
    ? undefined
    : key === PAID_CREDIT_CATEGORY_KEY
      ? isNull(credit_transactions.credit_category)
      : eq(credit_transactions.credit_category, key);

  return (
    await db
      .select({
        credit_category: credit_transactions.credit_category,
        user_count: sql<number>`COUNT(DISTINCT ${credit_transactions.kilo_user_id})::int`,
        credit_count: sql<number>`COUNT(${credit_transactions.id})::int`,
        total_dollars: sql<number>`COALESCE(SUM(${credit_transactions.amount_microdollars}) / 1000000.0, 0)::float`,
        user_count_last_week: sql<number>`COUNT(DISTINCT CASE WHEN ${credit_transactions.created_at} >= ${oneWeekAgoIso} THEN ${credit_transactions.kilo_user_id} END)::int`,
        credit_count_last_week: sql<number>`COUNT(CASE WHEN ${credit_transactions.created_at} >= ${oneWeekAgoIso} THEN ${credit_transactions.id} END)::int`,
        total_dollars_last_week: sql<number>`COALESCE(SUM(CASE WHEN ${credit_transactions.created_at} >= ${oneWeekAgoIso} THEN ${credit_transactions.amount_microdollars} END) / 1000000.0, 0)::float`,
        first_used_at: sql<string | null>`MIN(${credit_transactions.created_at})`,
        last_used_at: sql<string | null>`MAX(${credit_transactions.created_at})`,
        blocked_user_count: sql<number>`COUNT(DISTINCT CASE WHEN ${kilocode_users.blocked_reason} IS NOT NULL THEN ${credit_transactions.kilo_user_id} END)::int`,
      })
      .from(credit_transactions)
      .innerJoin(kilocode_users, eq(credit_transactions.kilo_user_id, kilocode_users.id))
      .where(whereCondition)
      .groupBy(credit_transactions.credit_category)
  ).sort((a, b) => b.total_dollars_last_week - a.total_dollars_last_week);
}

export async function getCachedCreditCategoryStats(
  key: string | null,
  loader?: () => Promise<CreditCategoryAggregateStats[]>
): Promise<CreditCategoryAggregateStats[]> {
  const cacheKey = cacheKeyFor(key);
  const now = Date.now();

  const cached = cache.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > now) {
      // Refresh LRU position.
      cache.delete(cacheKey);
      cache.set(cacheKey, cached);
      return cached.value;
    }
    cache.delete(cacheKey);
  }

  const pending = inFlight.get(cacheKey);
  if (pending && pending.generation === cacheGeneration) {
    return pending.promise;
  }

  // Reuse a fresh all-categories entry for default keyed reads instead of paying for a
  // second aggregation query. Custom loaders keep their existing keyed-cache semantics.
  if (loader === undefined && key !== null) {
    const allCached = cache.get(ALL_CATEGORIES_CACHE_KEY);
    if (allCached) {
      if (allCached.expiresAt > now) {
        const targetCategory = key === PAID_CREDIT_CATEGORY_KEY ? null : key;
        return allCached.value.filter(stats => stats.credit_category === targetCategory);
      }
      cache.delete(ALL_CATEGORIES_CACHE_KEY);
    }
  }

  const resolvedLoader = loader ?? (() => queryCreditCategoryStats(key));
  const startGeneration = cacheGeneration;
  const promise = Promise.resolve()
    .then(resolvedLoader)
    .then(value => {
      if (startGeneration === cacheGeneration) {
        cache.delete(cacheKey);
        cache.set(cacheKey, {
          value,
          expiresAt: Date.now() + CREDIT_CATEGORY_STATS_CACHE_TTL_MS,
        });
        while (cache.size > CREDIT_CATEGORY_STATS_CACHE_MAX_ENTRIES) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey === undefined) break;
          cache.delete(oldestKey);
        }
      }
      return value;
    })
    .finally(() => {
      if (inFlight.get(cacheKey)?.promise === promise) {
        inFlight.delete(cacheKey);
      }
    });

  inFlight.set(cacheKey, { generation: startGeneration, promise });
  return promise;
}

export function invalidateCreditCategoryStatsCache(key?: string): void {
  cacheGeneration += 1;

  if (key === undefined) {
    cache.clear();
    inFlight.clear();
    return;
  }

  const allCategoriesKey = cacheKeyFor(null);
  const categoryKey = cacheKeyFor(key);
  const expirationCategoriesKey = cacheKeyFor(EXPIRATION_CATEGORY_KEY);
  cache.delete(allCategoriesKey);
  cache.delete(categoryKey);
  cache.delete(expirationCategoriesKey);
  inFlight.delete(allCategoriesKey);
  inFlight.delete(categoryKey);
  inFlight.delete(expirationCategoriesKey);
}
