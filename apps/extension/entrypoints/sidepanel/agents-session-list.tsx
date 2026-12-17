/* eslint-disable import/max-dependencies */
/* eslint-disable max-lines -- Cohesive list component; splitting Active/History sections would reduce clarity */
import { useQuery, useQueryClient, useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import type { JSX } from 'react';
import {
  AlertTriangle,
  Bot,
  Cloud,
  History,
  Plus,
  Search,
  TerminalSquare,
  WifiOff,
} from 'lucide-react';
import { z } from 'zod';
import { displayRepoName, relativeTime } from './agents-format';
import { useExtensionAgents } from './agents-provider';
import { describeFetchError, ErrorNotice } from './error-notice';
import {
  activeSessionsQueryKey,
  sessionHistoryQueryKey,
  sessionSearchQueryKey,
} from '@/src/shared/side-panel-query-options';

/**
 * Input for `activeSessions.list`. Both the Active section and the History
 * section observe this query; an identical key plus input means React Query
 * serves them from one request.
 */
const activeSessionsListInput = (organizationId: string | null) => ({
  includeCloudAgentSessions: true,
  organizationId,
});

const HISTORY_PAGE_LIMIT = 30;
const SEARCH_LIMIT = 50;
const MIN_SEARCH_LENGTH = 2;
const ACTIVE_POLL_CONNECTED_MS = 30_000;
const ACTIVE_POLL_DISCONNECTED_MS = 10_000;
/** Suppress the Offline pill during the initial dial and transient blips. */
const OFFLINE_PILL_GRACE_MS = 5000;
const SESSION_EVENT_COALESCE_MS = 250;
const CLI_SESSIONS_STALE_MS = 30_000;
const CLI_SESSIONS_MAX_PAGES = 5;

const SESSION_EVENT_NAMES = [
  'session.created',
  'session.updated',
  'session.status.updated',
  'session.deleted',
] as const;

type SessionEventPayloadLike = {
  readonly session?: { readonly id?: string; readonly organizationId?: string | null } | null;
  readonly sessionId?: string;
  readonly organizationId?: string | null;
};

/**
 * Match a UserWeb session event against the active list's current scope.
 * Session rows and delete events carry an organization id; lightweight
 * status frames only carry a sessionId and match when that session is
 * already listed.
 */
export const sessionEventMatchesActiveScope = ({
  cachedSessionIds,
  organizationId,
  payload,
}: {
  cachedSessionIds: ReadonlySet<string>;
  organizationId: string | null;
  payload: SessionEventPayloadLike;
}): boolean => {
  const session = payload.session ?? null;
  const sessionId = session?.id ?? payload.sessionId;
  if (typeof sessionId === 'string' && cachedSessionIds.has(sessionId)) {
    return true;
  }
  const eventOrganizationId =
    session !== null
      ? session.organizationId
      : Object.prototype.hasOwnProperty.call(payload, 'organizationId')
        ? payload.organizationId
        : undefined;
  if (eventOrganizationId === undefined) {
    return false;
  }
  if (organizationId === null) {
    return eventOrganizationId === null;
  }
  if (eventOrganizationId === null) {
    return false;
  }
  return eventOrganizationId.toLowerCase() === organizationId.toLowerCase();
};

/** Bound forward pagination so page 1 (newest sessions) is never evicted. */
export const cliSessionsNextPageParam = <Page extends { nextCursor?: string | null }>(
  lastPage: Page,
  allPages: readonly Page[]
): string | undefined => {
  if (allPages.length >= CLI_SESSIONS_MAX_PAGES) {
    return undefined;
  }
  return lastPage.nextCursor ?? undefined;
};

/** One scheduled grace window: when the timer was armed, and when it is due. */
interface GraceWindow {
  readonly dueAt: number;
  readonly startedAt: number;
}

const errorStatusShapeSchema = z.looseObject({
  data: z.looseObject({ httpStatus: z.number().optional() }).optional(),
  shape: z
    .looseObject({ data: z.looseObject({ httpStatus: z.number().optional() }).optional() })
    .optional(),
});

/** HTTP status a tRPC client error carries, so the copy names the real cause. */
export const queryErrorStatus = (error: unknown): number | undefined => {
  const parsed = errorStatusShapeSchema.safeParse(error);
  if (!parsed.success) {
    return undefined;
  }
  return parsed.data.data?.httpStatus ?? parsed.data.shape?.data?.httpStatus;
};

interface ActiveSessionRow {
  id: string;
  title: string | null;
  status: string | null;
  repository: string | null;
  gitBranch: string | null;
  isCloudAgent: boolean;
}

/**
 * Maps a typed active session wire row to the row the UI expects.
 * Extracted so tests can assert the `connectionId === 'cloud-agent'`
 * marker and gitUrl/gitBranch/status field access.
 */
export function mapActiveSessionRow(params: {
  id: string;
  title: string;
  status: string;
  connectionId: string;
  gitUrl?: string;
  gitBranch?: string;
}): ActiveSessionRow {
  return {
    gitBranch: params.gitBranch ?? null,
    id: params.id,
    isCloudAgent: params.connectionId === 'cloud-agent',
    repository: params.gitUrl ?? null,
    status: params.status,
    title: params.title ?? null,
  };
}

interface HistorySessionRow {
  id: string;
  title: string | null;
  updatedAt: string;
}

/**
 * Maps a typed history/list wire row (as received from cliSessionsV2.list or
 * cliSessionsV2.search) to the UI row. Extracted so tests can assert the
 * `results`/`cliSessions` field mapping without rendering the component.
 */
export function mapHistorySessionRow(params: {
  session_id: string;
  title: string | null;
  updated_at: string;
}): HistorySessionRow {
  return {
    id: params.session_id,
    title: params.title,
    updatedAt: params.updated_at,
  };
}

/**
 * Map a wire status to one badge vocabulary. The wire carries `busy` for a
 * cloud agent and `running` for a CLI session; both mean the same thing to a
 * reader, so they render the same label.
 */
export const sessionStatusBadge = (
  status: string | null
): { label: string; className: string } | null => {
  if (status === null || status === '') {
    return null;
  }
  const lowerStatus = status.toLowerCase();
  if (lowerStatus === 'question' || lowerStatus === 'permission') {
    return { className: 'bg-status-yellow-500/15 text-status-yellow-500', label: 'Needs input' };
  }
  if (lowerStatus === 'running' || lowerStatus === 'busy') {
    return { className: 'bg-status-green-500/15 text-status-green-500', label: 'Running' };
  }
  if (lowerStatus === 'retry') {
    return { className: 'bg-status-yellow-500/15 text-status-yellow-500', label: 'Retrying' };
  }
  return {
    className: 'bg-surface-selected text-foreground-muted',
    label: lowerStatus.charAt(0).toUpperCase() + lowerStatus.slice(1),
  };
};

/** One vertical rhythm for both sections. */
const sectionClass = 'space-y-2 px-4 py-2';

/**
 * One text column for both sections: an Active row indents its title by
 * px-2 (8px) + a size-3.5 icon (14px) + gap-1.5 (6px) = 28px. `pl-7` puts a
 * History row, a sub-line, and an empty line on that same left edge.
 */
const rowTextColumnClass = 'py-1.5 pl-7 pr-2';

/** One empty-state treatment for both sections. */
const emptyStateClass = 'type-label pl-7 pr-2 text-foreground-muted';

/**
 * Pick the History empty-state copy. With active sessions listed above, the
 * account is not empty, so the first-run sentence would be a false statement.
 */
export const historyEmptyMessage = ({
  hasActiveSessions,
  isSearching,
}: {
  hasActiveSessions: boolean;
  isSearching: boolean;
}): string => {
  if (isSearching) {
    return 'No sessions match your search.';
  }
  return hasActiveSessions
    ? 'No past sessions yet.'
    : 'No sessions yet. Start your first session above.';
};

const ActiveSessionsSection = ({
  onOpenSession,
  organizationId,
}: {
  onOpenSession: (kiloSessionId: string) => void;
  organizationId: string | null;
}): JSX.Element => {
  const { isActive = true, token, trpcClient, userWebConnection } = useExtensionAgents();
  const queryClient = useQueryClient();
  const [connected, setConnected] = useState(() => userWebConnection.isConnected());
  const [showOffline, setShowOffline] = useState(false);
  // The grace window the effect below schedules, exposed for the E2E.
  // The effect runs after real async work: auth, storage, or the connect attempt.
  // `Date.now()` is the page clock the test drives, so both instants are exact in its frame.
  const [offlineGrace, setOfflineGrace] = useState<GraceWindow | null>(null);

  useEffect(() => {
    const unsubscribe = userWebConnection.onConnectionChange((connectedStatus: boolean) => {
      setConnected(connectedStatus);
    });
    return unsubscribe;
  }, [userWebConnection]);

  // Show the pill only after the connection stays down past the grace period.
  useEffect(() => {
    if (!isActive || connected) {
      setShowOffline(false);
      setOfflineGrace(null);
      return;
    }
    const startedAt = Date.now();
    setOfflineGrace({ dueAt: startedAt + OFFLINE_PILL_GRACE_MS, startedAt });
    const timer = setTimeout(() => {
      setShowOffline(true);
    }, OFFLINE_PILL_GRACE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [connected, isActive]);

  // Subscribe UserWeb events → invalidate active list, scoped and coalesced.
  useEffect(() => {
    if (!isActive) {
      return;
    }
    const queryKey = activeSessionsQueryKey({ organizationId, token });
    let invalidationTimer: ReturnType<typeof setTimeout> | null = null;

    const unsubs = SESSION_EVENT_NAMES.map(event =>
      userWebConnection.onSessionEvent(event, payload => {
        const cached = queryClient.getQueryData<{ sessions?: { id: string }[] }>(queryKey);
        const cachedSessionIds = new Set((cached?.sessions ?? []).map(session => session.id));
        if (
          !sessionEventMatchesActiveScope({
            cachedSessionIds,
            organizationId,
            payload,
          })
        ) {
          return;
        }
        if (invalidationTimer !== null) {
          return;
        }
        invalidationTimer = setTimeout(() => {
          invalidationTimer = null;
          void queryClient.invalidateQueries({ exact: true, queryKey });
        }, SESSION_EVENT_COALESCE_MS);
      })
    );

    return () => {
      if (invalidationTimer !== null) {
        clearTimeout(invalidationTimer);
      }
      for (const unsub of unsubs) {
        unsub();
      }
    };
  }, [isActive, userWebConnection, queryClient, organizationId, token]);

  const { data, error, isError, isLoading, refetch, isRefetching } = useQuery({
    enabled: isActive,
    queryFn: () => trpcClient.activeSessions.list.query(activeSessionsListInput(organizationId)),
    queryKey: activeSessionsQueryKey({ organizationId, token }),
    refetchInterval: isActive
      ? connected
        ? ACTIVE_POLL_CONNECTED_MS
        : ACTIVE_POLL_DISCONNECTED_MS
      : false,
  });

  const sessions: ActiveSessionRow[] = useMemo(
    () => data?.sessions.map(session => mapActiveSessionRow(session)) ?? [],
    [data]
  );

  const errorDescription = describeFetchError(error, queryErrorStatus(error));

  if (isLoading) {
    return (
      <div className={sectionClass}>
        <div className="flex items-center gap-2">
          <Bot className="size-4 text-foreground-muted" />
          <span className="type-label text-foreground-muted">Active</span>
          <span className="h-4 w-12 animate-pulse rounded bg-surface-selected" />
        </div>
      </div>
    );
  }

  if (isError && data === undefined) {
    return (
      <div className={sectionClass}>
        <div className="flex items-center gap-2">
          <Bot className="size-4 text-foreground-muted" />
          <span className="type-label text-foreground-muted">Active</span>
        </div>
        <ErrorNotice
          action={errorDescription.action}
          busy={isRefetching}
          detail={errorDescription.detail}
          onRetry={() => void refetch()}
          retryable={errorDescription.retryable}
          title={errorDescription.title}
        />
      </div>
    );
  }

  return (
    <div className={sectionClass}>
      <div
        className="flex items-center gap-2"
        data-offline-grace-due-at={offlineGrace === null ? undefined : String(offlineGrace.dueAt)}
        data-offline-grace-started-at={
          offlineGrace === null ? undefined : String(offlineGrace.startedAt)
        }
      >
        <Bot className="size-4 text-foreground-muted" />
        <span className="type-label text-foreground-muted">Active</span>
        {showOffline ? (
          <span className="flex items-center gap-1 rounded-full bg-surface-selected px-1.5 py-0.5 type-label text-foreground-muted">
            <WifiOff className="size-3" />
            Offline
          </span>
        ) : null}
      </div>
      {isError ? (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-raised p-2">
          <AlertTriangle className="size-4 shrink-0 text-status-red-400" />
          <p className="min-w-0 flex-1 type-label text-status-red-400">{errorDescription.title}</p>
          {errorDescription.retryable ? (
            <button
              className="h-7 shrink-0 rounded-md border border-border bg-surface-overlay px-2 type-label text-foreground-on-secondary transition hover:bg-surface-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring"
              disabled={isRefetching}
              onClick={() => void refetch()}
              type="button"
            >
              {isRefetching ? 'Retrying…' : 'Retry'}
            </button>
          ) : null}
        </div>
      ) : null}
      {sessions.length === 0 ? (
        <p className={emptyStateClass}>No active sessions</p>
      ) : (
        <div className="space-y-0.5">
          {sessions.map(session => {
            const badge = sessionStatusBadge(session.status);
            const PlatformIcon = session.isCloudAgent ? Cloud : TerminalSquare;
            const platformLabel = session.isCloudAgent ? 'Cloud agent' : 'CLI';
            const repoLine = [
              session.repository === null ? null : displayRepoName(session.repository),
              session.gitBranch,
            ]
              .filter(Boolean)
              .join(' · ');
            return (
              <button
                className="w-full rounded-md px-2 py-1.5 text-left type-body transition hover:bg-surface-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring"
                data-session-id={session.id}
                key={session.id}
                onClick={() => {
                  onOpenSession(session.id);
                }}
                type="button"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <PlatformIcon
                      aria-label={platformLabel}
                      className="size-3.5 shrink-0 text-foreground-muted"
                      role="img"
                    >
                      <title>{platformLabel}</title>
                    </PlatformIcon>
                    <span className="truncate text-foreground">
                      {session.title ?? 'Untitled session'}
                    </span>
                  </span>
                  {badge ? (
                    <span
                      className={`shrink-0 rounded-full px-1.5 py-0.5 type-label ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                  ) : null}
                </div>
                {repoLine === '' ? null : (
                  <p className="mt-0.5 truncate pl-5 type-label text-foreground-muted">
                    {repoLine}
                  </p>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

const HistorySessionsSection = ({
  onOpenSession,
  organizationId,
}: {
  onOpenSession: (kiloSessionId: string) => void;
  organizationId: string | null;
}): JSX.Element => {
  const { isActive = true, token, trpcClient } = useExtensionAgents();
  const [inputValue, setInputValue] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  // Live sessions already have a row in the Active section. Observing the same
  // Query (identical key + input) costs no extra request and keeps the two
  // Sections consistent on every refetch.
  const { data: activeData } = useQuery({
    enabled: isActive,
    queryFn: () => trpcClient.activeSessions.list.query(activeSessionsListInput(organizationId)),
    queryKey: activeSessionsQueryKey({ organizationId, token }),
  });
  const activeIds = useMemo(
    () => new Set((activeData?.sessions ?? []).map(session => session.id)),
    [activeData]
  );

  // Debounce search input so we don't request on every keystroke.
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchQuery(inputValue);
    }, 300);
    return () => {
      clearTimeout(timer);
    };
  }, [inputValue]);

  const isSearching = searchQuery.trim().length >= MIN_SEARCH_LENGTH;

  const {
    data: searchData,
    error: searchError,
    isError: isSearchError,
    isLoading: isSearchLoading,
    refetch: searchRefetch,
    isRefetching: isSearchRefetching,
  } = useQuery({
    enabled: isActive && isSearching,
    queryFn: () =>
      trpcClient.cliSessionsV2.search.query({
        limit: SEARCH_LIMIT,
        organizationId,
        search_string: searchQuery.trim(),
      }),
    queryKey: sessionSearchQueryKey({ organizationId, token }, searchQuery.trim()),
    staleTime: CLI_SESSIONS_STALE_MS,
  });

  const {
    data: historyData,
    error: historyError,
    isError: isHistoryError,
    isLoading: isHistoryLoading,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    refetch: historyRefetch,
    isRefetching: isHistoryRefetching,
  } = useInfiniteQuery({
    enabled: isActive && !isSearching,
    getNextPageParam: (lastPage, allPages) => cliSessionsNextPageParam(lastPage, allPages),
    initialPageParam: undefined as string | undefined,
    maxPages: CLI_SESSIONS_MAX_PAGES,
    queryFn: ({ pageParam }: { pageParam: string | undefined }) =>
      trpcClient.cliSessionsV2.list.query({
        includeChildren: false,
        limit: HISTORY_PAGE_LIMIT,
        orderBy: 'updated_at',
        organizationId,
        ...(pageParam === undefined ? {} : { cursor: pageParam }),
      }),
    queryKey: sessionHistoryQueryKey({ organizationId, token }),
    staleTime: CLI_SESSIONS_STALE_MS,
  });

  const allHistoryRows: HistorySessionRow[] = useMemo(
    () =>
      historyData?.pages.flatMap(page =>
        page.cliSessions.map(session => mapHistorySessionRow(session))
      ) ?? [],
    [historyData]
  );

  const searchRows: HistorySessionRow[] = useMemo(
    () =>
      searchData ? (searchData.results?.map(session => mapHistorySessionRow(session)) ?? []) : [],
    [searchData]
  );

  const hasError = isSearching ? isSearchError : isHistoryError;
  const activeError = isSearching ? searchError : historyError;
  const errorDescription = describeFetchError(activeError, queryErrorStatus(activeError));
  const isLoading = isSearching ? isSearchLoading : isHistoryLoading;
  const refetch = () => {
    if (isSearching) {
      void searchRefetch();
    } else {
      void historyRefetch();
    }
  };
  const isRefetching = isSearching ? isSearchRefetching : isHistoryRefetching;
  const rows = isSearching ? searchRows : allHistoryRows.filter(row => !activeIds.has(row.id));
  const hasNoResults = !isLoading && !hasError && rows.length === 0;
  // Hide the search box when there is nothing to search and no query typed.
  const showSearch = inputValue !== '' || isLoading || hasError || rows.length > 0;

  return (
    <div className={sectionClass}>
      <div className="flex items-center gap-2">
        <History className="size-4 text-foreground-muted" />
        <span className="type-label text-foreground-muted">History</span>
      </div>

      {/* Search box */}
      {showSearch ? (
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-foreground-muted" />
          <input
            aria-label="Search sessions"
            className="h-8 w-full rounded-md border border-border bg-input-bg pl-7.5 pr-2 type-body text-foreground placeholder:text-foreground-muted outline-none transition focus-visible:ring-2 focus-visible:ring-brand-primary-ring"
            onChange={changeEvent => {
              setInputValue(changeEvent.currentTarget.value);
            }}
            placeholder="Search sessions…"
            type="search"
            value={inputValue}
          />
        </div>
      ) : null}

      {/* Error state */}
      {hasError ? (
        <ErrorNotice
          action={errorDescription.action}
          busy={isRefetching}
          detail={errorDescription.detail}
          onRetry={refetch}
          retryable={errorDescription.retryable}
          title={errorDescription.title}
        />
      ) : null}

      {/* Loading state */}
      {isLoading ? (
        <div className="space-y-0.5">
          {[1, 2, 3].map(idx => (
            <div className={`flex items-center gap-2 ${rowTextColumnClass}`} key={idx}>
              <span className="h-3 flex-1 animate-pulse rounded bg-surface-selected" />
              <span className="h-3 w-10 animate-pulse rounded bg-surface-selected" />
            </div>
          ))}
        </div>
      ) : null}

      {/* Empty state */}
      {hasNoResults ? (
        <p className={emptyStateClass}>
          {historyEmptyMessage({ hasActiveSessions: activeIds.size > 0, isSearching })}
        </p>
      ) : null}

      {/* Row list */}
      {!hasError && !isLoading && rows.length > 0 ? (
        <div className="space-y-0.5">
          {rows.map(session => (
            <button
              className={`w-full rounded-md text-left type-body transition hover:bg-surface-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring ${rowTextColumnClass}`}
              data-session-id={session.id}
              key={session.id}
              onClick={() => {
                onOpenSession(session.id);
              }}
              type="button"
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className={`truncate ${session.title === null ? 'text-foreground-muted' : 'text-foreground'}`}
                >
                  {session.title ?? 'Untitled session'}
                </span>
                <span className="shrink-0 type-label text-foreground-muted">
                  {relativeTime(session.updatedAt)}
                </span>
              </div>
            </button>
          ))}
        </div>
      ) : null}

      {/* Load more */}
      {!isSearching && hasNextPage ? (
        <button
          className="h-8 w-full rounded-md border border-border bg-surface-overlay type-label text-foreground-on-secondary transition hover:bg-surface-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring disabled:cursor-not-allowed disabled:opacity-50"
          disabled={isFetchingNextPage}
          onClick={() => {
            void fetchNextPage();
          }}
          type="button"
        >
          {isFetchingNextPage ? 'Loading…' : 'Load more'}
        </button>
      ) : null}
    </div>
  );
};

// eslint-disable-next-line max-lines -- Cohesive list component; splitting Active/History sections would reduce clarity
export const AgentsSessionList = ({
  onNewSession,
  onOpenSession,
}: {
  onNewSession: () => void;
  onOpenSession: (kiloSessionId: string) => void;
}): JSX.Element => {
  const { organizationId } = useExtensionAgents();

  return (
    <div className="agent-conversation-scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto">
      {/* New session CTA */}
      <div className="shrink-0 px-4 pt-3">
        <button
          className="flex h-10 w-full items-center justify-center gap-2 rounded-md bg-brand-primary type-label font-medium text-brand-primary-foreground transition hover:bg-brand-primary-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background"
          onClick={onNewSession}
          type="button"
        >
          <Plus className="size-4" />
          New session
        </button>
      </div>

      <ActiveSessionsSection onOpenSession={onOpenSession} organizationId={organizationId} />
      <HistorySessionsSection onOpenSession={onOpenSession} organizationId={organizationId} />
    </div>
  );
};
