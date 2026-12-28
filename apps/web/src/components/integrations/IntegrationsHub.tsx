'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, Plug, RefreshCw, Search, X } from 'lucide-react';
import {
  PlatformCard,
  type GitHubIdentityStatus,
} from '@/app/(app)/organizations/[id]/integrations/components/PlatformCard';
import {
  buildPlatforms,
  getPlatformDefinitionCountForOwner,
  type Platform,
} from '@/lib/integrations/platform-definitions';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useTRPC } from '@/lib/trpc/utils';
import { getQueryErrorCode, NON_RETRYABLE_QUERY_ERROR_CODES } from '@/lib/trpc/query-error';
import { cn } from '@/lib/utils';

type IntegrationsHubProps = {
  organizationId?: string;
};

type StatusFilter = 'all' | 'connected' | 'available';

const STATUS_FILTER_OPTIONS: readonly { value: StatusFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'connected', label: 'Connected' },
  { value: 'available', label: 'Available' },
];

function filterPlatforms(
  platforms: Platform[],
  searchQuery: string,
  statusFilter: StatusFilter
): Platform[] {
  const query = searchQuery.trim().toLowerCase();

  return platforms.filter(platform => {
    if (query && !platform.name.toLowerCase().includes(query)) {
      return false;
    }
    if (statusFilter === 'connected') {
      return platform.status === 'installed';
    }
    if (statusFilter === 'available') {
      return platform.enabled && platform.status === 'not_installed';
    }
    return true;
  });
}

function getErrorContent(code: string | undefined, organizationId?: string) {
  if (code === 'UNAUTHORIZED') {
    return {
      title: 'Sign in to view integrations',
      description:
        'Your session has expired. Sign in again, then reopen this page to review your integrations.',
    };
  }
  if (code === 'FORBIDDEN') {
    return {
      title: 'You don’t have access to integrations',
      description: organizationId
        ? 'Your account doesn’t have permission to view integrations for this organization. Ask an organization admin to update your access.'
        : 'Your account doesn’t have permission to view integrations. Check that you’re signed in with the right account.',
    };
  }
  if (code === 'NOT_FOUND') {
    return {
      title: 'Integrations could not be found',
      description: organizationId
        ? 'This organization could not be found. Open it again from your dashboard and try again.'
        : 'Integrations could not be found for this account. Reload the page or contact support if this continues.',
    };
  }
  if (code === 'BAD_REQUEST') {
    return {
      title: 'Integration request could not be completed',
      description: 'The page requested invalid integration details. Reload the page and try again.',
    };
  }
  if (code === 'METHOD_NOT_SUPPORTED') {
    return {
      title: 'Integrations could not be loaded',
      description:
        'Integrations are not available in this environment. Contact support if this continues.',
    };
  }
  if (code === 'PAYLOAD_TOO_LARGE') {
    return {
      title: 'Integrations response could not be loaded',
      description:
        'The integration status was too large to display. Reload the page and try again.',
    };
  }
  return {
    title: 'Unable to load integrations',
    description: 'We could not load your integration status. Check your connection and try again.',
  };
}

function PlatformCardSkeleton() {
  return (
    <Card
      data-slot="platform-card-skeleton"
      aria-hidden="true"
      className="flex flex-col justify-between"
    >
      <CardHeader>
        <div className="flex items-start gap-3">
          <Skeleton className="size-10 shrink-0 rounded-lg" />
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-5 w-20 rounded-full" />
            </div>
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-4/5" />
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <Skeleton className="h-control-default w-full rounded-md" />
      </CardContent>
    </Card>
  );
}

