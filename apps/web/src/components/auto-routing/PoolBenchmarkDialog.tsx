'use client';

// Web Jest compiles JSX with the classic runtime, which needs React in scope.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { isPaidBenchmarkActiveRequestStatus } from '@kilocode/auto-routing-contracts';
import type {
  CustomRouterSummary,
  PaidBenchmarkCaseStatus,
} from '@kilocode/auto-routing-contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAliasTargets } from '@/lib/hooks/use-openrouter-models';
import { useTRPC } from '@/lib/trpc/utils';
import { BenchmarkProgressPanel } from './BenchmarkProgressPanel';
import { BenchmarkQuotePanel } from './BenchmarkQuotePanel';
import { BenchmarkRoutingTable } from './BenchmarkRoutingTable';
import {
  type BenchmarkFailureCopy,
  type CasePageState,
  applyCasePage,
  beginCasePage,
  benchmarkProgressRefetchInterval,
  benchmarkRequestErrorCopy,
  benchmarkRetryDelay,
  casePageState,
  keepStartNotice,
  failCasePage,
  mergeCases,
  startFailureCopy,
} from './benchmark-display';
import { EMPTY_ALIAS_TARGETS, customRoutersQueryKey, entryLabel } from './custom-router-display';
import { PoolBenchmarkWarnings } from './PoolBenchmarkWarnings';

type Props = {
  router: CustomRouterSummary;
  organizationId: string | undefined;
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
};

/**
 * The pool's benchmark surface: a reviewed estimate, explicit start, live
 * progress with pause, and the resulting routing table. Every request here is
 * owner-initiated; opening the dialog only reads.
 */
