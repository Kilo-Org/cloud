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

export const FEATURE_INTEREST_EVENTS = [
  'early_access_signup',
  'early_access_signup_single_feature',
  'beta_signup',
  'beta_access_signup',
] as const;

export const FEATURE_INTEREST_DEFAULT_WINDOW_DAYS = 90;
export const FEATURE_INTEREST_MAX_WINDOW_DAYS = 365;
export const FEATURE_INTEREST_DEFAULT_DETAIL_LIMIT = 50;
export const FEATURE_INTEREST_MAX_DETAIL_LIMIT = 200;
export const FEATURE_INTEREST_DEFAULT_TIMELINE_WEEKS = 12;

const FEATURE_INTEREST_CACHE_TTL_MS = 5 * 60 * 1000;
export const FEATURE_INTEREST_CACHE_MAX_ENTRIES = 100;

const TimelineInputSchema = z.object({
  weeks: z.number().int().min(1).max(52).default(12),
});

const ListInputSchema = z.object({
  days: z
    .number()
    .int()
    .min(1)
    .max(FEATURE_INTEREST_MAX_WINDOW_DAYS)
    .default(FEATURE_INTEREST_DEFAULT_WINDOW_DAYS),
});

const DetailInputSchema = z.object({
  slug: z.string(),
  name: z.string().nullish(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(FEATURE_INTEREST_MAX_DETAIL_LIMIT)
    .default(FEATURE_INTEREST_DEFAULT_DETAIL_LIMIT),
  offset: z.number().int().min(0).default(0),
  days: z
    .number()
    .int()
    .min(1)
    .max(FEATURE_INTEREST_MAX_WINDOW_DAYS)
    .default(FEATURE_INTEREST_DEFAULT_WINDOW_DAYS),
});

// Escape backslashes and single quotes so user input cannot alter the SQL literal boundary.
export const escapeHogQLStringLiteral = (value: string) =>
  value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

// Escape LIKE wildcards (% and _) on top of the string literal escaping so they are treated as
// literals, not pattern wildcards. Backslash doubling must happen before adding escape characters.
export const escapeHogQLLikePattern = (value: string) =>
  escapeHogQLStringLiteral(value).replace(/%/g, '\\%').replace(/_/g, '\\_');

const boundedDays = (days: number | undefined) => {
  if (days === undefined || !Number.isFinite(days)) {
    return FEATURE_INTEREST_DEFAULT_WINDOW_DAYS;
  }
  return Math.min(FEATURE_INTEREST_MAX_WINDOW_DAYS, Math.max(1, Math.trunc(days)));
};

const boundedWeeks = (weeks: number | undefined) => {
  if (weeks === undefined || !Number.isFinite(weeks)) {
    return FEATURE_INTEREST_DEFAULT_TIMELINE_WEEKS;
  }
  return Math.min(52, Math.max(1, Math.trunc(weeks)));
};

const boundedLimit = (limit: number | undefined) => {
  if (limit === undefined || !Number.isFinite(limit)) {
    return FEATURE_INTEREST_DEFAULT_DETAIL_LIMIT;
  }
  return Math.min(FEATURE_INTEREST_MAX_DETAIL_LIMIT, Math.max(1, Math.trunc(limit)));
};

const boundedOffset = (offset: number | undefined) => {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.trunc(offset));
};

const featureInterestEventPredicate = () =>
  `event IN (${FEATURE_INTEREST_EVENTS.map(event => `'${escapeHogQLStringLiteral(event)}'`).join(', ')})`;

type FeatureInterestCacheEntry = {
  value: unknown;
  expiresAt: number;
};

// Bounded in-memory LRU + TTL cache for PostHog responses.
const responseCache = new Map<string, FeatureInterestCacheEntry>();
const inFlightRequests = new Map<string, { generation: number; promise: Promise<unknown> }>();
let cacheGeneration = 0;

export function invalidateFeatureInterestCache() {
  cacheGeneration += 1;
  responseCache.clear();
  inFlightRequests.clear();
}

function readCachedResponse(key: string): unknown {
  const entry = responseCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    responseCache.delete(key);
    return undefined;
  }
  // Refresh recency for LRU ordering.
  responseCache.delete(key);
  responseCache.set(key, entry);
  return entry.value;
}

function writeCachedResponse(key: string, value: unknown) {
  if (responseCache.has(key)) {
    responseCache.delete(key);
  }
  while (responseCache.size >= FEATURE_INTEREST_CACHE_MAX_ENTRIES) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey === undefined) break;
    responseCache.delete(oldestKey);
  }
  responseCache.set(key, { value, expiresAt: Date.now() + FEATURE_INTEREST_CACHE_TTL_MS });
}

async function cachedFeatureInterestQuery<T>(key: string, load: () => Promise<T>): Promise<T> {
  const cached = readCachedResponse(key);
  if (cached !== undefined) {
    return cached as T;
  }

  const generation = cacheGeneration;
  const existing = inFlightRequests.get(key);
  if (existing && existing.generation === generation) {
    return existing.promise as Promise<T>;
  }

  let promise: Promise<T> | undefined;
  promise = (async () => {
    try {
      const value = await load();
      if (generation === cacheGeneration) {
        writeCachedResponse(key, value);
      }
      return value;
    } finally {
      const current = inFlightRequests.get(key);
      if (current?.promise === promise) {
        inFlightRequests.delete(key);
      }
    }
  })();
  inFlightRequests.set(key, { generation, promise });
  return promise;
}

