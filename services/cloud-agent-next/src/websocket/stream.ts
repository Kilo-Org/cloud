/**
 * Stream handler for the /stream WebSocket endpoint.
 *
 * This module provides the client-facing WebSocket handler that:
 * - Accepts WebSocket connections with hibernation support
 * - Replays historical events based on client filters
 * - Broadcasts new events to matching connected clients
 */

import type {
  StreamFilters,
  StreamEvent,
  StoredEvent,
  StreamAttachment,
  StreamError,
  StreamErrorCode,
} from './types.js';
import type { SessionId, EventId } from '../types/ids.js';
import { InvalidStreamFiltersError, parseStreamFilters, matchesFilters } from './filters.js';
import { closeWebSocketQuietly } from '../shared/websocket-close.js';
import { isTransientDurableObjectFailure } from '@kilocode/worker-utils';
import type { SessionEventQueries } from '../control-plane/session/event-queries.js';
import type {
  CloudStatusData,
  ConnectedEventData,
  CommandsAvailableData,
} from '../shared/protocol.js';
import { logger } from '../logger.js';
import { projectKilocodeEventForDisplay } from '../shared/tool-display-projection.js';
import type { CloudMessageFailedPayload } from '@kilocode/cloud-agent-sdk/schemas';
import type { SandboxStatusSnapshot } from '../shared/sandbox-status.js';
import {
  revalidateUtsSocket,
  utsSocketAuthorizationExpired,
  utsSocketHeaderState,
  utsSocketLiveness,
  utsSocketRecheckDue,
  utsSocketUncheckedGap,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  type UtsSocketRevocationChecker,
} from '../uts-socket-revocation.js';

/**
 * Approximate byte budget per replay round.
 *
 * Each round lazily iterates the SQLite cursor, serializes events and sends
 * them over the WebSocket. Once the cumulative size of the serialized
 * messages in a round exceeds this threshold the round stops, the cursor
 * is abandoned, and a fresh query starts from the last sent event ID.
 *
 * This caps peak memory to roughly one round's worth of serialized JSON
 * regardless of how many events or how large each payload is.
 * At least one event is always sent per round to guarantee forward progress.
 */
const REPLAY_BATCH_BYTES = 1_048_576; // 1 MiB

/** Bounds on the live events one socket holds while its replay runs. */
const MAX_HELD_LIVE_EVENTS = 2_000;
const MAX_HELD_LIVE_BYTES = 4 * 1_048_576;

/** Per-Session-DO bounds on concurrent stream sockets, replays, and held live bytes. */
const MAX_STREAM_CLIENTS = 32;
const MAX_CONCURRENT_REPLAYS = 8;
const MAX_TOTAL_HELD_LIVE_BYTES = 16 * 1_048_576;

type ReplayBudget = { activeReplays: number; heldBytes: number };

/**
 * Replay concurrency and aggregate held-live bytes for one Session DO. A DO
 * creates a new stream handler for each request, so the budget is keyed by
 * DurableObjectState to share across handlers while isolating distinct DOs.
 */
const replayBudgets = new WeakMap<DurableObjectState, ReplayBudget>();

function replayBudgetFor(state: DurableObjectState): ReplayBudget {
  let budget = replayBudgets.get(state);
  if (budget === undefined) {
    budget = { activeReplays: 0, heldBytes: 0 };
    replayBudgets.set(state, budget);
  }
  return budget;
}

type HeldLiveEvents = {
  events: StoredEvent[];
  bytes: number;
  budget: ReplayBudget;
  overflowed: boolean;
  /** True while deferred pre-replay work runs before replay/held flush starts. */
  preparing: boolean;
  skipReplay: boolean;
  filters: StreamFilters;
};

/**
 * Sockets whose replay is running. Replay yields between batches, and a live frame sent then would
 * advance the client past stored rows it has not received. Keyed by socket because a Session DO
 * creates a handler for each call.
 */
const replayingSockets = new WeakMap<WebSocket, HeldLiveEvents>();

/** Attendance cleanup hooks for server-initiated closes, which emit no webSocketClose event. */
const streamSocketCloseHooks = new WeakMap<WebSocket, (ws: WebSocket) => void>();

function closeStreamSocket(ws: WebSocket, code: number, reason: string): void {
  closeWebSocketQuietly(ws, code, reason);
  const hook = streamSocketCloseHooks.get(ws);
  if (hook === undefined) return;
  streamSocketCloseHooks.delete(ws);
  hook(ws);
}

function releaseHeldEvents(ws: WebSocket): void {
  const held = replayingSockets.get(ws);
  if (held === undefined) return;
  replayingSockets.delete(ws);
  held.budget.heldBytes -= held.bytes;
  held.bytes = 0;
  held.events = [];
}

type SentSandboxStatus = { observedAt: number; fingerprint: string };

/** Last sandbox status delivered to a socket, so bootstrap and proxy frames cannot race. */
const sentSandboxStatuses = new WeakMap<WebSocket, SentSandboxStatus>();

function canonicalStatusValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalStatusValue).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([key, entry]) => key !== 'observedAt' && entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalStatusValue(entry)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function sandboxStatusState(snapshot: unknown): SentSandboxStatus | null {
  if (snapshot === null || typeof snapshot !== 'object') return null;
  const observedAt = (snapshot as { observedAt?: unknown }).observedAt;
  if (typeof observedAt !== 'number') return null;
  return { observedAt, fingerprint: canonicalStatusValue(snapshot) };
}

