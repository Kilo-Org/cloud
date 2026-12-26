'use client';

import { useEffect, useState, useRef, useCallback, memo } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { AlertCircle, Loader2, Terminal, CheckCircle2, XCircle } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { useTRPC } from '@/lib/trpc/utils';
import { getQueryErrorCode, isRetryableQueryError } from '@/lib/trpc/query-error';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  createWebSocketManager,
  type ConnectionState,
} from '@/lib/cloud-agent-next/websocket-manager';
import type { CloudAgentEvent, StreamError } from '@/lib/cloud-agent-next/event-types';
import { CLOUD_AGENT_NEXT_WS_URL } from '@kilocode/web-shared/lib/constants';
import {
  getCodeReviewDisplayBehavior,
  getCodeReviewTranscriptPollInterval,
  isInFlightReviewStatus,
  isTerminalReviewStatus,
} from '@kilocode/app-shared/code-review';
import { fetchStreamTicket } from './fetch-stream-ticket';
import {
  createCodeReviewEventBuffer,
  formatCodeReviewTimestamp,
  toCodeReviewDisplayEvent,
  type CodeReviewDisplayEvent,
} from './code-review-stream-events';

type CodeReviewStreamViewProps = {
  reviewId: string;
  onComplete?: () => void;
  onStatusChange?: (status: string) => void;
  attempts?: CodeReviewAttemptSummary[];
};

type CodeReviewAttemptSummary = {
  id: string;
  attempt_number: number;
  retry_reason: string | null;
  session_id: string | null;
  cli_session_id: string | null;
  status: string;
  error_message: string | null;
  terminal_reason: string | null;
};

type DisplayEvent = CodeReviewDisplayEvent;

type StreamInfoData = {
  cloudAgentSessionId: string | null;
  organizationId?: string;
  status: string;
  agentVersion: string;
};

type SessionMessagesData =
  | {
      success: true;
      entries: DisplayEvent[];
      nextCursor?: string;
      incremental?: boolean;
      fromIndex?: number;
      streamInfo?: StreamInfoData;
    }
  | { success: false; error: string; streamInfo?: StreamInfoData };

function mergeSessionMessages(
  previous: SessionMessagesData | undefined,
  incoming: SessionMessagesData
): SessionMessagesData {
  const streamInfo = incoming.streamInfo ?? previous?.streamInfo;
  const preserveStreamInfo = <T extends SessionMessagesData>(result: T): T =>
    streamInfo && result.streamInfo !== streamInfo ? ({ ...result, streamInfo } as T) : result;
  if (!incoming.success) return preserveStreamInfo(incoming);
  if (incoming.incremental === true) {
    const base = previous?.success ? previous.entries : [];
    const fromIndex = Math.max(0, Math.min(incoming.fromIndex ?? base.length, base.length));
    if (
      incoming.entries.length === 0 &&
      previous?.success &&
      previous.entries.length === fromIndex &&
      previous.nextCursor === incoming.nextCursor
    ) {
      return preserveStreamInfo(previous);
    }
    return preserveStreamInfo({
      ...incoming,
      entries: base.slice(0, fromIndex).concat(incoming.entries),
    });
  }
  if (incoming.entries.length === 0 && previous?.success && previous.entries.length > 0) {
    return preserveStreamInfo(previous);
  }
  return preserveStreamInfo(incoming);
}

const TranscriptRow = memo(function TranscriptRow({ event }: { event: DisplayEvent }) {
  return (
    <div className="rounded px-2 py-1 transition-colors hover:bg-slate-900/50">
      <div className="flex gap-3 text-slate-300">
        <span className="shrink-0 text-slate-500 select-none">
          {formatCodeReviewTimestamp(event.timestamp)}
        </span>
        <span className="min-w-0 break-all whitespace-pre-wrap">{event.message}</span>
      </div>
      {event.content && (
        <div className="mt-1 ml-[72px] font-mono text-[11px] break-all whitespace-pre-wrap text-slate-400">
          {event.content}
        </div>
      )}
    </div>
  );
});

function formatStatusLabel(status: string): string {
  return status.slice(0, 1).toUpperCase() + status.slice(1);
}

function isAccessDeniedError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const code = getQueryErrorCode(error);
  return code === 'UNAUTHORIZED' || code === 'FORBIDDEN' || code === 'NOT_FOUND';
}

