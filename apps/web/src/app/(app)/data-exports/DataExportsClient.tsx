'use client';

import {
  type InfiniteData,
  type QueryKey,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { format } from 'date-fns';
import { AlertCircle, Download, Loader2, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { LANDING_URL } from '@kilocode/web-shared/lib/constants';
import { USER_DATA_EXPORT_ARCHIVE_FILENAME } from '@kilocode/uts-contracts';
import { formatBytes } from '@/lib/kiloclaw/instance-display';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';
import {
  canReuseDownloadCodeChallenge,
  findActiveExport,
  findReadyExport,
  getDisplayStatus,
  hasActiveExports,
  isActiveUserExportStatus,
  isFreshPolledExports,
  mergePolledExportsPage,
  pollActiveExports,
  USER_EXPORTS_POLL_INTERVAL_MS,
  USER_EXPORT_STATUS_COPY,
  type DownloadCodeChallenge,
  type ExportableOrganization,
  type PolledActiveExports,
  type UserExport,
  type UserExportsList,
  type UserExportDisplayStatus,
} from './data-export-contract';
import { DownloadCodeDialog } from './DownloadCodeDialog';

type BadgeVariant = React.ComponentProps<typeof Badge>['variant'];

const SUPPORT_URL = `${LANDING_URL}/support`;

/** Inline prose links inherit muted description text, so they need explicit affordance. */
const PROSE_LINK_CLASS = 'text-primary underline underline-offset-4';

const STATUS_BADGE_VARIANT: Record<UserExportDisplayStatus, BadgeVariant> = {
  queued: 'secondary',
  processing: 'beta',
  ready: 'new',
  failed: 'destructive',
  expired: 'outline',
};

function formatExportTimestamp(isoTimestamp: string): string {
  return format(new Date(isoTimestamp), 'MMM d, yyyy HH:mm');
}

/** Start a browser download without navigating away from this page. */
function triggerBrowserDownload(url: string) {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = USER_DATA_EXPORT_ARCHIVE_FILENAME;
  anchor.rel = 'noopener noreferrer';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

function getExportDetailItems(record: UserExport, displayStatus: UserExportDisplayStatus) {
  const items: string[] = [];
  if (displayStatus === 'ready' && record.sizeBytes !== null) {
    items.push(`Size ${formatBytes(record.sizeBytes)}`);
  }
  if (record.completedAt && displayStatus !== 'queued' && displayStatus !== 'processing') {
    items.push(`Completed ${formatExportTimestamp(record.completedAt)}`);
  }
  if (displayStatus === 'ready' && record.expiresAt) {
    items.push(`Download available until ${formatExportTimestamp(record.expiresAt)}`);
  }
  if (displayStatus === 'expired' && record.expiresAt) {
    items.push(`Expired ${formatExportTimestamp(record.expiresAt)}`);
  }
  return items;
}

export function DataExportsClient() {
  const trpc = useTRPC();
  const trpcClient = useRawTRPCClient();
  const queryClient = useQueryClient();
  const listQueryKey = useMemo(() => trpc.userExports.list.queryKey(), [trpc]);

  const listQuery = useInfiniteQuery({
    queryKey: listQueryKey,
    queryFn: ({ pageParam, signal }) =>
      trpcClient.userExports.list.query(pageParam ? { cursor: pageParam } : undefined, { signal }),
    initialPageParam: null as string | null,
    getNextPageParam: page => page.nextCursor ?? undefined,
  });

  // Empty for anyone who is not an owner or admin somewhere, which is what hides the
  // organization section entirely rather than showing a control that always fails.
  const organizationsQuery = useQuery(trpc.userExports.exportableOrganizations.queryOptions());

  const requestMutation = useMutation(
    trpc.userExports.request.mutationOptions({
      onSuccess: async result => {
        if (result.status === 'ready') {
          toast.info('Your latest export is already ready to download.');
        } else {
          toast.success('Export requested', {
            description: "We'll email you when it's ready to download.",
          });
        }
        await queryClient.resetQueries({ queryKey: listQueryKey });
      },
      onError: error => {
        toast.error('Export request failed', {
          description:
            error.data?.code === 'TOO_MANY_REQUESTS'
              ? error.message
              : 'The export could not be requested. Wait a moment and try again.',
        });
      },
    })
  );

  const requestOrganizationMutation = useMutation(
    trpc.userExports.requestOrganization.mutationOptions({
      onSuccess: async result => {
        if (result.status === 'ready') {
          toast.info('This organization export is already ready to download.');
        } else {
          toast.success('Organization export requested', {
            description: "We'll email you when it's ready to download.",
          });
        }
        await queryClient.resetQueries({ queryKey: listQueryKey });
      },
      onError: error => {
        toast.error('Export request failed', {
          description:
            error.data?.code === 'TOO_MANY_REQUESTS' || error.data?.code === 'UNAUTHORIZED'
              ? error.message
              : 'The export could not be requested. Wait a moment and try again.',
        });
      },
    })
  );

  // Downloading is a two-step step-up: mail a single-use code, then redeem it for
  // one signed URL. A held session alone cannot reach the artifact.
  const [challenge, setChallenge] = useState<DownloadCodeChallenge | null>(null);
  const [isDownloadCodeDialogOpen, setIsDownloadCodeDialogOpen] = useState(false);
  const requestCodeMutation = useMutation(
    trpc.userExports.requestDownloadCode.mutationOptions({
      onSuccess: (result, variables) => {
        setChallenge({
          exportId: variables.exportId,
          challengeId: result.challengeId,
          expiresAt: Date.parse(result.expiresAt),
        });
        setIsDownloadCodeDialogOpen(true);
      },
      onError: error => {
        toast.error('Download code could not be sent', {
          description:
            error.data?.code === 'TOO_MANY_REQUESTS' || error.data?.code === 'PRECONDITION_FAILED'
              ? error.message
              : 'Try again. If the export has expired, request a new one.',
        });
      },
    })
  );

  const exports = useMemo(
    () => listQuery.data?.pages.flatMap(page => page.exports),
    [listQuery.data]
  );
  const [now, setNow] = useState(() => new Date());

  // A ready export expires locally; advance the clock when the nearest deadline
  // passes instead of refetching every loaded history page.
  useEffect(() => {
    const currentMs = Date.now();
    const renderedMs = now.getTime();
    let nextExpiryMs: number | undefined;
    for (const record of exports ?? []) {
      if (record.status !== 'ready' || record.expiresAt === null) continue;
      const expiresAtMs = Date.parse(record.expiresAt);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= renderedMs) continue;
      if (nextExpiryMs === undefined || expiresAtMs < nextExpiryMs) {
        nextExpiryMs = expiresAtMs;
      }
    }
    if (nextExpiryMs === undefined) return;
    if (nextExpiryMs <= currentMs) {
      setNow(new Date());
      return;
    }
    const delay = Math.min(2_147_483_647, nextExpiryMs - currentMs);
    const timeout = setTimeout(() => setNow(new Date()), delay);
    return () => clearTimeout(timeout);
  }, [exports, now]);

  const organizations: ExportableOrganization[] = organizationsQuery.data?.organizations ?? [];
  const personalActiveExport = findActiveExport(exports, null);
  const personalReadyExport = findReadyExport(exports, null, now);
  const personalActiveCopy = personalActiveExport
    ? USER_EXPORT_STATUS_COPY[getDisplayStatus(personalActiveExport, now)]
    : null;
  // A ready/downloadable export must not block requesting a new one — only disable
  // while a request is in flight, the list is refetching, or an export is actively
  // generating. The re-request throttle is enforced server-side.
  const requestDisabled =
    requestMutation.isPending || listQuery.isRefetching || Boolean(personalActiveExport);

  function startDownload(exportId: string) {
    if (canReuseDownloadCodeChallenge(challenge, exportId)) {
      setIsDownloadCodeDialogOpen(true);
      return;
    }
    requestCodeMutation.mutate({ exportId });
  }

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Request a new data export</CardTitle>
          <CardDescription className="flex flex-col gap-3">
            <span className="block">
              For a limited time, you can use this feature to request an export of your data that
              may have been affected as part of{' '}
              <a
                className={PROSE_LINK_CLASS}
                href="https://www.metabase.com/blog/security-update"
                rel="noopener noreferrer"
                target="_blank"
              >
                Metabase’s security incident
              </a>{' '}
              from your account creation date to Aug. 2 @ 20:40 UTC and can be linked to a user or
              organization.
            </span>
            <span className="block">
              We are making this feature available as part of our commitment to transparency. We
              want to reiterate that investigations are ongoing. Should new information arise, we
              will contact users directly in accordance with our legal obligations.
            </span>
            <span className="block">
              As always, Anaconda offers a process for users to request deletion of their Kilo
              account and its data. You can submit your request at{' '}
              <a
                className={PROSE_LINK_CLASS}
                href={SUPPORT_URL}
                rel="noopener noreferrer"
                target="_blank"
              >
                kilo.ai/support
              </a>{' '}
              or go to the button at the bottom of the page.
            </span>
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col items-start gap-3">
          <Button
            onClick={() => requestMutation.mutate()}
            disabled={requestDisabled}
            aria-describedby={personalActiveCopy ? 'data-exports-active-hint' : undefined}
          >
            {requestMutation.isPending ? (
              <>
                <Loader2 className="animate-spin" />
                Requesting export...
              </>
            ) : (
              'Request export'
            )}
          </Button>
          {personalActiveCopy && (
            <p id="data-exports-active-hint" className="text-muted-foreground text-sm">
              An export is already {personalActiveCopy.label.toLowerCase()}. You can request another
              export when it finishes.
            </p>
          )}
          {!personalActiveCopy && personalReadyExport && (
            <p className="text-muted-foreground text-sm">
              Your latest export is ready. Download it from Export history below.
            </p>
          )}
        </CardContent>
      </Card>

      {organizations.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Organization exports</CardTitle>
            <CardDescription>
              An organization export covers the work its members did in the organization. It does
              not include their personal activity outside it. Only owners and admins can request
              one, and each organization can have one export at a time.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {organizations.map(organization => (
              <OrganizationExportRow
                key={organization.id}
                organization={organization}
                activeExport={findActiveExport(exports, organization.id)}
                readyExport={findReadyExport(exports, organization.id, now)}
                now={now}
                isPending={
                  requestOrganizationMutation.isPending &&
                  requestOrganizationMutation.variables?.organizationId === organization.id
                }
                isBusy={requestOrganizationMutation.isPending || listQuery.isRefetching}
                onRequest={() =>
                  requestOrganizationMutation.mutate({ organizationId: organization.id })
                }
              />
            ))}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Export history</CardTitle>
          <CardDescription>Your recent data exports.</CardDescription>
        </CardHeader>
        <CardContent>
          {listQuery.isPending ? (
            <div role="status" aria-busy="true" className="flex flex-col gap-4">
              <span className="sr-only">Loading exports...</span>
              {[0, 1, 2].map(index => (
                <div key={index} className="flex flex-col gap-2">
                  <Skeleton className="h-4 w-40" />
                  <Skeleton className="h-3 w-full max-w-72" />
                </div>
              ))}
            </div>
          ) : listQuery.isError ? (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertTitle>Exports could not be loaded</AlertTitle>
              <AlertDescription>
                <p>Check your connection and try again.</p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void listQuery.refetch()}
                  disabled={listQuery.isRefetching}
                >
                  {listQuery.isRefetching ? (
                    <>
                      <Loader2 className="animate-spin" />
                      Retrying...
                    </>
                  ) : (
                    <>
                      <RefreshCw />
                      Retry
                    </>
                  )}
                </Button>
              </AlertDescription>
            </Alert>
          ) : !exports || exports.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No exports yet. Request an export to download a copy of your data.
            </p>
          ) : (
            <ul className="divide-border divide-y">
              {exports.map(record => (
                <ExportHistoryRow
                  key={record.id}
                  record={record}
                  now={now}
                  isPreparingThisDownload={
                    requestCodeMutation.isPending &&
                    requestCodeMutation.variables?.exportId === record.id
                  }
                  onDownload={() => startDownload(record.id)}
                />
              ))}
            </ul>
          )}
          {listQuery.hasNextPage && (
            <Button
              className="mt-4"
              variant="outline"
              size="sm"
              onClick={() => void listQuery.fetchNextPage()}
              disabled={listQuery.isFetchingNextPage}
            >
              {listQuery.isFetchingNextPage ? (
                <>
                  <Loader2 className="animate-spin" />
                  Loading more...
                </>
              ) : (
                'Load more'
              )}
            </Button>
          )}
        </CardContent>
      </Card>

      {hasActiveExports(exports) && listQuery.data && exports && (
        <ActiveExportsPoller
          listQueryKey={listQueryKey}
          initialPage={listQuery.data.pages[0]}
          initialDataUpdatedAt={listQuery.dataUpdatedAt}
          activeExportIds={exports
            .filter(record => isActiveUserExportStatus(record.status))
            .map(record => record.id)}
        />
      )}

      <DownloadCodeDialog
        challenge={challenge}
        open={isDownloadCodeDialogOpen}
        isResending={requestCodeMutation.isPending}
        onResend={() => {
          if (challenge) requestCodeMutation.mutate({ exportId: challenge.exportId });
        }}
        onClose={() => setIsDownloadCodeDialogOpen(false)}
        onVerified={downloadUrl => {
          setChallenge(null);
          triggerBrowserDownload(downloadUrl);
        }}
      />
    </div>
  );
}