function sandboxStatusFromPayload(payload: string): SentSandboxStatus | null {
  try {
    return sandboxStatusState(JSON.parse(payload));
  } catch {
    return null;
  }
}

function shouldSendSandboxStatus(ws: WebSocket, status: SentSandboxStatus): boolean {
  const seen = sentSandboxStatuses.get(ws);
  if (seen === undefined) return true;
  if (seen.fingerprint === status.fingerprint) return false;
  return status.observedAt >= seen.observedAt;
}

function rememberSandboxStatus(ws: WebSocket, status: SentSandboxStatus): void {
  sentSandboxStatuses.set(ws, status);
}

function isUnavailableSandboxStatus(snapshot: unknown): boolean {
  return (
    snapshot !== null &&
    typeof snapshot === 'object' &&
    (snapshot as { detailCode?: unknown }).detailCode === 'status_unavailable'
  );
}

function shouldDropDuringPreparation(
  held: HeldLiveEvents,
  event: StoredEvent,
  currentCursor: number | undefined
): boolean {
  const { filters } = held;
  if (held.skipReplay) {
    if (
      event.id > 0 &&
      filters.afterCursor !== undefined &&
      event.mutation_cursor !== undefined &&
      event.mutation_cursor <= filters.afterCursor
    )
      return true;
    return filters.fromId !== undefined && event.id > 0 && event.id <= filters.fromId;
  }
  if (filters.afterCursor !== undefined && currentCursor !== undefined) {
    return (
      event.id > 0 && event.mutation_cursor !== undefined && event.mutation_cursor <= currentCursor
    );
  }
  if (filters.fromId !== undefined) {
    // Rows after the fromId cursor are read fresh by replay; updates to existing
    // rows at or below it are only reachable through this hold.
    return event.id > filters.fromId;
  }
  return event.id > 0;
}

function eventBytes(event: StoredEvent): number {
  return Buffer.byteLength(event.payload, 'utf8');
}

/**
 * Drops events captured during deferred preparation that replay already covers
 * (or that predate the client's requested cursor) before replay or skipReplay
 * flush starts.
 */
function filterHeldEventsAfterPreparation(ws: WebSocket, throughCursor: number | undefined): void {
  const held = replayingSockets.get(ws);
  if (held === undefined || !held.preparing) return;
  const { filters } = held;
  const previousBytes = held.bytes;
  let bytes = 0;
  held.events = held.events.filter(event => {
    let keep: boolean;
    if (held.skipReplay) {
      // A replay=false client never receives stored rows from replay, so live
      // events that arrived during preparation must be flushed as long as they
      // are past the client's requested cursor. Historical rows were already
      // dropped by holdForReplay.
      keep =
        !(
          event.id > 0 &&
          filters.afterCursor !== undefined &&
          event.mutation_cursor !== undefined &&
          event.mutation_cursor <= filters.afterCursor
        ) && !(filters.fromId !== undefined && event.id > 0 && event.id <= filters.fromId);
    } else if (filters.afterCursor !== undefined && throughCursor !== undefined) {
      keep = !(
        event.id > 0 &&
        event.mutation_cursor !== undefined &&
        event.mutation_cursor <= throughCursor
      );
    } else if (filters.fromId !== undefined) {
      keep = event.id <= filters.fromId;
    } else {
      keep = event.id <= 0;
    }
    if (keep) bytes += eventBytes(event);
    return keep;
  });
  held.bytes = bytes;
  held.budget.heldBytes += bytes - previousBytes;
}

/** Keeps a live event for a replaying socket. Returns false when the socket is not replaying. */
function holdForReplay(
  ws: WebSocket,
  event: StoredEvent,
  currentCursor?: number,
  historical = false
): boolean {
  const held = replayingSockets.get(ws);
  if (held === undefined) return false;
  if (held.overflowed) return true;
  if (historical) return true;
  if (held.preparing && shouldDropDuringPreparation(held, event, currentCursor)) return true;
  const bytes = eventBytes(event);
  if (
    held.events.length >= MAX_HELD_LIVE_EVENTS ||
    held.bytes + bytes > MAX_HELD_LIVE_BYTES ||
    held.budget.heldBytes + bytes > MAX_TOTAL_HELD_LIVE_BYTES
  ) {
    // The client reconnects and resumes from the last row it received.
    held.budget.heldBytes -= held.bytes;
    held.bytes = 0;
    held.events = [];
    held.overflowed = true;
    closeStreamSocket(ws, UTS_SOCKET_RETRY_CLOSE_CODE, 'Live events outpaced replay');
    return true;
  }
  held.bytes += bytes;
  held.budget.heldBytes += bytes;
  held.events.push(event);
  return true;
}

/**
 * Format a stored event for sending to client.
 *
 * @param event - The stored event from SQLite
 * @param sessionId - The session ID to include in the envelope
 * @returns Formatted event envelope ready for JSON serialization
 */
