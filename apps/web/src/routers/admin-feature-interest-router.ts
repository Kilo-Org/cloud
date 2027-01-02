import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { posthogQuery } from '@/lib/posthog-query';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';

export type FeatureInterestLeaderboard = {
  feature: string;
  unique_signups: number;
  total_signups: number;
};

export type FeatureSlugLeaderboard = {
  feature_slug: string;
  unique_signups: number;
  total_signups: number;
};

export type FeatureInterestTimelineEntry = {
  week_start: string;
  feature: string;
  signups: number;
};

export type FeatureSignupUser = {
  email: string;
  name: string;
  company: string | null;
  role: string | null;
  signed_up_at: string;
};

const TimelineInputSchema = z.object({
  weeks: z.number().min(1).max(52).default(12),
});

export const FEATURE_INTEREST_DETAIL_DEFAULT_LIMIT = 100;
export const FEATURE_INTEREST_DETAIL_MAX_LIMIT = 1000;
// Preserve the full-download cap the detail query used before pagination was enforced.
export const FEATURE_INTEREST_EXPORT_MAX_LIMIT = 10000;

const DetailScopeSchema = z.object({
  slug: z.string(),
  name: z.string().nullish(),
});

const DetailInputSchema = DetailScopeSchema.extend({
  limit: z
    .number()
    .int()
    .min(1)
    .max(FEATURE_INTEREST_DETAIL_MAX_LIMIT)
    .default(FEATURE_INTEREST_DETAIL_DEFAULT_LIMIT),
  offset: z.number().int().min(0).default(0),
});

// Explicit event allowlist so PostHog can prune on the event key instead of scanning with leading wildcards.
export const FEATURE_INTEREST_EVENTS = [
  'early_access_signup_single_feature',
  'early_access_signup',
  'beta_signup',
] as const;
const FEATURE_INTEREST_EVENT_FILTER = `event IN (${FEATURE_INTEREST_EVENTS.map(
  event => `'${event}'`
).join(', ')})`;

// Feature-interest data is bounded to the last year so PostHog never scans full event history.
export const FEATURE_INTEREST_LOOKBACK_DAYS = 365;
export const FEATURE_INTEREST_CACHE_TTL_MS = 5 * 60 * 1000;
export const FEATURE_INTEREST_CACHE_MAX_ENTRIES = 100;
// Approximate serialized size cap so cached user lists cannot retain unbounded PII.
export const FEATURE_INTEREST_CACHE_MAX_WEIGHT = 2 * 1024 * 1024;

type FeatureInterestCacheEntry = { value: unknown; expiresAt: number; weight: number };

const featureInterestCache = new Map<string, FeatureInterestCacheEntry>();
const featureInterestInFlight = new Map<string, Promise<unknown>>();
let featureInterestCacheWeight = 0;
let featureInterestCacheGeneration = 0;

function measureFeatureInterestCacheWeight(value: unknown): number {
  return JSON.stringify(value)?.length ?? 0;
}

function pruneExpiredFeatureInterestCache(now: number) {
  for (const [key, entry] of featureInterestCache) {
    if (entry.expiresAt <= now) {
      featureInterestCache.delete(key);
      featureInterestCacheWeight -= entry.weight;
    }
  }
}

function deleteFeatureInterestCacheEntry(key: string) {
  const entry = featureInterestCache.get(key);
  if (!entry) return;
  featureInterestCache.delete(key);
  featureInterestCacheWeight -= entry.weight;
}

/** Clear cached and in-flight feature-interest results. */
export function invalidateFeatureInterestCache() {
  featureInterestCacheGeneration += 1;
  featureInterestCache.clear();
  featureInterestCacheWeight = 0;
  featureInterestInFlight.clear();
}

