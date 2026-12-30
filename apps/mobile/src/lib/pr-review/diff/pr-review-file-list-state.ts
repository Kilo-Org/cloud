// File-list query + viewed-files sync + fetch-to-completion control for
// the PR review Files tab. Centralizes the tRPC `listFiles` infinite
// query and the viewed-files store so the list component can stay
// focused on rendering.
//
// The list tab has two distinct loading dimensions:
//   1. Page-level: a single `listFiles` page can fail mid-stream. The
//      caller renders a retry row (handled inside the FlashList) and
//      the query's `refetch` re-fetches just the failed page.
//   2. Tab-level terminal: a `NOT_FOUND` / `FORBIDDEN` /
//      `PRECONDITION_FAILED` on the first page means the whole tab
//      is dead — there's no point rendering a list skeleton with a
//      retry. The Files tab treats this as a terminal state (no CTA
//      for `permission`, an install CTA for `not-found`).
//
// `usePrReviewFileListQuery` is the only hook the list component
// needs; it returns a `useInfiniteQuery` result plus a `status` field
// that already classifies the error so the list can short-circuit
// to the right terminal state.

import { useInfiniteQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { classifyPrReviewQueryState } from '@/lib/pr-review/classify-pr-review-query-state';
import { flattenFilePages } from '@/lib/pr-review/diff/dedupe-file-pages';
import { PR_REVIEW_MAX_PAGES } from '@/lib/pr-review/diff/pr-review-file-types';
import {
  applyViewedFilesToggle,
  getViewedFilesSnapshot,
  subscribeViewedFiles,
} from '@/lib/pr-review/diff/viewed-files-store';
import { buildPrFilesQueryOptions } from '@/lib/pr-review/provider-pr-queries';
import {
  githubPrRef,
  type ProviderPrScope,
  useProviderPrScope,
} from '@/lib/pr-review/provider-pr-ref';
import { viewedFilesKey, type ViewedFilesRef } from '@/lib/pr-review/viewed-files';
import { hasRetentionBudget, withInfiniteRetention } from '@/lib/query/infinite-retention';
import { type SurfaceFeedback } from '@/lib/surface-feedback';
import { useTRPC } from '@/lib/trpc';

/**
 * Build the file-list infinite-query options. Kept as a pure builder so the
 * retention bound is testable without mounting the hook.
 *
 * The provider is decided by `scope`; without one the caller is on the
 * GitHub route and the options are the ones that route always used.
 */
export function buildPrReviewFileListQueryOptions(
  trpc: ReturnType<typeof useTRPC>,
  args: {
    owner: string;
    repo: string;
    number: number;
    enabled: boolean;
    scope?: ProviderPrScope;
  }
) {
  const { owner, repo, number, enabled } = args;
  const scope = args.scope ?? {
    ref: githubPrRef(owner, repo, number),
    organizationId: null,
  };
  const options = buildPrFilesQueryOptions(trpc, scope, enabled);
  // `maxPages` only trims the retained pages array; it does not stop the
  // cursor mapper, so gate the cursor itself at the ceiling. This keeps
  // every loaded page cached and never requests page 61.
  // 60 pages × 50/page = 3,000 files, the same boundary as the
  // 3,000 truncation banner, so fetch-to-completion stops where
  // the server stops listing files.
  const getNextPageParam: typeof options.getNextPageParam = (...params) => {
    const [, allPages] = params;
    return hasRetentionBudget(allPages.length, PR_REVIEW_MAX_PAGES)
      ? options.getNextPageParam(...params)
      : undefined;
  };
  return withInfiniteRetention({ ...options, getNextPageParam }, PR_REVIEW_MAX_PAGES);
}

/** The mounted contract the Files tab renders from: the raw infinite query plus the classified error states. */
export type PrReviewFileListQueryResult = ReturnType<typeof usePrReviewFileListQuery>;

export function usePrReviewFileListQuery(args: {
  owner: string;
  repo: string;
  number: number;
  enabled: boolean;
}) {
  const { owner, repo, number, enabled } = args;
  const trpc = useTRPC();
  const scope = useProviderPrScope({ owner, repo, number });
  const query = useInfiniteQuery(
    buildPrReviewFileListQueryOptions(trpc, { owner, repo, number, enabled, scope })
  );

  const errorState = query.error ? classifyPrReviewQueryState(query.error) : null;
  // A first-page error is one where NO page has loaded yet. A failure while
  // fetching a LATER page (already-loaded files present) is a later-page error
  // and must not blank the screen — consumers keep the loaded files and offer a
  // resume/retry affordance instead.
  const hasLoadedPages = (query.data?.pages.length ?? 0) > 0;
  const firstPageErrorState = hasLoadedPages ? null : errorState;
  const laterPageError = Boolean(query.error) && hasLoadedPages;

  const files = useMemo(() => flattenFilePages(query.data?.pages), [query.data]);

  return {
    query,
    files,
    errorState,
    firstPageErrorState,
    laterPageError,
  };
}

/**
 * Reads the viewed-files store for a specific PR (keyed by the ref's
 * provider-scoped identity + `headSha`, so a GitLab MR and a same-numbered
 * GitHub PR — or one project on two GitLab instances — never share a set;
 * identity rule 17) through `useSyncExternalStore`. Returns the current viewed
 * path set plus a `toggle` callback that flips a single path. The durable map
 * is a single SecureStore key shared across all PRs; `viewed-files-store.ts`
 * owns the subscriptions and the read/toggle wiring, so every mounted consumer
 * (the diff list AND the file-navigator sheet over it) shares one read and one
 * optimistic publish instead of a private `useState` mirror.
 */
export function usePrReviewViewedFiles(ref: ViewedFilesRef, headSha: string) {
  // The latest ref, without re-subscribing: a caller may hand a fresh object
  // each render while the identity (and so the store key) is unchanged.
  const refRef = useRef(ref);
  refRef.current = ref;

  const identity = viewedFilesKey(ref);
  // `useSyncExternalStore` resubscribes whenever `subscribe` changes, so the
  // two callbacks are memoized on the identity string — not on the ref object.
  const subscribe = useMemo(
    () => (listener: () => void) => subscribeViewedFiles(refRef.current, headSha, listener),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the identity string, not the ref object, is the subscription key
    [identity, headSha]
  );
  const getSnapshot = useMemo(
    () => () => getViewedFilesSnapshot(refRef.current, headSha),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the identity string, not the ref object, is the subscription key
    [identity, headSha]
  );

  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  const paths = snapshot.paths;
  const isLoading = snapshot.isLoading;

  const toggle = useCallback(
    async (path: string) => {
      // Optimistic toggle: the store publishes the flipped set first so the
      // UI updates instantly. The write is durable (SecureStore), and the
      // store re-reads every open key afterwards.
      await applyViewedFilesToggle(refRef.current, headSha, path);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the identity string, not the ref object, is the subscription key
    [identity, headSha]
  );

  // Stabilize identities for downstream memos (`items`, `renderItem`). A fresh
  // `{ isViewed, toggle, isLoading }` every render forced FlashList to rebuild
  // its entire data array on every parent render (D5 preventive).
  const pathSet = useMemo(() => new Set(paths), [paths]);
  const isViewed = useCallback((path: string) => pathSet.has(path), [pathSet]);
  return useMemo(() => ({ isViewed, toggle, isLoading }), [isViewed, toggle, isLoading]);
}

/**
 * Drives an infinite list query to completion. Used by the file
 * navigator (S6c) which needs the full listed set to offer a working
 * search/scrubber. Returns an imperative `run()` so the consumer can
 * start it from a button or an effect and observe the phase through
 * `feedback` / `failure`.
 */
export type PageRunFailure = { readonly kind: 'load-all-failed'; readonly at: number };

export type FetchToCompletionResult = {
  run: (signal?: AbortSignal) => Promise<void>;
  loadedFiles: number;
  totalFiles: number | null;
  feedback: SurfaceFeedback<PageRunFailure>;
  failure: PageRunFailure | null;
};

export function useFetchToCompletion(
  query: ReturnType<typeof usePrReviewFileListQuery>['query'],
  totalFiles: number | null
): FetchToCompletionResult {
  const { feedback, failure, begin, clearWhere } = useSurfaceFeedback<PageRunFailure>();

  const loadedFiles = (query.data?.pages ?? []).reduce((sum, page) => sum + page.files.length, 0);

  // Hold the query in a ref so `run()` is stable across renders; every read
  // inside the loop goes through `queryRef.current` so no closure staleness.
  const queryRef = useRef(query);
  queryRef.current = query;

  const run = useCallback(
    async (signal?: AbortSignal) => {
      // A background refetch is already running: fetchNextPage would cancel it
      // (TanStack's default cancelRefetch) and append to the old pages. The
      // admission below guards this surface's own attempt, not the query's work.
      if (
        signal?.aborted ||
        queryRef.current.isFetching ||
        !queryRef.current.hasNextPage ||
        (queryRef.current.data?.pages.length ?? 0) >= PR_REVIEW_MAX_PAGES
      ) {
        return;
      }
      const attempt = begin();
      if (attempt === null) {
        return;
      }
      // Authoritative only until the first page result arrives; every result below
      // replaces it, so the failure records the version the run actually failed at.
      let at = queryRef.current.dataUpdatedAt;
      // Track the page budget independently of `hasNextPage`: the query's
      // cursor may still report another page at the server ceiling.
      let pagesLoaded = queryRef.current.data?.pages.length ?? 0;
      try {
        // Loop instead of recursing to keep the call stack flat. Pages must be
        // fetched sequentially because each request needs the previous page's
        // cursor, so `await` inside the loop is intentional here.
        // The loop exits on the `fetchNextPage()` return value, not on a
        // captured flag, so the ref-read pattern is identity-only.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- hasNextPage is re-evaluated after each page
        while (queryRef.current.hasNextPage && pagesLoaded < PR_REVIEW_MAX_PAGES) {
          if (signal?.aborted || !attempt.owns()) {
            attempt.abandon();
            return;
          }
          // eslint-disable-next-line no-await-in-loop -- sequential cursor pagination
          const result = await queryRef.current.fetchNextPage();
          at = result.dataUpdatedAt;
          pagesLoaded = Math.max(pagesLoaded + 1, result.data?.pages.length ?? 0);
          // Let an in-flight request settle, then stop if this run was canceled
          // or a newer surface lifecycle took ownership: no failure, just idle.
          if (signal?.aborted || !attempt.owns()) {
            attempt.abandon();
            return;
          }
          // fetchNextPage resolves (does not throw) on a failed page while
          // keeping prior pages and hasNextPage. Route that through the
          // catch so the load-all retry can render.
          if (result.error) {
            throw result.error instanceof Error
              ? result.error
              : new Error('Failed to load next page');
          }
          if (!result.data || !result.hasNextPage) {
            break;
          }
        }
        attempt.succeed();
      } catch {
        if (signal?.aborted || !attempt.owns()) {
          attempt.abandon();
          return;
        }
        attempt.fail({ kind: 'load-all-failed', at });
      }
    },
    [begin]
  );

  // A page that landed after the failure makes it false: retire the line
  // instead of leaving a "stopped" report over a complete list.
  useEffect(() => {
    // The failure identity is a dependency, not just the version: a refetch can
    // move `dataUpdatedAt` while the run is still looping, so the effect that
    // saw the newer version ran before anything was published. Without this the
    // failure outlives its own recovery until the user retries.
    if (failure === null) {
      return;
    }
    clearWhere(f => query.dataUpdatedAt > f.at);
  }, [clearWhere, failure, query.dataUpdatedAt]);

  return { run, loadedFiles, totalFiles, feedback, failure };
}
