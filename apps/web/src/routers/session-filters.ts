import 'server-only';
import { eq, inArray, notInArray, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import * as z from 'zod';
import { KNOWN_PLATFORMS } from '@kilocode/app-shared/platforms';
import { MAX_GIT_URL_LENGTH } from '@kilocode/session-ingest-contracts';
import { normalizeGitUrl } from '@/lib/integrations/platforms/github/normalize-git-url';

export const PAGE_SIZE = 10;
export const RECENT_DAYS_LIMIT = 200;
export const SESSION_LIST_MAX_LIMIT = 50;
export const SESSION_SEARCH_MAX_LIMIT = 50;
export const MAX_SEARCH_LENGTH = 256;
export const MAX_SEARCH_OFFSET = 20 * RECENT_DAYS_LIMIT;

export const createdOnPlatformField = z.string().min(1).max(100);
export const createdOnPlatformFilter = z.union([
  createdOnPlatformField,
  z.array(createdOnPlatformField).min(1).max(100),
]);

export const gitUrlFilterField = z.string().max(MAX_GIT_URL_LENGTH);
export const gitUrlFilter = z.union([
  gitUrlFilterField,
  z.array(gitUrlFilterField).min(1).max(100),
]);

export const sessionListLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(SESSION_LIST_MAX_LIMIT)
  .optional()
  .default(PAGE_SIZE);
export const sessionSearchLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(SESSION_SEARCH_MAX_LIMIT)
  .optional()
  .default(PAGE_SIZE);
export const sessionSearchOffsetSchema = z
  .number()
  .int()
  .min(0)
  .max(MAX_SEARCH_OFFSET)
  .optional()
  .default(0);
export const sessionSearchStringSchema = z.string().min(1).max(MAX_SEARCH_LENGTH);

function toFilterValues<T>(filter: T | T[]): T[] {
  return Array.isArray(filter) ? filter : [filter];
}

/**
 * Canonical platform filter predicate: `other` selects every platform outside
 * KNOWN_PLATFORMS, and a mixed filter selects the union of both sets.
 */
export function createdOnPlatformCondition(
  column: AnyColumn,
  createdOnPlatform: string | string[] | undefined
): SQL | undefined {
  if (!createdOnPlatform) return undefined;

  const platforms = toFilterValues(createdOnPlatform);
  const hasOther = platforms.includes('other');
  const concrete = platforms.filter(platform => platform !== 'other');

  if (hasOther && concrete.length > 0) {
    return sql`(${inArray(column, concrete)} OR ${notInArray(column, [...KNOWN_PLATFORMS])})`;
  }
  if (hasOther) {
    return notInArray(column, [...KNOWN_PLATFORMS]);
  }
  if (concrete.length === 1 && concrete[0] !== undefined) {
    return eq(column, concrete[0]);
  }
  return inArray(column, concrete);
}

/**
 * Normalized values plus the raw supplied values, so a filter still matches
 * legacy rows stored in their unnormalized form while new rows compare on the
 * canonical normalized URL.
 */
export function gitUrlFilterValues(gitUrl: string | string[]): string[] {
  const inputs = toFilterValues(gitUrl);
  const normalized = inputs.map(url => normalizeGitUrl(url));
  return [...new Set([...normalized, ...inputs])];
}

export function gitUrlCondition(
  column: AnyColumn,
  gitUrl: string | string[] | undefined
): SQL | undefined {
  if (!gitUrl) return undefined;

  const urls = gitUrlFilterValues(gitUrl);
  if (urls.length === 0) return undefined;
  if (urls.length === 1 && urls[0] !== undefined) {
    return eq(column, urls[0]);
  }
  return inArray(column, urls);
}

export function createdOnPlatformMatches(
  platform: string | null,
  filter: string | string[] | undefined
): boolean {
  if (filter === undefined) return true;
  if (platform === null) return false;
  const platforms = toFilterValues(filter);
  const concrete = platforms.filter(value => value !== 'other');
  if (concrete.includes(platform)) return true;
  return platforms.includes('other') && !(KNOWN_PLATFORMS as readonly string[]).includes(platform);
}

/**
 * Builds a predicate over hosted candidate URLs, normalizing the filter once so
 * per-candidate checks stay a single Set lookup. An absent filter matches all
 * rows; a present filter rejects rows with no URL.
 */
export function createGitUrlMatcher(
  filter: string | string[] | undefined
): (gitUrl: string | null) => boolean {
  if (!filter) return () => true;
  const urls = new Set(gitUrlFilterValues(filter));
  return gitUrl => gitUrl !== null && urls.has(gitUrl);
}