function cachedFeatureInterest<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const now = Date.now();
  pruneExpiredFeatureInterestCache(now);
  const cached = featureInterestCache.get(key);
  if (cached) {
    // Refresh LRU position on a hit.
    featureInterestCache.delete(key);
    featureInterestCache.set(key, cached);
    return Promise.resolve(cached.value as T);
  }

  const inFlight = featureInterestInFlight.get(key);
  if (inFlight) return inFlight as Promise<T>;

  const startGeneration = featureInterestCacheGeneration;
  let started: Promise<T>;
  try {
    started = Promise.resolve(fn());
  } catch (error) {
    started = Promise.reject(error);
  }
  const promise: Promise<T> = started
    .then(value => {
      if (startGeneration === featureInterestCacheGeneration) {
        const insertedAt = Date.now();
        pruneExpiredFeatureInterestCache(insertedAt);
        deleteFeatureInterestCacheEntry(key);
        const weight = measureFeatureInterestCacheWeight(value);
        if (weight <= FEATURE_INTEREST_CACHE_MAX_WEIGHT) {
          while (
            featureInterestCache.size >= FEATURE_INTEREST_CACHE_MAX_ENTRIES ||
            featureInterestCacheWeight + weight > FEATURE_INTEREST_CACHE_MAX_WEIGHT
          ) {
            const oldestKey = featureInterestCache.keys().next().value;
            if (oldestKey === undefined) break;
            deleteFeatureInterestCacheEntry(oldestKey);
          }
          featureInterestCache.set(key, {
            value,
            expiresAt: insertedAt + FEATURE_INTEREST_CACHE_TTL_MS,
            weight,
          });
          featureInterestCacheWeight += weight;
        }
      }
      return value;
    })
    .finally(() => {
      if (featureInterestInFlight.get(key) === promise) {
        featureInterestInFlight.delete(key);
      }
    });

  featureInterestInFlight.set(key, promise);
  return promise;
}

// Escape backslashes and single quotes so user input cannot alter the SQL literal boundary.
// Exact equality and JSON membership comparisons treat % and _ literally without LIKE escaping.
const escapeHogQLStringLiteral = (value: string) =>
  value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

type FeatureInterestDetailQueryInput = {
  slug: string;
  nameParam?: string | null;
  limit: number;
  offset: number;
};

function buildFeatureInterestDetailQueries({
  slug,
  nameParam,
  limit,
  offset,
}: FeatureInterestDetailQueryInput) {
  // When 'name' is provided (from Feature Interest Leaderboard), match the exact JSON element.
  // When only slug is provided (from Signups by Feature Page), match slug or the feature array.
  const featureName = nameParam ?? slug;

  // JSON.stringify produces the quoted token stored in the features JSON array; escaping it as a
  // HogQL string literal keeps backslashes and quotes safe while matching array elements exactly.
  const featuresToken = escapeHogQLStringLiteral(JSON.stringify(featureName));
  const escapedSlug = escapeHogQLStringLiteral(slug);
  const featuresMatch = `has(JSONExtractArrayRaw(properties, 'features'), '${featuresToken}')`;

  const whereCondition = nameParam
    ? featuresMatch
    : `(properties.feature_slug = '${escapedSlug}' OR ${featuresMatch})`;

  // Aggregate per email so one page row maps to one count(DISTINCT email) entry.
  // The email tiebreaker keeps equal-timestamp rows stable across OFFSET pages.
  const usersQuery = `
        SELECT
          properties.email as email,
          argMax(properties.name, timestamp) as name,
          argMax(properties.company, timestamp) as company,
          argMax(properties.role, timestamp) as role,
          max(timestamp) as signed_up_at,
          count() OVER () as total_count
        FROM events
        WHERE ${FEATURE_INTEREST_EVENT_FILTER}
          AND timestamp >= now() - INTERVAL ${FEATURE_INTEREST_LOOKBACK_DAYS} DAY
          AND properties.email IS NOT NULL
          AND ${whereCondition}
        GROUP BY properties.email
        ORDER BY signed_up_at DESC, email ASC
        LIMIT ${limit}
        OFFSET ${offset}
      `;

  const countQuery = `
        SELECT count(DISTINCT properties.email) as total
        FROM events
        WHERE ${FEATURE_INTEREST_EVENT_FILTER}
          AND timestamp >= now() - INTERVAL ${FEATURE_INTEREST_LOOKBACK_DAYS} DAY
          AND properties.email IS NOT NULL
          AND ${whereCondition}
      `;

  return { featureName, usersQuery, countQuery };
}

