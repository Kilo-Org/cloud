'use client';

import { useEffect, useRef } from 'react';
import { useQuery, type QueryFunctionContext } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SharedSessionTranscript } from '@/app/s/[sessionId]/shared-session-transcript';
import { LegacyMessageBubble } from '@/components/cloud-agent-next/LegacyMessageBubble';
import { MessageErrorBoundary } from '@/components/cloud-agent-next/MessageErrorBoundary';
import {
  SessionDollarVisibilityProvider,
  useSessionDollarVisibility,
} from '@/components/cloud-agent-next/session-dollar-visibility';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';
import { getQueryErrorCode, isRetryableQueryError } from '@/lib/trpc/query-error';
import { isActiveWebhookProcessStatus } from '@kilocode/worker-utils/webhook-trigger-target';
import {
  mergeWebhookRequestLogs,
  type WebhookRequestLogsResult,
} from '@/lib/webhook-request-logs-cursor';

type WebhookRequestLogsProps = {
  triggerId: string;
  requestId: string;
  organizationId?: string;
  adminScope?:
    | { scope: 'organization'; organizationId: string }
    | { scope: 'user'; userId: string };
};

function isAccessError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const code = getQueryErrorCode(error);
  return code === 'UNAUTHORIZED' || code === 'FORBIDDEN' || code === 'NOT_FOUND';
}

