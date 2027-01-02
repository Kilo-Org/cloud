/**
 * Infinite-query options for the session lists.
 *
 * Kept apart from `use-agent-sessions.ts` so the options are executable-tested
 * without mounting the hook (which pulls in react-native and the tRPC client),
 * and so both newest-first session lists share one paging contract:
 * `sessionNextPageParam` stops the cursor chain at `SESSION_HISTORY_MAX_PAGES`
 * instead of letting React Query's `maxPages` trim drop page one — the newest
 * page, which the user scrolls back to.
 */

import { z } from 'zod';

import {
  buildAgentSessionListInput,
  buildAgentSessionSearchInput,
} from '@/lib/agent-session-input';
import { SESSION_HISTORY_MAX_PAGES, sessionNextPageParam } from '@/lib/agent-session-pages';
import { type AgentSessionSortBy } from '@/lib/agent-session-sort';
import { getActiveAccountUserId } from '@/lib/auth/active-account-state';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { withInfiniteRetention } from '@/lib/query/infinite-retention';
import { type useTRPC } from '@/lib/trpc';

type TrpcClient = ReturnType<typeof useTRPC>;

export type UseAgentSessionsOptions = {
  createdOnPlatform?: string | string[];
  gitUrl?: string | string[];
  organizationId?: string | null;
  enabled?: boolean;
  /**
   * Field to order by. Defaults to `updated_at` so callers that don't
   * care (e.g. Home's session surface) keep the legacy behavior bit-for-bit.
   */
  sortBy?: AgentSessionSortBy;
  /**
   * Foreground reconcile ownership for the stored-sessions query.
   *
   * The hook owns the OS app-foreground refresh: on the shared
   * `useAppLifecycle` false -> true edge it reconciles page one (resets the
   * cached pages and refetches from `initialPageParam`) instead of letting
   * React Query's native window-focus refetch fan out over every retained
   * page. That edge is registered unless the caller passes `false`; the native
   * query option stays off by default for the same reason.
   *
   * The Agents list passes `false`: its screen drives app-foreground refresh
   * through its own AppState callback that runs the wrapped `refetch`, so the
   * hook must not reconcile a second time.
   */
  refetchOnWindowFocus?: boolean;
};

export type UseAgentSessionSearchOptions = UseAgentSessionsOptions & {
  searchQuery: string;
};

/**
 * Build the stored-sessions infinite-query options shared by every stored
 * refetch path on the Agents screen (focus return, pull-to-refresh, retry,
 * departure trigger, backfill).
 */
export function buildStoredSessionsQueryOptions(
  trpc: TrpcClient,
  options?: UseAgentSessionsOptions
) {
  const base = trpc.cliSessionsV2.list.infiniteQueryOptions(
    buildAgentSessionListInput(options ?? {}),
    {
      staleTime: 30_000,
      enabled: options?.enabled,
      getNextPageParam: sessionNextPageParam,
      refetchOnWindowFocus: options?.refetchOnWindowFocus ?? false,
    }
  );
  return withInfiniteRetention(base, SESSION_HISTORY_MAX_PAGES);
}

type AgentSessionSearchScope = {
  authEpoch: number;
  accountUserId: string | null;
  organizationId: string | null;
  createdOnPlatform: string | string[] | null;
  gitUrl: string | string[] | null;
  orderBy: AgentSessionSortBy;
};

type AgentSessionSearchScopeMeta = AgentSessionSearchScope & { scopeKey: string };

const previousSearchScopeMetaSchema = z.object({ scopeKey: z.string() });

function readPreviousSearchScopeKey(meta: unknown): string | null {
  const parsed = previousSearchScopeMetaSchema.safeParse(meta);
  return parsed.success ? parsed.data.scopeKey : null;
}

/**
 * Build the server-side session-search infinite-query options. The search list
 * is newest-first like the stored history, so it uses the same guarded cursor:
 * page one stays cached when the cursor chain reaches the retention bound.
 */
export function buildAgentSessionSearchQueryOptions(
  trpc: TrpcClient,
  options: UseAgentSessionSearchOptions
) {
  const input = buildAgentSessionSearchInput(options);
  const capturedEpoch = currentAuthEpoch();
  const capturedAccountUserId = getActiveAccountUserId();
  const scope: AgentSessionSearchScope = {
    authEpoch: capturedEpoch,
    accountUserId: capturedAccountUserId,
    organizationId: input.organizationId ?? null,
    createdOnPlatform: input.createdOnPlatform ?? null,
    gitUrl: input.gitUrl ?? null,
    orderBy: input.orderBy,
  };
  const scopeKey = JSON.stringify(scope);
  const meta: AgentSessionSearchScopeMeta = { ...scope, scopeKey };
  return withInfiniteRetention(
    trpc.cliSessionsV2.search.infiniteQueryOptions(input, {
      staleTime: 30_000,
      enabled: (options.enabled ?? true) && options.searchQuery.length > 0,
      meta,
      placeholderData: (previousData, previousQuery) => {
        if (!isCurrentAuthEpoch(capturedEpoch)) {
          return undefined;
        }
        if (getActiveAccountUserId() !== capturedAccountUserId) {
          return undefined;
        }
        if (readPreviousSearchScopeKey(previousQuery?.meta) !== scopeKey) {
          return undefined;
        }
        return previousData;
      },
      getNextPageParam: sessionNextPageParam,
    }),
    SESSION_HISTORY_MAX_PAGES
  );
}