type FeatureInterestDetailScope = {
  feature: string;
  users: FeatureSignupUser[];
  total_count: number;
  usersQuery: string;
};

function parseFeatureInterestUserRows(resultRows: unknown[][]): FeatureSignupUser[] {
  return resultRows.map((row: unknown[]) => ({
    email: String(row[0] ?? ''),
    name: String(row[1] ?? ''),
    company: row[2] ? String(row[2]) : null,
    role: row[3] ? String(row[3]) : null,
    signed_up_at: String(row[4] ?? ''),
  }));
}

type FeatureInterestDetailScopeInput = Pick<FeatureInterestDetailQueryInput, 'slug' | 'nameParam'>;

async function fetchFeatureInterestDetailScope({
  slug,
  nameParam,
}: FeatureInterestDetailScopeInput): Promise<FeatureInterestDetailScope> {
  const { featureName, usersQuery } = buildFeatureInterestDetailQueries({
    slug,
    nameParam,
    limit: FEATURE_INTEREST_EXPORT_MAX_LIMIT,
    offset: 0,
  });

  const usersResult = await posthogQuery('feature_interest_users', usersQuery);

  if (usersResult.status === 'error') {
    console.error('PostHog users query error:', usersResult.error);
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch feature interest users',
    });
  }

  const resultRows = usersResult.body.results ?? [];
  const users = parseFeatureInterestUserRows(resultRows);
  const total_count = Number((resultRows[0] as unknown[] | undefined)?.[5] ?? 0);

  return { feature: featureName, users, total_count, usersQuery };
}

async function fetchFeatureInterestDetailOverflow(
  input: FeatureInterestDetailQueryInput,
  scopeTotalCount: number
) {
  const { featureName, usersQuery, countQuery } = buildFeatureInterestDetailQueries(input);

  const usersResult = await posthogQuery('feature_interest_users', usersQuery);

  if (usersResult.status === 'error') {
    console.error('PostHog users query error:', usersResult.error);
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch feature interest users',
    });
  }

  const resultRows = usersResult.body.results ?? [];
  const users = parseFeatureInterestUserRows(resultRows);

  let total_count = Number((resultRows[0] as unknown[] | undefined)?.[5] ?? scopeTotalCount);
  let executedCountQuery: string | undefined;

  if (resultRows.length === 0) {
    const countResult = await posthogQuery('feature_interest_count', countQuery);

    if (countResult.status === 'error') {
      console.error('PostHog count query error:', countResult.error);
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to fetch feature interest count',
      });
    }

    total_count = Number((countResult.body.results?.[0] as unknown[] | undefined)?.[0] ?? 0);
    executedCountQuery = countQuery;
  }

  return {
    feature: featureName,
    users,
    total_count,
    usersQuery,
    ...(executedCountQuery === undefined ? {} : { countQuery: executedCountQuery }),
  };
}

function detailScopeCacheKey(slug: string, nameParam?: string | null) {
  return `detail-scope:${JSON.stringify([slug, nameParam ?? null])}`;
}

async function fetchFeatureInterestDetailPage(input: FeatureInterestDetailQueryInput) {
  const { slug, nameParam, limit, offset } = input;
  const scope = await cachedFeatureInterest(detailScopeCacheKey(slug, nameParam), () =>
    fetchFeatureInterestDetailScope({ slug, nameParam })
  );

  const truncated = scope.users.length < scope.total_count;

  if (!truncated) {
    return {
      feature: scope.feature,
      users: scope.users.slice(offset, offset + limit),
      total_count: scope.total_count,
      usersQuery: scope.usersQuery,
    };
  }

  if (offset + limit <= scope.users.length) {
    return {
      feature: scope.feature,
      users: scope.users.slice(offset, offset + limit),
      total_count: scope.total_count,
      usersQuery: scope.usersQuery,
    };
  }

  const overflowKey = `detail-overflow:${JSON.stringify([slug, nameParam ?? null, limit, offset])}`;
  return cachedFeatureInterest(overflowKey, () =>
    fetchFeatureInterestDetailOverflow(input, scope.total_count)
  );
}

