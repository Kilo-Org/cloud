import { expandPlatformFilter } from '@kilocode/app-shared/platforms';
import type { TRPCQueryKey } from '@trpc/tanstack-react-query';
import { WORKSPACE_LIST_SEARCH_MAX_LENGTH } from '@/lib/cloud-agent/workspace-folders';

export const SIDEBAR_LIST_LIMIT = 200;
export const SIDEBAR_WORKSPACE_PAGE_LIMIT = 200;
export const DEFAULT_SIDEBAR_PLATFORM_FILTER = ['cloud-agent'];

export function sidebarUpdatedSince(now: Date): string {
  // Use a UTC cutoff so the server prefetch and the browser query compute the
  // same key regardless of their local timezones.
  const cutoff = new Date(now);
  cutoff.setUTCHours(0, 0, 0, 0);
  cutoff.setUTCDate(cutoff.getUTCDate() - 5);
  return cutoff.toISOString();
}

export function createdOnPlatformForFilter(
  platformFilter: readonly string[]
): string[] | undefined {
  if (platformFilter.length === 0) return undefined;
  return expandPlatformFilter(platformFilter);
}

type SidebarFilters = {
  organizationId?: string | null;
  createdOnPlatform?: string | string[];
  gitUrl?: string | string[];
};

export function sidebarListInput({
  updatedSince,
  organizationId,
  createdOnPlatform,
  gitUrl,
}: SidebarFilters & { updatedSince: string }) {
  return {
    updatedSince,
    limit: SIDEBAR_LIST_LIMIT,
    orderBy: 'activity' as const,
    organizationId,
    createdOnPlatform,
    gitUrl,
    fetchReviewDecision: true,
    standaloneOnly: true,
  };
}

export function sidebarWorkspaceListInput({
  organizationId,
  createdOnPlatform,
  gitUrl,
  search,
}: SidebarFilters & { search?: string }) {
  return {
    organizationId: organizationId ?? null,
    createdOnPlatform,
    gitUrl,
    search: search?.trim().slice(0, WORKSPACE_LIST_SEARCH_MAX_LENGTH) || undefined,
    limit: SIDEBAR_WORKSPACE_PAGE_LIMIT,
  };
}

export function sidebarUserQueryKey(
  baseKey: readonly unknown[],
  userId?: string | null
): TRPCQueryKey {
  if (userId === undefined || userId === null) return baseKey as TRPCQueryKey;
  if (baseKey.length === 1) return [baseKey[0], { userId }] as unknown as TRPCQueryKey;
  const options = baseKey[1];
  if (options && typeof options === 'object' && !Array.isArray(options)) {
    return [baseKey[0], { ...options, userId }, ...baseKey.slice(2)] as unknown as TRPCQueryKey;
  }
  return baseKey as TRPCQueryKey;
}

export function sidebarScopeKey(filters: SidebarFilters, userId?: string | null): string {
  return JSON.stringify([
    filters.organizationId ?? null,
    filters.createdOnPlatform,
    filters.gitUrl,
    userId ?? null,
  ]);
}

export function sidebarQueryScopeKey(queryKey: readonly unknown[]): string | null {
  const options = queryKey[1];
  if (!options || typeof options !== 'object' || !('input' in options)) return null;
  const input = options.input;
  if (!input || typeof input !== 'object') return null;
  return JSON.stringify([
    'organizationId' in input ? (input.organizationId ?? null) : null,
    'createdOnPlatform' in input ? input.createdOnPlatform : undefined,
    'gitUrl' in input ? input.gitUrl : undefined,
    'userId' in options ? (options.userId ?? null) : null,
  ]);
}

export function workspaceFoldersQueryKey(baseKey: TRPCQueryKey, userId: string): TRPCQueryKey {
  return sidebarUserQueryKey(baseKey, userId);
}