export function WebhookRequestLogs({
  triggerId,
  requestId,
  organizationId,
  adminScope,
}: WebhookRequestLogsProps) {
  const trpc = useTRPC();
  const trpcClient = useRawTRPCClient();
  const hideDollarValues = useSessionDollarVisibility(adminScope ? null : (organizationId ?? null));
  const reconciliation = useRef<{ key: string; until: number }>({ key: '', until: 0 });
  const scrollRef = useRef<HTMLDivElement>(null);
  const autoScroll = useRef(true);
  const queryKey = adminScope
    ? trpc.admin.webhookTriggers.getRequestLogs.queryKey({
        ...adminScope,
        triggerId,
        requestId,
        errorsOnly: true,
      })
    : trpc.webhookTriggers.getRequestLogs.queryKey({
        triggerId,
        requestId,
        organizationId,
        errorsOnly: true,
      });
  const queryFn = async (context: QueryFunctionContext) => {
    const previous = context.client.getQueryData<WebhookRequestLogsResult>(queryKey);
    const cursor = previous?.logsReady ? previous.nextCursor : undefined;
    const signal = context.signal;
    const fetchLogs = async (cursorValue?: string): Promise<WebhookRequestLogsResult> => {
      const options = signal ? { signal } : undefined;
      if (adminScope) {
        return trpcClient.admin.webhookTriggers.getRequestLogs.query(
          {
            ...adminScope,
            triggerId,
            requestId,
            ...(cursorValue ? { cursor: cursorValue } : {}),
            errorsOnly: true,
          },
          options
        );
      }
      return trpcClient.webhookTriggers.getRequestLogs.query(
        {
          triggerId,
          requestId,
          organizationId,
          ...(cursorValue ? { cursor: cursorValue } : {}),
          errorsOnly: true,
        },
        options
      );
    };
    const raw = cursor ? await fetchLogs(cursor) : await fetchLogs();
    const merged = mergeWebhookRequestLogs(previous, raw);
    if (merged) return merged;
    // An incremental delta without a matching cached snapshot cannot be
    // shown on its own; replace the cache with a cursorless full read.
    return fetchLogs();
  };
  const { data, dataUpdatedAt, error, isLoading, isFetching, refetch } = useQuery({
    queryKey,
    queryFn,
    refetchOnMount: 'always',
    refetchInterval: query => {
      // The worker's processStatus can turn terminal (success/failed) before
      // final transcript and log entries finish flushing to session storage,
      // so keep polling for a bounded window after observing an active status
      // for this request. Already-terminal runs never arm the window, and
      // switching requests never carries it over.
      if (isAccessError(query.state.error)) return false;
      const status = query.state.data?.processStatus;
      const key = `${triggerId}:${requestId}`;
      if (isActiveWebhookProcessStatus(status)) {
        reconciliation.current = { key, until: Date.now() + 30_000 };
        return 3000;
      }
      return reconciliation.current.key === key && Date.now() < reconciliation.current.until
        ? 3000
        : false;
    },
    retry: (failureCount, queryError) => isRetryableQueryError(queryError) && failureCount < 3,
  });

  useEffect(() => {
    if (autoScroll.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [data]);

  const isActive = isActiveWebhookProcessStatus(data?.processStatus);
  const errorLogs = data?.logs?.filter(entry => entry.eventType === 'error') ?? [];
  const hasTranscript = Boolean(data?.transcript?.messages.length);
  const incompleteMessageCount =
    data?.transcript?.version === 'v2' ? (data.transcript.incompleteMessageCount ?? 0) : 0;

  return (
    <section aria-label="Execution logs" className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-medium">
          Conversation
          <span
            role="status"
            aria-live="polite"
            className={isActive ? 'text-muted-foreground text-xs' : 'sr-only'}
          >
            {isActive ? 'Auto-refreshing' : ''}
          </span>
        </h3>
        <Button
          variant="ghost"
          size="sm"
          disabled={isFetching || isAccessError(error)}
          onClick={() => {
            void refetch();
          }}
        >
          <RefreshCw className={`mr-1 h-3 w-3 ${isFetching ? 'animate-spin' : ''}`} />
          Refresh logs
        </Button>
      </div>
      <div
        ref={scrollRef}
        tabIndex={0}
        role="log"
        aria-label="Cloud agent execution output"
        aria-live="polite"
        aria-atomic="false"
        aria-relevant="additions text"
        className="bg-background min-h-0 flex-1 overflow-auto overscroll-contain rounded-md border px-4 py-3 text-sm max-sm:[&_pre]:break-all max-sm:[&_pre]:whitespace-pre-wrap sm:px-6"
        onScroll={event => {
          const element = event.currentTarget;
          autoScroll.current = element.scrollHeight - element.scrollTop - element.clientHeight < 20;
        }}
      >
        {error && (
          <p role="alert" className="text-destructive mb-2">
            {isAccessError(error)
              ? 'Execution logs are unavailable or you do not have access to this run.'
              : 'Failed to load execution logs. Try refreshing logs.'}
          </p>
        )}
        {isLoading ? (
          <p role="status" className="text-muted-foreground flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading execution logs...
          </p>
        ) : !isAccessError(error) && data ? (
          <>
            {incompleteMessageCount > 0 && (
              <p role="status" className="text-muted-foreground mb-2">
                Transcript incomplete: {incompleteMessageCount}{' '}
                {incompleteMessageCount === 1 ? 'message has' : 'messages have'} missing content.
              </p>
            )}
            {hasTranscript && data.transcript ? (
              <div className="mx-auto max-w-3xl break-words">
                <MessageErrorBoundary resetKey={dataUpdatedAt}>
                  <SessionDollarVisibilityProvider hideDollarValues={hideDollarValues}>
                    {data.transcript.version === 'v2' ? (
                      <SharedSessionTranscript messages={data.transcript.messages} />
                    ) : (
                      data.transcript.messages.map((message, index) => (
                        <LegacyMessageBubble key={`${message.ts}-${index}`} message={message} />
                      ))
                    )}
                  </SessionDollarVisibilityProvider>
                </MessageErrorBoundary>
              </div>
            ) : null}
            {errorLogs.length > 0 ? (
              <div className="mx-auto max-w-3xl break-words">
                {errorLogs.map((entry, index) => (
                  <p key={index} role="alert" className="text-destructive mt-3 whitespace-pre-wrap">
                    {entry.message}
                    {entry.content ? `: ${entry.content}` : ''}
                  </p>
                ))}
              </div>
            ) : null}
            {!hasTranscript && errorLogs.length === 0 && incompleteMessageCount === 0 ? (
              <p role="status" className="text-muted-foreground">
                {isActive
                  ? 'Waiting for cloud agent logs...'
                  : 'No execution logs available for this run.'}
              </p>
            ) : null}
          </>
        ) : !error ? (
          <p role="status" className="text-muted-foreground">
            {isActive
              ? 'Waiting for cloud agent logs...'
              : 'No execution logs available for this run.'}
          </p>
        ) : null}
      </div>
    </section>
  );
}