function IntegrationsErrorState({
  organizationId,
  errorCode,
  isRetrying,
  onRetry,
}: {
  organizationId?: string;
  errorCode?: string;
  isRetrying: boolean;
  onRetry: () => void;
}) {
  const retryable = !NON_RETRYABLE_QUERY_ERROR_CODES.has(errorCode ?? '');
  const { title, description } = getErrorContent(retryable ? undefined : errorCode, organizationId);

  return (
    <div
      role="alert"
      className="border-status-destructive-border bg-status-destructive-surface text-status-destructive flex flex-col gap-4 rounded-xl border p-4 sm:p-6"
    >
      <div className="flex items-start gap-3">
        <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <div className="flex min-w-0 flex-col gap-1">
          <h2 className="type-heading text-status-destructive">{title}</h2>
          <p className="type-body text-status-destructive">{description}</p>
        </div>
      </div>
      {retryable && (
        <div>
          <Button
            type="button"
            className="relative min-h-control-touch w-full sm:min-h-9 sm:w-auto sm:after:absolute sm:after:inset-x-0 sm:after:-inset-y-1 sm:after:content-['']"
            onClick={onRetry}
            disabled={isRetrying}
            aria-busy={isRetrying || undefined}
          >
            <RefreshCw
              aria-hidden="true"
              className={isRetrying ? 'motion-safe:animate-spin' : undefined}
            />
            {isRetrying ? 'Retrying…' : 'Retry'}
          </Button>
        </div>
      )}
    </div>
  );
}

