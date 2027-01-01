import 'server-only';

import { and, count, eq, isNotNull, isNull, max } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { normalizeGitUrl } from '@kilocode/worker-utils/normalize-git-url';
import { buildGitLabCloneUrl } from '@/lib/cloud-agent/gitlab-integration-helpers';

const DEFAULT_GITLAB_URL = 'https://gitlab.com';

/** Longest repository search query the list procedures accept. */
export const REPOSITORY_SEARCH_MAX_LENGTH = 200;

/** Largest repository page the list procedures accept. */
export const REPOSITORY_PAGE_MAX_LIMIT = 100;

type RepositoryPlatform = 'github' | 'gitlab' | 'bitbucket';

type RepositoryWithFullName = { fullName: string };

type UsageRecord = {
  count: number;
  latestUsedAt: string;
};

function buildRepositoryUrl(
  fullName: string,
  platform: RepositoryPlatform,
  gitlabInstanceUrl?: string
): string {
  switch (platform) {
    case 'github':
      return `https://github.com/${fullName}`;
    case 'bitbucket':
      return `https://bitbucket.org/${fullName}.git`;
    case 'gitlab':
      return buildGitLabCloneUrl(fullName, gitlabInstanceUrl ?? DEFAULT_GITLAB_URL);
  }
}

// Each HTTP request supplies its own Headers object (see createTRPCContext), so this memo
// shares one usage aggregation across concurrent members of a tRPC batch and is released
// with the request.
const usageByRequest = new WeakMap<
  Headers,
  Map<string, Promise<Map<string, UsageRecord> | null>>
>();

function usageCacheKey(userId: string, organizationId: string | null): string {
  const scope =
    organizationId === null
      ? 'personal'
      : `org:${organizationId.length}:${organizationId.toLowerCase()}`;
  return `${userId.length}:${userId}:${scope}`;
}

async function loadRepositoryUsageByKey(params: {
  userId: string;
  organizationId: string | null;
}): Promise<Map<string, UsageRecord> | null> {
  const { userId, organizationId } = params;
  try {
    const rows = await db
      .select({
        gitUrl: cli_sessions_v2.git_url,
        count: count(),
        latestUsedAt: max(cli_sessions_v2.created_at),
      })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, userId),
          organizationId === null
            ? isNull(cli_sessions_v2.organization_id)
            : eq(cli_sessions_v2.organization_id, organizationId),
          isNull(cli_sessions_v2.parent_session_id),
          isNotNull(cli_sessions_v2.cloud_agent_session_id),
          isNotNull(cli_sessions_v2.git_url)
        )
      )
      .groupBy(cli_sessions_v2.git_url);

    const usageByKey = new Map<string, UsageRecord>();
    for (const row of rows) {
      if (!row.gitUrl) continue;
      const key = normalizeGitUrl(row.gitUrl);
      const count = Number(row.count);
      const latestUsedAt = row.latestUsedAt ?? '';
      const existing = usageByKey.get(key);
      if (existing) {
        existing.count += count;
        if (latestUsedAt > existing.latestUsedAt) {
          existing.latestUsedAt = latestUsedAt;
        }
      } else {
        usageByKey.set(key, { count, latestUsedAt });
      }
    }
    return usageByKey;
  } catch {
    // Rank-read failure only: keep the legacy provider order and fields.
    return null;
  }
}

/**
 * Loads the caller's Cloud Agent usage history keyed by normalized repository URL.
 * Returns null when the rank read fails so callers keep provider order.
 *
 * When `headersList` is supplied, the read is shared per request (weakly keyed by
 * the request Headers) across user and organization scopes. Failed reads are
 * evicted so a transient database failure is not sticky for the rest of the request.
 */
export async function fetchRepositoryUsageByKey(params: {
  userId: string;
  organizationId: string | null;
  headersList?: Headers;
}): Promise<Map<string, UsageRecord> | null> {
  const { userId, organizationId, headersList } = params;
  if (!headersList) return loadRepositoryUsageByKey({ userId, organizationId });

  let entries = usageByRequest.get(headersList);
  if (!entries) {
    entries = new Map();
    usageByRequest.set(headersList, entries);
  }
  const key = usageCacheKey(userId, organizationId);
  const cached = entries.get(key);
  if (cached) return cached;

  const requestEntries = entries;
  const pending = loadRepositoryUsageByKey({ userId, organizationId }).then(
    result => {
      if (result === null && requestEntries.get(key) === pending) requestEntries.delete(key);
      return result;
    },
    error => {
      if (requestEntries.get(key) === pending) requestEntries.delete(key);
      throw error;
    }
  );
  requestEntries.set(key, pending);
  return pending;
}

