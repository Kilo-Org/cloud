'use client';

import React, { use, useState, useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { format, formatDistanceToNow } from 'date-fns';
import { toast } from 'sonner';
import { getWebhookRoutes } from '@/lib/webhook-routes';
import type { EnrichedCapturedRequest } from '@/lib/webhook-agent/webhook-agent-client';
import {
  isActiveWebhookProcessStatus,
  type WebhookProcessStatus,
} from '@kilocode/worker-utils/webhook-trigger-target';
import type {
  AdminWebhookRequestSummary,
  WebhookRequestSummary,
} from '@/lib/webhook-agent/request-projection';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';

import { Button } from '@/components/ui/button';
import { CopyTextButton } from '@/components/admin/CopyEmailButton';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  ArrowLeft,
  Shell,
  Clock,
  Check,
  X,
  Copy,
  Loader2,
  AlertCircle,
  RefreshCw,
  ExternalLink,
  Inbox,
  ScrollText,
  Webhook,
} from 'lucide-react';

const WebhookRequestLogs = dynamic(
  () => import('./WebhookRequestLogs').then(mod => mod.WebhookRequestLogs),
  {
    ssr: false,
    loading: () => (
      <div className="text-muted-foreground flex items-center gap-2 text-sm">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading execution logs...
      </div>
    ),
  }
);

type WebhookRequestsContentProps = {
  params: Promise<{ triggerId: string }>;
  organizationId?: string;
  adminPathBase?: string;
  adminUserId?: string;
};

const REQUESTS_POLL_INTERVAL_MS = 10_000;

function getRequestsRefetchInterval(query: {
  state: {
    data?: readonly { processStatus: WebhookProcessStatus }[];
    error: unknown;
  };
}): number | false {
  if (query.state.error) return false;
  const requests = query.state.data;
  if (!requests || requests.length === 0) return false;
  const hasActiveRequest = requests.some(request =>
    isActiveWebhookProcessStatus(request.processStatus)
  );
  return hasActiveRequest ? REQUESTS_POLL_INTERVAL_MS : false;
}

function getRequestsRefetchOnMount(query: {
  state: {
    data?: readonly { processStatus: WebhookProcessStatus }[];
    error: unknown;
  };
}): true | 'always' {
  return getRequestsRefetchInterval(query) === false ? true : 'always';
}

/** Status badge configuration */
const STATUS_CONFIG: Record<
  WebhookProcessStatus,
  { icon: React.ComponentType<{ className?: string }>; label: string; className: string }
> = {
  captured: {
    icon: Clock,
    label: 'Captured',
    className: 'bg-yellow-500/20 text-yellow-400 border-yellow-500/30',
  },
  inprogress: {
    icon: Loader2,
    label: 'In Progress',
    className: 'bg-blue-500/20 text-blue-400 border-blue-500/30',
  },
  success: {
    icon: Check,
    label: 'Success',
    className: 'bg-green-500/20 text-green-400 border-green-500/30',
  },
  failed: { icon: X, label: 'Failed', className: 'bg-red-500/20 text-red-400 border-red-500/30' },
};

/** Map status to badge styling */
function getStatusBadge(status: WebhookProcessStatus) {
  const config = STATUS_CONFIG[status];
  if (!config) {
    return <Badge variant="secondary">{status}</Badge>;
  }
  const Icon = config.icon;
  const iconClass = status === 'inprogress' ? 'h-3 w-3 animate-spin' : 'h-3 w-3';
  return (
    <Badge className={config.className}>
      <Icon className={iconClass} />
      {config.label}
    </Badge>
  );
}

/** Format request ID to short display (first 8 chars) */
function shortId(id: string): string {
  return id.slice(0, 8);
}

/** Format timestamp for display */
function formatTimestamp(isoString: string): { absolute: string; relative: string } {
  const date = new Date(isoString);
  return {
    absolute: format(date, 'MMM d, yyyy h:mm a'),
    relative: formatDistanceToNow(date, { addSuffix: true }),
  };
}