export const adminFeatureInterestRouter = createTRPCRouter({
  list: adminProcedure.query(() =>
    cachedFeatureInterest('list', async () => {
      const leaderboardQuery = `
        SELECT
          replaceAll(arrayJoin(JSONExtractArrayRaw(properties, 'features')), '"', '') as feature,
          count(DISTINCT properties.email) as unique_signups,
          count(*) as total_signups
        FROM events
        WHERE ${FEATURE_INTEREST_EVENT_FILTER}
          AND timestamp >= now() - INTERVAL ${FEATURE_INTEREST_LOOKBACK_DAYS} DAY
        GROUP BY feature
        ORDER BY unique_signups DESC
      `;

      const bySlugQuery = `
        SELECT
          properties.feature_slug as feature_slug,
          count(DISTINCT properties.email) as unique_signups,
          count(*) as total_signups
        FROM events
        WHERE ${FEATURE_INTEREST_EVENT_FILTER}
          AND timestamp >= now() - INTERVAL ${FEATURE_INTEREST_LOOKBACK_DAYS} DAY
          AND properties.feature_slug IS NOT NULL
        GROUP BY feature_slug
        ORDER BY unique_signups DESC
      `;

      const [leaderboardResult, bySlugResult] = await Promise.all([
        posthogQuery('feature_interest_leaderboard', leaderboardQuery),
        posthogQuery('feature_interest_by_slug', bySlugQuery),
      ]);

      if (leaderboardResult.status === 'error') {
        console.error('PostHog leaderboard query error:', leaderboardResult.error);
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to fetch feature interest leaderboard',
        });
      }

      if (bySlugResult.status === 'error') {
        console.error('PostHog by-slug query error:', bySlugResult.error);
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to fetch feature interest by slug',
        });
      }

      const leaderboard: FeatureInterestLeaderboard[] = (leaderboardResult.body.results ?? []).map(
        (row: unknown[]) => ({
          feature: String(row[0] ?? ''),
          unique_signups: Number(row[1] ?? 0),
          total_signups: Number(row[2] ?? 0),
        })
      );

      const bySlug: FeatureSlugLeaderboard[] = (bySlugResult.body.results ?? []).map(
        (row: unknown[]) => ({
          feature_slug: String(row[0] ?? ''),
          unique_signups: Number(row[1] ?? 0),
          total_signups: Number(row[2] ?? 0),
        })
      );

      return { leaderboard, bySlug, leaderboardQuery, bySlugQuery };
    })
  ),

  timeline: adminProcedure.input(TimelineInputSchema).query(({ input }) => {
    const { weeks } = input;

    return cachedFeatureInterest(`timeline:${weeks}`, async () => {
      const timelineQuery = `
        SELECT
          toStartOfWeek(timestamp, 1) as week_start,
          replaceAll(arrayJoin(JSONExtractArrayRaw(properties, 'features')), '"', '') as feature,
          count(DISTINCT properties.email) as signups
        FROM events
        WHERE ${FEATURE_INTEREST_EVENT_FILTER}
          AND timestamp >= now() - INTERVAL ${weeks} WEEK
        GROUP BY week_start, feature
        ORDER BY week_start, signups DESC
      `;

      const result = await posthogQuery('feature_interest_timeline', timelineQuery);

      if (result.status === 'error') {
        console.error('PostHog timeline query error:', result.error);
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to fetch feature interest timeline',
        });
      }

      const timeline: FeatureInterestTimelineEntry[] = (result.body.results ?? []).map(
        (row: unknown[]) => ({
          week_start: String(row[0] ?? ''),
          feature: String(row[1] ?? ''),
          signups: Number(row[2] ?? 0),
        })
      );

      return { timeline, query: timelineQuery };
    });
  }),

  detail: adminProcedure.input(DetailInputSchema).query(({ input }) => {
    const { slug, name: nameParam, limit, offset } = input;

    return fetchFeatureInterestDetailPage({ slug, nameParam, limit, offset });
  }),

  exportDetail: adminProcedure.input(DetailScopeSchema).query(({ input }) => {
    const { slug, name: nameParam } = input;

    return cachedFeatureInterest(detailScopeCacheKey(slug, nameParam), () =>
      fetchFeatureInterestDetailScope({ slug, nameParam })
    );
  }),
});
