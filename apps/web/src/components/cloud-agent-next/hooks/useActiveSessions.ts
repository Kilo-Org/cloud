/**
 * Hook for polling active CLI sessions from the session-ingest worker.
 */

import { useEffect, useMemo, useRef } from 'react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import {
  cliConnectionDataSchema,
  heartbeatDataSchema,
  sessionEventPayloadSchema,
  sessionsListDataSchema,
  type ActiveSessionWithConnectionData,
  type SessionEventPayload,
} from '@kilocode/cloud-agent-sdk/schemas';
import { useUserWebConnection } from '../CloudAgentProvider';
import { activeSessionsListOptions } from '../active-sessions-query';

/**
 * A live row as the sidebar needs it: the connection wire shape plus the
 * fields `activeSessions.list` enriches from `cli_sessions_v2`. A WebSocket
 * payload carries none of them, so the merge below keeps the enriched copy —
 * the live-row filters read `createdOnPlatform` and `organizationId`.
 */
export type ActiveSession = ActiveSessionWithConnectionData & {
  worktreeId?: string;
  createdOnPlatform?: string;
  organizationId?: string | null;
  createdAt?: string;
  updatedAt?: string;
  lastActivityAt?: string;
  statusUpdatedAt?: string;
  scopedRosterWorktreeId?: string | null;
  scopedRosterFence?: string;
};

type CliConnectionPayload = {
  connectionId: string;
};

/**
 * One connection's `sessions.heartbeat`: the full snapshot of that
 * connection's root sessions, broadcast on its own. A cached row of this
 * connection that the snapshot omits has ended on it, so it is dropped; rows
 * of every other connection are untouched here.
 */
type RootHeartbeatPayload = {
  connectionId: string;
  sessions: ActiveSession[];
};

function isRootSession(session: { id: string; parentSessionId?: string | null }): boolean {
  return !session.parentSessionId;
}

export function getRootSessionsFromListPayload(value: unknown): ActiveSession[] | null {
  const parsed = sessionsListDataSchema.safeParse(value);
  if (!parsed.success) return null;
  return parsed.data.sessions.filter(isRootSession);
}

export function getRootSessionsFromHeartbeatPayload(value: unknown): RootHeartbeatPayload | null {
  const parsed = heartbeatDataSchema.safeParse(value);
  if (!parsed.success) return null;
  return {
    connectionId: parsed.data.connectionId,
    sessions: parsed.data.sessions
      .filter(isRootSession)
      .map(session => ({ ...session, connectionId: parsed.data.connectionId })),
  };
}

function getCliConnectionPayload(value: unknown): CliConnectionPayload | null {
  const parsed = cliConnectionDataSchema.safeParse(value);
  if (!parsed.success) return null;
  return parsed.data;
}

/**
 * Fields the sidebar reads that `activeSessions.list` enriches from
 * `cli_sessions_v2` and a connection payload never carries.
 */
const ENRICHED_FIELDS = [
  'worktreeId',
  'createdOnPlatform',
  'createdAt',
  'updatedAt',
  'lastActivityAt',
  'statusUpdatedAt',
] as const;

/**
 * Overlay the cache onto a wire row for an id we already know.
 *
 * `activeSessions.list` enriches a row from `cli_sessions_v2` and the wire row
 * is worse on every field this touches: the title is DB-authoritative (nothing
 * propagates a cloud rename back to the CLI, so the wire title stays stale
 * forever), and the origin, owner scope, and timestamp fields are absent from
 * the wire entirely. Dropping them on each heartbeat would also drop a live row
 * out of a filtered sidebar until the next poll refetch. A brand-new id still
 * shows exactly what the connection reported.
 *
 * `organizationId` is the exception: a row the query has since attributed must
 * take the query's value. A WebSocket row never carries one, so the fallback
 * below only applies to an already-attributed cache entry.
 */
