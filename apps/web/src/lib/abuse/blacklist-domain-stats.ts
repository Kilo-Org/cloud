import type { DrizzleClient } from '@kilocode/db/client';
import { kilocode_users } from '@kilocode/db/schema';
import {
  canonicalizeBlacklistDomain,
  emailDomainSuffixes,
} from '@kilocode/worker-utils/account-access';
import { count, sql } from 'drizzle-orm';

// Reports emit one row for every configured domain, including entries with zero
// blocked users, sorted by count and then capped to this many rows.
export const BLACKLIST_STATS_ROW_LIMIT = 200;

export type EmailHostCount = {
  email_host: string | null;
  // False when the address holds no '@', which starts the entry walk one label
  // lower, exactly as emailDomainSuffixes reads it.
  has_local_part: boolean;
  count: number;
};

export type BlacklistStats = {
  domains: { domain: string; blockedCount: number }[];
  totalDomains: number;
  totalBlockedUsers: number;
};

const atSignCountSql = sql`length(${kilocode_users.google_user_email}) - length(replace(${kilocode_users.google_user_email}, '@', ''))`;
export const hasLocalPartSql = sql<boolean>`${atSignCountSql} > 0`;

// The host part of the account email, lowercased. This is the text after the
// last '@', and the whole address when it holds none, because that is the host
// emailDomainSuffixes reads from a sign-in email. Blacklist entries
// match this host on label boundaries, so an entry below the registrable domain
// still reports the accounts it stops.
export const emailHostSql = sql<string>`lower(split_part(${kilocode_users.google_user_email}, '@', ${atSignCountSql} + 1))`;

export const EMAIL_HOST_COUNTS_CACHE_TTL_MS = 60_000;
export const EMAIL_HOST_COUNTS_CACHE_MAX_ENTRIES = 2;
export const EMAIL_HOST_COUNTS_MAX_CACHED_HOSTS = 50_000;

type DatabaseClient = DrizzleClient['db'];

type CacheEntry = {
  value: EmailHostCount[];
  expiresAt: number;
};

type InFlightEntry = {
  generation: number;
  promise: Promise<EmailHostCount[]>;
};

const cache = new Map<DatabaseClient, CacheEntry>();
const inFlight = new Map<DatabaseClient, InFlightEntry>();
let cacheGeneration = 0;

function queryUsersByEmailHost(database: DatabaseClient): Promise<EmailHostCount[]> {
  return Promise.resolve().then(() =>
    database
      .select({
        email_host: emailHostSql,
        has_local_part: hasLocalPartSql,
        count: count(),
      })
      .from(kilocode_users)
      .groupBy(emailHostSql, hasLocalPartSql)
  );
}

/**
 * Reads one grouped count of users per email host. A report builds its
 * per-entry totals from this single statement, whatever the configured list
 * size: the grouped rows are bounded by the distinct hosts in the table, not by
 * the list.
 *
 * The grouped rows do not depend on the configured blacklist, so results are
 * cached per database client for a short TTL, coalescing concurrent misses.
 * Pass `readDb` for read-only reports. The caller owns the choice of pool.
 */
export async function countUsersByEmailHost(database: DatabaseClient): Promise<EmailHostCount[]> {
  const now = Date.now();

  const cached = cache.get(database);
  if (cached) {
    if (cached.expiresAt > now) {
      // Refresh LRU position.
      cache.delete(database);
      cache.set(database, cached);
      return cached.value;
    }
    cache.delete(database);
  }

  const pending = inFlight.get(database);
  if (pending && pending.generation === cacheGeneration) {
    return pending.promise;
  }

  const startGeneration = cacheGeneration;
  const promise = queryUsersByEmailHost(database)
    .then(value => {
      if (
        startGeneration === cacheGeneration &&
        value.length <= EMAIL_HOST_COUNTS_MAX_CACHED_HOSTS
      ) {
        cache.delete(database);
        cache.set(database, {
          value,
          expiresAt: Date.now() + EMAIL_HOST_COUNTS_CACHE_TTL_MS,
        });
        while (cache.size > EMAIL_HOST_COUNTS_CACHE_MAX_ENTRIES) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey === undefined) break;
          cache.delete(oldestKey);
        }
      }
      return value;
    })
    .finally(() => {
      if (inFlight.get(database)?.promise === promise) {
        inFlight.delete(database);
      }
    });

  inFlight.set(database, { generation: startGeneration, promise });
  return promise;
}

export function invalidateEmailHostCountsCache(): void {
  cacheGeneration += 1;
  cache.clear();
  inFlight.clear();
}

/**
 * Aggregates per-host counts into per-blacklist-entry blocked counts.
 *
 * Walks each host once and credits every blacklist entry that is one of its
 * label-boundary suffixes, so the work grows with the number of distinct email
 * hosts.
 *
 * `limit` caps the returned rows after sorting; `totalDomains` and
 * `totalBlockedUsers` still describe the whole list so the caller can say what
 * it is not showing.
 */
export function computeBlacklistStats(
  blacklistedDomains: string[],
  emailHostCounts: readonly EmailHostCount[],
  limit?: number
): BlacklistStats {
  const entries = blacklistedDomains.map(domain => ({
    domain,
    canonical: canonicalizeBlacklistDomain(domain),
  }));
  const lookup = new Set(entries.map(entry => entry.canonical));
  const counts = new Map<string, number>();

  for (const row of emailHostCounts) {
    if (row.email_host === null) continue;

    // An address without '@' reads as its own host and matches only through a
    // dotted suffix, so its whole text is never an exact entry. The synthetic
    // '@' keeps that distinction while reusing the canonical suffix rules,
    // including the maximum domain length cutoff.
    const address = row.has_local_part ? `@${row.email_host}` : row.email_host;
    for (const candidate of emailDomainSuffixes(address)) {
      if (!lookup.has(candidate)) continue;

      counts.set(candidate, (counts.get(candidate) ?? 0) + row.count);
    }
  }

  const domainCounts = entries.map(({ domain, canonical }) => ({
    domain,
    blockedCount: counts.get(canonical) ?? 0,
  }));

  domainCounts.sort((a, b) => b.blockedCount - a.blockedCount);

  return {
    domains: limit === undefined ? domainCounts : domainCounts.slice(0, limit),
    totalDomains: blacklistedDomains.length,
    totalBlockedUsers: domainCounts.reduce((sum, d) => sum + d.blockedCount, 0),
  };
}