type OrganizationExportRowProps = {
  organization: ExportableOrganization;
  activeExport: UserExport | undefined;
  readyExport: UserExport | undefined;
  now: Date;
  isPending: boolean;
  isBusy: boolean;
  onRequest: () => void;
};

function OrganizationExportRow({
  organization,
  activeExport,
  readyExport,
  now,
  isPending,
  isBusy,
  onRequest,
}: OrganizationExportRowProps) {
  const activeCopy = activeExport
    ? USER_EXPORT_STATUS_COPY[getDisplayStatus(activeExport, now)]
    : null;
  const hintId = `data-exports-org-hint-${organization.id}`;
  const hint = activeCopy
    ? `An export is already ${activeCopy.label.toLowerCase()}. Another can be requested when it finishes.`
    : readyExport
      ? 'The latest export is ready. Download it from Export history below.'
      : null;

  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="flex min-w-0 flex-col gap-1">
        <p className="truncate text-sm font-medium">{organization.name}</p>
        {hint && (
          <p id={hintId} className="text-muted-foreground text-sm">
            {hint}
          </p>
        )}
      </div>
      <Button
        className="shrink-0"
        onClick={onRequest}
        disabled={isBusy || Boolean(activeExport)}
        aria-describedby={hint ? hintId : undefined}
        aria-label={`Request organization export for ${organization.name}`}
      >
        {isPending ? (
          <>
            <Loader2 className="animate-spin" />
            Requesting export...
          </>
        ) : (
          'Request export'
        )}
      </Button>
    </div>
  );
}