function mergeCachedEnrichment(
  cached: ActiveSession | undefined,
  incoming: ActiveSession
): ActiveSession {
  if (!cached) return incoming;
  const merged: ActiveSession = {
    ...incoming,
    title: cached.title,
    // `null` is meaningful here: it is the personal scope, which the wire
    // cannot express, so only an absent value falls back to the incoming row.
    organizationId:
      incoming.organizationId !== undefined ? incoming.organizationId : cached.organizationId,
  };
  for (const field of ENRICHED_FIELDS) {
    const value = cached[field] !== undefined ? cached[field] : incoming[field];
    if (value !== undefined) merged[field] = value;
  }
  return merged;
}

/**
 * Merge one connection's heartbeat into the cached list.
 *
 * The heartbeating connection's rows come first, as they always have; the
 * sidebar decides the rendered order itself (`remotePriority` in
 * `ChatSidebar.tsx`), so a heartbeat cannot reshuffle what the user sees.
 *
 * A row another connection now owns is replaced in place rather than kept
 * alongside the reported one: the connection list attributes each session to
 * one connection, so a takeover must not render it twice.
 *
 * Only a row the heartbeating connection owns is dropped when the payload omits
 * it. A row another connection owns is kept even when its id is absent: the
 * payload is an aggregate that can lag a connection's own report, and a dropped
 * row is invisible to a scoped sidebar until the next poll attributes it again.
 */
export function applyActiveSessionsHeartbeat(
  currentSessions: ActiveSession[],
  payload: RootHeartbeatPayload
): ActiveSession[] {
  const cachedById = new Map(currentSessions.map(session => [session.id, session]));
  const reported = new Set(payload.sessions.map(session => session.id));
  return [
    ...payload.sessions.map(session => mergeCachedEnrichment(cachedById.get(session.id), session)),
    ...currentSessions.filter(
      session => !reported.has(session.id) && session.connectionId !== payload.connectionId
    ),
  ];
}

/**
 * Merge the full connection snapshot into the cached list. The payload already
 * carries every connection's rows in the server's order, so only the enriched
 * fields the wire lacks have to be carried over.
 *
 * A cached row the snapshot omits keeps its place: the snapshot is one
 * connection event, not the authoritative set, and dropping the row would hide
 * it from a scoped sidebar until the next poll attributes it.
 */
export function applyActiveSessionsList(
  currentSessions: ActiveSession[],
  incomingSessions: ActiveSession[]
): ActiveSession[] {
  const cachedById = new Map(currentSessions.map(session => [session.id, session]));
  const incomingById = new Map(incomingSessions.map(session => [session.id, session]));
  const merged = incomingSessions.map(session =>
    mergeCachedEnrichment(cachedById.get(session.id), session)
  );
  for (const session of currentSessions) {
    if (!incomingById.has(session.id)) merged.push(session);
  }
  return merged;
}

export function removeActiveSessionsForConnection(
  currentSessions: ActiveSession[],
  connectionId: string
): ActiveSession[] {
  return currentSessions.filter(session => session.connectionId !== connectionId);
}

/** Push bursts coalesce into at most one roster read per window. */
const ROSTER_PUSH_INVALIDATE_WINDOW_MS = 250;

type RosterEventPayload = Extract<
  SessionEventPayload,
  {
    type: 'session.created' | 'session.updated' | 'session.status.updated' | 'session.deleted';
  }
>;

/**
 * True when a pushed session event belongs to this roster's tenant, or touches
 * a row the roster currently shows. Only then is its exact query invalidated.
 */
function pushMatchesRoster(
  payload: RosterEventPayload,
  scopeOrganizationId: string | null,
  shownSessions: readonly ActiveSession[]
): boolean {
  const touchesShown = (sessionId: string) =>
    shownSessions.some(session => session.id === sessionId);
  if (payload.type === 'session.deleted') {
    return (
      payload.data.organizationId === scopeOrganizationId || touchesShown(payload.data.sessionId)
    );
  }
  if (payload.type === 'session.status.updated') {
    if ('session' in payload.data) {
      const row = payload.data.session;
      return row.organizationId === scopeOrganizationId || touchesShown(row.sessionId);
    }
    // The lightweight status frame carries no scope; it matches only a row the
    // roster shows.
    return touchesShown(payload.data.sessionId);
  }
  const row = payload.data.session;
  return row.organizationId === scopeOrganizationId || touchesShown(row.sessionId);
}