export function IntegrationsHub({ organizationId }: IntegrationsHubProps) {
  const router = useRouter();
  const trpc = useTRPC();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const input = organizationId ? { organizationId } : undefined;

  const installationStatusesQuery = useQuery(
    trpc.platformIntegrations.listSetupStatus.queryOptions(input)
  );
  const githubAuthorizationQuery = useQuery({
    ...trpc.githubApps.getUserAuthorization.queryOptions(),
    enabled: !organizationId,
  });

  const isLoading = installationStatusesQuery.isLoading;

  if (isLoading) {
    const skeletonCount = getPlatformDefinitionCountForOwner(organizationId);
    return (
      <div
        className="grid gap-6 md:grid-cols-2 lg:grid-cols-3"
        role="status"
        aria-busy="true"
        aria-live="polite"
      >
        <span className="sr-only">
          {organizationId ? 'Loading organization integrations…' : 'Loading integrations…'}
        </span>
        {Array.from({ length: skeletonCount }, (_, index) => (
          <PlatformCardSkeleton key={index} />
        ))}
      </div>
    );
  }

  const failedErrors: unknown[] = [];
  if (installationStatusesQuery.isError) failedErrors.push(installationStatusesQuery.error);
  if (!organizationId && githubAuthorizationQuery.isError) {
    failedErrors.push(githubAuthorizationQuery.error);
  }

  if (failedErrors.length > 0) {
    const failedErrorCodes = failedErrors.map(getQueryErrorCode);
    const errorCode =
      failedErrorCodes.find(
        code => code !== undefined && NON_RETRYABLE_QUERY_ERROR_CODES.has(code)
      ) ?? failedErrorCodes.find(Boolean);
    const isRetrying =
      (installationStatusesQuery.isError && installationStatusesQuery.isFetching) ||
      (!organizationId && githubAuthorizationQuery.isError && githubAuthorizationQuery.isFetching);

    const handleRetry = () => {
      if (installationStatusesQuery.isError) void installationStatusesQuery.refetch();
      if (!organizationId && githubAuthorizationQuery.isError) {
        void githubAuthorizationQuery.refetch();
      }
    };

    return (
      <IntegrationsErrorState
        organizationId={organizationId}
        errorCode={errorCode}
        isRetrying={Boolean(isRetrying)}
        onRetry={handleRetry}
      />
    );
  }

  const platforms = buildPlatforms(installationStatusesQuery.data ?? [], organizationId);

  if (platforms.length === 0) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-2 p-8 text-center">
          <div
            className="bg-surface-inset text-muted-foreground mb-2 flex size-10 items-center justify-center rounded-lg border border-border"
            aria-hidden="true"
          >
            <Plug className="size-5" />
          </div>
          <h2 className="type-heading text-foreground">No integrations available</h2>
          <p className="type-body text-muted-foreground max-w-md">
            {organizationId
              ? 'No integrations are available for this organization yet. Check back soon or ask an organization admin to enable one.'
              : 'No integrations are available for your account yet. Check back soon for new connections.'}
          </p>
        </CardContent>
      </Card>
    );
  }

  const handleNavigate = (platformId: string) => {
    const platform = platforms.find(p => p.id === platformId);
    if (platform?.route) {
      router.push(platform.route);
    }
  };

  const filteredPlatforms = filterPlatforms(platforms, searchQuery, statusFilter);

  const clearSearch = () => {
    setSearchQuery('');
    searchInputRef.current?.focus();
  };

  const clearFilters = () => {
    setSearchQuery('');
    setStatusFilter('all');
    searchInputRef.current?.focus();
  };

  const githubIdentityStatus: GitHubIdentityStatus | undefined = organizationId
    ? undefined
    : githubAuthorizationQuery.data?.connected
      ? 'connected'
      : githubAuthorizationQuery.data?.revoked
        ? 'revoked'
        : undefined;

  return (
    <div className="flex flex-col gap-6">
      <section
        aria-label="Filter integrations"
        className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between"
      >
        <div className="flex min-w-0 flex-col gap-1.5 md:w-72">
          <label htmlFor="integrations-search" className="type-label text-muted-foreground">
            Search providers
          </label>
          <div className="relative">
            <Search
              className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
              aria-hidden="true"
            />
            <Input
              ref={searchInputRef}
              id="integrations-search"
              type="search"
              value={searchQuery}
              onChange={event => setSearchQuery(event.target.value)}
              placeholder="Search by provider name"
              autoComplete="off"
              className="min-h-control-touch pr-12 pl-9 [&::-webkit-search-cancel-button]:appearance-none"
            />
            {searchQuery ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={clearSearch}
                className="text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:ring-ring/50 absolute top-1/2 right-0.5 inline-flex size-control-touch -translate-y-1/2 items-center justify-center rounded-md transition-colors motion-reduce:transition-none focus-visible:ring-[3px] focus-visible:outline-none sm:size-control-default sm:before:absolute sm:before:-inset-1 sm:before:content-['']"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>
        <div className="flex min-w-0 flex-col gap-1.5 md:pt-2">
          <span id="integrations-status-label" className="type-label text-muted-foreground">
            Status
          </span>
          <div
            role="group"
            aria-labelledby="integrations-status-label"
            className="bg-surface-overlay grid min-h-control-touch w-full grid-cols-3 gap-0.5 rounded-lg border border-border p-0.5 sm:min-h-9 sm:p-1 md:inline-flex md:w-auto"
          >
            {STATUS_FILTER_OPTIONS.map(option => {
              const selected = statusFilter === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setStatusFilter(option.value)}
                  className={cn(
                    "type-label relative flex min-h-control-touch min-w-0 cursor-pointer items-center justify-center rounded-md px-3 whitespace-nowrap transition-colors motion-reduce:transition-none focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none sm:h-full sm:min-h-0 sm:after:absolute sm:after:inset-x-0 sm:after:-inset-y-2 sm:after:content-[''] md:px-4",
                    selected
                      ? 'bg-surface-selected text-foreground'
                      : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground'
                  )}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>
      </section>

      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {filteredPlatforms.length} of {platforms.length} integrations shown
      </p>

      {filteredPlatforms.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 p-8 text-center">
            <div
              className="bg-surface-inset text-muted-foreground flex size-10 items-center justify-center rounded-lg border border-border"
              aria-hidden="true"
            >
              <Search className="size-5" />
            </div>
            <div className="flex flex-col gap-1">
              <h2 className="type-heading text-foreground">No matching integrations</h2>
              <p className="type-body text-muted-foreground max-w-md">
                No providers match your search and status filters. Try another provider name or
                reset the filters to see all available integrations.
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              className="relative min-h-control-touch sm:min-h-9 sm:after:absolute sm:after:inset-x-0 sm:after:-inset-y-1 sm:after:content-['']"
              onClick={clearFilters}
            >
              Clear search and filters
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
          {filteredPlatforms.map(platform => (
            <PlatformCard
              key={platform.id}
              platform={platform}
              githubIdentityStatus={platform.id === 'github' ? githubIdentityStatus : undefined}
              onNavigate={handleNavigate}
            />
          ))}
        </div>
      )}
    </div>
  );
}
