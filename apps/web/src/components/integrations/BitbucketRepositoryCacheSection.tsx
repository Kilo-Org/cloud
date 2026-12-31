'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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

export function BitbucketRepositoryCacheSection(props: BitbucketRepositoryCacheSectionProps) {
  const { organizationId, status } = props;
  const cache = status.repositoryCache;
  const paginationKey = [
    organizationId,
    cache.status,
    cache.syncedAt ?? '',
    cache.totalCount ?? cache.repositories.length,
    cache.repositories.length,
  ].join('\u0000');
  return <BitbucketRepositoryCacheSectionContent key={paginationKey} {...props} />;
}

function BitbucketRepositoryCacheSectionContent({
  organizationId,
  status,
}: BitbucketRepositoryCacheSectionProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [refreshFeedback, setRefreshFeedback] = useState<RepositoryActionState>(null);
  const [visibleRepositoryCount, setVisibleRepositoryCount] = useState(
    BITBUCKET_INITIAL_VISIBLE_REPOSITORIES
  );
  const [loadedRepositories, setLoadedRepositories] = useState<
    BitbucketStatus['repositoryCache']['repositories']
  >([]);
  const [requestedOffset, setRequestedOffset] = useState<number | null>(null);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const repositoryListId = useId();
  const previousValidation = useRef(status.lastValidatedAt);
  const queryKeys = getBitbucketIntegrationQueryKeys(trpc, organizationId);
  const repositoryQueryKey = queryKeys.repositories;
  const cache = status.repositoryCache;
  const embeddedRepositories = cache.repositories;
  const usesEmbeddedRepositories = embeddedRepositories.length > 0;
  const totalRepositoryCount = cache.totalCount ?? embeddedRepositories.length;
  const canPageFromServer =
    !usesEmbeddedRepositories && cache.status === 'available' && totalRepositoryCount > 0;
  const repositoryPageQuery = useQuery({
    ...trpc.organizations.bitbucket.listCachedRepositories.queryOptions({
      organizationId,
      offset: requestedOffset ?? 0,
      limit: BITBUCKET_REPOSITORY_PAGE_SIZE,
    }),
    enabled: canPageFromServer,
  });
  const activePageOffset = requestedOffset ?? 0;
  const pageStatus = repositoryPageQuery.data?.status;
  const pageUnavailableStatus =
    !usesEmbeddedRepositories && pageStatus && pageStatus !== 'available' ? pageStatus : null;
  const repositoryPageFailed =
    !usesEmbeddedRepositories && repositoryPageQuery.isError && !pageUnavailableStatus;
  const sourceRepositories = usesEmbeddedRepositories
    ? embeddedRepositories
    : pageUnavailableStatus
      ? []
      : loadedRepositories;
  const visibleRepositories = sourceRepositories.slice(0, visibleRepositoryCount);
  const hasMoreRepositories = visibleRepositories.length < totalRepositoryCount;
  const hasLoadedMore =
    hasMoreRepositories &&
    (usesEmbeddedRepositories ||
      nextOffset !== null ||
      visibleRepositories.length < loadedRepositories.length);
  const canCollapse =
    visibleRepositories.length > BITBUCKET_INITIAL_VISIBLE_REPOSITORIES &&
    totalRepositoryCount > BITBUCKET_INITIAL_VISIBLE_REPOSITORIES;
  const isInitialPageLoading =
    canPageFromServer &&
    repositoryPageQuery.isFetching &&
    visibleRepositories.length === 0 &&
    !repositoryPageFailed &&
    !pageUnavailableStatus;

  useEffect(() => {
    const page = repositoryPageQuery.data;
    if (!page) return;
    if (page.status === 'available') {
      setLoadedRepositories(previous => {
        const base = activePageOffset === 0 ? [] : previous;
        const existingIds = new Set(base.map(repository => repository.id));
        return [...base, ...page.items.filter(repository => !existingIds.has(repository.id))];
      });
      setNextOffset(page.nextOffset);
      setVisibleRepositoryCount(count =>
        Math.max(count, Math.min(activePageOffset + page.items.length, totalRepositoryCount))
      );
    } else {
      setLoadedRepositories([]);
      setNextOffset(null);
    }
  }, [activePageOffset, repositoryPageQuery.data, totalRepositoryCount]);

  useEffect(() => {
    if (previousValidation.current === status.lastValidatedAt) return;
    previousValidation.current = status.lastValidatedAt;
    setRefreshFeedback(null);
  }, [status.lastValidatedAt]);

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
          'readiness',
          'cachedRepositories',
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
              Repository cache
              {cache.status === 'available' &&
                !pageUnavailableStatus &&
                ` (${totalRepositoryCount})`}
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
        ) : (
          <div className="space-y-3">
            {pageUnavailableStatus && (
              <Alert>
                <AlertCircle />
                <AlertTitle>Cached repositories are unavailable</AlertTitle>
                <AlertDescription>
                  <p>
                    {pageUnavailableStatus === 'uninitialized'
                      ? 'The repository cache is no longer initialized. Refresh repositories to reload it.'
                      : 'Bitbucket is no longer connected. Reconnect the workspace or refresh repositories to reload the cache.'}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={repositoryPageQuery.isFetching}
                    onClick={() => void repositoryPageQuery.refetch()}
                  >
                    Try again
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            {isInitialPageLoading && (
              <p className="text-muted-foreground text-sm" role="status">
                Loading cached repositories...
              </p>
            )}
            {repositoryPageFailed && (
              <Alert>
                <AlertCircle />
                <AlertTitle>Couldn&apos;t load cached repositories</AlertTitle>
                <AlertDescription>
                  <p>
                    {repositoryPageQuery.error?.message ??
                      'An error occurred while loading cached repositories.'}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={repositoryPageQuery.isFetching}
                    onClick={() => void repositoryPageQuery.refetch()}
                  >
                    Try again
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            {visibleRepositories.length > 0 && (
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
            )}
            {((hasLoadedMore && !repositoryPageFailed && !pageUnavailableStatus) ||
              canCollapse) && (
              <div className="flex flex-wrap items-center gap-2">
                {hasLoadedMore && !repositoryPageFailed && !pageUnavailableStatus && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-expanded="false"
                    aria-controls={repositoryListId}
                    disabled={repositoryPageQuery.isFetching}
                    onClick={() => {
                      if (
                        !usesEmbeddedRepositories &&
                        nextOffset !== null &&
                        visibleRepositories.length >= loadedRepositories.length
                      ) {
                        setRequestedOffset(nextOffset);
                        return;
                      }
                      setVisibleRepositoryCount(count =>
                        Math.min(count + BITBUCKET_REPOSITORY_PAGE_SIZE, totalRepositoryCount)
                      );
                    }}
                  >
                    +{totalRepositoryCount - visibleRepositories.length} more
                  </Button>
                )}
                {canCollapse && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-expanded="true"
                    aria-controls={repositoryListId}
                    onClick={() =>
                      setVisibleRepositoryCount(BITBUCKET_INITIAL_VISIBLE_REPOSITORIES)
                    }
                  >
                    Show less
                  </Button>
                )}
              </div>
            )}
            {visibleRepositories.length > 0 &&
              totalRepositoryCount > visibleRepositories.length && (
                <p className="text-muted-foreground text-xs">
                  Showing {visibleRepositories.length} of {totalRepositoryCount} cached
                  repositories.
                </p>
              )}
          </div>
        )}
      </section>
    </>
  );
}
