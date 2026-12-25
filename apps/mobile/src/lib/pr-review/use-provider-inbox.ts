// The provider-aware review inbox: one list, three providers.
//
// Each provider paginates on its own cursor and its own identity — GitHub
// through `githubPrReview.listInbox` exactly as before this slice, GitLab and
// Bitbucket through `providerReview.listInbox`. The cursors are never merged:
// `fetchNextPage` advances every source that still has a page, each with the
// cursor its own provider handed back, and a source that has run out simply
// stops contributing rows.
//
// Each provider's first page starts in parallel with its connection-status
// query so the list can settle in one round trip. Once that status settles
// without access — disconnected, revoked or failed — the provider's reads
// stop and its cached pages are hidden.
//
// `mergeProviderInboxSources` is pure so the merge, the sort and the
// partial-failure rules are testable without mounting the hook.

import { type ProviderPrInboxItem } from '@kilocode/app-shared/provider-review';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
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
import { useTRPC } from '@/lib/trpc';
import { parseTimestamp } from '@/lib/utils';
import { classifyInboxOrganizationScopeAccess } from '@/lib/pr-review/inbox-organization-access';

// Same ceiling as the GitHub inbox: a pathological inbox cannot walk one
// provider's cursor forever.
const INBOX_MAX_PAGES = 20;

/** One inbox page as a provider read layer returns it. */
type ProviderInboxPage = { items: ProviderPrInboxItem[]; nextCursor: string | null };

const nextProviderCursor = (lastPage: ProviderInboxPage) => lastPage.nextCursor ?? undefined;

