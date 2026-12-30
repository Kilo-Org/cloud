import { db } from '@kilocode/web-shared/lib/drizzle';
import { credit_transactions, kilocode_users } from '@kilocode/db/schema';
import {
  toGuiCreditCategory,
  type GuiCreditCategory,
  type GuiCreditCategoryStatistics,
  type PromoCreditCategoryConfig,
} from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import { sql, eq, isNull, or, inArray } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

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
  defaultLoader: boolean;
};

type InFlightEntry = {
  generation: number;
  promise: Promise<CreditCategoryAggregateStats[]>;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightEntry>();
// Categories invalidated while a default-loader all-categories entry stayed warm.
// null represents the paid-credits sentinel (credit_category IS NULL).
const dirtyCategories = new Set<string | null>();
let cacheGeneration = 0;

function cacheKeyFor(key: string | null): string {
  return key === null ? ALL_CATEGORIES_CACHE_KEY : `key:${key}`;
}

function categoryForInvalidation(key: string): string | null {
  return key === PAID_CREDIT_CATEGORY_KEY ? null : key;
}

function defaultLoaderFor(key: string | null): () => Promise<CreditCategoryAggregateStats[]> {
  if (key === null) return () => queryCreditCategoryStats(undefined);
  const categories = new Set([categoryForInvalidation(key)]);
  return () => queryCreditCategoryStats(categories);
}

function buildCategoryFilter(keys: ReadonlySet<string | null>): SQL | undefined {
  const stringKeys = [...keys].filter((key): key is string => key !== null);
  const conditions: SQL[] = [];
  if (stringKeys.length > 0) {
    conditions.push(inArray(credit_transactions.credit_category, stringKeys));
  }
  if (keys.has(null)) {
    conditions.push(isNull(credit_transactions.credit_category));
  }
  if (conditions.length === 0) return undefined;
  return conditions.length === 1 ? conditions[0] : or(...conditions);
}

async function queryCreditCategoryStats(
  keys: ReadonlySet<string | null> | undefined
): Promise<CreditCategoryAggregateStats[]> {
  const oneWeekAgo = new Date();
  oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);
  const oneWeekAgoIso = oneWeekAgo.toISOString();

  const whereCondition = keys ? buildCategoryFilter(keys) : undefined;

  // Pre-aggregate the ledger by (credit_category, kilo_user_id) in a single query, then
  // join kilocode_users once per distinct pair. This preserves orphan exclusion and
  // COUNT(DISTINCT user) semantics while shrinking the join input and keeping one
  // database round trip per refresh.
  const perUser = sql`(
    SELECT
      ${credit_transactions.credit_category} AS "credit_category",
      ${credit_transactions.kilo_user_id} AS "kilo_user_id",
      COUNT(*)::int AS "credit_count",
      SUM(${credit_transactions.amount_microdollars}) AS "total_microdollars",
      COUNT(CASE WHEN ${credit_transactions.created_at} >= ${oneWeekAgoIso} THEN 1 END)::int AS "last_week_credit_count",
      SUM(CASE WHEN ${credit_transactions.created_at} >= ${oneWeekAgoIso} THEN ${credit_transactions.amount_microdollars} END) AS "last_week_microdollars",
      MIN(${credit_transactions.created_at}) AS "first_used_at",
      MAX(${credit_transactions.created_at}) AS "last_used_at"
    FROM ${credit_transactions}
    ${whereCondition ? sql`WHERE ${whereCondition}` : sql``}
    GROUP BY ${credit_transactions.credit_category}, ${credit_transactions.kilo_user_id}
  ) AS "credit_transactions_per_user"`;
  const perUserCreditCategory = sql`"credit_transactions_per_user"."credit_category"`;
  const perUserKiloUserId = sql`"credit_transactions_per_user"."kilo_user_id"`;
  const perUserCreditCount = sql`"credit_transactions_per_user"."credit_count"`;
  const perUserTotalMicrodollars = sql`"credit_transactions_per_user"."total_microdollars"`;
  const perUserLastWeekCreditCount = sql`"credit_transactions_per_user"."last_week_credit_count"`;
  const perUserLastWeekMicrodollars = sql`"credit_transactions_per_user"."last_week_microdollars"`;
  const perUserFirstUsedAt = sql`"credit_transactions_per_user"."first_used_at"`;
  const perUserLastUsedAt = sql`"credit_transactions_per_user"."last_used_at"`;

  return (
    await db
      .select({
        credit_category: sql<string | null>`${perUserCreditCategory}`,
        user_count: sql<number>`COUNT(*)::int`,
        credit_count: sql<number>`COALESCE(SUM(${perUserCreditCount}), 0)::int`,
        total_dollars: sql<number>`COALESCE(SUM(${perUserTotalMicrodollars}) / 1000000.0, 0)::float`,
        user_count_last_week: sql<number>`COUNT(CASE WHEN ${perUserLastWeekCreditCount} > 0 THEN 1 END)::int`,
        credit_count_last_week: sql<number>`COALESCE(SUM(${perUserLastWeekCreditCount}), 0)::int`,
        total_dollars_last_week: sql<number>`COALESCE(SUM(${perUserLastWeekMicrodollars}) / 1000000.0, 0)::float`,
        first_used_at: sql<string | null>`MIN(${perUserFirstUsedAt})`,
        last_used_at: sql<string | null>`MAX(${perUserLastUsedAt})`,
        blocked_user_count: sql<number>`COUNT(CASE WHEN ${kilocode_users.blocked_reason} IS NOT NULL THEN 1 END)::int`,
      })
      .from(perUser)
      .innerJoin(kilocode_users, eq(perUserKiloUserId, kilocode_users.id))
      .groupBy(perUserCreditCategory)
  ).sort((a, b) => b.total_dollars_last_week - a.total_dollars_last_week);
}