type ActiveSessionsQueryData = {
  sessions: ActiveSession[];
};

export function useActiveSessions({
  organizationId,
  tenant,
  scoped,
  paused,
}: {
  organizationId?: string;
  tenant?: string | null;
  scoped: boolean;
  paused: boolean;
}): {
  activeSessions: ActiveSession[];
  isLoading: boolean;
  rosterError?: 'retryable' | 'refused';
  retryRoster: () => void;
} {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const sharedConnection = useUserWebConnection();
  const queryOptions = useMemo(
    () => activeSessionsListOptions(trpc, { organizationId, tenant }),
    [organizationId, tenant, trpc]
  );
  const suspended = paused || queryOptions.queryFn === skipToken;
  // The roster reads a tenant-keyed cache entry; a push must invalidate that
  // exact key, or the read lands in a cache nobody reads.
  const activeSessionsQueryKey = queryOptions.queryKey;
  const { data, error, isLoading, refetch } = useQuery({
    ...queryOptions,
    enabled: !suspended,
    retry: scoped
      ? (count, error) => count < 2 && error.data?.code === 'SERVICE_UNAVAILABLE'
      : undefined,
    // The UTS-scoped roster keeps the base poll: a tenant CLI claim or release
    // reaches Postgres without a signal on the user socket.
    refetchInterval: scoped
      ? query =>
          query.state.error && query.state.error.data?.code !== 'SERVICE_UNAVAILABLE'
            ? false
            : 10_000
      : undefined,
    staleTime: 5_000,
  });
  const rosterError =
    scoped && !suspended && error
      ? error.data?.code === 'SERVICE_UNAVAILABLE'
        ? 'retryable'
        : 'refused'
      : undefined;
  const activeSessions = useMemo(
    () => (suspended || rosterError ? [] : (data?.sessions ?? []).filter(isRootSession)),
    [data?.sessions, suspended, rosterError]
  );

  // The refetch identity and the query key can change on a re-render; a push's
  // timer must survive that, or a busy turn never settles into one read.
  const refetchRef = useRef(refetch);
  refetchRef.current = refetch;
  const queryKeyRef = useRef(activeSessionsQueryKey);
  queryKeyRef.current = activeSessionsQueryKey;
  const invalidationTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(
    () => () => {
      for (const timer of invalidationTimers.current.values()) clearTimeout(timer);
      invalidationTimers.current.clear();
    },
    []
  );

  useEffect(() => {
    // The UTS-scoped roster keeps the base poll and subscribes to nothing: a
    // tenant CLI claim or release has no signal on this socket.
    if (!sharedConnection || scoped || suspended) return;
    const scopeOrganizationId = tenant ?? organizationId ?? null;
    const tenantRestricted = scopeOrganizationId !== null;
    const invalidateRoster = () => {
      // One read per key per short window: a busy turn's session events do not
      // become a read storm. Capture the key now: the scope can change before
      // the window elapses, and the event belongs to the key it arrived under.
      const key = queryKeyRef.current;
      const keyHash = JSON.stringify(key);
      if (invalidationTimers.current.has(keyHash)) return;
      invalidationTimers.current.set(
        keyHash,
        setTimeout(() => {
          invalidationTimers.current.delete(keyHash);
          // Cancel first: a pending read without data is only awaited by
          // invalidateQueries, not replaced. The invalidation then reads the
          // pushed state, so the read after it wins.
          void queryClient
            .cancelQueries({ queryKey: key, exact: true })
            .then(() => queryClient.invalidateQueries({ queryKey: key, exact: true }));
        }, ROSTER_PUSH_INVALIDATE_WINDOW_MS)
      );
    };

    // Both tenants read their own roster; only the unscoped personal roster may
    // adopt account-wide relay rows.
    let pendingLiveUpdate = Promise.resolve();
    const updateCachedSessions = (
      update: (sessions: ActiveSession[]) => ActiveSession[],
      refetchAfterUpdate = false
    ) => {
      // Capture the key when the event arrives, not when the queued write runs.
      const key = queryKeyRef.current;
      pendingLiveUpdate = pendingLiveUpdate.then(async () => {
        await queryClient.cancelQueries({ queryKey: key });
        queryClient.setQueryData<ActiveSessionsQueryData>(key, current => ({
          sessions: update((current?.sessions ?? []).filter(isRootSession)),
        }));
        if (refetchAfterUpdate) void refetchRef.current();
      });
    };
    const refreshActiveSessions = () => {
      const key = queryKeyRef.current;
      pendingLiveUpdate = pendingLiveUpdate.then(async () => {
        await queryClient.cancelQueries({ queryKey: key });
        void refetchRef.current();
      });
    };

    const unsubscribe = sharedConnection.onSystemEvent(event => {
      if (
        event.event === 'sessions.list' ||
        event.event === 'sessions.heartbeat' ||
        event.event === 'cli.connected' ||
        event.event === 'cli.disconnected'
      ) {
        // Relay events are account-wide. A tenant-restricted roster cannot
        // attribute them and reconciles its exact read, as the base hook did;
        // the unscoped personal roster keeps the base cache handling.
        if (tenantRestricted) {
          void refetchRef.current({ cancelRefetch: false });
          return;
        }
        if (event.event === 'sessions.list') {
          const sessions = getRootSessionsFromListPayload(event.data);
          if (sessions) {
            updateCachedSessions(current => applyActiveSessionsList(current, sessions));
          }
        }
        if (event.event === 'sessions.heartbeat') {
          const payload = getRootSessionsFromHeartbeatPayload(event.data);
          if (payload) {
            updateCachedSessions(sessions => applyActiveSessionsHeartbeat(sessions, payload));
          }
        }
        if (event.event === 'cli.disconnected') {
          const payload = getCliConnectionPayload(event.data);
          if (payload) {
            updateCachedSessions(
              sessions => removeActiveSessionsForConnection(sessions, payload.connectionId),
              true
            );
          }
        }
        if (event.event === 'cli.connected') refreshActiveSessions();
        return;
      }

      const parsed = sessionEventPayloadSchema.safeParse({ type: event.event, data: event.data });
      if (!parsed.success) return;
      const payload = parsed.data;
      if (payload.type === 'cloud.roster.changed') {
        // The frame names its tenant, so a hosted chat that has no legacy row can enter or leave
        // that tenant's roster without polling. The exact read stays the authority.
        if (payload.data.organizationId === scopeOrganizationId) invalidateRoster();
        return;
      }
      if (
        payload.type !== 'session.created' &&
        payload.type !== 'session.updated' &&
        payload.type !== 'session.status.updated' &&
        payload.type !== 'session.deleted'
      )
        return;
      const shownSessions = (
        queryClient.getQueryData<ActiveSessionsQueryData>(activeSessionsQueryKey)?.sessions ?? []
      ).filter(isRootSession);
      if (pushMatchesRoster(payload, scopeOrganizationId, shownSessions)) invalidateRoster();
    });

    const offConnection = sharedConnection.onConnectionChange(connected => {
      if (!connected) return;
      // A dropped socket can miss a cli.disconnected, and the attach snapshot
      // is the authoritative aggregate: converge with one exact read so a dead
      // busy row cannot survive until focus or a later matching push.
      const key = queryKeyRef.current;
      void queryClient
        .cancelQueries({ queryKey: key, exact: true })
        .then(() => queryClient.invalidateQueries({ queryKey: key, exact: true }));
    });

    return () => {
      unsubscribe();
      offConnection();
    };
  }, [organizationId, queryClient, scoped, sharedConnection, suspended, tenant]);

  return {
    activeSessions,
    isLoading,
    rosterError,
    retryRoster: () => {
      if (!suspended) void refetch();
    },
  };
}
