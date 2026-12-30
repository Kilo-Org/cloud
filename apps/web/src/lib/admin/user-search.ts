import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db/schema';
import { asc, desc, eq, ilike, or, type SQL } from 'drizzle-orm';
import { escapeLikePattern } from '@/lib/sql-like';
import {
  DEFAULT_SEARCH_USERS_LIMIT,
  MAX_SEARCH_USERS_LIMIT,
} from '@/app/admin/api/users/search/contract';

export function clampSearchUsersLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_SEARCH_USERS_LIMIT;
  return Math.min(MAX_SEARCH_USERS_LIMIT, Math.max(1, Math.trunc(limit)));
}

export function buildAdminUserSearchCondition(query: string): SQL | null {
  const search = query.trim();
  if (!search) return null;

  const pattern = `%${escapeLikePattern(search)}%`;
  return (
    or(
      ilike(kilocode_users.google_user_email, pattern),
      ilike(kilocode_users.google_user_name, pattern),
      eq(kilocode_users.id, search)
    ) ?? null
  );
}

export async function searchAdminUsers(query: string, limit: number) {
  const condition = buildAdminUserSearchCondition(query);
  if (!condition) return [];

  return readDb
    .select({
      id: kilocode_users.id,
      google_user_email: kilocode_users.google_user_email,
      google_user_name: kilocode_users.google_user_name,
    })
    .from(kilocode_users)
    .where(condition)
    .orderBy(desc(kilocode_users.created_at), asc(kilocode_users.id))
    .limit(clampSearchUsersLimit(limit));
}