type ExportHistoryRowProps = {
  record: UserExport;
  now: Date;
  isPreparingThisDownload: boolean;
  onDownload: () => void;
};

function ExportHistoryRow({
  record,
  now,
  isPreparingThisDownload,
  onDownload,
}: ExportHistoryRowProps) {
  const displayStatus = getDisplayStatus(record, now);
  const copy = USER_EXPORT_STATUS_COPY[displayStatus];
  const requestedLabel = formatExportTimestamp(record.requestedAt);
  const detailItems = getExportDetailItems(record, displayStatus);

  return (
    <li className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={STATUS_BADGE_VARIANT[displayStatus]}>{copy.label}</Badge>
          {/* Personal and organization exports share one history list, so each row has
              to say which it is. The name can be null if the organization was deleted
              after the export was requested. */}
          <Badge variant="outline">
            {record.subjectType === 'organization'
              ? (record.organizationName ?? 'Organization')
              : 'Personal'}
          </Badge>
          <span className="text-muted-foreground text-sm">Requested {requestedLabel}</span>
        </div>
        <p role="status" aria-live="polite" className="text-sm">
          {copy.description}
          {displayStatus === 'failed' && record.failureMessage ? ` ${record.failureMessage}` : ''}
        </p>
        {detailItems.length > 0 && (
          <p className="text-muted-foreground text-xs tabular-nums">{detailItems.join(' · ')}</p>
        )}
      </div>
      <div className="shrink-0">
        {(displayStatus === 'ready' || displayStatus === 'expired') && (
          <DownloadExportButton
            isExpired={displayStatus === 'expired'}
            isPreparingThisDownload={isPreparingThisDownload}
            requestedLabel={requestedLabel}
            onDownload={onDownload}
          />
        )}
      </div>
    </li>
  );
}

