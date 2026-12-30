import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { BITBUCKET_MAX_REPOSITORY_ITEMS } from '@kilocode/worker-utils/bitbucket-workspace-access-token';

export const BITBUCKET_STATUS_REPOSITORY_PREVIEW_LIMIT = 50;
export const BITBUCKET_REPOSITORY_CACHE_PAGE_DEFAULT_LIMIT = 25;
export const BITBUCKET_REPOSITORY_CACHE_PAGE_MAX_LIMIT = 100;

/**
 * Computes the repository cache count in SQL without transferring the stored
 * JSONB array. Non-array values report null so callers can treat the cache as
 * uninitialized.
 */
export function bitbucketRepositoryCountSql(repositories: SQLWrapper): SQL<number | null> {
  return sql<
    number | null
  >`case when jsonb_typeof(${repositories}) = 'array' then jsonb_array_length(${repositories}) else null end`;
}

/**
 * Reads one ordinality-ordered slice of the stored repository JSONB array in
 * SQL. The order matches the provider's listing order and keeps paging
 * deterministic across queries.
 */
export function bitbucketRepositoryPageSql(
  repositories: SQLWrapper,
  offset: number,
  limit: number
): SQL<unknown> {
  const start = Math.max(0, Math.trunc(offset));
  const size = Math.max(0, Math.trunc(limit));
  return sql<unknown>`(
    select coalesce(jsonb_agg(page.value order by page.ordinality), '[]'::jsonb)
    from (
      select entry.value, entry.ordinality
      from jsonb_array_elements(
        case when jsonb_typeof(${repositories}) = 'array' then ${repositories} else '[]'::jsonb end
      ) with ordinality as entry(value, ordinality)
      order by entry.ordinality
      offset ${start} limit ${size}
    ) as page
  )`;
}

export function normalizeBitbucketRepositoryCursor(cursor: number | undefined): number {
  if (cursor === undefined || !Number.isFinite(cursor)) return 0;
  return Math.min(Math.max(Math.trunc(cursor), 0), BITBUCKET_MAX_REPOSITORY_ITEMS);
}

export function normalizeBitbucketRepositoryLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return BITBUCKET_REPOSITORY_CACHE_PAGE_DEFAULT_LIMIT;
  }
  return Math.min(Math.max(Math.trunc(limit), 1), BITBUCKET_REPOSITORY_CACHE_PAGE_MAX_LIMIT);
}