function isAdminSummary(
  request: EnrichedCapturedRequest | AdminWebhookRequestSummary | WebhookRequestSummary
): request is AdminWebhookRequestSummary {
  return 'bodyByteLength' in request;
}

function headersForDisplay(request: EnrichedCapturedRequest | AdminWebhookRequestSummary) {
  return isAdminSummary(request)
    ? Object.fromEntries(request.headers.map(header => [header.name, header.valueMask]))
    : request.headers;
}

export function formatRequestBody(body: string): string {
  try {
    const parsed = JSON.parse(body);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return body || '(empty)';
  }
}

export function WebhookRequestDetails({
  request,
  defaultOpen = false,
  loadedDetails = null,
  detailsError = false,
  onOpenChange,
}: {
  request: EnrichedCapturedRequest | AdminWebhookRequestSummary | WebhookRequestSummary;
  defaultOpen?: boolean;
  loadedDetails?: EnrichedCapturedRequest | null;
  detailsError?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const isScheduled = request.triggerSource === 'scheduled';
  const adminSummary = isAdminSummary(request) ? request : null;
  const fullRequest = adminSummary
    ? null
    : 'headers' in request && 'body' in request
      ? (request as EnrichedCapturedRequest)
      : loadedDetails;
  const displayRequest = adminSummary ?? fullRequest;
  const formattedHeaders = useMemo(
    () =>
      isOpen && !isScheduled && displayRequest
        ? JSON.stringify(headersForDisplay(displayRequest), null, 2)
        : null,
    [isOpen, isScheduled, displayRequest]
  );
  const formattedBody = useMemo(() => {
    if (!isOpen || isScheduled || adminSummary || !fullRequest) return null;
    return formatRequestBody(fullRequest.body);
  }, [isOpen, isScheduled, adminSummary, fullRequest]);

  return (
    <details
      open={isOpen}
      className="shrink-0 overflow-auto rounded-md border p-3 open:max-h-[35%]"
      onToggle={event => {
        const open = event.currentTarget.open;
        setIsOpen(open);
        onOpenChange?.(open);
      }}
    >
      <summary className="cursor-pointer text-sm font-medium">Request details</summary>
      <div className="mt-3 space-y-4">
        {isScheduled ? (
          /* Scheduled trigger — no meaningful headers/body */
          <div className="text-muted-foreground text-sm">
            <p>
              Scheduled trigger fired at{' '}
              <span className="font-mono">
                {format(new Date(request.timestamp), 'MMM d, yyyy h:mm:ss a')}
              </span>
            </p>
            <p className="mt-1 text-xs">
              The rendered prompt sent to the bot is not currently stored.
            </p>
          </div>
        ) : !displayRequest ? (
          <p className="text-muted-foreground text-xs">
            {detailsError ? 'Failed to load request details.' : 'Loading request details...'}
          </p>
        ) : (
          <>
            {/* Headers */}
            <div>
              <p className="mb-2 text-sm font-medium">Headers</p>
              <pre tabIndex={0} className="bg-muted max-h-48 overflow-auto rounded-md p-3 text-xs">
                <code>{formattedHeaders}</code>
              </pre>
            </div>

            {/* Body */}
            <div>
              <p className="mb-2 text-sm font-medium">Body</p>
              {adminSummary ? (
                <p className="text-muted-foreground text-xs">
                  Payload body length: {adminSummary.bodyByteLength} bytes
                </p>
              ) : (
                <pre
                  tabIndex={0}
                  className="bg-muted max-h-64 overflow-auto rounded-md p-3 text-xs"
                >
                  <code>{formattedBody}</code>
                </pre>
              )}
            </div>
          </>
        )}
      </div>
    </details>
  );
}

export function WebhookRequestsContent({
  params,
  organizationId,
  adminPathBase,
  adminUserId,
}: WebhookRequestsContentProps) {
  const { triggerId } = use(params);
  const trpc = useTRPC();

  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
  const [detailsRequestId, setDetailsRequestId] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const closeRequestDialog = useCallback(() => {
    setSelectedRequestId(null);
    setDetailsRequestId(null);
  }, []);

  // Build URLs based on context
  const routes = getWebhookRoutes(organizationId);
  const isAdminView = !!adminPathBase;
  const { canViewSessions } = useAdminPermissions(isAdminView);
  const adminRoutes = adminPathBase
    ? {
        list: adminPathBase,
        edit: `${adminPathBase}/${triggerId}`,
      }
    : null;
  const listHref = adminRoutes?.list ?? routes.list;
  const editHref = adminRoutes?.edit ?? routes.edit(triggerId);

  // Resolve admin scope — org or user, null when not in admin view.
  const adminScope = !isAdminView
    ? null
    : organizationId
      ? ({ scope: 'organization', organizationId } as const)
      : adminUserId
        ? ({ scope: 'user', userId: adminUserId } as const)
        : null;

  if (isAdminView && !adminScope) {
    return (
      <div className="rounded-lg border p-6">
        <h2 className="text-lg font-semibold">Admin context missing</h2>
        <p className="text-muted-foreground mt-2">
          This page requires either an organization or user scope.
        </p>
        {adminPathBase && (
          <Button asChild className="mt-4" variant="outline" size="sm">
            <Link href={adminPathBase}>Back to admin list</Link>
          </Button>
        )}
      </div>
    );
  }

  // Fetch trigger data to get the inbound URL
  const adminTriggerQuery = useQuery({
    ...trpc.admin.webhookTriggers.get.queryOptions(
      { ...(adminScope ?? { scope: 'user', userId: '' }), triggerId },
      { enabled: !!adminScope }
    ),
  });
  const ownerTriggerQuery = useQuery({
    ...trpc.webhookTriggers.get.queryOptions(
      { triggerId, organizationId: organizationId ?? undefined },
      { enabled: !adminScope }
    ),
  });
  const triggerData = adminScope ? adminTriggerQuery.data : ownerTriggerQuery.data;
  const isLoadingTrigger = adminScope ? adminTriggerQuery.isLoading : ownerTriggerQuery.isLoading;
  const triggerError = adminScope ? adminTriggerQuery.error : ownerTriggerQuery.error;

  // Fetch requests, refreshing every 10 seconds only while at least one request
  // is still being processed. Both queries return server-side summary
  // projections; only the owner view loads raw headers and body on demand via
  // detailsQuery when non-scheduled details expand. The admin view renders
  // masked headers and body byte length from its summary, with detailsQuery
  // disabled.
  const {
    data: adminRequests,
    isLoading: isLoadingAdminRequests,
    isError: isAdminRequestsError,
    error: adminRequestsError,
    refetch: refetchAdminRequests,
  } = useQuery({
    ...trpc.admin.webhookTriggers.listRequests.queryOptions(
      adminScope
        ? { ...adminScope, triggerId, limit: 50 }
        : { scope: 'user', userId: '', triggerId, limit: 50 },
      { enabled: !!adminScope }
    ),
    refetchOnMount: getRequestsRefetchOnMount,
    refetchInterval: getRequestsRefetchInterval,
  });
  const {
    data: ownerRequests,
    isLoading: isLoadingOwnerRequests,
    isError: isOwnerRequestsError,
    error: ownerRequestsError,
    refetch: refetchOwnerRequests,
  } = useQuery({
    ...trpc.webhookTriggers.listRequestSummaries.queryOptions(
      {
        triggerId,
        organizationId: organizationId ?? undefined,
        limit: 50,
        includeLegacySessionIds: true,
      },
      { enabled: !adminScope }
    ),
    refetchOnMount: getRequestsRefetchOnMount,
    refetchInterval: getRequestsRefetchInterval,
  });
  const detailsQuery = useQuery({
    ...trpc.webhookTriggers.getRequestDetails.queryOptions(
      {
        triggerId,
        requestId: detailsRequestId ?? '00000000-0000-4000-8000-000000000001',
        organizationId: organizationId ?? undefined,
        includeLegacySessionIds: true,
      },
      { enabled: !adminScope && detailsRequestId !== null }
    ),
  });

  const adminQueryActive = !!adminScope;
  const requests = adminQueryActive ? adminRequests : ownerRequests;
  const isLoadingRequests = adminQueryActive ? isLoadingAdminRequests : isLoadingOwnerRequests;
  const isRequestsError = adminQueryActive ? isAdminRequestsError : isOwnerRequestsError;
  const requestsError = adminQueryActive ? adminRequestsError : ownerRequestsError;
  const refetchRequests = adminQueryActive ? refetchAdminRequests : refetchOwnerRequests;

  const inboundUrl =
    !isAdminView &&
    triggerData &&
    'inboundUrl' in triggerData &&
    typeof triggerData.inboundUrl === 'string'
      ? triggerData.inboundUrl
      : undefined;

  // Copy webhook URL to clipboard
  const handleCopyUrl = useCallback(async () => {
    if (!inboundUrl) return;

    try {
      await navigator.clipboard.writeText(inboundUrl);
      setCopiedUrl(true);
      toast.success('Webhook URL copied to clipboard');
      setTimeout(() => setCopiedUrl(false), 2000);
    } catch {
      toast.error('Failed to copy URL');
    }
  }, [inboundUrl]);

  // Build session URL based on context (using kiloSessionId for /cloud/chat?sessionId=)
  const getSessionUrl = useCallback(
    (kiloSessionId: string) => {
      return organizationId
        ? `/organizations/${organizationId}/cloud/chat?sessionId=${kiloSessionId}`
        : `/cloud/chat?sessionId=${kiloSessionId}`;
    },
    [organizationId]
  );

  // Loading state
  const isLoading = isLoadingTrigger || isLoadingRequests;

  // Error state for trigger
  if (triggerError) {
    const isNotFound = triggerError.message.includes('not found');
    return (
      <>
        <div className="mb-6">
          <div className="mb-4">
            <Button variant="ghost" size="sm" asChild>
              <Link href={listHref}>
                <ArrowLeft className="mr-2 h-4 w-4" />
                Back to Webhooks / Triggers
              </Link>
            </Button>
          </div>
        </div>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Shell className="h-5 w-5" />
              {isNotFound ? 'Trigger Not Found' : 'Error Loading Trigger'}
            </CardTitle>
            <CardDescription>
              {isNotFound
                ? `The webhook trigger "${triggerId}" does not exist or you don't have access to it.`
                : `An error occurred while loading the trigger: ${triggerError.message}`}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button variant="outline" asChild>
              <Link href={listHref}>
                <ArrowLeft className="mr-2 h-4 w-4" />
                Back to List
              </Link>
            </Button>
          </CardContent>
        </Card>
      </>
    );
  }

  return (
    <>
      {/* Header */}
      <div className="mb-6">
        <div className="mb-4">
          <Button variant="ghost" size="sm" asChild>
            <Link href={editHref}>
              <ArrowLeft className="mr-2 h-4 w-4" />
              Back to Trigger
            </Link>
          </Button>
        </div>
        <div className="flex items-center gap-3">
          <Shell className="h-8 w-8" />
          <h1 className="text-3xl font-bold">Requests for {triggerId}</h1>
        </div>
        <p className="text-muted-foreground mt-2">
          View captured requests, processing status, and cloud agent execution logs. Open logs to
          inspect a run without leaving this page.
        </p>

        {/* Webhook URL with copy button (webhook triggers only) */}
        {triggerData?.activationMode !== 'scheduled' && inboundUrl && (
          <div className="bg-muted/50 mt-4 flex items-center gap-2 rounded-md border p-3">
            <code className="flex-1 truncate font-mono text-sm">{inboundUrl}</code>
            <Button variant="ghost" size="sm" onClick={handleCopyUrl} aria-label="Copy webhook URL">
              {copiedUrl ? (
                <Check className="h-4 w-4 text-green-500" />
              ) : (
                <Copy className="h-4 w-4" />
              )}
            </Button>
          </div>
        )}
      </div>

      {/* Loading State */}
      {isLoading && (
        <div className="space-y-4">
          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Request ID</TableHead>
                  <TableHead>Timestamp</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead>Method</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Session</TableHead>
                  <TableHead>Logs</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {[...Array(5)].map((_, i) => (
                  <TableRow key={i}>
                    <TableCell>
                      <Skeleton className="h-4 w-24" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-4 w-40" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-4 w-16" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-4 w-20" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-4 w-12" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-6 w-20" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-4 w-16" />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {/* Error State */}
      {isRequestsError && (
        <div className="flex flex-col items-center justify-center py-12">
          <AlertCircle className="text-destructive h-8 w-8" />
          <p className="text-muted-foreground mt-2">
            Failed to load requests: {requestsError?.message || 'Unknown error'}
          </p>
          <Button variant="outline" onClick={() => refetchRequests()} className="mt-4">
            <RefreshCw className="mr-2 h-4 w-4" />
            Retry
          </Button>
        </div>
      )}

      {/* Empty State */}
      {!isLoading && !isRequestsError && requests && requests.length === 0 && (
        <div className="flex flex-col items-center justify-center rounded-lg border border-dashed py-12">
          <Inbox className="text-muted-foreground h-12 w-12" />
          <h3 className="mt-4 text-lg font-semibold">No requests captured yet</h3>
          <p className="text-muted-foreground mt-1 max-w-md text-center">
            {triggerData?.activationMode === 'scheduled'
              ? 'When the schedule fires, requests will appear here.'
              : "When webhook requests are sent to this trigger's URL, they will appear here."}
          </p>
        </div>
      )}

      {/* Requests Table */}
      {!isLoading && !isRequestsError && requests && requests.length > 0 && (
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Request ID</TableHead>
                <TableHead>Timestamp</TableHead>
                <TableHead>Source</TableHead>
                <TableHead>Method</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Session</TableHead>
                <TableHead>Logs</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {requests.map(request => {
                const timestamp = formatTimestamp(request.timestamp);

                return (
                  <TableRow key={request.id}>
                    <TableCell className="font-mono text-sm">{shortId(request.id)}</TableCell>
                    <TableCell>
                      <TooltipProvider>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="text-sm">
                              {timestamp.absolute}
                              <span className="text-muted-foreground"> • {timestamp.relative}</span>
                            </span>
                          </TooltipTrigger>
                          <TooltipContent>
                            <p>{timestamp.relative}</p>
                          </TooltipContent>
                        </Tooltip>
                      </TooltipProvider>
                    </TableCell>
                    <TableCell>
                      {request.triggerSource === 'scheduled' ? (
                        <Badge variant="outline" className="gap-1">
                          <Clock className="h-3 w-3" />
                          Scheduled
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="gap-1">
                          <Webhook className="h-3 w-3" />
                          Webhook
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline" className="font-mono">
                        {request.method}
                      </Badge>
                    </TableCell>
                    <TableCell>{getStatusBadge(request.processStatus)}</TableCell>
                    <TableCell>
                      {request.kiloSessionId ? (
                        (() => {
                          const sessionId = request.kiloSessionId;
                          if (isAdminView) {
                            return canViewSessions ? (
                              <div className="flex items-center gap-2">
                                <Button
                                  variant="link"
                                  size="sm"
                                  className="h-auto p-0"
                                  asChild
                                  onClick={e => e.stopPropagation()}
                                >
                                  <Link href={`/admin/session-traces?sessionId=${sessionId}`}>
                                    <ExternalLink className="mr-1 h-3 w-3" />
                                    {shortId(sessionId)}
                                  </Link>
                                </Button>
                                <span onClick={e => e.stopPropagation()}>
                                  <CopyTextButton text={sessionId} />
                                </span>
                              </div>
                            ) : (
                              <span className="text-muted-foreground text-xs">
                                Session viewer access required
                              </span>
                            );
                          }

                          const canOpenOrgChat =
                            triggerData &&
                            'canRun' in triggerData &&
                            triggerData.canRun === true &&
                            triggerData.targetType === 'cloud_agent_chat';
                          return organizationId && !canOpenOrgChat ? (
                            <span className="text-muted-foreground font-mono text-xs">
                              {shortId(sessionId)}
                            </span>
                          ) : (
                            <Button
                              variant="link"
                              size="sm"
                              className="h-auto p-0"
                              asChild
                              onClick={e => e.stopPropagation()}
                            >
                              <Link href={getSessionUrl(sessionId)}>
                                <ExternalLink className="mr-1 h-3 w-3" />
                                {shortId(sessionId)}
                              </Link>
                            </Button>
                          );
                        })()
                      ) : (
                        <span className="text-muted-foreground text-sm">—</span>
                      )}
                    </TableCell>
                    <TableCell>
                      <Dialog
                        open={selectedRequestId === request.id}
                        onOpenChange={open => {
                          if (open) setSelectedRequestId(request.id);
                          else closeRequestDialog();
                        }}
                      >
                        <DialogTrigger asChild>
                          <Button variant="outline" size="sm" className="min-h-11 gap-2 sm:min-h-8">
                            <ScrollText className="h-4 w-4" />
                            View logs
                          </Button>
                        </DialogTrigger>
                        <DialogContent
                          showCloseButton={false}
                          className="flex h-[min(85dvh,800px)] w-[calc(100vw-2rem)] max-w-4xl flex-col gap-3 overflow-hidden p-4"
                        >
                          <div className="flex shrink-0 items-start justify-between gap-3">
                            <div className="min-w-0">
                              <DialogTitle className="text-base font-semibold">
                                Execution logs
                              </DialogTitle>
                              <DialogDescription className="sr-only">
                                Read-only conversation for request {shortId(request.id)}
                              </DialogDescription>
                              <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-2 text-xs">
                                <span className="font-mono">{shortId(request.id)}</span>
                                <span>{timestamp.absolute}</span>
                                {getStatusBadge(request.processStatus)}
                              </div>
                            </div>
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label="Close execution logs"
                              onClick={closeRequestDialog}
                            >
                              <X className="h-4 w-4" />
                            </Button>
                          </div>
                          {request.errorMessage && (
                            <p role="alert" className="text-destructive shrink-0 text-sm">
                              {request.errorMessage}
                            </p>
                          )}
                          {!isAdminView || canViewSessions ? (
                            <WebhookRequestLogs
                              triggerId={triggerId}
                              requestId={request.id}
                              organizationId={organizationId}
                              adminScope={adminScope ?? undefined}
                            />
                          ) : (
                            <p className="text-muted-foreground text-sm">
                              Session viewer access is required to view execution logs.
                            </p>
                          )}
                          <WebhookRequestDetails
                            request={request}
                            loadedDetails={
                              !isAdminView && detailsQuery.data?.id === request.id
                                ? detailsQuery.data
                                : null
                            }
                            detailsError={
                              !isAdminView &&
                              detailsRequestId === request.id &&
                              detailsQuery.isError
                            }
                            onOpenChange={open => {
                              if (!isAdminView && request.triggerSource !== 'scheduled') {
                                setDetailsRequestId(open ? request.id : null);
                              }
                            }}
                          />
                        </DialogContent>
                      </Dialog>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </>
  );
}
