/* eslint-disable max-lines -- the three provider gates, row merge, and retry decisions stay in one module so source enablement and pagination actions share one contract */
// The provider-aware review inbox: one list, three providers.
//
// Each provider paginates on its own cursor and its own identity — GitHub
// through `githubPrReview.listInbox` exactly as before this slice, GitLab and
// Bitbucket through `providerReview.listInbox`. The cursors are never merged:
// `fetchNextPage` advances every source that still has a page, each with the
// cursor its own provider handed back, and a source that has run out simply
// stops contributing rows.
//
// A provider known to be disconnected is never queried. While its connection
// status is still pending, its first inbox page starts in parallel so a cold
// open costs one network round trip instead of two; rows and errors stay
// gated on the status verdict.
//
// `mergeProviderInboxSources` is pure so the merge, the sort and the
// partial-failure rules are testable without mounting the hook.

import { type ProviderPrInboxItem } from '@kilocode/app-shared/provider-review';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { PERSONAL_SCOPE } from '@/lib/code-reviewer-config';
import { useBitbucketReadiness, useGitLabStatus } from '@/lib/hooks/use-code-reviewer';
import { useOrganization } from '@/lib/organization-context';
import {
  classifyPrReviewQueryState,
  type PrReviewQueryState,
} from '@/lib/pr-review/classify-pr-review-query-state';
import {
  githubPrRef,
  type ProviderPrPlatform,
  type ProviderPrRef,
  providerPrRefKey,
} from '@/lib/pr-review/provider-pr-ref';
import { usePrInbox } from '@/lib/pr-review/use-pr-inbox';
import { reconcileFirstPage, type ReconcileQueryClient } from '@/lib/query/infinite-retention';
import { useTRPC } from '@/lib/trpc';
import { parseTimestamp } from '@/lib/utils';
import { classifyInboxOrganizationScopeAccess } from '@/lib/pr-review/inbox-organization-access';

// Same ceiling as the GitHub inbox: a pathological inbox cannot walk one
// provider's cursor forever.
const INBOX_MAX_PAGES = 20;

/** One inbox page as a provider read layer returns it. */
type ProviderInboxPage = { items: ProviderPrInboxItem[]; nextCursor: string | null };

const nextProviderCursor = (lastPage: ProviderInboxPage, allPages: readonly ProviderInboxPage[]) =>
  allPages.length >= INBOX_MAX_PAGES ? undefined : (lastPage.nextCursor ?? undefined);

/** One inbox row, always carrying the ref the list navigates with. */
export type ProviderInboxRow = {
  readonly ref: ProviderPrRef;
  /** Collision-free across providers and GitLab instances (s1 key). */
  readonly key: string;
  readonly title: string;
  readonly isDraft: boolean;
  readonly updatedAt: string;
  /** Precomputed sort key; optional for callers building row literals directly. */
  readonly updatedAtMs?: number;
};

/** What one provider's infinite query contributes to the merged list. */
export type ProviderInboxSource = {
  readonly platform: ProviderPrPlatform;
  readonly enabled: boolean;
  readonly rows: readonly ProviderInboxRow[];
  readonly isPending: boolean;
  readonly hasLoadedPages: boolean;
  readonly error: unknown;
  readonly hasNextPage: boolean;
  readonly isFetchingNextPage: boolean;
};

export type MergedProviderInbox = {
  readonly items: readonly ProviderInboxRow[];
  readonly isPending: boolean;
  /** Set only when EVERY enabled provider failed its first page. */
  readonly firstPageErrorState: PrReviewQueryState | null;
  /** Provider of that failure, so the reconnect state re-checks the right one. */
  readonly firstPageErrorPlatform: ProviderPrPlatform | null;
  /** A later page failed, or one provider failed while another loaded. */
  readonly laterPageError: boolean;
  readonly hasNextPage: boolean;
  readonly isFetchingNextPage: boolean;
};