export function formatStreamEvent(event: StoredEvent, sessionId: SessionId): StreamEvent {
  return {
    eventId: event.id,
    ...(event.mutation_cursor === undefined ? {} : { cursor: event.mutation_cursor }),
    ...(event.execution_id
      ? { executionId: event.execution_id as StreamEvent['executionId'] }
      : {}),
    sessionId,
    streamEventType: event.stream_event_type as StreamEvent['streamEventType'],
    timestamp: new Date(event.timestamp).toISOString(),
    data: JSON.parse(event.payload),
  };
}

/**
 * Frame a stored event for sending without re-parsing or re-stringifying an
 * already-serialized JSON payload. Produces JSON semantically identical to
 * `JSON.stringify({ ...formatStreamEvent(event, sessionId), eventId })`.
 */
function serializeStreamEvent(
  event: StoredEvent,
  sessionId: SessionId,
  eventId: EventId = event.id,
  serializedData: string = event.payload
): string {
  let message = `{"eventId":${JSON.stringify(eventId)}`;
  if (event.mutation_cursor !== undefined)
    message += `,"cursor":${JSON.stringify(event.mutation_cursor)}`;
  if (event.execution_id) message += `,"executionId":${JSON.stringify(event.execution_id)}`;
  message += `,"sessionId":${JSON.stringify(sessionId)}`;
  message += `,"streamEventType":${JSON.stringify(event.stream_event_type)}`;
  message += `,"timestamp":${JSON.stringify(new Date(event.timestamp).toISOString())}`;
  message += `,"data":${serializedData}}`;
  return message;
}

/**
 * Create an error message to send to client.
 *
 * @param code - Error code identifying the type of error
 * @param message - Human-readable error description
 * @returns Error envelope ready for JSON serialization
 */
export function createErrorMessage(code: StreamErrorCode, message: string): StreamError {
  return { type: 'error', code, message };
}

/**
 * A currently-queued user message that should be resurfaced on WebSocket
 * connect so the client can render the user bubble without waiting for
 * async preparation (or a page reload) to surface it via another event.
 */
export type QueuedMessageSnapshot = {
  messageId: string;
  content: string;
  timestamp: number;
  delivery?: 'queued' | 'sent';
  turnType?: 'command';
  completedAt?: number;
  terminalFailure?: CloudMessageFailedPayload & { timestamp: number };
};

/** Options for deriving current session state in the `connected` event. */
export type StreamHandlerOptions = {
  deriveCloudStatus?: () => Promise<CloudStatusData['cloudStatus'] | null>;
  /**
   * Read the cached slash-command catalog and its bound status. The DO replies
   * from cache on every connect — it never calls back to the wrapper at this
   * point.
   */
  getAvailableCommands?: () => Promise<CommandsAvailableData>;
  deriveQueuedMessages?: () => Promise<QueuedMessageSnapshot[]>;
  deriveSessionStatus?: () => Promise<ConnectedEventData['sessionStatus']>;
  derivePendingInteractions?: () => Promise<ConnectedEventData['pendingInteractions']>;
  readPendingInteractions?: () => ConnectedEventData['pendingInteractions'];
  getPreparationSnapshots?: () => Promise<StoredEvent[]>;
  /**
   * Deferred pre-replay work (history hydration and text flush) run after the
   * upgrade is answered and before the replay cursor is captured.
   */
  prepareReplay?: () => Promise<void> | void;
  getUpdateCursor?: () => number;
  getAncillaryBootstrap?: () => Promise<{ events: StoredEvent[]; omittedItemCount: number }>;
  /**
   * The current durable hosted storage state. It is sent to every connecting client after the
   * transcript replay, independent of the cursor, so a chat opened before the background attempt
   * settled still learns the reason.
   */
  deriveHostedStorageLimit?: () => boolean | Promise<boolean>;
  getSandboxStatus?: () => Promise<SandboxStatusSnapshot>;
  checkUtsRevoked?: UtsSocketRevocationChecker;
  armUtsSocketAlarm?: () => Promise<void>;
  /**
   * Notified when the server closes a stream socket itself: those closes never
   * deliver webSocketClose to the Session DO, so attendance cleanup must run here.
   */
  onSocketClosed?: (ws: WebSocket) => void;
};

function socketMaySend(ws: WebSocket, authorization?: StreamAttachment): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (authorization === undefined || authorization.utsSid === undefined) return true;
  const now = Date.now();
  if (utsSocketAuthorizationExpired(authorization, now)) {
    closeStreamSocket(ws, 1008, 'Session expired');
    return false;
  }
  if (utsSocketUncheckedGap(authorization, now)) {
    closeStreamSocket(ws, UTS_SOCKET_RETRY_CLOSE_CODE, 'Session revalidation required');
    return false;
  }
  return true;
}

/**
 * Create a stream handler for the /stream WebSocket endpoint.
 *
 * The handler uses Cloudflare's WebSocket hibernation API for efficiency:
 * - `state.acceptWebSocket()` registers the WebSocket with hibernation support
 * - `serializeAttachment()` persists filter data across hibernation cycles
 * - `getWebSockets(tag)` retrieves sockets by tag for broadcasting
 *
 * @param state - Durable Object state for WebSocket management
 * @param eventQueries - Event queries module for replaying historical events
 * @param sessionId - Session ID for this DO instance
 * @param options - Optional derivation functions for the `connected` event
 * @returns Stream handler object with methods for WebSocket operations
 */
