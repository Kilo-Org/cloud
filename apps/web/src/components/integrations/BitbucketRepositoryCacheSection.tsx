'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import type { RootRouter } from '@/routers/root-router';
import { TimeAgo } from '@/components/shared/TimeAgo';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useTRPC } from '@/lib/trpc/utils';
import type { BitbucketRepositoryListStatus } from '@kilocode/app-shared/integrations-errors';
import { formatBitbucketWorkspaceAccessTokenRequiredPermissions } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { shouldCacheBitbucketRepositoryRefreshResult } from '@/components/cloud-agent-next/repository-refresh';
import {
  getBitbucketIntegrationQueryKeys,
  invalidateBitbucketIntegrationQueries,
} from './bitbucket-integration-queries';

type RouterOutputs = inferRouterOutputs<RootRouter>;
type BitbucketStatus = RouterOutputs['organizations']['bitbucket']['getStatus'];
type RepositoryActionState = Exclude<BitbucketRepositoryListStatus, 'available'> | null;

type BitbucketRepositoryCacheSectionProps = {
  organizationId: string;
  status: BitbucketStatus;
};

const BITBUCKET_INITIAL_VISIBLE_REPOSITORIES = 25;
const BITBUCKET_REPOSITORY_PAGE_SIZE = 25;

function TimestampValue({ timestamp }: { timestamp: string }) {
  return (
    <span title={new Date(timestamp).toLocaleString()}>
      <TimeAgo timestamp={timestamp} />
    </span>
  );
}

export function RefreshFeedback({
  state,
  method,
}: {
  state: RepositoryActionState;
  method: BitbucketStatus['method'];
}) {
  if (!state) return null;
  if (state === 'temporarily_unavailable') {
    return (
      <Alert>
        <AlertCircle />
        <AlertTitle>Bitbucket is temporarily unavailable</AlertTitle>
        <AlertDescription>
          The repository cache was not changed. Wait a minute, then refresh repositories again.
        </AlertDescription>
      </Alert>
    );
  }

  const content = {
    insufficient_permissions: {
      title: 'Repository refresh needs more permissions',
      description: `The ${
        method === 'oauth' ? 'OAuth connection' : 'Workspace Access Token'
      } must include ${formatBitbucketWorkspaceAccessTokenRequiredPermissions()}. Repository selection is disabled until access is restored. The last successful cache remains in the workspace status.`,
    },
    not_connected: {
      title: 'Bitbucket is not connected',
      description:
        'Repository selection is disabled. Connect the workspace again to restore access.',
    },
    workspace_selection_required: {
      title: 'Workspace selection required',
      description:
        'Repository selection is disabled until an organization owner or billing manager chooses a Bitbucket workspace.',
    },
    reconnect_required: {
      title: 'Bitbucket access needs attention',
      description:
        'Repository selection is disabled. Follow the recovery step shown for this integration. The last successful cache remains in the workspace status.',
    },
    invalid_request: {
      title: 'Repository refresh used stale integration details',
      description:
        'Repository selection is disabled. Reload the integration status before trying again.',
    },
  }[state];

  return (
    <Alert
      className={
        state === 'invalid_request'
          ? undefined
          : 'border-status-warning-border bg-status-warning-surface text-status-warning'
      }
    >
      <AlertCircle />
      <AlertTitle>{content.title}</AlertTitle>
      <AlertDescription>{content.description}</AlertDescription>
    </Alert>
  );
}