function mergeCategoryStats(
  cached: CreditCategoryAggregateStats[],
  refreshedCategories: ReadonlySet<string | null>,
  refreshed: CreditCategoryAggregateStats[]
): CreditCategoryAggregateStats[] {
  return [
    ...cached.filter(stats => !refreshedCategories.has(stats.credit_category)),
    ...refreshed,
  ].sort((a, b) => b.total_dollars_last_week - a.total_dollars_last_week);
}

function refreshDirtyAllCategories(
  fallbackEntry: CacheEntry | undefined
): Promise<CreditCategoryAggregateStats[]> {
  const pending = inFlight.get(ALL_CATEGORIES_CACHE_KEY);
  if (pending && pending.generation === cacheGeneration) {
    return pending.promise;
  }

  const startGeneration = cacheGeneration;
  const categoriesToRefresh = new Set(dirtyCategories);
  const promise = Promise.resolve()
    .then(() => queryCreditCategoryStats(categoriesToRefresh))
    .then(refreshed => {
      const currentEntry = cache.get(ALL_CATEGORIES_CACHE_KEY) ?? fallbackEntry;
      const merged = currentEntry
        ? mergeCategoryStats(currentEntry.value, categoriesToRefresh, refreshed)
        : refreshed;

      if (startGeneration === cacheGeneration && currentEntry?.defaultLoader) {
        const latestEntry = cache.get(ALL_CATEGORIES_CACHE_KEY);
        if (latestEntry) {
          latestEntry.value = merged;
          cache.delete(ALL_CATEGORIES_CACHE_KEY);
          cache.set(ALL_CATEGORIES_CACHE_KEY, latestEntry);
        }
        for (const category of categoriesToRefresh) {
          dirtyCategories.delete(category);
        }
      }
      return merged;
    })
    .finally(() => {
      if (inFlight.get(ALL_CATEGORIES_CACHE_KEY)?.promise === promise) {
        inFlight.delete(ALL_CATEGORIES_CACHE_KEY);
      }
    });

  inFlight.set(ALL_CATEGORIES_CACHE_KEY, { generation: startGeneration, promise });
  return promise;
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
      if (key === null && dirtyCategories.size > 0) {
        if (loader === undefined) {
          // Refresh LRU position.
          cache.delete(cacheKey);
          cache.set(cacheKey, cached);
          return refreshDirtyAllCategories(cached);
        }
        // Custom loaders must not observe a snapshot with pending invalidations.
        cache.delete(cacheKey);
        dirtyCategories.clear();
        inFlight.delete(cacheKey);
      } else {
        // Refresh LRU position.
        cache.delete(cacheKey);
        cache.set(cacheKey, cached);
        return cached.value;
      }
    } else {
      cache.delete(cacheKey);
      if (cacheKey === ALL_CATEGORIES_CACHE_KEY) {
        dirtyCategories.clear();
      }
    }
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
        const allValue =
          dirtyCategories.size > 0 ? await refreshDirtyAllCategories(allCached) : allCached.value;
        const targetCategory = categoryForInvalidation(key);
        return allValue.filter(stats => stats.credit_category === targetCategory);
      }
      cache.delete(ALL_CATEGORIES_CACHE_KEY);
      dirtyCategories.clear();
    }
  }

  const resolvedLoader = loader ?? defaultLoaderFor(key);
  const startGeneration = cacheGeneration;
  const promise = Promise.resolve()
    .then(resolvedLoader)
    .then(value => {
      if (startGeneration === cacheGeneration) {
        cache.delete(cacheKey);
        cache.set(cacheKey, {
          value,
          expiresAt: Date.now() + CREDIT_CATEGORY_STATS_CACHE_TTL_MS,
          defaultLoader: loader === undefined,
        });
        if (cacheKey === ALL_CATEGORIES_CACHE_KEY) {
          dirtyCategories.clear();
        }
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
    dirtyCategories.clear();
    return;
  }

  const allCategoriesKey = cacheKeyFor(null);
  const categoryKey = cacheKeyFor(key);
  const expirationCategoriesKey = cacheKeyFor(EXPIRATION_CATEGORY_KEY);
  cache.delete(categoryKey);
  cache.delete(expirationCategoriesKey);
  inFlight.delete(allCategoriesKey);
  inFlight.delete(categoryKey);
  inFlight.delete(expirationCategoriesKey);

  const allEntry = cache.get(allCategoriesKey);
  if (allEntry?.defaultLoader) {
    dirtyCategories.add(categoryForInvalidation(key));
    dirtyCategories.add(EXPIRATION_CATEGORY_KEY);
    if (dirtyCategories.size > CREDIT_CATEGORY_STATS_CACHE_MAX_ENTRIES) {
      dirtyCategories.clear();
      cache.delete(allCategoriesKey);
    }
  } else {
    dirtyCategories.clear();
    cache.delete(allCategoriesKey);
  }
}
