/* eslint-disable max-lines -- keyset reconciliation lives with the review list hooks */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  type InfiniteData,
  onlineManager,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

import { hasInFlightReview, isInFlightReviewStatus } from '@kilocode/app-shared/code-review';
import { type inferRouterInputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { PERSONAL_SCOPE } from '@/lib/hooks/use-code-reviewer';
import { withInfiniteRetention } from '@/lib/query/infinite-retention';
import { TELEMETRY_DESCRIPTION_KEY, type TelemetryDescription } from '@/lib/telemetry/error-sink';
import { trpcClient, useTRPC } from '@/lib/trpc';

function isPersonal(scope: string) {
  return scope === PERSONAL_SCOPE;
}

export const REVIEW_PAGE_SIZE = 50;

/**
 * Retention bound for the review-list infinite query.
 *
 * The list is browsed by scroll, so a bounded window of pages keeps the
 * browsable range reachable. The bound matters most on invalidation and app
 * foreground: a refetch of an infinite query re-requests every retained page,
 * so the page count is what caps that burst. Ten pages of 50 reviews is far more
 * than a user scrolls back through, while still stopping an unbounded history
 * from accumulating for the life of the screen.
 *
 * `listCodeReviews` orders `created_at desc`, so page one is the NEWEST page.
 * React Query's `maxPages` trims the front element on a forward fetch
 * (`addToEnd(..., maxPages)`), which would evict the newest reviews from the top
 * of the list. `buildReviewListQueryOptions` therefore also stops forward paging
 * at this bound, so the bound is reached by refusing the next page and `maxPages`
 * never has to trim.
 */
export const REVIEW_LIST_MAX_PAGES = 10;

/** Poll cadence for a running review: the page-one probe and the review detail screen. */
const REVIEW_POLL_INTERVAL_MS = 5000;

/**
 * Consecutive failed polls a review query tolerates before its interval stops
 * (the page-one list probe and the review detail poll).
 *
 * The interval must survive a failed poll: one transient error must not stop
 * live updates for the rest of the review. It must not re-arm forever either —
 * a cached in-flight review keeps the poll's condition true even when every
 * fetch fails. Past this bound the poll stops until an external refresh
 * (foreground/route refresh, Retry, or a mutation invalidate) brings it back.
 * For the list, `probing` is derived from the cached page one and only a
 * delivered probe page updates that page, so a probe whose endpoint keeps
 * failing can never turn itself off. See AGENTS.md "Failure UX": retry within
 * a bound.
 */
export const REVIEW_POLL_MAX_CONSECUTIVE_FAILURES = 3;

/**
 * Next consecutive-failed-poll count for the page-one probe. A poll that settled
 * with a delivered page clears the count; a poll that settled with an error
 * advances it.
 *
 * The settle timestamps decide, not the presence of `data`: a failed refetch
 * keeps the last delivered page (and its `dataUpdatedAt`), so "has data" is not
 * the same as "the last poll delivered". `dataUpdatedAt >= errorUpdatedAt` means
 * the last settle delivered a page, or nothing has failed yet.
 */
export function nextReviewPollFailureStreak(
  previous: number,
  probe: { dataUpdatedAt: number; errorUpdatedAt: number }
): number {
  return probe.dataUpdatedAt >= probe.errorUpdatedAt ? 0 : previous + 1;
}

/** Child segment that keeps the page-one probe under the list's invalidate prefix. */
const REVIEW_FIRST_PAGE_KEY = 'firstPage';

type ReviewListPage = Awaited<ReturnType<typeof trpcClient.codeReviews.listForUser.query>>;

/** One recent-review row the list renders, as the successful page shape carries it. */
export type ReviewListItem = Extract<ReviewListPage, { success: true }>['reviews'][number];

export type ReviewListCursor = { createdAt: string; id: string };

export type ReviewListData = InfiniteData<ReviewListPage, ReviewListCursor | null>;

/** Fetch one page of the recent-reviews list after `cursor` (null for page one). */
async function fetchReviewListPage(
  scope: string,
  cursor: ReviewListCursor | null = null
): Promise<ReviewListPage> {
  const cursorInput = cursor ? { cursor } : {};
  const page = isPersonal(scope)
    ? await trpcClient.codeReviews.listForUser.query({
        limit: REVIEW_PAGE_SIZE,
        includeTotal: false,
        ...cursorInput,
      })
    : await trpcClient.codeReviews.listForOrganization.query({
        organizationId: scope,
        limit: REVIEW_PAGE_SIZE,
        includeTotal: false,
        ...cursorInput,
      });
  return page;
}

/**
 * The review-list query key for `scope` — exactly the key `useInvalidateReviews`
 * invalidates and the key the list infinite query is stored under.
 */
export function buildReviewListQueryKey(trpc: ReturnType<typeof useTRPC>, scope: string) {
  return isPersonal(scope)
    ? trpc.codeReviews.listForUser.queryKey()
    : trpc.codeReviews.listForOrganization.queryKey({ organizationId: scope });
}

/**
 * Build the review-list infinite-query options. Kept as a pure builder so the
 * keyset paging is testable without mounting the hook. The query key is exactly
 * the key `useInvalidateReviews` reconciles, so cancel/retrigger/foreground
 * refresh keeps matching.
 *
 * Deliberately not tRPC's `infiniteQueryOptions`: the cursor shape is explicit
 * and page one carries a `null` cursor.
 *
 * The in-flight poll is deliberately NOT here: React Query's interval runs a
 * full `refetch`, which for an infinite query re-requests every retained page
 * (see `buildReviewFirstPageQueryOptions`).
 */
export function buildReviewListQueryOptions(trpc: ReturnType<typeof useTRPC>, scope: string) {
  return withInfiniteRetention(
    {
      queryKey: buildReviewListQueryKey(trpc, scope),
      initialPageParam: null as ReviewListCursor | null,
      queryFn: async ({
        pageParam,
      }: {
        pageParam: ReviewListCursor | null;
      }): Promise<ReviewListPage> => {
        const page = await fetchReviewListPage(scope, pageParam);
        // The list endpoints resolve handler errors as `{ success: false, error }`
        // instead of throwing (no tRPC client link converts them). Reject here so
        // React Query marks the page as an error: a failed first page drives the
        // screen's transient QueryError, and a failed next page drives the retry
        // footer via `isFetchNextPageError` while keeping the loaded rows.
        if (!page.success) {
          throw new Error(page.error);
        }
        return page;
      },
      getNextPageParam: (lastPage: ReviewListPage, pages: ReviewListPage[]) =>
        lastPage.success &&
        lastPage.hasMore &&
        lastPage.nextCursor != null &&
        pages.length < REVIEW_LIST_MAX_PAGES
          ? lastPage.nextCursor
          : undefined,
    },
    REVIEW_LIST_MAX_PAGES
  );
}

/**
 * Build the page-one probe used while a review is in flight. It fetches page
 * one only, so one poll tick is one request instead of one per retained page;
 * the result is merged back into the list cache by `useReviewList`.
 *
 * The key is a child of the list key, so `useInvalidateReviews` and the
 * route-level `[['codeReviews']]` foreground invalidate still refresh the probe
 * along with the list.
 *
 * @param probe.enabled Whether a running review on the cached page one makes the
 *   probe worth running at all.
 * @param probe.failedPolls Consecutive failed polls so far, counted by
 *   `useReviewList`; the interval stops at
 *   `REVIEW_POLL_MAX_CONSECUTIVE_FAILURES`.
 */
export function buildReviewFirstPageQueryOptions(
  trpc: ReturnType<typeof useTRPC>,
  scope: string,
  probe: { enabled: boolean; failedPolls?: number }
) {
  const { enabled, failedPolls = 0 } = probe;
  return {
    queryKey: [...buildReviewListQueryKey(trpc, scope), REVIEW_FIRST_PAGE_KEY],
    queryFn: async (): Promise<ReviewListPage> => {
      const page = await fetchReviewListPage(scope, null);
      // Same contract as the list builder: the endpoints resolve handler errors
      // as `{ success: false, error }`, and a resolved failure must not become
      // this query's `data`. Throwing keeps the last successful page (React
      // Query keeps `data` across a failed refetch), so the interval below still
      // sees the running review it is polling for.
      if (!page.success) {
        throw new Error(page.error);
      }
      return page;
    },
    staleTime: 0,
    enabled,
    refetchInterval: (query: { state: { data?: ReviewListPage } }) => {
      // Bounded retry: this probe is the only writer of the list's page one, so
      // an endpoint that keeps failing would otherwise keep one request (plus
      // this query's own retries) going every interval for the life of the
      // screen. `useReviewList` counts consecutive failed polls and restarts the
      // count on a delivered list or probe page, on a scope change, and on a
      // review starting or ending.
      if (failedPolls >= REVIEW_POLL_MAX_CONSECUTIVE_FAILURES) {
        return false;
      }
      // Poll until a successful page one with no running review arrives: the
      // interval must survive a transient failure (no page delivered yet, or
      // the last successful page still held after a failed refetch) instead of
      // clearing on it, or one blip stops the poll for the rest of the review.
      const page = query.state.data;
      if (!page?.success) {
        return REVIEW_POLL_INTERVAL_MS;
      }
      return hasInFlightReview(page.reviews) ? REVIEW_POLL_INTERVAL_MS : false;
    },
  };
}

/**
 * Whether the probe's fresh page one holds the same rows, in the same order, as
 * the cached page one — i.e. replacing it cannot shift the page-one/page-two
 * boundary.
 *
 * `listCodeReviews` orders `created_at desc`, so a review added or removed at
 * the top shifts every later page's offset by one. `mergeReviewFirstPage` keeps
 * `pageParams` and the later pages, so a changed row set would skip the row that
 * moved across the boundary, and `dedupeById` cannot recover a gap (the row is
 * simply absent, not duplicated). When the row set changed the caller refetches
 * the retained pages instead, re-requesting every page at its offset.
 */
function reviewFirstPageBoundaryMatches(
  existing: ReviewListData | undefined,
  page: ReviewListPage | undefined
): boolean {
  const cachedFirst = existing?.pages[0];
  if (!cachedFirst?.success || !page?.success) {
    return false;
  }
  return (
    cachedFirst.reviews.length === page.reviews.length &&
    cachedFirst.reviews.every((review, index) => review.id === page.reviews[index]?.id)
  );
}

/**
 * What the page-one probe should do with its fresh page. Pure so the decision is
 * unit-testable.
 *
 * `merge` swaps page one in place. `refetch` is for the shifted-boundary case:
 * with more than one retained page, a changed row set means every later page
 * starts at a stale offset, so the retained pages are refetched (each at its own
 * param) instead of skipping the row that moved across the boundary. A single
 * retained page has no boundary to desync — the next page param is recomputed
 * from the new page one — so it always merges.
 */
export function selectReviewFirstPageAction(
  existing: ReviewListData | undefined,
  page: ReviewListPage | undefined
): 'merge' | 'refetch' {
  if (!page?.success) {
    return 'merge';
  }
  if (existing && existing.pages.length > 1 && !reviewFirstPageBoundaryMatches(existing, page)) {
    return 'refetch';
  }
  return 'merge';
}

/**
 * Replace page one of a cached review list with a fresh page. Pure so the merge
 * is unit-testable. Returns `existing` unchanged when there is no cache, no
 * page one, or the incoming page failed — pageParams and later pages are kept.
 *
 * The first-page param guard (keyset `null`, or legacy offset `0`) keeps the
 * write on the first page. It is also the guard that would no-op the merge if
 * page one were ever evicted from the front; `buildReviewListQueryOptions` caps
 * forward paging at `REVIEW_LIST_MAX_PAGES` so that cannot happen on this list.
 */
export function mergeReviewFirstPage(
  existing: ReviewListData | undefined,
  page: ReviewListPage | undefined
): ReviewListData | undefined {
  const firstPageParam = existing?.pageParams[0];
  const isFirstPage = isFirstReviewPageParam(firstPageParam);
  if (!existing || existing.pages.length === 0 || !isFirstPage || !page?.success) {
    return existing;
  }
  return { ...existing, pages: [page, ...existing.pages.slice(1)] };
}

export function useReviewList(scope: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const list = useInfiniteQuery(buildReviewListQueryOptions(trpc, scope));

  // A running review is created newest-first, so it lands on page one; that
  // page decides whether a page-one probe is worth running at all. The screen
  // renders every retained page, but only page one is polled so one tick is one
  // request instead of one per retained page.
  const firstPage = list.data?.pages[0];
  const probing = firstPage?.success === true && hasInFlightReview(firstPage.reviews);

  // Consecutive failed polls for the probe. The interval survives a failed poll
  // (one transient error must not stop live updates for the rest of the review)
  // but stops at the bound, so a permanently failing endpoint cannot leave a
  // request loop running for the life of the screen. React Query keeps no
  // consecutive-failure counter (`fetchFailureCount` restarts with every fetch),
  // so the count is advanced here off the probe's own settle signals.
  //
  // The budget restarts whenever the surface behind the poll is refreshed: a
  // delivered list page (a foreground or pull-to-refresh list refetch), the
  // probe turning on or off (a review starting or ending), or a new scope. A
  // restart lets a poll that hit the bound recover without remounting.
  const [failedProbePolls, setFailedProbePolls] = useState(0);
  const probe = useQuery(
    buildReviewFirstPageQueryOptions(trpc, scope, {
      enabled: probing,
      failedPolls: failedProbePolls,
    })
  );
  const probeBudgetKey = `${scope}|${probing}|${list.dataUpdatedAt}`;
  const probeBudgetRef = useRef(probeBudgetKey);
  // Read the settle signals as primitives for the same reason as `listRefetch`
  // below: the query result object is fresh each render, and an effect that ran
  // on every render would advance the streak on every render too.
  const probeDataUpdatedAt = probe.dataUpdatedAt;
  const probeErrorUpdatedAt = probe.errorUpdatedAt;
  useEffect(() => {
    const budgetChanged = probeBudgetRef.current !== probeBudgetKey;
    probeBudgetRef.current = probeBudgetKey;
    // Settle deps: `dataUpdatedAt` moves when the probe delivers a page,
    // `errorUpdatedAt` when a poll fails.
    setFailedProbePolls(previous =>
      budgetChanged
        ? 0
        : nextReviewPollFailureStreak(previous, {
            dataUpdatedAt: probeDataUpdatedAt,
            errorUpdatedAt: probeErrorUpdatedAt,
          })
    );
  }, [probeBudgetKey, probeDataUpdatedAt, probeErrorUpdatedAt]);

  // Memoised: the builder returns a fresh array on every call, and the effect
  // below must not re-run every render because of a new key reference.
  const listKey = useMemo<readonly unknown[]>(
    () => buildReviewListQueryKey(trpc, scope),
    [trpc, scope]
  );
  // React Query memoizes `refetch`, but the result object is fresh each render;
  // listing the method keeps the effect from re-running on every render.
  const listRefetch = list.refetch;

  useEffect(() => {
    const page = probe.data;
    if (!page?.success) {
      return;
    }
    const existing = queryClient.getQueryData<ReviewListData>(listKey);
    if (selectReviewFirstPageAction(existing, page) === 'refetch') {
      // The probe's page one holds a different row set, so the retained later
      // pages start at stale offsets. Re-request every retained page at its
      // offset (`cancelRefetch: false` joins an in-flight refetch instead of
      // cancelling and re-issuing it) so the list stays contiguous.
      void listRefetch({ cancelRefetch: false });
      return;
    }
    queryClient.setQueryData<ReviewListData>(listKey, current =>
      mergeReviewFirstPage(current, page)
    );
  }, [probe.data, queryClient, listKey, listRefetch]);

  return list;
}

type ReviewDetailResult = Awaited<ReturnType<typeof trpcClient.codeReviews.get.query>>;

type ReviewDetailPollBudget = number | { failedPolls?: number };

/**
 * Build the review-detail query options. Kept as a pure builder so the poll
 * cadence and failure bound are testable without mounting the hook.
 *
 * @param poll Consecutive failed polls so far, counted by `useReviewDetail`;
 *   the interval stops at `REVIEW_POLL_MAX_CONSECUTIVE_FAILURES` even while
 *   cached data still holds an in-flight review. A delivered detail resets the
 *   count, so a foreground refresh or the screen's Retry resumes live polling.
 */
export function buildReviewDetailQueryOptions(
  trpc: ReturnType<typeof useTRPC>,
  reviewId: string,
  poll: ReviewDetailPollBudget = 0
) {
  const failedPolls = Number.isInteger(poll)
    ? Number(poll)
    : ((poll as { failedPolls?: number }).failedPolls ?? 0);
  return {
    ...trpc.codeReviews.get.queryOptions({ reviewId }),
    refetchInterval: (query: { state: { data?: ReviewDetailResult } }) => {
      if (failedPolls >= REVIEW_POLL_MAX_CONSECUTIVE_FAILURES) {
        return false;
      }
      const data = query.state.data;
      if (!data?.success) {
        return false;
      }
      return isInFlightReviewStatus(data.review.status) ? REVIEW_POLL_INTERVAL_MS : false;
    },
  };
}

export function useReviewDetail(reviewId: string) {
  const trpc = useTRPC();

  // Consecutive failed polls for this review. React Query keeps the last
  // successful detail across a failed refetch, so without this bound the
  // interval would keep re-arming while the review still looks in flight.
  const [failedDetailPolls, setFailedDetailPolls] = useState(0);
  const detail = useQuery(
    buildReviewDetailQueryOptions(trpc, reviewId, { failedPolls: failedDetailPolls })
  );

  const detailBudgetKey = `${reviewId}|${detail.dataUpdatedAt}`;
  const detailBudgetRef = useRef(detailBudgetKey);
  const detailDataUpdatedAt = detail.dataUpdatedAt;
  const detailErrorUpdatedAt = detail.errorUpdatedAt;
  useEffect(() => {
    const budgetChanged = detailBudgetRef.current !== detailBudgetKey;
    detailBudgetRef.current = detailBudgetKey;
    setFailedDetailPolls(previous =>
      budgetChanged
        ? 0
        : nextReviewPollFailureStreak(previous, {
            dataUpdatedAt: detailDataUpdatedAt,
            errorUpdatedAt: detailErrorUpdatedAt,
          })
    );
  }, [detailBudgetKey, detailDataUpdatedAt, detailErrorUpdatedAt]);

  return detail;
}

/**
 * Per-client sequence of reconciliation attempts, keyed by the list query key.
 * A foreground/focus trigger can overlap another reconciliation; only the
 * latest attempt may write to the cache or publish a failure.
 */
const reconcileAttempts = new WeakMap<QueryClient, Map<string, object>>();

/**
 * Review ids whose retained-page refresh is still owed for a list query.
 * Carried across overlapping reconciliation attempts so a superseding
 * foreground/focus refresh or a page-one probe write cannot drop the later
 * page refresh that a mutation reconciliation started.
 */
const reconcilePendingMutations = new WeakMap<QueryClient, Map<string, Set<string>>>();

function addPendingReconcileMutation(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[],
  reviewId: string
): void {
  const key = JSON.stringify(listQueryKey);
  let byKey = reconcilePendingMutations.get(queryClient);
  if (byKey === undefined) {
    byKey = new Map();
    reconcilePendingMutations.set(queryClient, byKey);
  }
  let pending = byKey.get(key);
  if (pending === undefined) {
    pending = new Set();
    byKey.set(key, pending);
  }
  pending.add(reviewId);
}

function pendingReconcileMutations(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[]
): string[] {
  const key = JSON.stringify(listQueryKey);
  return [...(reconcilePendingMutations.get(queryClient)?.get(key) ?? [])];
}

function clearPendingReconcileMutations(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[],
  reviewIds: readonly string[]
): void {
  const key = JSON.stringify(listQueryKey);
  const byKey = reconcilePendingMutations.get(queryClient);
  const pending = byKey?.get(key);
  if (byKey === undefined || pending === undefined) {
    return;
  }
  for (const reviewId of reviewIds) {
    pending.delete(reviewId);
  }
  if (pending.size === 0) {
    byKey.delete(key);
    if (byKey.size === 0) {
      reconcilePendingMutations.delete(queryClient);
    }
  }
}

type ReconcileAttempt = {
  isCurrent: () => boolean;
  finish: () => void;
};

function beginReconcileAttempt(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[]
): ReconcileAttempt {
  const key = JSON.stringify(listQueryKey);
  let attempts = reconcileAttempts.get(queryClient);
  if (attempts === undefined) {
    attempts = new Map();
    reconcileAttempts.set(queryClient, attempts);
  }
  // A unique token per attempt: deleting the key on finish cannot let a later
  // attempt reuse an earlier attempt's identity and un-supersede it.
  const token = {};
  attempts.set(key, token);
  return {
    isCurrent: () => attempts.get(key) === token,
    finish: () => {
      if (attempts.get(key) === token) {
        attempts.delete(key);
      }
    },
  };
}

/**
 * Publish a failed reconciliation on the list query through React Query's own
 * failure path, so the query enters its error state (keeping the cached pages)
 * and `QueryCache.onError` runs the app's auth, permission-denied, and
 * reporting handlers.
 */
async function publishReconcileFailure(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[],
  error: unknown
): Promise<void> {
  const query = queryClient.getQueryCache().find({ queryKey: listQueryKey, exact: true });
  // An authoritative fetch already in flight owns this query's outcome.
  if (query === undefined || query.state.fetchStatus === 'fetching') {
    return;
  }
  if (query.state.fetchStatus === 'paused') {
    await queryClient.cancelQueries({ queryKey: listQueryKey, exact: true });
    const current = queryClient.getQueryCache().find({ queryKey: listQueryKey, exact: true });
    if (current !== query || current.state.fetchStatus !== 'idle') {
      return;
    }
  }
  const previousOptions = query.options;
  try {
    await queryClient.query({
      queryKey: listQueryKey,
      queryFn: () => Promise.reject(error as Error),
      networkMode: 'always',
      retry: false,
      staleTime: 0,
    });
  } catch {
    // The refusal is the outcome being published; its rejection is expected.
  } finally {
    if (queryClient.getQueryCache().find({ queryKey: listQueryKey, exact: true }) === query) {
      query.setOptions(previousOptions);
    }
  }
}

function isFirstReviewPageParam(param: unknown): boolean {
  return param === null || param === 0;
}

function reviewListHasLaterPageReview(data: ReviewListData | undefined, reviewId: string): boolean {
  return (
    data?.pages
      .slice(1)
      .some(page => page.success && page.reviews.some(review => review.id === reviewId)) ?? false
  );
}

/**
 * Whether any pending mutation still needs the retained later pages refetched:
 * the review is cached on a later page and the fresh page one does not already
 * carry its new state.
 */
function reviewListNeedsLaterPageRefresh(
  data: ReviewListData | undefined,
  freshFirstPage: ReviewListPage | undefined,
  reviewIds: readonly string[]
): boolean {
  return reviewIds.some(
    reviewId =>
      reviewListHasLaterPageReview(data, reviewId) &&
      !(freshFirstPage?.success && freshFirstPage.reviews.some(review => review.id === reviewId))
  );
}

/**
 * Reconcile the cached review list with a fresh page one when the app returns
 * to the foreground, the route regains focus, or a review mutation settles.
 *
 * With multiple retained pages, fetch only page one and merge it into page one
 * when the row-ID boundary is unchanged, leaving later pages untouched. When
 * the boundary shifted, or fewer than two pages are retained, refetch the exact
 * active list query so page cursors stay contiguous. Failures are published on
 * the list query (and routed through `QueryCache.onError`) while the cached
 * pages stay in place, so the screen shows its stale/offline notice and Retry.
 * Failure publication runs even when a newer cache write such as the page-one
 * probe landed during the request: a failed query fetch keeps its cached data,
 * so the newer rows stay while the refusal still reaches the cache handlers. A
 * superseded attempt, or a successful refresh racing a newer cache write,
 * leaves the newer data untouched.
 *
 * When `reviewId` is given for a mutation on a review cached on a later page,
 * a fresh page one cannot carry that row's new status. If the row still lives
 * on a retained later page and the boundary is unchanged, the retained pages
 * are refetched so the mutation is not hidden behind a stale page two or
 * beyond. That pending refresh is carried across overlapping attempts and
 * page-one probe writes so a superseding refresh cannot drop it.
 */
type ReconcileReviewListOptions = {
  scope: string;
  reviewId?: string;
};

async function reconcileReviewList(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[],
  { scope, reviewId }: ReconcileReviewListOptions
): Promise<void> {
  const attempt = beginReconcileAttempt(queryClient, listQueryKey);
  if (reviewId !== undefined) {
    addPendingReconcileMutation(queryClient, listQueryKey, reviewId);
  }
  try {
    const existing = queryClient.getQueryData<ReviewListData>(listQueryKey);
    const reconciledInPlace =
      existing != null &&
      existing.pages.length > 1 &&
      isFirstReviewPageParam(existing.pageParams[0]);
    if (!reconciledInPlace) {
      if (attempt.isCurrent()) {
        const pending = pendingReconcileMutations(queryClient, listQueryKey);
        await queryClient.refetchQueries({ queryKey: listQueryKey, exact: true });
        if (attempt.isCurrent()) {
          clearPendingReconcileMutations(queryClient, listQueryKey, pending);
        }
      }
      return;
    }
    if (!onlineManager.isOnline()) {
      // Let React Query's online manager hold the list query paused instead of
      // firing a direct request that bypasses the offline state; the reconnect
      // path refreshes the retained query.
      void queryClient.refetchQueries({ queryKey: listQueryKey, exact: true });
      return;
    }
    const result = await fetchReviewListPage(scope, null).then(
      page => ({ ok: true as const, page }),
      (error: unknown) => ({ ok: false as const, error })
    );
    if (!result.ok) {
      if (attempt.isCurrent()) {
        await publishReconcileFailure(queryClient, listQueryKey, result.error);
      }
      return;
    }
    const { page } = result;
    if (!attempt.isCurrent()) {
      return;
    }
    if (!page.success) {
      await publishReconcileFailure(queryClient, listQueryKey, new Error(page.error));
      return;
    }
    const current = queryClient.getQueryData<ReviewListData>(listQueryKey);
    const pending = pendingReconcileMutations(queryClient, listQueryKey);
    if (current !== existing) {
      // A newer writer (another refresh or the page-one probe) landed while
      // this request was in flight; do not overwrite it with this response.
      // Still honor any pending mutation refresh against the newer cache so a
      // probe write cannot leave a mutated later page stale.
      if (reviewListNeedsLaterPageRefresh(current, current?.pages[0], pending)) {
        await queryClient.refetchQueries({ queryKey: listQueryKey, exact: true });
      }
      if (attempt.isCurrent()) {
        clearPendingReconcileMutations(queryClient, listQueryKey, pending);
      }
      return;
    }
    if (
      selectReviewFirstPageAction(current, page) === 'refetch' ||
      reviewListNeedsLaterPageRefresh(current, page, pending)
    ) {
      await queryClient.refetchQueries({ queryKey: listQueryKey, exact: true });
      if (attempt.isCurrent()) {
        clearPendingReconcileMutations(queryClient, listQueryKey, pending);
      }
      return;
    }
    queryClient.setQueryData<ReviewListData>(listQueryKey, cache =>
      mergeReviewFirstPage(cache, page)
    );
    clearPendingReconcileMutations(queryClient, listQueryKey, pending);
  } catch {
    // A failed reconciliation must not reject the lifecycle refresh; the cache
    // keeps its retained pages for the next attempt.
  } finally {
    attempt.finish();
  }
}

export function reconcileReviewListFirstPage(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[],
  scope: string
): Promise<void> {
  return reconcileReviewList(queryClient, listQueryKey, { scope });
}

export function reconcileReviewListForMutation(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[],
  options: Required<ReconcileReviewListOptions>
): Promise<void> {
  return reconcileReviewList(queryClient, listQueryKey, options);
}

function useInvalidateReviews(scope: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const listQueryKey = buildReviewListQueryKey(trpc, scope);
  return async (reviewId?: string) => {
    // Reconcile only page one instead of invalidating the whole list prefix:
    // prefix invalidation would refetch every retained page and the probe. A
    // mutation's review id lets a row cached beyond page one force a retained
    // page refetch instead of staying stale.
    await (reviewId === undefined
      ? reconcileReviewListFirstPage(queryClient, listQueryKey, scope)
      : reconcileReviewListForMutation(queryClient, listQueryKey, { scope, reviewId }));
    if (reviewId) {
      await queryClient.invalidateQueries({
        queryKey: trpc.codeReviews.get.queryKey({ reviewId }),
        exact: true,
      });
    }
  };
}

type CodeReviewRefusalOperation = 'cancel' | 'retrigger';

/**
 * The business-refusal error a code-review mutation throws when the server
 * answers `{ success: false }`. The throw itself is load-bearing (React
 * Query runs `onError`, which owns the toast). The telemetry declaration
 * demotes the MutationCache report from the catch-all `error`-level issue
 * to one warning-level event under a stable fingerprint: a domain refusal
 * is expected, but this shape also covers worker failures, so it still
 * reports. The `Error` instance and `.message` are unchanged.
 */
function handledReviewRefusalError(operation: CodeReviewRefusalOperation, message: string): Error {
  const telemetry: TelemetryDescription = {
    level: 'warning',
    fingerprint: ['code-reviews-refusal', operation],
    tags: { 'error.subsystem': 'code-reviews', 'error.operation': operation },
  };
  return Object.assign(new Error(message), { [TELEMETRY_DESCRIPTION_KEY]: telemetry });
}

export async function cancelReviewMutationFn(vars: { reviewId: string }) {
  // `success` is typed as `boolean` (not a `true` literal), so a domain
  // failure here must not be treated as a resolved mutation — throwing
  // routes it to onError (toast) instead of letting callers' onSuccess
  // fire haptics/navigation as if it worked. The error carries the
  // server's `data.error` verbatim so toast.error(error.message) shows
  // the domain reason instead of a generic literal.
  const result = await trpcClient.codeReviews.cancel.mutate({ reviewId: vars.reviewId });
  if (!result.success) {
    throw handledReviewRefusalError('cancel', result.error);
  }
  return result;
}

export function useCancelReview(scope: string) {
  const invalidateReviews = useInvalidateReviews(scope);

  return useMutation({
    mutationFn: cancelReviewMutationFn,
    onSuccess: (_data, vars) => {
      void invalidateReviews(vars.reviewId);
    },
    onError: error => {
      announcingToast.error(error.message);
    },
  });
}

export async function retriggerReviewMutationFn(vars: { reviewId: string }) {
  // Same typed-error pattern as cancelReviewMutationFn: a domain failure throws
  // so React Query runs onError (toast) rather than onSuccess (haptic). The
  // server answers `{success:false}` when dispatch marked the review failed
  // again, so the toast says the retry did not start instead of echoing a
  // server sentence. The detail screen owns the reason, localized from the row.
  const result = await trpcClient.codeReviews.retrigger.mutate({ reviewId: vars.reviewId });
  if (!result.success) {
    throw handledReviewRefusalError(
      'retrigger',
      i18n.t('codeReviewer.reviewDetail.retryNotStarted')
    );
  }
  return result;
}

export function useRetriggerReview(scope: string) {
  const invalidateReviews = useInvalidateReviews(scope);

  return useMutation({
    mutationFn: retriggerReviewMutationFn,
    onSuccess: (_data, vars) => {
      void invalidateReviews(vars.reviewId);
    },
    onError: (error, vars) => {
      // A retry that fails to start still rewrote the row (status, end time,
      // reason) and a terminal review never refetches on its own, so the
      // screen would keep the pre-retry row next to the toast.
      void invalidateReviews(vars.reviewId);
      announcingToast.error(error.message);
    },
  });
}

type RouterInputs = inferRouterInputs<MobileRouter>;
type CreateManualReviewInput = RouterInputs['personalReviewAgent']['createManualReviewJob'];

export async function createManualReviewMutationFn(scope: string, vars: CreateManualReviewInput) {
  // The create router resolves with the job result directly or throws, so a
  // domain failure rejects before the screen's per-call onSuccess (haptic +
  // router.replace to the new review) can run with `reviewId` undefined. The
  // full success payload (including `reviewId`) still resolves on real
  // success so caller navigation keeps working.
  const result = isPersonal(scope)
    ? await trpcClient.personalReviewAgent.createManualReviewJob.mutate(vars)
    : await trpcClient.organizations.reviewAgent.createManualReviewJob.mutate({
        ...vars,
        organizationId: scope,
      });
  return result;
}

export function useCreateManualReview(
  scope: string,
  { silent = false }: { silent?: boolean } = {}
) {
  const invalidateReviews = useInvalidateReviews(scope);

  return useMutation({
    mutationFn: createManualReviewMutationFn.bind(null, scope),
    onSuccess: () => {
      void invalidateReviews();
    },
    onError: error => {
      // A screen that renders the failure inline owns the feedback channel
      // (the cloud-create pattern), so the hook stays silent for it.
      if (!silent) {
        announcingToast.error(error.message);
      }
    },
  });
}