function timestampMs(value: string): number {
  const parsed = parseTimestamp(value).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

function toRow(ref: ProviderPrRef, item: { title: string; isDraft: boolean; updatedAt: string }) {
  return {
    ref,
    key: providerPrRefKey(ref),
    title: item.title,
    isDraft: item.isDraft,
    updatedAt: item.updatedAt,
    updatedAtMs: timestampMs(item.updatedAt),
  };
}

type GitHubInboxItem = {
  owner: string;
  repo: string;
  number: number;
  title: string;
  isDraft: boolean;
  updatedAt: string;
};

export function toGitHubInboxRows(items: readonly GitHubInboxItem[]): ProviderInboxRow[] {
  return items.map(item => toRow(githubPrRef(item.owner, item.repo, item.number), item));
}

export function toProviderInboxRows(items: readonly ProviderPrInboxItem[]): ProviderInboxRow[] {
  return items.map(item =>
    toRow(item.ref, { title: item.title, isDraft: item.draft, updatedAt: item.updatedAt })
  );
}

function providerPageItems(pages: readonly ProviderInboxPage[] | undefined): ProviderPrInboxItem[] {
  return (pages ?? []).flatMap(page => page.items);
}

function rowUpdatedAtMs(row: ProviderInboxRow): number {
  return row.updatedAtMs ?? timestampMs(row.updatedAt);
}

/** A source's failure: react-query carries an Error or null/undefined here. */
const hasError = (source: Pick<ProviderInboxSource, 'error'>) => source.error != null;

/**
 * Merge and sort the enabled providers' rows newest-first. Rows built by the
 * `to*InboxRows` helpers already carry a numeric `updatedAtMs`; hand-built rows
 * fall back to one parse each.
 */
type InboxRowSource = Pick<ProviderInboxSource, 'enabled' | 'rows'> & {
  readonly platform?: ProviderPrPlatform;
};

export function mergeProviderInboxRows(sources: readonly InboxRowSource[]): ProviderInboxRow[] {
  const active = sources.filter(source => source.enabled);
  // Decorate once, then sort on the precomputed milliseconds: a plain
  // comparator would re-parse BOTH timestamps on every comparison, turning a
  // few hundred rows into thousands of `parseTimestamp` calls per merge.
  const decorated = active.flatMap(source =>
    source.rows.map(row => ({ row, ms: rowUpdatedAtMs(row) }))
  );
  // eslint-disable-next-line unicorn/no-array-sort -- Hermes does not implement Array.prototype.toSorted; flatMap already copies so nothing shared is mutated
  decorated.sort((left, right) => right.ms - left.ms);
  return decorated.map(entry => entry.row);
}

function deriveMergedInboxState(
  sources: readonly ProviderInboxSource[],
  items: readonly ProviderInboxRow[]
): MergedProviderInbox {
  const active = sources.filter(source => source.enabled);
  const firstPageFailures = active.filter(source => hasError(source) && !source.hasLoadedPages);
  const allFailed = active.length > 0 && firstPageFailures.length === active.length;
  return {
    items,
    isPending: items.length === 0 && active.some(source => source.isPending),
    firstPageErrorState: allFailed ? classifyPrReviewQueryState(firstPageFailures[0]?.error) : null,
    firstPageErrorPlatform: allFailed ? (firstPageFailures[0]?.platform ?? null) : null,
    laterPageError: !allFailed && active.some(source => hasError(source)),
    hasNextPage: active.some(source => source.hasNextPage),
    isFetchingNextPage: active.some(source => source.isFetchingNextPage),
  };
}

/**
 * Merge the per-provider results into one list.
 *
 * A first-page failure blanks the list ONLY when every enabled provider
 * failed — otherwise the providers that answered still render and the
 * failure degrades to the inline "couldn't load more" retry, because
 * hiding a working GitHub inbox behind a GitLab outage is worse than
 * showing a partial list.
 *
 * `isPending` is "no rows yet AND someone is still fetching", not "every
 * provider is pending": GitLab's REST inbox routinely answers before
 * GitHub's GraphQL one, and an AND would have declared the merged inbox
 * settled while GitHub still had every row, flashing the "No review
 * requests" empty state and then replacing it with rows. The `items`
 * guard is what keeps the rule from swinging the other way — once any
 * provider has contributed a row, a provider that only just became
 * enabled (its connection status resolves on its own clock) cannot send a
 * rendered list back to skeletons.
 */
export function mergeProviderInboxSources(
  sources: readonly ProviderInboxSource[]
): MergedProviderInbox {
  return deriveMergedInboxState(sources, mergeProviderInboxRows(sources));
}

type InboxConnectionStatus = {
  readonly data?: { readonly connected?: boolean; readonly revoked?: boolean } | null;
  readonly isPending?: boolean;
  readonly isError?: boolean;
  readonly error?: unknown;
};

/**
 * Whether a provider's inbox query should be started now. A provider known to
 * be disconnected (including revoked) or whose status read failed before it
 * answered is skipped; a pending status does not block the first page, so it
 * loads in parallel.
 */
export function shouldStartInboxFirstPage(
  enabled: boolean,
  status: InboxConnectionStatus
): boolean {
  return enabled && status.data?.connected !== false && !statusReadFailed(status);
}

function statusHasError(status: InboxConnectionStatus): boolean {
  return Boolean(status.isError) || status.error != null;
}

/**
 * A status read failed only when it failed before answering. A background
 * refetch error over cached data still leaves the cached connection answer in
 * charge, matching `providerReadFailed` on the review list.
 */
function statusReadFailed(status: InboxConnectionStatus): boolean {
  return status.data === undefined && statusHasError(status);
}

function statusErrorOrFallback(status: InboxConnectionStatus, fallback: string): Error {
  return status.error instanceof Error ? status.error : new Error(fallback);
}

function isStatusPending(status: InboxConnectionStatus): boolean {
  return (
    status.data?.connected !== false &&
    (status.isPending === true ||
      (status.data === undefined && status.isError !== true && status.error == null))
  );
}

/**
 * What a "couldn't load more" retry must do for ONE provider.
 *
 * A provider that failed its FIRST page has no cursor to advance —
 * react-query reports `hasNextPage: false` while `data` is undefined — so
 * `fetchNextPage` would be a dead button there; it is retried with `refetch`,
 * which fetches page one. A provider that failed a LATER page advances its
 * own cursor. A provider that answered is left alone, so retrying one
 * provider's failure never re-fetches another's loaded pages.
 */
type InboxRetryAction = 'none' | 'refetch' | 'fetch-next-page';

export function inboxRetryAction(
  source: Pick<ProviderInboxSource, 'enabled' | 'error' | 'hasLoadedPages' | 'isFetchingNextPage'>
): InboxRetryAction {
  if (!source.enabled || source.isFetchingNextPage) {
    return 'none';
  }
  if (!hasError(source)) {
    return 'none';
  }
  return source.hasLoadedPages ? 'fetch-next-page' : 'refetch';
}

/** The two calls `inboxRetryAction` chooses between, for one query. */
type RetryableQuery = {
  fetchNextPage: () => void;
  isRefetchError: boolean;
};

type InboxRetryRefresh = {
  queryClient: ReconcileQueryClient;
  queryKey: readonly unknown[];
};

function runInboxRetry(
  source: ProviderInboxSource,
  query: RetryableQuery,
  refresh: InboxRetryRefresh
): void {
  const action = inboxRetryAction(source);
  if (action === 'none') {
    return;
  }
  // A failed refresh over retained pages and a failed first page both retry
  // page one. Reconciling the exact key fetches only that page instead of
  // replaying every retained page, while keeping the cached rows in place
  // until the refresh lands or fails.
  if (action === 'refetch' || query.isRefetchError) {
    void reconcileFirstPage(refresh.queryClient, refresh.queryKey, { exact: true });
    return;
  }
  query.fetchNextPage();
}

/**
 * A speculative first page runs with `retry: false` while its connection
 * status is pending. Retrying the inbox must restart it when it failed or
 * never settled, because the query stays enabled once the status resolves and
 * would otherwise keep reporting its old error until a second retry.
 */
type SpeculativeFirstPageQuery = {
  readonly data: unknown;
  readonly isFetching: boolean;
  refetch: () => void;
};

function restartSpeculativeFirstPage(query: SpeculativeFirstPageQuery): void {
  if (query.data === undefined && !query.isFetching) {
    query.refetch();
  }
}

type Trpc = ReturnType<typeof useTRPC>;

/** GitLab's inbox input: the personal scope sends no organization. */
export function buildGitLabInboxQueryOptions(
  trpc: Trpc,
  args: { enabled: boolean; organizationId: string | null; retry?: boolean }
) {
  return trpc.providerReview.listInbox.infiniteQueryOptions(
    { platform: 'gitlab', ...(args.organizationId ? { organizationId: args.organizationId } : {}) },
    {
      enabled: args.enabled,
      staleTime: 30_000,
      ...(args.retry === false ? { retry: false } : {}),
      getNextPageParam: nextProviderCursor,
      maxPages: INBOX_MAX_PAGES,
    }
  );
}

/** Bitbucket Cloud is organization-only, so no organization means no query. */
export function buildBitbucketInboxQueryOptions(
  trpc: Trpc,
  args: { enabled: boolean; organizationId: string | null; retry?: boolean }
) {
  return trpc.providerReview.listInbox.infiniteQueryOptions(
    { platform: 'bitbucket', organizationId: args.organizationId ?? '' },
    {
      enabled: args.enabled && args.organizationId !== null,
      staleTime: 30_000,
      ...(args.retry === false ? { retry: false } : {}),
      getNextPageParam: nextProviderCursor,
      maxPages: INBOX_MAX_PAGES,
    }
  );
}

/**
 * The merged inbox. Each source is gated on its connection status: a known
 * disconnected provider is never called, while a pending status starts the
 * first page speculatively so cold opens load providers in parallel.
 */
export function useProviderInbox(enabled: boolean) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { organizationId } = useOrganization();
  const scope = organizationId ?? PERSONAL_SCOPE;
  const gitlabStatus = useGitLabStatus(scope);
  const bitbucketReadiness = useBitbucketReadiness(scope);
  // Like the GitHub detail gate, inbox reads require the user's authorization,
  // not a personal or organization GitHub App installation.
  const githubAuthorization = useQuery({
    ...trpc.githubApps.getUserAuthorization.queryOptions(),
    enabled,
  });

  const bitbucketAvailable = organizationId !== null;
  const githubStatusError = enabled && statusReadFailed(githubAuthorization);
  const gitlabStatusError = enabled && statusReadFailed(gitlabStatus);
  const bitbucketStatusError =
    enabled && bitbucketAvailable && statusReadFailed(bitbucketReadiness);
  const githubConnected =
    enabled && !githubStatusError && githubAuthorization.data?.connected === true;
  const gitlabConnected = enabled && !gitlabStatusError && gitlabStatus.data?.connected === true;
  const bitbucketConnected =
    enabled &&
    bitbucketAvailable &&
    !bitbucketStatusError &&
    bitbucketReadiness.data?.connected === true;

  const githubPending =
    enabled && !githubConnected && !githubStatusError && isStatusPending(githubAuthorization);
  const gitlabPending =
    enabled && !gitlabConnected && !gitlabStatusError && isStatusPending(gitlabStatus);
  const bitbucketPending =
    enabled &&
    bitbucketAvailable &&
    !bitbucketConnected &&
    !bitbucketStatusError &&
    isStatusPending(bitbucketReadiness);

  const githubQueryEnabled = shouldStartInboxFirstPage(enabled, githubAuthorization);
  const gitlabQueryEnabled = shouldStartInboxFirstPage(enabled, gitlabStatus);
  const bitbucketQueryEnabled =
    bitbucketAvailable && shouldStartInboxFirstPage(enabled, bitbucketReadiness);

  // A speculative first page runs while its status is still pending; it must
  // not retry a refusal an unconnected provider answers after the verdict lands.
  const github = usePrInbox(githubQueryEnabled, { retry: !githubPending });
  const gitlabOptions = buildGitLabInboxQueryOptions(trpc, {
    enabled: gitlabQueryEnabled,
    organizationId,
    retry: !gitlabPending,
  });
  const gitlab = useInfiniteQuery(gitlabOptions);
  const bitbucketOptions = buildBitbucketInboxQueryOptions(trpc, {
    enabled: bitbucketQueryEnabled,
    organizationId,
    retry: !bitbucketPending,
  });
  const bitbucket = useInfiniteQuery(bitbucketOptions);

  const githubRows = useMemo(() => toGitHubInboxRows(github.items), [github.items]);
  const gitlabPages = gitlab.data?.pages;
  const gitlabRows = useMemo(
    () => toProviderInboxRows(providerPageItems(gitlabPages)),
    [gitlabPages]
  );
  const bitbucketPages = bitbucket.data?.pages;
  const bitbucketRows = useMemo(
    () => toProviderInboxRows(providerPageItems(bitbucketPages)),
    [bitbucketPages]
  );

  const githubSourceError = githubStatusError
    ? statusErrorOrFallback(githubAuthorization, 'GitHub connection status unavailable')
    : null;
  const gitlabSourceError = gitlabStatusError
    ? statusErrorOrFallback(gitlabStatus, 'GitLab connection status unavailable')
    : null;
  const bitbucketSourceError = bitbucketStatusError
    ? statusErrorOrFallback(bitbucketReadiness, 'Bitbucket connection status unavailable')
    : null;

  const githubSource: ProviderInboxSource = {
    platform: 'github',
    enabled: enabled && (githubConnected || githubPending || githubStatusError),
    rows: githubConnected ? githubRows : [],
    isPending: githubConnected ? github.query.isPending : githubPending,
    hasLoadedPages: githubConnected && (github.query.data?.pages.length ?? 0) > 0,
    error: githubConnected ? github.query.error : githubSourceError,
    hasNextPage: githubConnected && github.query.hasNextPage,
    isFetchingNextPage: githubConnected && github.query.isFetchingNextPage,
  };
  const gitlabSource: ProviderInboxSource = {
    platform: 'gitlab',
    enabled: enabled && (gitlabConnected || gitlabPending || gitlabStatusError),
    rows: gitlabConnected ? gitlabRows : [],
    isPending: gitlabConnected ? gitlab.isPending : gitlabPending,
    hasLoadedPages: gitlabConnected && (gitlabPages?.length ?? 0) > 0,
    error: gitlabConnected ? gitlab.error : gitlabSourceError,
    hasNextPage: gitlabConnected && gitlab.hasNextPage,
    isFetchingNextPage: gitlabConnected && gitlab.isFetchingNextPage,
  };
  const bitbucketSource: ProviderInboxSource = {
    platform: 'bitbucket',
    enabled: enabled && (bitbucketConnected || bitbucketPending || bitbucketStatusError),
    rows: bitbucketConnected ? bitbucketRows : [],
    isPending: bitbucketConnected ? bitbucket.isPending : bitbucketPending,
    hasLoadedPages: bitbucketConnected && (bitbucketPages?.length ?? 0) > 0,
    error: bitbucketConnected ? bitbucket.error : bitbucketSourceError,
    hasNextPage: bitbucketConnected && bitbucket.hasNextPage,
    isFetchingNextPage: bitbucketConnected && bitbucket.isFetchingNextPage,
  };
  // Rows depend only on the connected flags and per-provider row arrays, so
  // fetch-state churn never re-merges or re-sorts the list.
  const items = useMemo(
    () =>
      mergeProviderInboxRows([
        { platform: 'github', enabled: githubConnected, rows: githubRows },
        { platform: 'gitlab', enabled: gitlabConnected, rows: gitlabRows },
        { platform: 'bitbucket', enabled: bitbucketConnected, rows: bitbucketRows },
      ]),
    [githubConnected, gitlabConnected, bitbucketConnected, githubRows, gitlabRows, bitbucketRows]
  );
  const merged = deriveMergedInboxState([githubSource, gitlabSource, bitbucketSource], items);

  // Every source advances on ITS OWN cursor; nothing is shared or merged.
  const fetchNextPage = useCallback(() => {
    if (githubConnected && github.query.hasNextPage && !github.query.isFetchingNextPage) {
      void github.query.fetchNextPage();
    }
    if (gitlabConnected && gitlab.hasNextPage && !gitlab.isFetchingNextPage) {
      void gitlab.fetchNextPage();
    }
    if (bitbucketConnected && bitbucket.hasNextPage && !bitbucket.isFetchingNextPage) {
      void bitbucket.fetchNextPage();
    }
  }, [github.query, gitlab, bitbucket, githubConnected, gitlabConnected, bitbucketConnected]);

  // The "couldn't load more" retry: it must load the page that FAILED, not
  // re-run the whole inbox. Each failed provider gets exactly the call its
  // own state needs; every healthy provider keeps its loaded pages.
  // Not memoized on purpose: it reads the per-render source objects above, so
  // a memo keyed on the query results would fire the previous render's
  // decision whenever only an `enabled` flag moved.
  const retryFailedPages = () => {
    if (githubStatusError) {
      void githubAuthorization.refetch();
    } else if (githubConnected) {
      runInboxRetry(githubSource, github.query, {
        queryClient,
        queryKey: github.queryKey,
      });
    }
    if (gitlabStatusError) {
      void gitlabStatus.refetch();
    } else if (gitlabConnected) {
      runInboxRetry(gitlabSource, gitlab, {
        queryClient,
        queryKey: gitlabOptions.queryKey,
      });
    }
    if (bitbucketStatusError) {
      void bitbucketReadiness.refetch();
    } else if (bitbucketConnected) {
      runInboxRetry(bitbucketSource, bitbucket, {
        queryClient,
        queryKey: bitbucketOptions.queryKey,
      });
    }
  };

  // A lost organization outranks whatever the providers report; the pure
  // classifier documents which reads carry that verdict.
  const organizationScopeAccess = classifyInboxOrganizationScopeAccess({
    organizationId,
    statusErrors: [gitlabStatus.error, bitbucketReadiness.error],
    inboxErrors: [gitlab.error, bitbucket.error],
  });

  return {
    ...merged,
    organizationScopeAccess,
    // Revoked authorization needs the connect flow, not an inbox-page retry.
    githubNeedsReconnect: enabled && githubAuthorization.data?.revoked === true,
    isFetching:
      (enabled && githubAuthorization.isFetching) ||
      (enabled && gitlabStatus.isFetching) ||
      (enabled && bitbucketAvailable && bitbucketReadiness.isFetching) ||
      ((githubConnected || githubPending) && github.query.isFetching) ||
      ((gitlabConnected || gitlabPending) && gitlab.isFetching) ||
      ((bitbucketConnected || bitbucketPending) && bitbucket.isFetching),
    fetchNextPage,
    retryFailedPages,
    // The empty-state "start over" retry: reload every enabled provider from
    // its first page. The same callback a provider reconnect re-check lands on.
    refetch: () => {
      if (githubConnected) {
        void github.query.refetch();
      } else if (githubStatusError) {
        void githubAuthorization.refetch();
      } else if (githubPending) {
        void githubAuthorization.refetch();
        restartSpeculativeFirstPage(github.query);
      }
      if (gitlabConnected) {
        void gitlab.refetch();
      } else if (gitlabStatusError) {
        void gitlabStatus.refetch();
      } else if (gitlabPending) {
        void gitlabStatus.refetch();
        restartSpeculativeFirstPage(gitlab);
      }
      if (bitbucketConnected) {
        void bitbucket.refetch();
      } else if (bitbucketStatusError) {
        void bitbucketReadiness.refetch();
      } else if (bitbucketPending) {
        void bitbucketReadiness.refetch();
        restartSpeculativeFirstPage(bitbucket);
      }
    },
  };
}