function formatAttemptLabel(attempt: CodeReviewAttemptSummary): string {
  const parts = [`Attempt ${attempt.attempt_number}`, formatStatusLabel(attempt.status)];
  const sessionId = attempt.session_id ?? attempt.cli_session_id;
  if (sessionId) {
    parts.push(sessionId.length > 12 ? `${sessionId.slice(0, 12)}...` : sessionId);
  } else if (attempt.terminal_reason) {
    parts.push(attempt.terminal_reason);
  } else if (attempt.retry_reason) {
    parts.push(attempt.retry_reason.replace(/_/g, ' '));
  }
  return parts.join(' · ');
}

export function CodeReviewStreamView({
  reviewId,
  onComplete,
  onStatusChange,
  attempts = [],
}: CodeReviewStreamViewProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [events, setEvents] = useState<{
    reviewId: string;
    attemptId?: string;
    entries: DisplayEvent[];
  }>({ reviewId, entries: [] });
  const [accessDenied, setAccessDenied] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>({
    status: 'disconnected',
  });
  const [wsError, setWsError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const wsManagerRef = useRef<ReturnType<typeof createWebSocketManager> | null>(null);
  const eventBufferRef = useRef<ReturnType<typeof createCodeReviewEventBuffer> | null>(null);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasRunningRef = useRef(false);
  const reconcileUntilRef = useRef(0);
  const previousStatusRef = useRef<string | null>(null);
  const idleTranscriptPollsRef = useRef(0);
  const transcriptPollGenerationRef = useRef(0);
  const previousTranscriptPollRef = useRef<{
    entriesLength: number;
    lastEntryKey: string;
    lastEntryMessage: string;
    nextCursor?: string;
    status?: string;
  } | null>(null);

  const orderedAttempts = [...attempts].sort((a, b) => a.attempt_number - b.attempt_number);
  const attemptIds = orderedAttempts.map(attempt => attempt.id).join('|');
  const latestAttempt = orderedAttempts.at(-1);
  const latestCompletedAttempt = [...orderedAttempts]
    .reverse()
    .find(attempt => attempt.status === 'completed');
  const defaultAttemptId =
    latestAttempt && isInFlightReviewStatus(latestAttempt.status)
      ? latestAttempt.id
      : (latestCompletedAttempt?.id ?? latestAttempt?.id);
  const queryAttemptId = searchParams.get('attemptId');
  const queryAttemptExists = orderedAttempts.some(attempt => attempt.id === queryAttemptId);
  const effectiveAttemptId = queryAttemptExists ? (queryAttemptId ?? undefined) : defaultAttemptId;
  const selectedAttempt = orderedAttempts.find(attempt => attempt.id === effectiveAttemptId);
  const isSelectedLatestAttempt = !selectedAttempt || selectedAttempt.id === latestAttempt?.id;

  const updateAttemptParam = useCallback(
    (attemptId: string | undefined) => {
      const nextParams = new URLSearchParams(searchParams.toString());
      if (attemptId) {
        nextParams.set('attemptId', attemptId);
      } else {
        nextParams.delete('attemptId');
      }
      const queryString = nextParams.toString();
      router.replace(queryString ? `${pathname}?${queryString}` : pathname, { scroll: false });
    },
    [pathname, router, searchParams]
  );

  useEffect(() => {
    if (orderedAttempts.length > 1 && effectiveAttemptId && queryAttemptId !== effectiveAttemptId) {
      updateAttemptParam(effectiveAttemptId);
    }
    if (orderedAttempts.length <= 1 && queryAttemptId) {
      updateAttemptParam(undefined);
    }
  }, [attemptIds, effectiveAttemptId, orderedAttempts.length, queryAttemptId, updateAttemptParam]);

  useEffect(() => {
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    eventBufferRef.current = createCodeReviewEventBuffer();
    setEvents({ reviewId, attemptId: effectiveAttemptId, entries: [] });
    setAccessDenied(false);
    setConnectionState({ status: 'disconnected' });
    setWsError(null);
    setAutoScroll(true);
    wasRunningRef.current = false;
    reconcileUntilRef.current = 0;
    previousStatusRef.current = null;
    transcriptPollGenerationRef.current += 1;
    idleTranscriptPollsRef.current = 0;
    previousTranscriptPollRef.current = null;
    wsManagerRef.current?.disconnect();
    wsManagerRef.current = null;
    return () => {
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
    };
  }, [reviewId, effectiveAttemptId]);

  const {
    data: streamInfo,
    error: streamInfoError,
    refetch: refetchStreamInfo,
  } = useQuery({
    ...trpc.codeReviews.getReviewStreamInfo.queryOptions({
      reviewId,
      attemptId: effectiveAttemptId,
    }),
    refetchInterval: query => {
      if (isAccessDeniedError(query.state.error)) return false;
      const data = query.state.data;
      if (!data?.success) return 2000;

      return getCodeReviewDisplayBehavior(data).shouldPollStatus ? 2000 : false;
    },
    retry: (failureCount, error) => isRetryableQueryError(error) && failureCount < 3,
    enabled: !!reviewId && !accessDenied,
  });

  const shouldTrackLatestAttemptStatus =
    !isSelectedLatestAttempt && !!latestAttempt && isInFlightReviewStatus(latestAttempt.status);
  const { data: latestStreamInfo } = useQuery({
    ...trpc.codeReviews.getReviewStreamInfo.queryOptions({
      reviewId,
      attemptId: latestAttempt?.id,
    }),
    refetchInterval: query => {
      if (isAccessDeniedError(query.state.error)) return false;
      const data = query.state.data;
      if (!data?.success) return 2000;

      // The selected attempt may be historical while the latest attempt is
      // still running; keep tracking the latest attempt status independently.
      return isInFlightReviewStatus(data.status) ? 2000 : false;
    },
    retry: (failureCount, error) => isRetryableQueryError(error) && failureCount < 3,
    enabled: !!reviewId && shouldTrackLatestAttemptStatus && !accessDenied,
  });

  const initialStreamInfo = streamInfo?.success ? streamInfo : undefined;
  const initialOrganizationId = initialStreamInfo?.organizationId;
  const initialDisplayBehavior = initialStreamInfo
    ? getCodeReviewDisplayBehavior(initialStreamInfo)
    : null;
  const sessionMessagesOptions = trpc.codeReviews.getSessionMessages.queryOptions({
    reviewId,
    attemptId: effectiveAttemptId,
    ...(initialOrganizationId ? { includeStreamInfo: true } : {}),
  });
  const {
    data: sessionMessages,
    error: sessionMessagesError,
    isLoading: isLoadingMessages,
    refetch: refetchSessionMessages,
  } = useQuery({
    ...sessionMessagesOptions,
    queryFn: async context => {
      const transcriptPollGeneration = transcriptPollGenerationRef.current;
      const cached = queryClient.getQueryData<SessionMessagesData>(sessionMessagesOptions.queryKey);
      const cursor = cached?.success ? cached.nextCursor : undefined;
      const requestOptions = cursor
        ? trpc.codeReviews.getSessionMessages.queryOptions({
            reviewId,
            attemptId: effectiveAttemptId,
            ...(initialOrganizationId ? { includeStreamInfo: true } : {}),
            cursor,
          })
        : sessionMessagesOptions;
      if (!requestOptions.queryFn) {
        throw new Error('Session messages query is unavailable');
      }
      let result: SessionMessagesData;
      try {
        result = (await requestOptions.queryFn({
          ...context,
          queryKey: requestOptions.queryKey,
        } as never)) as SessionMessagesData;
      } catch (error) {
        if (transcriptPollGeneration === transcriptPollGenerationRef.current) {
          if (previousTranscriptPollRef.current === null) {
            previousTranscriptPollRef.current = {
              entriesLength: 0,
              lastEntryKey: '',
              lastEntryMessage: '',
            };
          } else {
            idleTranscriptPollsRef.current = Math.min(idleTranscriptPollsRef.current + 1, 3);
          }
        }
        throw error;
      }
      const merged = mergeSessionMessages(cached, result);
      if (transcriptPollGeneration !== transcriptPollGenerationRef.current) {
        return merged;
      }
      const previous = previousTranscriptPollRef.current;
      const status = merged.streamInfo?.status ?? previous?.status;
      if (!merged.success) {
        const statusChanged = previous !== null && status !== previous.status;
        if (previous === null) {
          idleTranscriptPollsRef.current = 0;
          previousTranscriptPollRef.current = {
            entriesLength: 0,
            lastEntryKey: '',
            lastEntryMessage: '',
            status,
          };
        } else {
          idleTranscriptPollsRef.current = statusChanged
            ? 0
            : Math.min(idleTranscriptPollsRef.current + 1, 3);
          previousTranscriptPollRef.current = { ...previous, status };
        }
      } else {
        const entries = merged.entries;
        const last = entries.at(-1);
        const nextSnapshot = {
          entriesLength: entries.length,
          lastEntryKey: last?.key ?? '',
          lastEntryMessage: last?.message ?? '',
          nextCursor: merged.nextCursor,
          status,
        };
        const hasNewEntries =
          entries.length > 0 &&
          (previous === null ||
            nextSnapshot.entriesLength !== previous.entriesLength ||
            nextSnapshot.lastEntryKey !== previous.lastEntryKey ||
            nextSnapshot.lastEntryMessage !== previous.lastEntryMessage);
        const changed =
          previous === null ||
          nextSnapshot.status !== previous.status ||
          nextSnapshot.nextCursor !== previous.nextCursor ||
          hasNewEntries;
        idleTranscriptPollsRef.current = changed
          ? 0
          : Math.min(idleTranscriptPollsRef.current + 1, 3);
        previousTranscriptPollRef.current = nextSnapshot;
      }
      return merged;
    },
    enabled: !!reviewId && (initialDisplayBehavior?.shouldLoadMessages ?? false) && !accessDenied,
    refetchInterval: query => {
      if (isAccessDeniedError(query.state.error)) return false;
      const queryStreamInfo =
        query.state.data && 'streamInfo' in query.state.data
          ? query.state.data.streamInfo
          : undefined;
      const queryStreamSource = queryStreamInfo ?? initialStreamInfo;
      const queryBehavior = queryStreamSource
        ? getCodeReviewDisplayBehavior(queryStreamSource)
        : null;
      if (queryBehavior?.shouldPollMessages ?? false) {
        return getCodeReviewTranscriptPollInterval(idleTranscriptPollsRef.current);
      }
      return (queryBehavior?.isTerminal ?? false) && Date.now() < reconcileUntilRef.current
        ? 2000
        : false;
    },
    retry: (failureCount, error) => isRetryableQueryError(error) && failureCount < 3,
  });

  const sessionStreamInfo =
    sessionMessages && 'streamInfo' in sessionMessages ? sessionMessages.streamInfo : undefined;
  const selectedStreamInfo = sessionStreamInfo ?? initialStreamInfo;
  const cloudAgentSessionId = selectedStreamInfo?.cloudAgentSessionId ?? null;
  const organizationId = selectedStreamInfo?.organizationId;
  const reviewStatus = selectedStreamInfo?.status;
  const displayBehavior = selectedStreamInfo
    ? getCodeReviewDisplayBehavior(selectedStreamInfo)
    : null;
  const isHistoricalReview = displayBehavior?.isHistorical ?? false;
  const isComplete = displayBehavior?.isTerminal ?? false;
  const shouldLoadMessages = displayBehavior?.shouldLoadMessages ?? false;
  const useWebSocket =
    !!displayBehavior && !shouldLoadMessages && isSelectedLatestAttempt && !accessDenied;
  const reportedStatus = isSelectedLatestAttempt
    ? reviewStatus
    : latestStreamInfo?.success
      ? latestStreamInfo.status
      : undefined;

  useEffect(() => {
    if (!reportedStatus) return;
    const previousStatus = previousStatusRef.current;
    previousStatusRef.current = reportedStatus;
    if (previousStatus === reportedStatus) return;
    onStatusChange?.(reportedStatus);
    if (previousStatus !== null && isTerminalReviewStatus(reportedStatus)) {
      onComplete?.();
    }
  }, [reportedStatus, onComplete, onStatusChange]);

  const getTicket = useCallback(
    async (
      sessionId: string,
      signal?: AbortSignal
    ): Promise<{ ticket: string; expiresAt: number }> => {
      return fetchStreamTicket(sessionId, organizationId, signal ? { signal } : undefined);
    },
    [organizationId]
  );

  const handleEvent = useCallback(
    (event: CloudAgentEvent) => {
      setWsError(null);
      const displayEvent = toCodeReviewDisplayEvent(event);
      if (displayEvent) {
        const buffer = eventBufferRef.current ?? createCodeReviewEventBuffer();
        eventBufferRef.current = buffer;
        buffer.append(displayEvent);
        if (flushTimerRef.current === null) {
          flushTimerRef.current = setTimeout(() => {
            flushTimerRef.current = null;
            if (eventBufferRef.current !== buffer) return;
            setEvents({ reviewId, attemptId: effectiveAttemptId, entries: buffer.snapshot() });
          }, 0);
        }
      }
      if (event.streamEventType === 'complete' || event.streamEventType === 'interrupted') {
        void refetchStreamInfo();
      }
    },
    [reviewId, effectiveAttemptId, refetchStreamInfo]
  );

  const handleWsError = useCallback((error: StreamError) => {
    setWsError(`${error.code}: ${error.message}`);
  }, []);

  useEffect(() => {
    if (!useWebSocket || !cloudAgentSessionId) return;
    if (!CLOUD_AGENT_NEXT_WS_URL) {
      setWsError('Live stream is unavailable.');
      return;
    }

    let cancelled = false;
    const abortController = new AbortController();
    setWsError(null);

    async function connect() {
      if (cancelled || !cloudAgentSessionId) return;
      try {
        const result = await getTicket(cloudAgentSessionId, abortController.signal);
        if (cancelled) return;

        const url = new URL('/stream', CLOUD_AGENT_NEXT_WS_URL);
        url.searchParams.set('cloudAgentSessionId', cloudAgentSessionId);

        const manager = createWebSocketManager({
          url: url.toString(),
          ticket: result.ticket,
          onEvent: event => {
            if (!cancelled) handleEvent(event);
          },
          onError: error => {
            if (!cancelled) handleWsError(error);
          },
          onStateChange: state => {
            if (!cancelled) setConnectionState(state);
          },
          onRefreshTicket: async () => {
            const refreshed = await getTicket(cloudAgentSessionId, abortController.signal);
            if (cancelled) throw new Error('Review stream disconnected');
            return refreshed.ticket;
          },
        });

        wsManagerRef.current = manager;
        manager.connect();
      } catch (err) {
        if (!cancelled) {
          setWsError(err instanceof Error ? err.message : 'Failed to connect');
        }
      }
    }

    void connect();

    return () => {
      cancelled = true;
      abortController.abort();
      wsManagerRef.current?.disconnect();
      wsManagerRef.current = null;
    };
  }, [
    reviewId,
    effectiveAttemptId,
    useWebSocket,
    cloudAgentSessionId,
    getTicket,
    handleEvent,
    handleWsError,
  ]);

  useEffect(() => {
    if (shouldLoadMessages && sessionMessages?.success && sessionMessages.entries.length > 0) {
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      eventBufferRef.current = createCodeReviewEventBuffer(sessionMessages.entries);
      setEvents({ reviewId, attemptId: effectiveAttemptId, entries: sessionMessages.entries });
    }
  }, [reviewId, effectiveAttemptId, shouldLoadMessages, sessionMessages]);

  const isTrackingLiveReview =
    (displayBehavior?.shouldPollStatus ?? false) || (displayBehavior?.shouldPollMessages ?? false);

  useEffect(() => {
    if (isTrackingLiveReview) {
      wasRunningRef.current = true;
    } else if (isComplete && wasRunningRef.current && !accessDenied) {
      wasRunningRef.current = false;
      reconcileUntilRef.current = Date.now() + 10_000;
      void refetchSessionMessages();
    }
  }, [
    reviewId,
    effectiveAttemptId,
    isTrackingLiveReview,
    isComplete,
    accessDenied,
    refetchSessionMessages,
  ]);

  useEffect(() => {
    if (isAccessDeniedError(streamInfoError) || isAccessDeniedError(sessionMessagesError)) {
      setAccessDenied(true);
    }
  }, [streamInfoError, sessionMessagesError]);

  const displayEvents: DisplayEvent[] =
    shouldLoadMessages && sessionMessages?.success && sessionMessages.entries.length > 0
      ? sessionMessages.entries
      : events.reviewId === reviewId && events.attemptId === effectiveAttemptId
        ? events.entries
        : [];
  const displayError =
    streamInfoError?.message ??
    (streamInfo && !streamInfo.success ? streamInfo.error : null) ??
    (shouldLoadMessages
      ? (sessionMessagesError?.message ??
        (sessionMessages && !sessionMessages.success ? sessionMessages.error : null))
      : (wsError ?? (connectionState.status === 'error' ? connectionState.error : null)));

  useEffect(() => {
    if (autoScroll && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [displayEvents, autoScroll]);

  if (!streamInfo?.success && !displayError) {
    return (
      <Card className="border-l-4 border-l-blue-500">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading...
          </CardTitle>
        </CardHeader>
      </Card>
    );
  }

  if (
    displayError &&
    (accessDenied ||
      isAccessDeniedError(streamInfoError) ||
      isAccessDeniedError(sessionMessagesError))
  ) {
    return (
      <Card className="border-l-4 border-l-red-500">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <XCircle className="h-4 w-4 text-red-500" />
            <CardTitle className="text-sm font-medium text-red-500">Stream error</CardTitle>
          </div>
        </CardHeader>
        <CardContent className="pt-0">
          <div role="alert" className="rounded-md bg-slate-950 p-4 font-mono text-xs text-red-400">
            {displayError}
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-l-4 border-l-blue-500">
      <CardHeader className="pb-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Terminal className="h-4 w-4" />
            <CardTitle className="shrink-0 text-sm font-medium">
              {isHistoricalReview || isComplete ? 'Session Log' : 'Code Review Progress'}
            </CardTitle>
            {cloudAgentSessionId && (
              <span
                title={cloudAgentSessionId}
                className="bg-muted text-muted-foreground min-w-0 rounded px-2 py-0.5 font-mono text-xs font-normal break-all"
              >
                {cloudAgentSessionId}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:justify-end">
            {orderedAttempts.length > 1 && effectiveAttemptId && (
              <div className="flex items-center gap-2">
                <span className="sr-only">Select session attempt</span>
                <Select value={effectiveAttemptId} onValueChange={updateAttemptParam}>
                  <SelectTrigger size="sm" className="h-8 w-full min-w-56 sm:w-64">
                    <SelectValue placeholder="Select attempt" />
                  </SelectTrigger>
                  <SelectContent>
                    {orderedAttempts.map(attempt => (
                      <SelectItem key={attempt.id} value={attempt.id}>
                        {formatAttemptLabel(attempt)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            {isHistoricalReview && !isComplete ? (
              <Badge variant="secondary" className="gap-1.5" role="status" aria-live="polite">
                <AlertCircle className="h-3 w-3" />
                Historical
              </Badge>
            ) : isComplete ? (
              reviewStatus === 'failed' ? (
                <Badge variant="destructive" className="gap-1.5" role="status" aria-live="polite">
                  <XCircle className="h-3 w-3" />
                  Failed
                </Badge>
              ) : reviewStatus === 'cancelled' ? (
                <Badge variant="secondary" className="gap-1.5" role="status" aria-live="polite">
                  <XCircle className="h-3 w-3" />
                  Cancelled
                </Badge>
              ) : reviewStatus === 'interrupted' ? (
                <Badge variant="secondary" className="gap-1.5" role="status" aria-live="polite">
                  <AlertCircle className="h-3 w-3" />
                  Interrupted
                </Badge>
              ) : (
                <Badge
                  variant="default"
                  className="gap-1.5 bg-emerald-500 hover:bg-emerald-600"
                  role="status"
                  aria-live="polite"
                >
                  <CheckCircle2 className="h-3 w-3" />
                  Complete
                </Badge>
              )
            ) : (
              <Badge variant="secondary" className="gap-1.5" role="status" aria-live="polite">
                <Loader2 className="h-3 w-3 animate-spin" />
                {useWebSocket
                  ? connectionState.status === 'connecting' ||
                    connectionState.status === 'reconnecting'
                    ? 'Connecting...'
                    : 'Running'
                  : 'Running'}
              </Badge>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className="pt-0">
        <div
          ref={scrollRef}
          role="log"
          aria-live="polite"
          className="max-h-[500px] overflow-y-auto rounded-md bg-slate-950 p-4 font-mono text-xs dark:bg-slate-950"
          onScroll={e => {
            const element = e.currentTarget;
            const isAtBottom =
              Math.abs(element.scrollHeight - element.scrollTop - element.clientHeight) < 1;
            setAutoScroll(isAtBottom);
          }}
        >
          {displayError ? (
            <div role="alert" className="text-red-400">
              {displayError}
            </div>
          ) : displayEvents.length === 0 && !isHistoricalReview && !isComplete ? (
            <div className="flex items-center gap-2 text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Waiting for events...</span>
            </div>
          ) : displayEvents.length === 0 ? (
            <div className="text-slate-500">
              {isLoadingMessages ? (
                <div className="flex items-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Loading session log...</span>
                </div>
              ) : (
                <span>No session logs available.</span>
              )}
            </div>
          ) : (
            <div className="space-y-1">
              {displayEvents.map((event, index) => (
                <TranscriptRow key={event.key ?? index} event={event} />
              ))}
              {!isComplete && !isHistoricalReview && (
                <div className="flex items-center gap-2 px-2 py-1 text-slate-500">
                  <div className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" />
                  <span>Live</span>
                </div>
              )}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