export function BitbucketRepositoryCacheSection({
  organizationId,
  status,
}: BitbucketRepositoryCacheSectionProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [refreshFeedback, setRefreshFeedback] = useState<RepositoryActionState>(null);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const repositoryListId = useId();
  const previousValidation = useRef(status.lastValidatedAt);
  const queryKeys = getBitbucketIntegrationQueryKeys(trpc, organizationId);
  const repositoryQueryKey = queryKeys.repositories;
  const cache = status.repositoryCache;
  const repositoryCache: {
    totalCount?: number;
    repositories: ReadonlyArray<unknown>;
  } = cache;
  const totalRepositoryCount =
    typeof repositoryCache.totalCount === 'number'
      ? repositoryCache.totalCount
      : repositoryCache.repositories.length;
  const shouldFetchRepositories = cache.status === 'available' && totalRepositoryCount > 0;

  useEffect(() => {
    if (previousValidation.current === status.lastValidatedAt) return;
    previousValidation.current = status.lastValidatedAt;
    setRefreshFeedback(null);
  }, [status.lastValidatedAt]);

  const repositoryPageQuery = useInfiniteQuery({
    ...trpc.organizations.bitbucket.listCachedRepositories.infiniteQueryOptions(
      { organizationId, limit: BITBUCKET_REPOSITORY_PAGE_SIZE },
      {
        getNextPageParam: lastPage =>
          lastPage.status === 'available' ? (lastPage.nextCursor ?? undefined) : undefined,
      }
    ),
    enabled: shouldFetchRepositories,
  });

  const pages = repositoryPageQuery.data?.pages ?? [];
  const failedPage = pages.find(page => page.status !== 'available');
  const loadedRepositories = pages.flatMap(page =>
    page.status === 'available' ? page.repositories : []
  );
  const lastPage = pages.at(-1);
  const hasNextPage =
    lastPage !== undefined && lastPage.status === 'available' && lastPage.nextCursor !== null;
  const visibleRepositories = isCollapsed
    ? loadedRepositories.slice(0, BITBUCKET_INITIAL_VISIBLE_REPOSITORIES)
    : loadedRepositories;
  const hiddenLoadedCount = loadedRepositories.length - visibleRepositories.length;
  const remainingFromServer = Math.max(totalRepositoryCount - loadedRepositories.length, 0);
  const canCollapse =
    !isCollapsed && loadedRepositories.length > BITBUCKET_INITIAL_VISIBLE_REPOSITORIES;

  const refreshMutation = useMutation(
    trpc.organizations.bitbucket.refreshRepositories.mutationOptions({
      onSuccess: result => {
        if (shouldCacheBitbucketRepositoryRefreshResult(result.status)) {
          queryClient.setQueryData(repositoryQueryKey, result);
        }
        if (result.status === 'available') {
          setRefreshFeedback(null);
          toast.success('Bitbucket repositories refreshed');
        } else {
          setRefreshFeedback(result.status);
        }
        void invalidateBitbucketIntegrationQueries(queryClient, queryKeys, [
          'status',
          'cachedRepositories',
          'readiness',
        ]);
      },
      onError: error => {
        toast.error("Couldn't refresh Bitbucket repositories", { description: error.message });
      },
    })
  );

  const refreshRepositories = () => {
    if (!status.integrationId) return;
    setRefreshFeedback(null);
    refreshMutation.mutate({ organizationId, integrationId: status.integrationId });
  };

  const expandLoadedRepositories = () => {
    setIsCollapsed(false);
  };

  const loadNextPage = () => {
    void repositoryPageQuery.fetchNextPage();
  };

  const retryFirstPage = () => {
    void repositoryPageQuery.refetch();
  };

  return (
    <>
      <RefreshFeedback state={refreshFeedback} method={status.method} />
      <section
        className="border-border space-y-4 border-t pt-6"
        aria-labelledby="bitbucket-repository-cache-heading"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1">
            <h2 id="bitbucket-repository-cache-heading" className="type-heading">
              Repository cache{cache.status === 'available' && ` (${totalRepositoryCount})`}
            </h2>
            <p className="text-muted-foreground text-xs">
              Last successful sync:{' '}
              {cache.syncedAt ? <TimestampValue timestamp={cache.syncedAt} /> : 'Not yet synced'}
            </p>
          </div>
          {status.canManage && status.integrationId && (
            <Button
              type="button"
              variant="outline"
              className="min-h-control-touch w-full sm:h-9 sm:min-h-0 sm:w-auto"
              disabled={refreshMutation.isPending || status.status !== 'connected'}
              onClick={refreshRepositories}
            >
              <RefreshCw
                className={
                  refreshMutation.isPending ? 'animate-spin motion-reduce:animate-none' : undefined
                }
              />
              {refreshMutation.isPending ? 'Refreshing repositories...' : 'Refresh repositories'}
            </Button>
          )}
        </div>

        {cache.status === 'uninitialized' ? (
          <p className="text-muted-foreground text-sm">
            The repository cache has not been initialized.
            {status.canManage
              ? ' Refresh repositories to try again.'
              : ' An organization owner or billing manager can initialize it.'}
          </p>
        ) : totalRepositoryCount === 0 ? (
          <p className="text-muted-foreground text-sm">
            The repository cache is initialized and contains no repositories.
          </p>
        ) : repositoryPageQuery.isPending ? (
          <p className="text-muted-foreground text-sm">Loading cached repositories...</p>
        ) : (repositoryPageQuery.isError || failedPage) && loadedRepositories.length === 0 ? (
          <Alert>
            <AlertCircle />
            <AlertTitle>Cached repositories could not be loaded</AlertTitle>
            <AlertDescription>
              <div className="space-y-3">
                <p>Try again to load the cached repositories.</p>
                <Button type="button" variant="outline" size="sm" onClick={retryFirstPage}>
                  Try again
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        ) : (
          <div className="space-y-3">
            <ul
              id={repositoryListId}
              className="border-border max-h-72 divide-y overflow-y-auto border-y"
            >
              {visibleRepositories.map(repository => (
                <li
                  key={repository.id}
                  className="flex min-w-0 flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <span className="font-mono text-sm break-all">{repository.fullName}</span>
                  <Badge variant="secondary" className="shrink-0">
                    {repository.private ? 'Private' : 'Public'}
                  </Badge>
                </li>
              ))}
            </ul>
            {repositoryPageQuery.isFetchNextPageError && (
              <Alert>
                <AlertCircle />
                <AlertTitle>More cached repositories could not be loaded</AlertTitle>
                <AlertDescription>
                  <div className="space-y-3">
                    <p>Try again to load the next page of cached repositories.</p>
                    <Button type="button" variant="outline" size="sm" onClick={loadNextPage}>
                      Try again
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            )}
            {(hiddenLoadedCount > 0 || hasNextPage || canCollapse) && (
              <div className="flex flex-wrap items-center gap-2">
                {hiddenLoadedCount > 0 ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-expanded="false"
                    aria-controls={repositoryListId}
                    onClick={expandLoadedRepositories}
                  >
                    +{hiddenLoadedCount} more
                  </Button>
                ) : hasNextPage ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-expanded="false"
                    aria-controls={repositoryListId}
                    disabled={repositoryPageQuery.isFetchingNextPage}
                    onClick={loadNextPage}
                  >
                    {repositoryPageQuery.isFetchingNextPage
                      ? 'Loading more...'
                      : `+${remainingFromServer} more`}
                  </Button>
                ) : null}
                {canCollapse && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-expanded="true"
                    aria-controls={repositoryListId}
                    onClick={() => setIsCollapsed(true)}
                  >
                    Show less
                  </Button>
                )}
              </div>
            )}
            {loadedRepositories.length > 0 && totalRepositoryCount > visibleRepositories.length && (
              <p className="text-muted-foreground text-xs">
                Showing {visibleRepositories.length} of {totalRepositoryCount} cached repositories.
              </p>
            )}
          </div>
        )}
      </section>
    </>
  );
}