export async function fetchFeatureInterestList(daysInput?: number) {
  const days = boundedDays(daysInput);
  const cacheKey = `list:${days}`;

  return cachedFeatureInterestQuery(cacheKey, async () => {
    const eventPredicate = featureInterestEventPredicate();
    const timeWindow = `timestamp >= now() - INTERVAL ${days} DAY`;

    const leaderboardQuery = `
      SELECT
        replaceAll(arrayJoin(JSONExtractArrayRaw(properties, 'features')), '"', '') as feature,
        count(DISTINCT properties.email) as unique_signups,
        count(*) as total_signups
      FROM events
      WHERE ${eventPredicate}
        AND ${timeWindow}
      GROUP BY feature
      ORDER BY unique_signups DESC
    `;

    const bySlugQuery = `
      SELECT
        properties.feature_slug as feature_slug,
        count(DISTINCT properties.email) as unique_signups,
        count(*) as total_signups
      FROM events
      WHERE ${eventPredicate}
        AND ${timeWindow}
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
  });
}

export async function fetchFeatureInterestTimeline(weeksInput?: number) {
  const weeks = boundedWeeks(weeksInput);
  const cacheKey = `timeline:${weeks}`;

  return cachedFeatureInterestQuery(cacheKey, async () => {
    const eventPredicate = featureInterestEventPredicate();
    const timelineQuery = `
      SELECT
        toStartOfWeek(timestamp, 1) as week_start,
        replaceAll(arrayJoin(JSONExtractArrayRaw(properties, 'features')), '"', '') as feature,
        count(DISTINCT properties.email) as signups
      FROM events
      WHERE ${eventPredicate}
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
}

export type FeatureInterestDetailInput = {
  slug: string;
  name?: string | null;
  limit?: number;
  offset?: number;
  days?: number;
};

export async function fetchFeatureInterestDetail(input: FeatureInterestDetailInput) {
  const { slug, name: nameParam } = input;
  const limit = boundedLimit(input.limit);
  const offset = boundedOffset(input.offset);
  const days = boundedDays(input.days);
  const cacheKey = `detail:${JSON.stringify([slug, nameParam ?? null, limit, offset, days])}`;

  return cachedFeatureInterestQuery(cacheKey, async () => {
    // When 'name' is provided (from Feature Interest Leaderboard), search by features array
    // When only slug is provided (from Signups by Feature Page), search by feature_slug property
    const featureName = nameParam ?? slug;

    const escapedLikeValue = escapeHogQLLikePattern(featureName);
    const escapedSlug = escapeHogQLStringLiteral(slug);

    // Use LIKE for partial matching to capture all variations of feature names, while matching
    // feature_slug on the exact literal value (underscores must not act as LIKE wildcards there).
    const whereCondition = nameParam
      ? `properties.features LIKE '%${escapedLikeValue}%'`
      : `(properties.feature_slug = '${escapedSlug}' OR properties.features LIKE '%${escapedLikeValue}%')`;

    const eventPredicate = featureInterestEventPredicate();
    const timeWindow = `timestamp >= now() - INTERVAL ${days} DAY`;

    const usersQuery = `
      SELECT
        properties.email as email,
        properties.name as name,
        properties.company as company,
        properties.role as role,
        timestamp as signed_up_at
      FROM events
      WHERE ${eventPredicate}
        AND ${timeWindow}
        AND ${whereCondition}
      ORDER BY timestamp DESC
      LIMIT ${limit + 1}
      OFFSET ${offset}
    `;

    const countQuery = `
      SELECT count(DISTINCT properties.email) as total
      FROM events
      WHERE ${eventPredicate}
        AND ${timeWindow}
        AND ${whereCondition}
    `;

    const [usersResult, countResult] = await Promise.all([
      posthogQuery('feature_interest_users', usersQuery),
      posthogQuery('feature_interest_count', countQuery),
    ]);

    if (usersResult.status === 'error') {
      console.error('PostHog users query error:', usersResult.error);
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to fetch feature interest users',
      });
    }

    if (countResult.status === 'error') {
      console.error('PostHog count query error:', countResult.error);
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to fetch feature interest count',
      });
    }

    const rows = usersResult.body.results ?? [];
    const hasMore = rows.length > limit;
    const users: FeatureSignupUser[] = rows.slice(0, limit).map((row: unknown[]) => ({
      email: String(row[0] ?? ''),
      name: String(row[1] ?? ''),
      company: row[2] ? String(row[2]) : null,
      role: row[3] ? String(row[3]) : null,
      signed_up_at: String(row[4] ?? ''),
    }));

    const total_count = Number((countResult.body.results?.[0] as unknown[])?.[0] ?? 0);

    return {
      feature: featureName,
      users,
      total_count,
      hasMore,
      usersQuery,
      countQuery,
    };
  });
}

export const adminFeatureInterestRouter = createTRPCRouter({
  list: adminProcedure.input(ListInputSchema.optional()).query(async ({ input }) => {
    return fetchFeatureInterestList(input?.days);
  }),

  timeline: adminProcedure.input(TimelineInputSchema).query(async ({ input }) => {
    return fetchFeatureInterestTimeline(input.weeks);
  }),

  detail: adminProcedure.input(DetailInputSchema).query(async ({ input }) => {
    return fetchFeatureInterestDetail(input);
  }),
});