type ActiveExportsPollerProps = {
  listQueryKey: QueryKey;
  initialPage: UserExportsList;
  initialDataUpdatedAt: number;
  activeExportIds: string[];
};

/**
 * Polls page 1 while an export is active and folds the result into every
 * loaded history page, so background status checks normally never refetch
 * page 2..N. Active exports that fell off page 1 are reconciled by a bounded
 * scan of later pages so their status can still transition or drop out once
 * no longer visible.
 */
function ActiveExportsPoller({
  listQueryKey,
  initialPage,
  initialDataUpdatedAt,
  activeExportIds,
}: ActiveExportsPollerProps) {
  const trpcClient = useRawTRPCClient();
  const queryClient = useQueryClient();
  const activeExportIdsRef = useRef(activeExportIds);
  activeExportIdsRef.current = activeExportIds;
  const pollQueryKey = useMemo(() => [...listQueryKey, 'active-poll'], [listQueryKey]);
  const initialPollData = useMemo<PolledActiveExports>(
    () => ({
      page: initialPage,
      reconciliation: { records: [], missingIds: [] },
    }),
    [initialPage]
  );
  const pollQuery = useQuery({
    queryKey: pollQueryKey,
    queryFn: ({ signal }): Promise<PolledActiveExports> =>
      pollActiveExports(
        activeExportIdsRef.current,
        cursor => trpcClient.userExports.list.query(cursor ? { cursor } : undefined, { signal }),
        async exportIds =>
          (await trpcClient.userExports.statuses.query({ exportIds: [...exportIds] }, { signal }))
            .exports
      ),
    initialData: initialPollData,
    initialDataUpdatedAt,
    staleTime: USER_EXPORTS_POLL_INTERVAL_MS,
    refetchInterval: USER_EXPORTS_POLL_INTERVAL_MS,
    gcTime: 0,
  });

  // Never retain reconciliation state after the poller unmounts: a stale
  // `missingIds` cache entry would otherwise delete a re-fetched active export
  // on remount before a fresh poll runs.
  useEffect(() => {
    return () => {
      queryClient.removeQueries({ queryKey: pollQueryKey, exact: true });
    };
  }, [pollQueryKey, queryClient]);

  useEffect(() => {
    const polled = pollQuery.data;
    if (!polled) return;
    if (!isFreshPolledExports(pollQuery.dataUpdatedAt, initialDataUpdatedAt)) return;
    if (
      polled.page === initialPage &&
      polled.reconciliation.records.length === 0 &&
      polled.reconciliation.missingIds.length === 0
    ) {
      return;
    }
    queryClient.setQueryData<InfiniteData<UserExportsList, string | null>>(
      listQueryKey,
      current => {
        if (!current) return current;
        const pages = mergePolledExportsPage(current.pages, polled.page, polled.reconciliation);
        if (pages === current.pages) return current;
        return { ...current, pages };
      }
    );
  }, [
    pollQuery.data,
    pollQuery.dataUpdatedAt,
    initialDataUpdatedAt,
    initialPage,
    queryClient,
    listQueryKey,
  ]);

  return null;
}

type DownloadExportButtonProps = {
  isExpired: boolean;
  isPreparingThisDownload: boolean;
  requestedLabel: string;
  onDownload: () => void;
};

function DownloadExportButton({
  isExpired,
  isPreparingThisDownload,
  requestedLabel,
  onDownload,
}: DownloadExportButtonProps) {
  const button = (
    <Button
      size="sm"
      onClick={onDownload}
      disabled={isExpired || isPreparingThisDownload}
      aria-label={
        isExpired
          ? `Download expired for export requested ${requestedLabel}`
          : `Download export requested ${requestedLabel}`
      }
    >
      {isPreparingThisDownload ? (
        <>
          <Loader2 className="animate-spin" />
          Sending code...
        </>
      ) : (
        <>
          <Download />
          Download
        </>
      )}
    </Button>
  );

  if (!isExpired) return button;

  return (
    <Tooltip>
      {/* A disabled button emits no pointer events, so the span wrapper keeps the tooltip hoverable
          and focusable. */}
      <TooltipTrigger asChild>
        <span className="inline-flex" tabIndex={0}>
          {button}
        </span>
      </TooltipTrigger>
      <TooltipContent>Download expired. Request a new export.</TooltipContent>
    </Tooltip>
  );
}