/**
 * Number of active /stream WebSocket connections.
 *
 * Stateless so callers can check the count without instantiating a
 * StreamHandler (and without knowing the internal 'stream' tag).
 */
export function getConnectedStreamClientCount(state: DurableObjectState): number {
  return state.getWebSockets('stream').length;
}

function streamCapacityResponse(): Response {
  return new Response('Too many stream connections', {
    status: 429,
    headers: { 'Retry-After': '1' },
  });
}

export function createStreamHandler(
  state: DurableObjectState,
  eventQueries: SessionEventQueries,
  sessionId: SessionId,
  options?: StreamHandlerOptions
) {
  const budget = replayBudgetFor(state);

  const runReplay = async (
    ws: WebSocket,
    filters: StreamFilters,
    throughCursor: number | undefined,
    authorization?: StreamAttachment,
    replaySlotReserved = false
  ): Promise<boolean> => {
    const existing = replayingSockets.get(ws);
    if (existing?.overflowed) {
      releaseHeldEvents(ws);
      return false;
    }
    if (!replaySlotReserved) {
      if (budget.activeReplays >= MAX_CONCURRENT_REPLAYS) return false;
      budget.activeReplays += 1;
    }
    const startedAt = Date.now();
    let totalBytesSent = 0;
    let totalEventsSent = 0;
    let replayRounds = 0;
    const held: HeldLiveEvents =
      existing !== undefined && existing.budget === budget
        ? existing
        : {
            events: [],
            bytes: 0,
            budget,
            overflowed: false,
            preparing: false,
            skipReplay: false,
            filters,
          };
    held.preparing = false;
    replayingSockets.set(ws, held);
    try {
      let cursor: EventId | undefined = filters.fromId;
      let afterCursor = throughCursor === undefined ? undefined : filters.afterCursor;
      let endCursor = throughCursor;
      let yielded = false;
      // The replayed revision of each row that changed after this replay started.
      const changedRows = new Map<EventId, number>();

      for (;;) {
        if (ws.readyState !== WebSocket.OPEN) break;
        if (!socketMaySend(ws, authorization)) return false;
        if (afterCursor !== undefined && endCursor !== undefined && afterCursor >= endCursor) {
          // Flushing streamed text moves its row to a new cursor and sends no frame, so a row
          // that moved during a yield is only reachable by reading up to the latest cursor.
          const latest = yielded ? options?.getUpdateCursor?.() : undefined;
          if (latest === undefined || latest <= endCursor) break;
          endCursor = latest;
        }

        let bytesSent = 0;
        let batchLimitReached = false;
        replayRounds++;

        for (const event of eventQueries.iterateByFilters({
          ...(afterCursor === undefined
            ? { fromId: cursor }
            : { afterCursor, throughCursor: endCursor }),
          executionIds: filters.executionIds,
          eventTypes: filters.eventTypes,
          startTime: filters.startTime,
          endTime: filters.endTime,
        })) {
          cursor = event.id;
          if (afterCursor !== undefined) {
            if (event.mutation_cursor === undefined || event.mutation_cursor <= afterCursor)
              throw new Error('Historical replay did not advance its mutation cursor');
            afterCursor = event.mutation_cursor;
          }
          const mutationCursor = event.mutation_cursor;
          if (
            mutationCursor !== undefined &&
            throughCursor !== undefined &&
            mutationCursor > throughCursor
          )
            changedRows.set(event.id, mutationCursor);
          let serializedData = event.payload;
          // Replay uses the same revisioned preview as history pages, so a
          // reconnect does not redownload the tool bodies a page omitted.
          if (
            filters.toolDisplay === 'preview' &&
            event.stream_event_type === 'kilocode' &&
            mutationCursor !== undefined
          ) {
            const parsed: unknown = JSON.parse(event.payload);
            const projected = projectKilocodeEventForDisplay(parsed, mutationCursor);
            if (projected !== parsed) serializedData = JSON.stringify(projected);
          }
          const message = serializeStreamEvent(event, sessionId, event.id, serializedData);
          if (!socketMaySend(ws, authorization)) return false;
          const status =
            event.stream_event_type === 'cloud.sandbox.status'
              ? sandboxStatusFromPayload(event.payload)
              : null;
          if (status === null || shouldSendSandboxStatus(ws, status)) {
            ws.send(message);
            if (status !== null) rememberSandboxStatus(ws, status);
            bytesSent += message.length;
            totalBytesSent += message.length;
            totalEventsSent++;
          }

          if (bytesSent >= REPLAY_BATCH_BYTES) {
            batchLimitReached = true;
            break;
          }
        }

        if (!batchLimitReached) {
          if (!yielded || afterCursor === undefined || endCursor === undefined) break;
          afterCursor = endCursor;
          continue;
        }
        // The clock and the revocation alarm only advance when replay yields to the event loop.
        yielded = true;
        const { promise: resumed, resolve: resume } = Promise.withResolvers<void>();
        setTimeout(resume, 0);
        await resumed;
        if (
          authorization !== undefined &&
          options?.checkUtsRevoked !== undefined &&
          ws.readyState === WebSocket.OPEN &&
          !(await revalidateUtsSocket(ws, authorization, options.checkUtsRevoked, undefined, {
            persist: patch => {
              Object.assign(authorization, patch);
              ws.serializeAttachment(authorization);
            },
          }))
        )
          return false;
      }
      const afterCursorReplay = filters.afterCursor !== undefined && throughCursor !== undefined;
      for (const event of held.events) {
        const replayedByQuery = afterCursorReplay
          ? true
          : filters.fromId === undefined
            ? event.id > 0
            : event.id > filters.fromId;
        if (replayedByQuery) {
          // A replayed row already contains every change up to its own cursor.
          const replayedCursor = changedRows.get(event.id) ?? throughCursor ?? 0;
          if (
            event.id > 0 &&
            event.mutation_cursor !== undefined &&
            event.mutation_cursor <= replayedCursor
          )
            continue;
        }
        if (!socketMaySend(ws, authorization)) return false;
        const status =
          event.stream_event_type === 'cloud.sandbox.status'
            ? sandboxStatusFromPayload(event.payload)
            : null;
        if (status !== null && !shouldSendSandboxStatus(ws, status)) continue;
        ws.send(serializeStreamEvent(event, sessionId));
        if (status !== null) rememberSandboxStatus(ws, status);
      }
      logger
        .withFields({
          sessionId,
          totalEventsSent,
          totalBytesSent,
          replayRounds,
          elapsedMs: Date.now() - startedAt,
          socketOpen: ws.readyState === WebSocket.OPEN,
        })
        .info('Client stream replay completed');
      return true;
    } catch (error) {
      logger
        .withFields({
          sessionId,
          totalEventsSent,
          totalBytesSent,
          replayRounds,
          elapsedMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        })
        .error('Error replaying client stream events');
      if (!socketMaySend(ws, authorization)) return false;
      ws.send(
        JSON.stringify(
          createErrorMessage('WS_INTERNAL_ERROR', 'Failed to replay historical events')
        )
      );
      return false;
    } finally {
      releaseHeldEvents(ws);
      if (!replaySlotReserved) budget.activeReplays -= 1;
    }
  };

  return {
    /**
     * Handle incoming /stream WebSocket upgrade request.
     *
     * Flow:
     * 1. Validate WebSocket upgrade header
     * 2. Parse query parameters into filters
     * 3. Accept WebSocket with hibernation support and 'stream' tag
     * 4. Store filters in attachment for hibernation-safe access
     * 5. Replay historical events matching filters
     * 6. Return the 101 Switching Protocols response
     *
     * @param request - The incoming HTTP request with WebSocket upgrade
     * @returns HTTP response (101 on success, error status otherwise)
     */
    async handleStreamRequest(request: Request): Promise<Response> {
      const upgradeHeader = request.headers.get('Upgrade');
      if (upgradeHeader !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const utsHeaders = utsSocketHeaderState(request.headers);
      if (utsHeaders.kind === 'invalid') return new Response('Unauthorized', { status: 401 });
      const utsSocket = utsHeaders.kind === 'valid' ? utsHeaders.record : null;

      const url = new URL(request.url);
      let filters: StreamFilters;
      try {
        filters = parseStreamFilters(url, sessionId);
      } catch (error) {
        if (error instanceof InvalidStreamFiltersError)
          return new Response(error.message, { status: 400 });
        throw error;
      }
      if (
        options?.getUpdateCursor &&
        url.searchParams.has('afterCursor') &&
        (filters.afterCursor === undefined || url.searchParams.getAll('afterCursor').length !== 1)
      ) {
        return new Response('Invalid mutation cursor', { status: 400 });
      }
      const skipReplay = url.searchParams.get('replay') === 'false';
      const bootstrap = url.searchParams.get('bootstrap') === 'true';

      const attachment: StreamAttachment = {
        filters,
        connectedAt: Date.now(),
        ...utsSocketLiveness(utsSocket),
      };
      if (utsSocketAuthorizationExpired(attachment, Date.now())) {
        return new Response('Session expired', { status: 401 });
      }

      const openStreamClients = state
        .getWebSockets('stream')
        .filter(ws => ws.readyState === WebSocket.OPEN).length;
      if (openStreamClients >= MAX_STREAM_CLIENTS) return streamCapacityResponse();
      if (!skipReplay && budget.activeReplays >= MAX_CONCURRENT_REPLAYS)
        return streamCapacityResponse();

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      let replaySlotHeld = false;
      let heldInstalled = false;
      try {
        // Accept the WebSocket with hibernation support
        // Use a single 'stream' tag since tags are capped at 10
        state.acceptWebSocket(server, ['stream']);
        server.serializeAttachment(attachment);
        if (options?.onSocketClosed !== undefined) {
          const onSocketClosed = options.onSocketClosed;
          streamSocketCloseHooks.set(server, ws => onSocketClosed(ws));
        }
        if (!skipReplay) {
          budget.activeReplays += 1;
          replaySlotHeld = true;
        }
        // Install the live-event hold before any await so a broadcast in the
        // grant gap, hydration or replay cannot advance the socket past stored rows.
        replayingSockets.set(server, {
          events: [],
          bytes: 0,
          budget,
          overflowed: false,
          preparing: true,
          skipReplay,
          filters,
        });
        heldInstalled = true;
        if (utsSocket !== null) await options?.armUtsSocketAlarm?.();
        const sendIfAuthorized = (message: string) => {
          if (socketMaySend(server, attachment)) server.send(message);
        };
        logger
          .withFields({ sessionId, connectedClientCount: state.getWebSockets('stream').length })
          .info('Client stream WebSocket registered');

        // Transfer the upgrade-time reservation to the background task. The
        // slot stays held through deferred preparation so more than the replay
        // cap cannot be upgraded while preparation is pending.
        let backgroundReplaySlotHeld = replaySlotHeld;
        replaySlotHeld = false;
        const releaseBackgroundReplaySlot = () => {
          if (!backgroundReplaySlotHeld) return;
          backgroundReplaySlotHeld = false;
          budget.activeReplays -= 1;
        };
        const background = (async () => {
          try {
            // Let the 101 reach the caller before history-sized synchronous work.
            await new Promise<void>(resolve => setTimeout(resolve, 0));
            if (server.readyState !== WebSocket.OPEN) return;
            if (!socketMaySend(server, attachment)) return;
            await options?.prepareReplay?.();
            if (server.readyState !== WebSocket.OPEN) return;
            if (!socketMaySend(server, attachment)) return;
            const updateCursor = options?.getUpdateCursor?.();
            filterHeldEventsAfterPreparation(server, updateCursor);

            if (!skipReplay) {
              let replayed: boolean;
              try {
                replayed = await runReplay(server, filters, updateCursor, attachment, true);
              } finally {
                releaseBackgroundReplaySlot();
              }
              if (server.readyState !== WebSocket.OPEN) return;
              if (!replayed && updateCursor !== undefined) {
                closeStreamSocket(server, 1011, 'Historical replay failed');
                return;
              }
            } else {
              const held = replayingSockets.get(server);
              if (held !== undefined) {
                for (const event of held.events) {
                  if (!socketMaySend(server, attachment)) return;
                  const status =
                    event.stream_event_type === 'cloud.sandbox.status'
                      ? sandboxStatusFromPayload(event.payload)
                      : null;
                  if (status !== null && !shouldSendSandboxStatus(server, status)) continue;
                  server.send(serializeStreamEvent(event, sessionId));
                  if (status !== null) rememberSandboxStatus(server, status);
                }
                releaseHeldEvents(server);
              }
            }

            const sendPreparationSnapshots = async () => {
              if (!options?.getPreparationSnapshots) return;
              const snapshots = await options.getPreparationSnapshots();
              for (const snapshot of snapshots) {
                if (!matchesFilters({ ...snapshot, id: 0 }, filters)) continue;
                sendIfAuthorized(
                  serializeStreamEvent(
                    snapshot,
                    sessionId,
                    updateCursor === undefined ? 0 : snapshot.id
                  )
                );
              }
            };

            const ancillary = await options?.getAncillaryBootstrap?.();
            if (!socketMaySend(server, attachment)) return;
            for (const event of ancillary?.events ?? []) {
              if (!matchesFilters({ ...event, id: 0 }, filters)) continue;
              sendIfAuthorized(serializeStreamEvent(event, sessionId));
            }

            const derivedPendingInteractions = options?.readPendingInteractions
              ? undefined
              : await options?.derivePendingInteractions?.();
            const [cloudStatus, sessionStatus, queued] = await Promise.all([
              options?.deriveCloudStatus?.(),
              options?.deriveSessionStatus?.(),
              options?.deriveQueuedMessages?.() ?? [],
            ]);
            if (!socketMaySend(server, attachment)) return;
            const pendingInteractions = options?.readPendingInteractions
              ? options.readPendingInteractions()
              : derivedPendingInteractions;
            const sendSnapshot = (
              streamEventType:
                | 'kilocode'
                | 'cloud.message.queued'
                | 'cloud.message.sent'
                | 'cloud.message.completed'
                | 'cloud.message.failed',
              data: unknown,
              timestamp: number
            ) => {
              if (
                !matchesFilters(
                  {
                    id: 0,
                    execution_id: '',
                    session_id: sessionId,
                    stream_event_type: streamEventType,
                    payload: '',
                    timestamp,
                  },
                  filters
                )
              )
                return;
              sendIfAuthorized(
                JSON.stringify({
                  eventId: 0,
                  sessionId,
                  streamEventType,
                  timestamp: new Date(timestamp).toISOString(),
                  data,
                })
              );
            };
            for (const msg of queued) {
              if (msg.completedAt !== undefined) {
                sendSnapshot(
                  'cloud.message.completed',
                  { messageId: msg.messageId },
                  msg.completedAt
                );
                continue;
              }
              if (!msg.terminalFailure) continue;
              sendSnapshot(
                'cloud.message.queued',
                { messageId: msg.messageId, content: msg.content, delivery: 'queued' },
                msg.timestamp
              );
              const { timestamp, ...failure } = msg.terminalFailure;
              sendSnapshot('cloud.message.failed', failure, timestamp);
            }

            const connectedData: ConnectedEventData = {};
            if (ancillary) connectedData.ancillaryOmittedItemCount = ancillary.omittedItemCount;
            if (bootstrap) connectedData.bootstrapPending = true;
            if (cloudStatus) connectedData.cloudStatus = cloudStatus;
            if (sessionStatus) connectedData.sessionStatus = sessionStatus;
            if (pendingInteractions) connectedData.pendingInteractions = pendingInteractions;
            if (updateCursor !== undefined) {
              connectedData.activeMessageId =
                queued.find(message => message.delivery === 'sent')?.messageId ?? null;
            }
            sendIfAuthorized(
              JSON.stringify({
                eventId: 0,
                sessionId,
                streamEventType: 'connected' as const,
                ...(updateCursor === undefined ? {} : { cursor: updateCursor }),
                timestamp: new Date().toISOString(),
                data: connectedData,
              })
            );

            // The durable hosted state follows the transcript replay on every connect, so it never
            // depends on the client's cursor or on the metadata read that opened the chat.
            const hostedEventTypes = filters.eventTypes;
            const shouldSendHostedStatus =
              !hostedEventTypes ||
              hostedEventTypes.length === 0 ||
              hostedEventTypes.includes('cloud.hosted.status');
            if (options?.deriveHostedStorageLimit !== undefined && shouldSendHostedStatus) {
              try {
                const hostedStorageLimit = await options.deriveHostedStorageLimit();
                sendIfAuthorized(
                  JSON.stringify({
                    eventId: 0,
                    sessionId,
                    streamEventType: 'cloud.hosted.status' as const,
                    timestamp: new Date().toISOString(),
                    data: { cloudSessionId: sessionId, hostedStorageLimit },
                  })
                );
              } catch {
                // Optional state must not fail the bootstrap: the next connect tries again.
                logger.warn('Hosted storage state unavailable');
              }
            }
            if (pendingInteractions) {
              const timestamp = Date.now();
              for (const properties of pendingInteractions.questions) {
                sendSnapshot(
                  'kilocode',
                  { type: 'question.asked', event: 'question.asked', properties },
                  timestamp
                );
              }
              for (const properties of pendingInteractions.permissions) {
                sendSnapshot(
                  'kilocode',
                  { type: 'permission.asked', event: 'permission.asked', properties },
                  timestamp
                );
              }
            }
            await sendPreparationSnapshots();

            if (options?.getSandboxStatus) {
              const eventTypes = filters.eventTypes;
              const allowsSandboxStatus =
                !eventTypes ||
                eventTypes.length === 0 ||
                eventTypes.includes('cloud.sandbox.status');
              // A live proxy frame that arrived during bootstrap already carries current status.
              if (allowsSandboxStatus && !sentSandboxStatuses.has(server)) {
                try {
                  const sandbox = await options.getSandboxStatus();
                  if (!socketMaySend(server, attachment)) return;
                  // A live frame that arrived while this read was in flight carries
                  // current status; a timed-out fallback snapshot must not replace it,
                  // but a newer valid snapshot still advances the client.
                  const status = sandboxStatusState(sandbox);
                  const skipUnavailable =
                    sentSandboxStatuses.has(server) && isUnavailableSandboxStatus(sandbox);
                  if (
                    !skipUnavailable &&
                    (status === null || shouldSendSandboxStatus(server, status))
                  ) {
                    sendIfAuthorized(
                      JSON.stringify({
                        eventId: 0,
                        sessionId,
                        streamEventType: 'cloud.sandbox.status' as const,
                        timestamp: new Date().toISOString(),
                        data: sandbox,
                      })
                    );
                    if (status !== null) rememberSandboxStatus(server, status);
                  }
                } catch {
                  // Optional state must not fail the bootstrap: the next connect tries again.
                  logger.warn('Sandbox status unavailable');
                }
              }
            }

            for (const msg of queued) {
              if (msg.terminalFailure || msg.completedAt !== undefined) continue;
              sendSnapshot(
                'cloud.message.queued',
                { messageId: msg.messageId, content: msg.content, delivery: 'queued' },
                msg.timestamp
              );
              if (msg.delivery === 'sent') {
                sendSnapshot(
                  'cloud.message.sent',
                  {
                    messageId: msg.messageId,
                    delivery: 'sent',
                    ...(msg.turnType === 'command' ? { turnType: 'command' } : {}),
                  },
                  msg.timestamp
                );
              }
            }

            // Send the cached slash-command catalog on connect only when the client
            // filters allow it. If the wrapper hasn't pushed yet the list is empty;
            // the wrapper's later push will arrive via the normal broadcast path.
            // We never call back to the wrapper here — the cache is the source of
            // truth for connecting clients.
            if (options?.getAvailableCommands) {
              const eventTypes = filters.eventTypes;
              const shouldSendCatalog =
                !eventTypes || eventTypes.length === 0 || eventTypes.includes('commands.available');

              if (shouldSendCatalog) {
                const data = await options.getAvailableCommands();
                sendIfAuthorized(
                  JSON.stringify({
                    // eventId: 0 — synthetic, non-persisted (same sentinel as the connected event above)
                    eventId: 0,
                    executionId: null,
                    sessionId,
                    streamEventType: 'commands.available' as const,
                    timestamp: new Date().toISOString(),
                    data,
                  })
                );
              }
            }

            if (bootstrap) {
              sendIfAuthorized(
                JSON.stringify({
                  eventId: 0,
                  sessionId,
                  streamEventType: 'bootstrap.complete',
                  ...(updateCursor === undefined ? {} : { cursor: updateCursor }),
                  timestamp: new Date().toISOString(),
                  data: {},
                })
              );
            }
          } catch (error) {
            logger
              .withFields({
                sessionId,
                error: error instanceof Error ? error.message : String(error),
              })
              .error('Client stream handshake failed');
            if (server.readyState === WebSocket.OPEN) {
              try {
                server.send(
                  JSON.stringify(createErrorMessage('WS_INTERNAL_ERROR', 'Stream handshake failed'))
                );
              } catch {
                // The socket already closed.
              }
            }
            closeStreamSocket(server, 1011, 'Stream handshake failed');
          } finally {
            releaseBackgroundReplaySlot();
            releaseHeldEvents(server);
          }
        })();
        state.waitUntil(background);
        return new Response(null, { status: 101, webSocket: client });
      } catch (error) {
        if (heldInstalled) releaseHeldEvents(server);
        logger
          .withFields({
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          })
          .error('Client stream handshake failed');
        closeStreamSocket(server, 1011, 'Stream handshake failed');
        // Keep the Worker's 503 mapping: the stream did not fail, the hop did.
        if (isTransientDurableObjectFailure(error)) throw error;
        return new Response('Stream handshake failed', { status: 500 });
      } finally {
        if (replaySlotHeld) budget.activeReplays -= 1;
      }
    },

    /**
     * Replay historical events to a newly connected client.
     *
     * Events are read lazily from the SQLite cursor one row at a time
     * via iterateByFilters(). Each round serializes and sends events
     * until the cumulative JSON size exceeds REPLAY_BATCH_BYTES, then
     * abandons the cursor and starts a fresh query from the last sent
     * event ID. At least one event is always sent per round so replay
     * always makes forward progress even when a single event exceeds
     * the byte budget.
     *
     * Live events that arrive between rounds are held and sent after the
     * last stored row. They are dropped if the socket loses its access.
     *
     * @param ws - The WebSocket connection to send events to
     * @param filters - The client's filter preferences
     */
    replayEvents(
      ws: WebSocket,
      filters: StreamFilters,
      throughCursor = options?.getUpdateCursor?.(),
      authorization?: StreamAttachment
    ): Promise<boolean> {
      return runReplay(ws, filters, throughCursor, authorization);
    },

    /**
     * Broadcast a new event to all matching /stream clients.
     *
     * For each connected WebSocket with the 'stream' tag:
     * 1. Skip sockets that are no longer open; the hibernation API can list a
     *    closed socket until the runtime removes it, and `send()` throws then
     * 2. Deserialize the attachment to get filters
     * 3. Check if the event matches the client's filters
     * 4. Send the formatted event if it matches
     *
     * @param event - The stored event to broadcast
     */
    async broadcastEvent(
      event: StoredEvent,
      broadcastOptions?: { historical?: boolean }
    ): Promise<void> {
      const allWs = state.getWebSockets('stream');
      const status =
        event.stream_event_type === 'cloud.sandbox.status'
          ? sandboxStatusFromPayload(event.payload)
          : null;
      let frame: string | undefined;
      const sendFrame = (ws: WebSocket) => {
        if (status !== null && !shouldSendSandboxStatus(ws, status)) return;
        frame ??= serializeStreamEvent(event, sessionId);
        ws.send(frame);
        if (status !== null) rememberSandboxStatus(ws, status);
      };
      const logBroadcastError = (ws: WebSocket, error: unknown) => {
        logger
          .withFields({
            sessionId,
            eventId: event.id,
            streamEventType: event.stream_event_type,
            readyState: ws.readyState,
            error: error instanceof Error ? error.message : String(error),
          })
          .error('Error broadcasting event to client stream WebSocket');
      };
      const due: { ws: WebSocket; attachment: StreamAttachment }[] = [];
      const now = Date.now();

      for (const ws of allWs) {
        if (ws.readyState !== WebSocket.OPEN) {
          logger
            .withFields({ sessionId, eventId: event.id, readyState: ws.readyState })
            .debug('Skipping client stream broadcast to closed WebSocket');
          continue;
        }
        try {
          const attachment = ws.deserializeAttachment() as StreamAttachment | null;
          if (!attachment) continue;
          if (!matchesFilters(event, attachment.filters)) continue;
          if (!socketMaySend(ws, attachment)) continue;
          if (
            holdForReplay(
              ws,
              event,
              options?.getUpdateCursor?.(),
              broadcastOptions?.historical === true
            )
          )
            continue;
          if (
            attachment.utsSid !== undefined &&
            options?.checkUtsRevoked !== undefined &&
            utsSocketRecheckDue(attachment, now)
          ) {
            due.push({ ws, attachment });
            continue;
          }
          sendFrame(ws);
        } catch (error) {
          logBroadcastError(ws, error);
        }
      }

      const checkUtsRevoked = options?.checkUtsRevoked;
      if (due.length === 0 || checkUtsRevoked === undefined) return;

      await Promise.all(
        due.map(async ({ ws, attachment }) => {
          try {
            if (!(await revalidateUtsSocket(ws, attachment, checkUtsRevoked))) return;
            if (ws.readyState !== WebSocket.OPEN) return;
            sendFrame(ws);
          } catch (error) {
            logBroadcastError(ws, error);
          }
        })
      );
    },
  };
}

/** Type of the stream handler object returned by createStreamHandler */
export type StreamHandler = ReturnType<typeof createStreamHandler>;