export function PoolBenchmarkDialog({ router, organizationId, onClose, returnFocusRef }: Props) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const slug = router.slug;
  // Capture the opener when Radix opens focus scope, before it moves focus into
  // the dialog. `returnFocusRef` is the preferred target.
  const openerRef = useRef<HTMLElement | null>(null);
  const closingRef = useRef(false);
  const handleClose = () => {
    closingRef.current = true;
    onClose();
  };
  useEffect(
    () => () => {
      if (!closingRef.current) return;
      queueMicrotask(() => {
        const target = returnFocusRef?.current ?? openerRef.current;
        if (target?.isConnected) target.focus();
      });
    },
    [returnFocusRef]
  );
  const [tab, setTab] = useState<'benchmark' | 'routing-table'>('benchmark');
  const [requestId, setRequestId] = useState<string | undefined>(undefined);
  const [showQuote, setShowQuote] = useState(false);
  const [startFailure, setStartFailure] = useState<BenchmarkFailureCopy | null>(null);
  /** What a second confirmation replaced: shown while the request it named is still live. */
  const [startNoticeFor, setStartNoticeFor] = useState<{
    requestId: string;
    copy: BenchmarkFailureCopy;
  } | null>(null);
  const [pauseFailure, setPauseFailure] = useState<BenchmarkFailureCopy | null>(null);
  const [filter, setFilter] = useState<PaidBenchmarkCaseStatus | 'all'>('all');
  const [pagination, setPagination] = useState<CasePageState | null>(null);
  const [quoteRequested, setQuoteRequested] = useState(false);
  const unresolvedAliases = router.entries.flatMap(entry =>
    entry.entry.kind === 'gateway' &&
    entry.entry.model.startsWith('~') &&
    entry.aliasTarget === undefined
      ? [entry.entry.model]
      : []
  );
  // Live alias targets only matter for an alias entry whose status omitted the resolved target
  // (an older Worker response); concrete pools and status-resolved aliases issue no request.
  const aliasTargetsQuery = useAliasTargets(unresolvedAliases);
  const aliasTargets = useMemo(
    () =>
      unresolvedAliases.length > 0
        ? (aliasTargetsQuery.data ?? EMPTY_ALIAS_TARGETS)
        : EMPTY_ALIAS_TARGETS,
    [unresolvedAliases.length, aliasTargetsQuery.data]
  );

  const progressQuery = useQuery({
    ...trpc.customRouterBenchmarks.progress.queryOptions({ slug, organizationId, requestId }),
    refetchInterval: current =>
      benchmarkProgressRefetchInterval(current.state.data, { error: current.state.error }),
    retryDelay: benchmarkRetryDelay,
  });
  // A quote is a read of the whole pool's missing work. Issue one only when the
  // pool has no benchmark request to show, or the owner explicitly asks.
  const quoteEnabled = quoteRequested || progressQuery.data?.status === 'empty';
  const quoteQuery = useQuery({
    ...trpc.customRouterBenchmarks.quote.queryOptions({ slug, organizationId }),
    enabled: quoteEnabled,
    retryDelay: benchmarkRetryDelay,
  });
  const tableQuery = useQuery({
    ...trpc.customRouterBenchmarks.table.queryOptions({ slug, organizationId }),
    enabled: tab === 'routing-table',
    retryDelay: benchmarkRetryDelay,
  });

  const startMutation = useMutation(
    trpc.customRouterBenchmarks.start.mutationOptions({
      onSuccess: result => {
        const copy = startFailureCopy(result);
        const joinedLiveRequest = result.status === 'started' && result.alreadyInProgress === true;
        if (joinedLiveRequest) {
          // Another tab, or a quote taken before this request existed: show the request that
          // is already staging instead of failing. Nothing new was created or charged. The
          // notice is bound to that request and drops as soon as it settles.
          setStartNoticeFor(
            copy === null || result.request.status === 'empty'
              ? null
              : { requestId: result.request.id, copy }
          );
          setStartFailure(null);
        } else if (result.status === 'started') {
          setStartNoticeFor(null);
          setStartFailure(null);
        } else {
          setStartFailure(copy);
          setStartNoticeFor(null);
          return;
        }
        setPauseFailure(null);
        setFilter('all');
        setPagination(null);
        setQuoteRequested(false);
        if (result.request.status !== 'empty') setRequestId(result.request.id);
        setShowQuote(false);
        // The card reads this pool's latest request under the slug-only key, and the pool's
        // entry statuses change when a benchmark starts. Both must refresh for the same page
        // and for any other viewer/tab the list poll reaches.
        void queryClient.invalidateQueries({
          queryKey: trpc.customRouterBenchmarks.progress.queryKey({ slug, organizationId }),
        });
        void queryClient.invalidateQueries({ queryKey: customRoutersQueryKey(organizationId) });
      },
      onError: error => setStartFailure(benchmarkRequestErrorCopy(error)),
    })
  );

  const pauseMutation = useMutation(
    trpc.customRouterBenchmarks.pause.mutationOptions({
      onMutate: () => setPauseFailure(null),
      onSuccess: () => {
        // The paused receipt is the server's settlement on the next progress
        // read; nothing about reserved credit is derived here. The slug-only key is the
        // card's latest-request read, so it must refresh with the request-scoped one.
        void queryClient.invalidateQueries({
          queryKey: trpc.customRouterBenchmarks.progress.queryKey({ slug, organizationId }),
        });
        void queryClient.invalidateQueries({
          queryKey: trpc.customRouterBenchmarks.progress.queryKey({
            slug,
            organizationId,
            requestId,
          }),
        });
        void progressQuery.refetch();
        void queryClient.invalidateQueries({ queryKey: customRoutersQueryKey(organizationId) });
      },
      onError: error => setPauseFailure(benchmarkRequestErrorCopy(error)),
    })
  );

  const progress = progressQuery.data;
  const activeProgress =
    progress !== undefined && progress.status !== 'empty' ? progress : undefined;
  const progressId = activeProgress?.id;
  // A terminal request keeps its settled receipt; a pool with no request at all
  // is the only case that needs a fresh quote without being asked.
  const hasRequest = activeProgress !== undefined;

  useEffect(() => {
    // A different request gets its own filter and page state. The page state is
    // also keyed by request, so a late page cannot land on the next request.
    setFilter('all');
    setPagination(null);
  }, [progressId]);

  useEffect(() => {
    // A request that appears supersedes a quote view: the estimate describes the
    // pool's missing work, not a request that is now shown.
    if (hasRequest) setShowQuote(false);
  }, [hasRequest]);

  useEffect(() => {
    // A finished, failed or paused request changed the pool's entry statuses and table, and it
    // is also the request the card reads under the slug-only key (the dialog names it), so that
    // read must refresh too.
    if (
      progress?.status === 'completed' ||
      progress?.status === 'paused' ||
      progress?.status === 'failed'
    ) {
      void queryClient.invalidateQueries({ queryKey: customRoutersQueryKey(organizationId) });
      void queryClient.invalidateQueries({
        queryKey: trpc.customRouterBenchmarks.table.queryKey({ slug, organizationId }),
      });
      if (requestId !== undefined)
        void queryClient.invalidateQueries({
          queryKey: trpc.customRouterBenchmarks.progress.queryKey({ slug, organizationId }),
        });
    }
  }, [progress?.status, requestId, organizationId, queryClient, slug, trpc]);

  useEffect(() => {
    // The second-confirmation notice describes one request in flight and is dropped only when
    // that request has actually settled. A join can also CHANGE the progress query key (the
    // dialog had no request before), and then `progressQuery.data` is `undefined` for a render
    // or two: that is "loading", not "settled", so the notice must survive it.
    if (
      startNoticeFor !== null &&
      !keepStartNotice(startNoticeFor.requestId, progressQuery.data, progressQuery.isError)
    )
      setStartNoticeFor(null);
  }, [startNoticeFor, progressQuery.data, progressQuery.isError]);

  const pageState = casePageState(pagination, progressId);
  const extraCases = pageState.kind === 'first' ? [] : pageState.cases;
  const cases = useMemo(
    () => mergeCases(activeProgress?.cases ?? [], extraCases),
    [activeProgress?.cases, extraCases]
  );
  const nextCursor =
    pageState.kind === 'first' ? (activeProgress?.nextCursor ?? null) : pageState.cursor;
  const loadingMore = pageState.kind === 'loading';
  const loadMoreFailure = pageState.kind === 'failed' ? pageState.failure : null;

  const loadMore = async () => {
    if (activeProgress === undefined || nextCursor === null || loadingMore) return;
    const requestIdAtStart = activeProgress.id;
    const cursor = nextCursor;
    setPagination(current =>
      beginCasePage(casePageState(current, requestIdAtStart), requestIdAtStart, cursor)
    );
    try {
      const page = await queryClient.fetchQuery(
        trpc.customRouterBenchmarks.progress.queryOptions({
          slug,
          organizationId,
          requestId: requestIdAtStart,
          cursor,
        })
      );
      const result =
        page.status === 'empty'
          ? { cases: [], nextCursor: null }
          : { cases: page.cases, nextCursor: page.nextCursor };
      // The reducer drops this answer if the user switched request or cursor.
      setPagination(current =>
        current === null ? current : applyCasePage(current, requestIdAtStart, cursor, result)
      );
    } catch (error) {
      const failure = benchmarkRequestErrorCopy(error);
      setPagination(current =>
        current === null ? current : failCasePage(current, requestIdAtStart, cursor, failure)
      );
    }
  };

  const requestFreshEstimate = () => {
    setStartFailure(null);
    setShowQuote(true);
    if (quoteEnabled) {
      void quoteQuery.refetch();
    } else {
      setQuoteRequested(true);
    }
  };

  const defaultEntry = router.entries.find(entry => entry.key === router.defaultEntryKey);
  const defaultEntryLabel = defaultEntry ? entryLabel(defaultEntry.entry) : router.defaultEntryKey;
  const showProgress = activeProgress !== undefined && !showQuote;
  const progressErrorCopy =
    progressQuery.isError && progressQuery.data === undefined
      ? benchmarkRequestErrorCopy(progressQuery.error)
      : null;
  const quoteErrorCopy = quoteQuery.isError ? benchmarkRequestErrorCopy(quoteQuery.error) : null;
  const tableErrorCopy =
    tableQuery.isError && tableQuery.data === undefined
      ? benchmarkRequestErrorCopy(tableQuery.error)
      : null;

  return (
    <Dialog open onOpenChange={open => (open ? undefined : handleClose())}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-3xl"
        onOpenAutoFocus={() => {
          const active = document.activeElement;
          if (active instanceof HTMLElement && active !== document.body) {
            openerRef.current = active;
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>Benchmark {router.name}</DialogTitle>
          <DialogDescription>
            Measure the models in this pool so it can route each request. You review the cost and
            start it yourself; nothing runs or charges on its own.
          </DialogDescription>
        </DialogHeader>

        <PoolBenchmarkWarnings router={router} aliasTargets={aliasTargets} />

        <Tabs
          value={tab}
          onValueChange={value => setTab(value === 'routing-table' ? 'routing-table' : 'benchmark')}
        >
          <TabsList>
            <TabsTrigger value="benchmark">Benchmark</TabsTrigger>
            <TabsTrigger value="routing-table">Routing table</TabsTrigger>
          </TabsList>

          <TabsContent value="benchmark" className="space-y-4">
            {progressQuery.isRefetchError && activeProgress !== undefined ? (
              <Alert variant="destructive">
                <AlertTitle>Could not refresh progress</AlertTitle>
                <AlertDescription>
                  Showing the last update. Pause still works; retry to refresh.
                </AlertDescription>
              </Alert>
            ) : null}
            {showProgress && activeProgress !== undefined ? (
              <>
                {startNoticeFor !== null &&
                startNoticeFor.requestId === activeProgress.id &&
                isPaidBenchmarkActiveRequestStatus(activeProgress.status) ? (
                  // Neutral, not an error: the pool's own request is simply already in flight.
                  <Alert variant="notice">
                    <AlertTitle>{startNoticeFor.copy.title}</AlertTitle>
                    <AlertDescription>{startNoticeFor.copy.description}</AlertDescription>
                  </Alert>
                ) : null}
                <BenchmarkProgressPanel
                  progress={activeProgress}
                  cases={cases}
                  filter={filter}
                  onFilterChange={setFilter}
                  hasMore={nextCursor !== null}
                  loadingMore={loadingMore}
                  onLoadMore={() => void loadMore()}
                  pausePending={pauseMutation.isPending}
                  error={pauseFailure ?? loadMoreFailure}
                  onPause={() => {
                    if (activeProgress !== undefined) {
                      pauseMutation.mutate({
                        slug,
                        organizationId,
                        requestId: activeProgress.id,
                      });
                    }
                  }}
                  onFreshEstimate={requestFreshEstimate}
                  quotePending={quoteQuery.isFetching}
                  onRefreshProgress={() => void progressQuery.refetch()}
                  refreshPending={progressQuery.isFetching}
                />
              </>
            ) : progressQuery.isLoading ? (
              <div className="space-y-3" aria-busy="true">
                <Skeleton className="h-32 w-full" />
                <Skeleton className="h-20 w-full" />
              </div>
            ) : progressErrorCopy !== null ? (
              <RequestError
                failure={progressErrorCopy}
                retry={progressErrorCopy.retryable ? () => void progressQuery.refetch() : undefined}
              />
            ) : quoteQuery.isLoading ? (
              <div className="space-y-3" aria-busy="true">
                <Skeleton className="h-32 w-full" />
                <Skeleton className="h-20 w-full" />
              </div>
            ) : quoteErrorCopy !== null ? (
              <RequestError
                failure={quoteErrorCopy}
                retry={quoteErrorCopy.retryable ? () => void quoteQuery.refetch() : undefined}
              />
            ) : quoteQuery.data !== undefined ? (
              <BenchmarkQuotePanel
                quote={quoteQuery.data}
                failure={startFailure}
                startPending={startMutation.isPending}
                refreshPending={quoteQuery.isFetching}
                onStart={() => {
                  if (quoteQuery.data?.status === 'ready') {
                    startMutation.mutate({
                      slug,
                      organizationId,
                      quoteId: quoteQuery.data.id,
                    });
                  }
                }}
                onRefreshQuote={requestFreshEstimate}
              />
            ) : null}
          </TabsContent>

          <TabsContent value="routing-table" className="space-y-4">
            {tableQuery.isLoading ? (
              <div className="space-y-3" aria-busy="true">
                <Skeleton className="h-40 w-full" />
              </div>
            ) : tableErrorCopy !== null ? (
              <RequestError
                failure={tableErrorCopy}
                retry={tableErrorCopy.retryable ? () => void tableQuery.refetch() : undefined}
              />
            ) : tableQuery.data !== undefined ? (
              <BenchmarkRoutingTable
                table={tableQuery.data.table}
                mode={router.mode}
                defaultEntryLabel={defaultEntryLabel}
                servingPins={tableQuery.data.servingPins}
              />
            ) : null}
          </TabsContent>
        </Tabs>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={handleClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RequestError({
  failure,
  retry,
}: {
  failure: BenchmarkFailureCopy;
  retry: (() => void) | undefined;
}) {
  return (
    <div className="space-y-3">
      <Alert variant="destructive">
        <AlertTitle>{failure.title}</AlertTitle>
        <AlertDescription>{failure.description}</AlertDescription>
      </Alert>
      {retry !== undefined ? (
        <Button type="button" variant="outline" size="sm" onClick={retry}>
          Try again
        </Button>
      ) : null}
    </div>
  );
}
