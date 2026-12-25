import { NextResponse, type NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db';
import { sql, isNotNull } from 'drizzle-orm';
import * as z from 'zod';
import { MAX_PAGE_NUMBER } from '@kilocode/web-shared/types/pagination';

/** Accounts returned for one normalized email; larger groups state their full count. */
export const MAX_ACCOUNTS_PER_GROUP = 50;

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MIN_ACCOUNTS = 2;

const listingQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(MAX_PAGE_NUMBER).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  minAccounts: z.coerce.number().int().min(MIN_ACCOUNTS).default(MIN_ACCOUNTS),
});

// An absent or empty query parameter keeps the default value.
const readOptionalParam = (searchParams: URLSearchParams, name: string) => {
  const value = searchParams.get(name);
  if (value === null || value.trim() === '') return undefined;
  return value;
};

type DuplicateUser = {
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

type DuplicateGroup = {
  normalized_email: string;
  account_count: number;
  users: DuplicateUser[];
};

type DeduplicationRow = {
  total: number;
  normalized_email: string | null;
  account_count: number | null;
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

export type AccountDeduplicationResponse = {
  groups: DuplicateGroup[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
};

export async function GET(
  request: NextRequest
): Promise<NextResponse<AccountDeduplicationResponse | { error: string }>> {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  const searchParams = request.nextUrl.searchParams;
  const parsedQuery = listingQuerySchema.safeParse({
    page: readOptionalParam(searchParams, 'page'),
    limit: readOptionalParam(searchParams, 'limit'),
    minAccounts: readOptionalParam(searchParams, 'minAccounts'),
  });
  if (!parsedQuery.success) {
    return NextResponse.json({ error: 'Invalid query parameters' }, { status: 400 });
  }
  const { page, limit, minAccounts } = parsedQuery.data;
  const hideAllBlocked = searchParams.get('hideAllBlocked') === 'true';

  const havingClauses = [sql`count(*) >= ${minAccounts}`];
  if (hideAllBlocked) {
    // Exclude groups where every user is blocked
    havingClauses.push(
      sql`count(*) FILTER (WHERE ${kilocode_users.blocked_at} IS NULL AND ${kilocode_users.blocked_reason} IS NULL) > 0`
    );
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

  const total = rows[0]?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / limit));

  const groupMap = new Map<string, DuplicateGroup>();
  for (const row of rows) {
    if (row.normalized_email === null) continue;
    let group = groupMap.get(row.normalized_email);
    if (!group) {
      group = {
        normalized_email: row.normalized_email,
        account_count: row.account_count ?? 0,
        users: [],
      };
      groupMap.set(row.normalized_email, group);
    }
    if (row.id === null) continue;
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

  return NextResponse.json({
    groups: Array.from(groupMap.values()),
    pagination: { page, limit, total, totalPages },
  });
}