/** One inbox row, always carrying the ref the list navigates with. */
export type ProviderInboxRow = {
  readonly ref: ProviderPrRef;
  /** Collision-free across providers and GitLab instances (s1 key). */
  readonly key: string;
  readonly title: string;
  readonly isDraft: boolean;
  readonly updatedAt: string;
  /** Precomputed sort key, so merging never re-parses timestamp strings. */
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

function parseUpdatedAtMs(value: string): number {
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
    updatedAtMs: parseUpdatedAtMs(item.updatedAt),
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

function updatedAtMs(row: ProviderInboxRow): number {
  return row.updatedAtMs ?? parseUpdatedAtMs(row.updatedAt);
}

/** A source's failure: react-query carries an Error or null/undefined here. */
const hasError = (source: Pick<ProviderInboxSource, 'error'>) => source.error != null;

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
function mergeInboxItems(active: readonly ProviderInboxSource[]): ProviderInboxRow[] {
  // Decorate once, then sort on the precomputed milliseconds: rows built by
  // toGitHubInboxRows / toProviderInboxRows already carry their parsed sort
  // key, so neither the comparator nor the merge calls parseTimestamp again.
  const decorated = active.flatMap(source =>
    source.rows.map(row => ({ row, ms: updatedAtMs(row) }))
  );
  // eslint-disable-next-line unicorn/no-array-sort -- Hermes does not implement Array.prototype.toSorted; flatMap already copies so nothing shared is mutated
  decorated.sort((left, right) => right.ms - left.ms);
  return decorated.map(entry => entry.row);
}

function summarizeProviderInbox(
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

export function mergeProviderInboxSources(
  sources: readonly ProviderInboxSource[]
): MergedProviderInbox {
  const active = sources.filter(source => source.enabled);
  return summarizeProviderInbox(active, mergeInboxItems(active));
}

/** Merge only the rows, so fetch-state changes can reuse the same array. */
function mergeProviderInboxItems(sources: readonly ProviderInboxSource[]): ProviderInboxRow[] {
  return mergeInboxItems(sources.filter(source => source.enabled));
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
  refetch: () => void;
  fetchNextPage: () => void;
  isRefetchError: boolean;
};

function runInboxRetry(source: ProviderInboxSource, query: RetryableQuery): void {
  const action = inboxRetryAction(source);
  // A failed refresh has cached pages, but must reload them rather than advance a cursor.
  if (action === 'refetch' || (action === 'fetch-next-page' && query.isRefetchError)) {
    query.refetch();
  } else if (action === 'fetch-next-page') {
    query.fetchNextPage();
  }
}

type Trpc = ReturnType<typeof useTRPC>;

/** GitLab's inbox input: the personal scope sends no organization. */
export function buildGitLabInboxQueryOptions(
  trpc: Trpc,
  args: { enabled: boolean; organizationId: string | null }
) {
  return trpc.providerReview.listInbox.infiniteQueryOptions(
    { platform: 'gitlab', ...(args.organizationId ? { organizationId: args.organizationId } : {}) },
    {
      enabled: args.enabled,
      staleTime: 30_000,
      getNextPageParam: nextProviderCursor,
      maxPages: INBOX_MAX_PAGES,
    }
  );
}

/** Bitbucket Cloud is organization-only, so no organization means no query. */
export function buildBitbucketInboxQueryOptions(
  trpc: Trpc,
  args: { enabled: boolean; organizationId: string | null }
) {
  return trpc.providerReview.listInbox.infiniteQueryOptions(
    { platform: 'bitbucket', organizationId: args.organizationId ?? '' },
    {
      enabled: args.enabled && args.organizationId !== null,
      staleTime: 30_000,
      getNextPageParam: nextProviderCursor,
      maxPages: INBOX_MAX_PAGES,
    }
  );
}

const EMPTY_INBOX_ROWS: readonly ProviderInboxRow[] = [];

/**
 * The merged inbox. Each source starts its first page in parallel with its
 * connection-status query; a provider whose status settles without access is
 * never queried again and its cached pages stay hidden.
 */
export function useProviderInbox(enabled: boolean) {
  const trpc = useTRPC();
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

  // Start each provider's first page in parallel with its connection-status
  // query, but only while that status is pending or resolved connected. A
  // settled disconnect, revocation or failure keeps the inbox query disabled
  // until the status resolves connected again, so reconnecting reuses fresh
  // cached rows or refetches a failed speculative page in one retry.
  const githubConnected = githubAuthorization.data?.connected === true;
  const githubStatusPending = githubAuthorization.isPending;
  const githubEnabled = enabled && (githubConnected || githubStatusPending);
  const github = usePrInbox(githubEnabled);
  const gitlabConnected = gitlabStatus.data?.connected === true;
  const gitlabStatusPending = gitlabStatus.isPending;
  const gitlabEnabled = enabled && (gitlabConnected || gitlabStatusPending);
  const bitbucketConnected = bitbucketReadiness.data?.connected === true;
  const bitbucketStatusPending = bitbucketReadiness.isPending;
  const bitbucketQueryEnabled = enabled && (bitbucketConnected || bitbucketStatusPending);
  const gitlab = useInfiniteQuery(
    buildGitLabInboxQueryOptions(trpc, { enabled: gitlabEnabled, organizationId })
  );
  const bitbucket = useInfiniteQuery(
    buildBitbucketInboxQueryOptions(trpc, {
      enabled: bitbucketQueryEnabled,
      organizationId,
    })
  );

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

  const githubHasLoadedPages = (github.query.data?.pages.length ?? 0) > 0;
  const gitlabHasLoadedPages = (gitlabPages?.length ?? 0) > 0;
  const bitbucketHasLoadedPages = (bitbucketPages?.length ?? 0) > 0;
  const bitbucketCanShow = organizationId !== null && bitbucketConnected;
  const bitbucketStatusPendingForScope = organizationId !== null && bitbucketStatusPending;
  // Only expose an inbox query error once its provider is known connected.
  // While the connection status is pending, cached pages are hidden and
  // `hasLoadedPages` is false; a speculative refetch failure (for example,
  // revoked credentials) would otherwise be misread as a first-page failure
  // and let retryFailedPages refetch before the status resolves.
  let githubError: ProviderInboxSource['error'] = null;
  if (githubConnected) {
    githubError = github.query.error;
  } else if (!githubStatusPending && githubAuthorization.isError) {
    githubError = githubAuthorization.error;
  }
  const gitlabError: ProviderInboxSource['error'] = gitlabConnected ? gitlab.error : null;
  const bitbucketError: ProviderInboxSource['error'] = bitbucketCanShow ? bitbucket.error : null;
  const githubSource: ProviderInboxSource = {
    platform: 'github',
    // Status loading/failure participates in the existing inbox states, but
    // only a connected source exposes rows or pagination cursors. While the
    // status is still pending, a failed speculative first page stays pending
    // instead of surfacing an error for a provider that may be disconnected.
    enabled: enabled && (githubConnected || githubStatusPending || githubAuthorization.isError),
    rows: githubConnected ? githubRows : EMPTY_INBOX_ROWS,
    isPending: githubConnected ? github.query.isPending : githubStatusPending,
    hasLoadedPages: githubConnected && githubHasLoadedPages,
    error: githubError,
    hasNextPage: githubConnected && github.query.hasNextPage,
    isFetchingNextPage: githubConnected && github.query.isFetchingNextPage,
  };
  const gitlabSource: ProviderInboxSource = {
    platform: 'gitlab',
    enabled: enabled && (gitlabConnected || gitlabStatusPending),
    rows: gitlabConnected ? gitlabRows : EMPTY_INBOX_ROWS,
    isPending: gitlabConnected ? gitlab.isPending : gitlabStatusPending,
    hasLoadedPages: gitlabConnected && gitlabHasLoadedPages,
    error: gitlabError,
    hasNextPage: gitlabConnected && gitlab.hasNextPage,
    isFetchingNextPage: gitlabConnected && gitlab.isFetchingNextPage,
  };
  const bitbucketSource: ProviderInboxSource = {
    platform: 'bitbucket',
    enabled: enabled && organizationId !== null && (bitbucketConnected || bitbucketStatusPending),
    rows: bitbucketCanShow ? bitbucketRows : EMPTY_INBOX_ROWS,
    isPending: bitbucketCanShow ? bitbucket.isPending : bitbucketStatusPendingForScope,
    hasLoadedPages: bitbucketCanShow && bitbucketHasLoadedPages,
    error: bitbucketError,
    hasNextPage: bitbucketCanShow && bitbucket.hasNextPage,
    isFetchingNextPage: bitbucketCanShow && bitbucket.isFetchingNextPage,
  };
  // Merge rows only when a row array or visibility changes. Transient query
  // flags (isPending, isFetchingNextPage, hasNextPage, error) are summarized
  // separately below, so pagination/fetch-state changes keep the same `items`
  // array and never re-parse or re-sort loaded rows.
  const mergedItems = useMemo(
    () => mergeProviderInboxItems([githubSource, gitlabSource, bitbucketSource]),
    // eslint-disable-next-line react/exhaustive-deps -- the deps are exactly the fields mergeProviderInboxItems reads from the freshly built sources
    [
      githubSource.enabled,
      githubSource.rows,
      gitlabSource.enabled,
      gitlabSource.rows,
      bitbucketSource.enabled,
      bitbucketSource.rows,
    ]
  );
  const merged = summarizeProviderInbox([githubSource, gitlabSource, bitbucketSource], mergedItems);

  // Every source advances on ITS OWN cursor; nothing is shared or merged.
  const fetchNextPage = useCallback(() => {
    if (
      enabled &&
      githubConnected &&
      github.query.hasNextPage &&
      !github.query.isFetchingNextPage
    ) {
      void github.query.fetchNextPage();
    }
    if (enabled && gitlabConnected && gitlab.hasNextPage && !gitlab.isFetchingNextPage) {
      void gitlab.fetchNextPage();
    }
    if (
      enabled &&
      organizationId !== null &&
      bitbucketConnected &&
      bitbucket.hasNextPage &&
      !bitbucket.isFetchingNextPage
    ) {
      void bitbucket.fetchNextPage();
    }
  }, [
    enabled,
    github.query,
    gitlab,
    bitbucket,
    githubConnected,
    gitlabConnected,
    bitbucketConnected,
    organizationId,
  ]);

  // The "couldn't load more" retry: it must load the page that FAILED, not
  // re-run the whole inbox. Each failed provider gets exactly the call its
  // own state needs; every healthy provider keeps its loaded pages.
  // Not memoized on purpose: it reads the per-render source objects above, so
  // a memo keyed on the query results would fire the previous render's
  // decision whenever only an `enabled` flag moved.
  const retryFailedPages = () => {
    if (!githubConnected && enabled && githubAuthorization.isError) {
      void githubAuthorization.refetch();
    } else {
      runInboxRetry(githubSource, github.query);
    }
    runInboxRetry(gitlabSource, gitlab);
    runInboxRetry(bitbucketSource, bitbucket);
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
      (enabled && organizationId !== null && bitbucketReadiness.isFetching) ||
      (githubEnabled && github.query.isFetching) ||
      (gitlabEnabled && gitlab.isFetching) ||
      (bitbucketQueryEnabled && bitbucket.isFetching),
    fetchNextPage,
    retryFailedPages,
    // The empty-state "start over" retry: reload every enabled provider from
    // its first page. The same callback a provider reconnect re-check lands on.
    refetch: () => {
      if (enabled && githubConnected) {
        void github.query.refetch();
      } else if (enabled) {
        void githubAuthorization.refetch();
      }
      if (enabled && gitlabConnected) {
        void gitlab.refetch();
      } else if (enabled) {
        void gitlabStatus.refetch();
      }
      if (enabled && organizationId !== null && bitbucketConnected) {
        void bitbucket.refetch();
      } else if (enabled && organizationId !== null) {
        void bitbucketReadiness.refetch();
      }
    },
  };
}
