import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, unblockedAccountSql } from '@kilocode/db';
import { isNotNull, sql } from 'drizzle-orm';
import { ACCOUNT_DEDUPLICATION_MIN_ACCOUNTS } from './account-deduplication-query';

/** Accounts returned for one normalized email; larger groups state their full count. */
export const MAX_ACCOUNTS_PER_GROUP = 50;

export const ACCOUNT_DEDUPLICATION_CACHE_TTL_MS = 60_000;
export const ACCOUNT_DEDUPLICATION_CACHE_MAX_ENTRIES = 1;
export const ACCOUNT_DEDUPLICATION_MAX_CACHED_GROUPS = 20_000;

const SUMMARY_CACHE_KEY = 'duplicate-group-summaries';

export type DuplicateUser = {
  id: string;
  google_user_email: string;
  normalized_email: string;
  google_user_name: string;
  google_user_image_url: string;
  created_at: string;
  blocked_reason: string | null;
  blocked_at: string | null;
  microdollars_used: number;
  total_microdollars_acquired: number;
};

export type DuplicateGroup = {
  normalized_email: string;
  account_count: number;
  users: DuplicateUser[];
};

export type AccountDeduplicationResponse = {
  groups: DuplicateGroup[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
};

export type DuplicateGroupSummary = {
  normalized_email: string;
  account_count: number;
  has_unblocked: boolean;
};

export type AccountDeduplicationSummary =
  | { kind: 'groups'; groups: DuplicateGroupSummary[] }
  | { kind: 'overflow' };

export type AccountDeduplicationPageParams = {
  page: number;
  limit: number;
  minAccounts: number;
  hideAllBlocked: boolean;
};

type CacheEntry = {
  value: AccountDeduplicationSummary;
  expiresAt: number;
};

type InFlightEntry = {
  generation: number;
  promise: Promise<AccountDeduplicationSummary>;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightEntry>();
let cacheGeneration = 0;

type SummaryRow = {
  normalized_email: string;
  account_count: number | string;
  has_unblocked: boolean;
};

type DeduplicationRow = {
  total?: number | string | null;
  normalized_email: string | null;
  account_count: number | string | null;
  id: string | null;
  google_user_email: string | null;
  google_user_name: string | null;
  google_user_image_url: string | null;
  created_at: string | Date | null;
  blocked_reason: string | null;
  blocked_at: string | Date | null;
  microdollars_used: string | number | null;
  total_microdollars_acquired: string | number | null;
};

async function queryDuplicateGroupSummaries(): Promise<AccountDeduplicationSummary> {
  const { rows } = await readDb.execute<SummaryRow>(sql`
    SELECT
      ${kilocode_users.normalized_email} AS normalized_email,
      count(*)::int AS account_count,
      count(*) FILTER (WHERE ${unblockedAccountSql()}) > 0 AS has_unblocked
    FROM ${kilocode_users}
    WHERE ${isNotNull(kilocode_users.normalized_email)}
    GROUP BY ${kilocode_users.normalized_email}
    HAVING count(*) >= ${ACCOUNT_DEDUPLICATION_MIN_ACCOUNTS}
    ORDER BY ${kilocode_users.normalized_email}
    LIMIT ${ACCOUNT_DEDUPLICATION_MAX_CACHED_GROUPS + 1}
  `);
  if (rows.length > ACCOUNT_DEDUPLICATION_MAX_CACHED_GROUPS) {
    return { kind: 'overflow' };
  }
  return {
    kind: 'groups',
    groups: rows.map(row => ({
      normalized_email: row.normalized_email,
      account_count: Number(row.account_count),
      has_unblocked: Boolean(row.has_unblocked),
    })),
  };
}

export async function getCachedDuplicateGroupSummaries(
  loader: () => Promise<AccountDeduplicationSummary> = queryDuplicateGroupSummaries
): Promise<AccountDeduplicationSummary> {
  const cacheKey = SUMMARY_CACHE_KEY;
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

  const startGeneration = cacheGeneration;
  const promise = Promise.resolve()
    .then(loader)
    .then(value => {
      if (startGeneration === cacheGeneration) {
        cache.delete(cacheKey);
        cache.set(cacheKey, {
          value,
          expiresAt: Date.now() + ACCOUNT_DEDUPLICATION_CACHE_TTL_MS,
        });
        while (cache.size > ACCOUNT_DEDUPLICATION_CACHE_MAX_ENTRIES) {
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

export function invalidateAccountDeduplicationCache(): void {
  cacheGeneration += 1;
  cache.clear();
  inFlight.clear();
}

function appendAccountRow(groupMap: Map<string, DuplicateGroup>, row: DeduplicationRow): void {
  if (row.normalized_email === null || row.id === null) return;
  const group = groupMap.get(row.normalized_email);
  if (!group) return;
  group.users.push({
    id: row.id,
    google_user_email: row.google_user_email ?? '',
    normalized_email: row.normalized_email,
    google_user_name: row.google_user_name ?? '',
    google_user_image_url: row.google_user_image_url ?? '',
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : (row.created_at ?? ''),
    blocked_reason: row.blocked_reason,
    blocked_at: row.blocked_at === null ? null : new Date(row.blocked_at).toISOString(),
    microdollars_used: Number(row.microdollars_used ?? 0),
    total_microdollars_acquired: Number(row.total_microdollars_acquired ?? 0),
  });
}

async function queryDeduplicationPageFallback(
  params: AccountDeduplicationPageParams
): Promise<AccountDeduplicationResponse> {
  const { page, limit, minAccounts, hideAllBlocked } = params;

  const havingClauses = [sql`count(*) >= ${minAccounts}`];
  if (hideAllBlocked) {
    // Exclude groups where every user is blocked
    havingClauses.push(sql`count(*) FILTER (WHERE ${unblockedAccountSql()}) > 0`);
  }
  const havingClause = sql.join(havingClauses, sql` AND `);
  const offset = (page - 1) * limit;

  // One round-trip: materialize the duplicate groups once, count them for
  // pagination, page them, and fetch a bounded slice of accounts per group.
  const { rows } = await readDb.execute<DeduplicationRow>(sql`
    WITH duplicate_groups AS MATERIALIZED (
      SELECT
        ${kilocode_users.normalized_email} AS normalized_email,
        count(*)::int AS account_count
      FROM ${kilocode_users}
      WHERE ${isNotNull(kilocode_users.normalized_email)}
      GROUP BY ${kilocode_users.normalized_email}
      HAVING ${havingClause}
    ),
    total_count AS (
      SELECT count(*)::int AS total
      FROM duplicate_groups
    ),
    page_groups AS (
      SELECT normalized_email, account_count
      FROM duplicate_groups
      ORDER BY normalized_email
      LIMIT ${limit} OFFSET ${offset}
    )
    SELECT
      total_count.total,
      page_groups.normalized_email,
      page_groups.account_count,
      accounts.id,
      accounts.google_user_email,
      accounts.google_user_name,
      accounts.google_user_image_url,
      accounts.created_at,
      accounts.blocked_reason,
      accounts.blocked_at,
      accounts.microdollars_used,
      accounts.total_microdollars_acquired
    FROM total_count
    LEFT JOIN page_groups ON true
    LEFT JOIN LATERAL (
      SELECT
        u.id,
        u.google_user_email,
        u.google_user_name,
        u.google_user_image_url,
        u.created_at,
        u.blocked_reason,
        u.blocked_at,
        u.microdollars_used,
        u.total_microdollars_acquired
      FROM ${kilocode_users} u
      WHERE u.normalized_email = page_groups.normalized_email
      ORDER BY u.created_at, u.id
      LIMIT ${MAX_ACCOUNTS_PER_GROUP}
    ) accounts ON true
    ORDER BY page_groups.normalized_email, accounts.created_at, accounts.id
  `);

  const total = Number(rows[0]?.total ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));

  const groupMap = new Map<string, DuplicateGroup>();
  for (const row of rows) {
    if (row.normalized_email === null) continue;
    let group = groupMap.get(row.normalized_email);
    if (!group) {
      group = {
        normalized_email: row.normalized_email,
        account_count: Number(row.account_count ?? 0),
        users: [],
      };
      groupMap.set(row.normalized_email, group);
    }
    appendAccountRow(groupMap, row);
  }

  return {
    groups: Array.from(groupMap.values()),
    pagination: { page, limit, total, totalPages },
  };
}

async function queryPageAccounts(
  pageGroups: readonly DuplicateGroupSummary[]
): Promise<DuplicateGroup[]> {
  const pageGroupValues = sql.join(
    pageGroups.map(group => sql`(${group.normalized_email}::text, ${group.account_count}::int)`),
    sql`, `
  );

  const { rows } = await readDb.execute<DeduplicationRow>(sql`
    SELECT
      page_groups.normalized_email,
      page_groups.account_count,
      accounts.id,
      accounts.google_user_email,
      accounts.google_user_name,
      accounts.google_user_image_url,
      accounts.created_at,
      accounts.blocked_reason,
      accounts.blocked_at,
      accounts.microdollars_used,
      accounts.total_microdollars_acquired
    FROM (VALUES ${pageGroupValues}) AS page_groups(normalized_email, account_count)
    CROSS JOIN LATERAL (
      SELECT
        u.id,
        u.google_user_email,
        u.google_user_name,
        u.google_user_image_url,
        u.created_at,
        u.blocked_reason,
        u.blocked_at,
        u.microdollars_used,
        u.total_microdollars_acquired
      FROM ${kilocode_users} u
      WHERE u.normalized_email = page_groups.normalized_email
      ORDER BY u.created_at, u.id
      LIMIT ${MAX_ACCOUNTS_PER_GROUP}
    ) accounts
    ORDER BY page_groups.normalized_email, accounts.created_at, accounts.id
  `);

  const groupMap = new Map<string, DuplicateGroup>();
  for (const group of pageGroups) {
    groupMap.set(group.normalized_email, {
      normalized_email: group.normalized_email,
      account_count: group.account_count,
      users: [],
    });
  }
  for (const row of rows) {
    appendAccountRow(groupMap, row);
  }
  return Array.from(groupMap.values());
}

export async function getAccountDeduplicationPage(
  params: AccountDeduplicationPageParams
): Promise<AccountDeduplicationResponse> {
  const summary = await getCachedDuplicateGroupSummaries();
  if (summary.kind === 'overflow') {
    return queryDeduplicationPageFallback(params);
  }

  const { page, limit, minAccounts, hideAllBlocked } = params;
  const matchedGroups = summary.groups.filter(
    group => group.account_count >= minAccounts && (!hideAllBlocked || group.has_unblocked)
  );
  const total = matchedGroups.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const offset = (page - 1) * limit;
  const pageGroups = matchedGroups.slice(offset, offset + limit);
  const groups = pageGroups.length === 0 ? [] : await queryPageAccounts(pageGroups);

  return { groups, pagination: { page, limit, total, totalPages } };
}