/**
 * Orders provider repositories by preloaded Cloud Agent usage history.
 *
 * Used repositories sort by session count descending, latest use descending,
 * then normalized key ascending. Unused repositories keep their original
 * provider order.
 */
export function sortRepositoriesByUsage<T extends RepositoryWithFullName>(params: {
  platform: RepositoryPlatform;
  repositories: T[];
  usageByKey: Map<string, UsageRecord> | null | undefined;
  gitlabInstanceUrl?: string;
}): T[] {
  const { platform, repositories, usageByKey, gitlabInstanceUrl } = params;
  if (repositories.length <= 1 || !usageByKey || usageByKey.size === 0) return repositories;

  const keyed = repositories.map(repo => ({
    repo,
    key: normalizeGitUrl(buildRepositoryUrl(repo.fullName, platform, gitlabInstanceUrl)),
  }));

  const used: { repo: T; key: string; count: number; latestUsedAt: string }[] = [];
  const unused: T[] = [];

  for (const { repo, key } of keyed) {
    const usage = usageByKey.get(key);
    if (usage) {
      used.push({ repo, key, count: usage.count, latestUsedAt: usage.latestUsedAt });
    } else {
      unused.push(repo);
    }
  }

  used.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    if (a.latestUsedAt !== b.latestUsedAt) {
      return a.latestUsedAt > b.latestUsedAt ? -1 : 1;
    }
    if (a.key < b.key) return -1;
    if (a.key > b.key) return 1;
    return 0;
  });

  return [...used.map(entry => entry.repo), ...unused];
}

function foldRepositorySearch(value: string): string {
  return value
    .normalize('NFKD')
    .replaceAll(/\p{Diacritic}/gu, '')
    .toLowerCase();
}

/**
 * The rows matching a case- and diacritic-insensitive substring query over
 * `fullName`, in the caller's original order. A blank query or one that folds
 * to nothing returns the input array unchanged.
 */
export function filterRepositoriesBySearch<T extends RepositoryWithFullName>(
  repositories: readonly T[],
  search: string
): T[] {
  if (search.trim() === '') return repositories as T[];
  const query = foldRepositorySearch(search).trim();
  if (!query) return repositories as T[];
  return repositories.filter(repo => foldRepositorySearch(repo.fullName).includes(query));
}

/**
 * Slice an ordered repository list for a page request. `hasMore` reports
 * whether more rows remain after the returned slice.
 */
export function paginateRepositories<T>(params: {
  repositories: readonly T[];
  limit?: number;
  offset?: number;
}): { repositories: T[]; totalCount: number; hasMore: boolean } {
  const { repositories, limit } = params;
  const offset = Math.max(0, params.offset ?? 0);
  const totalCount = repositories.length;
  const page =
    limit === undefined
      ? offset === 0
        ? (repositories as T[])
        : repositories.slice(offset)
      : repositories.slice(offset, offset + Math.max(0, limit));
  return {
    repositories: page,
    totalCount,
    hasMore: offset + page.length < totalCount,
  };
}

/**
 * Order provider repositories by the caller's Cloud Agent usage history.
 *
 * Used repositories sort by session count descending, latest use descending,
 * then normalized key ascending. Unused repositories keep their original
 * provider order. A rank-read failure returns the original array unchanged;
 * provider fetch errors are never swallowed here.
 */
export async function orderRepositoriesByUsage<T extends RepositoryWithFullName>(params: {
  userId: string;
  organizationId: string | null;
  platform: RepositoryPlatform;
  repositories: T[];
  gitlabInstanceUrl?: string;
  headersList?: Headers;
}): Promise<T[]> {
  const { userId, organizationId, platform, repositories, gitlabInstanceUrl, headersList } = params;
  if (repositories.length <= 1) return repositories;

  const usageByKey = await fetchRepositoryUsageByKey({
    userId,
    organizationId,
    ...(headersList === undefined ? {} : { headersList }),
  });
  return sortRepositoriesByUsage({
    platform,
    repositories,
    usageByKey,
    ...(gitlabInstanceUrl === undefined ? {} : { gitlabInstanceUrl }),
  });
}
