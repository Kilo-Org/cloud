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
import type { CloudMessageFailedPayload } from '../session/message-settlement-outbox.js';
import {
  revalidateUtsSocket,
  utsSocketAuthorizationExpired,
  utsSocketLiveness,
  utsSocketRecheckDue,
  utsSocketUncheckedGap,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  utsSocketRecordFromHeaders,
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
  reconcileMaterializedEvents?: boolean;
  getUpdateCursor?: () => number;
  getAncillaryBootstrap?: () => Promise<{ events: StoredEvent[]; omittedItemCount: number }>;
  /**
   * The current durable hosted storage state. It is sent to every connecting client after the
   * transcript replay, independent of the cursor, so a chat opened before the background attempt
   * settled still learns the reason.
   */
  deriveHostedStorageLimit?: () => boolean | Promise<boolean>;
  checkUtsRevoked?: UtsSocketRevocationChecker;
  armUtsSocketAlarm?: () => Promise<void>;
};

function socketMaySend(ws: WebSocket, authorization?: StreamAttachment): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (authorization === undefined || authorization.utsSid === undefined) return true;
  const now = Date.now();
  if (utsSocketAuthorizationExpired(authorization, now)) {
    closeWebSocketQuietly(ws, 1008, 'Session expired');
    return false;
  }
  if (utsSocketUncheckedGap(authorization, now)) {
    closeWebSocketQuietly(ws, UTS_SOCKET_RETRY_CLOSE_CODE, 'Session revalidation required');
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

export function createStreamHandler(
  state: DurableObjectState,
  eventQueries: SessionEventQueries,
  sessionId: SessionId,
  options?: StreamHandlerOptions
) {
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

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      try {
        const updateCursor = options?.getUpdateCursor?.();
        const skipReplay = url.searchParams.get('replay') === 'false';
        const bootstrap = url.searchParams.get('bootstrap') === 'true';

        const utsSocket = utsSocketRecordFromHeaders(request.headers);
        const attachment: StreamAttachment = {
          filters,
          connectedAt: Date.now(),
          ...utsSocketLiveness(utsSocket),
        };
        if (utsSocketAuthorizationExpired(attachment, Date.now())) {
          return new Response('Session expired', { status: 401 });
        }

        // Accept the WebSocket with hibernation support
        // Use a single 'stream' tag since tags are capped at 10
        state.acceptWebSocket(server, ['stream']);
        server.serializeAttachment(attachment);
        if (utsSocket !== null) await options?.armUtsSocketAlarm?.();
        const sendIfAuthorized = (message: string) => {
          if (socketMaySend(server, attachment)) server.send(message);
        };
        logger
          .withFields({ sessionId, connectedClientCount: state.getWebSockets('stream').length })
          .info('Client stream WebSocket registered');

        if (!skipReplay) {
          const replayed = await this.replayEvents(
            server,
            filters,
            undefined,
            updateCursor,
            attachment
          );
          if (server.readyState !== WebSocket.OPEN) {
            return new Response(null, { status: 101, webSocket: client });
          }
          if (!replayed && updateCursor !== undefined) {
            server.close(1011, 'Historical replay failed');
            return new Response(null, { status: 101, webSocket: client });
          }
        }

        if (options?.reconcileMaterializedEvents) {
          await this.replayEvents(server, filters, 'updates', undefined, attachment);
          await this.replayEvents(server, filters, 'removals', undefined, attachment);
          if (server.readyState !== WebSocket.OPEN) {
            return new Response(null, { status: 101, webSocket: client });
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
        if (options?.reconcileMaterializedEvents) await sendPreparationSnapshots();

        const ancillary = await options?.getAncillaryBootstrap?.();
        if (!socketMaySend(server, attachment)) {
          return new Response(null, { status: 101, webSocket: client });
        }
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
        if (!socketMaySend(server, attachment)) {
          return new Response(null, { status: 101, webSocket: client });
        }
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
            sendSnapshot('cloud.message.completed', { messageId: msg.messageId }, msg.completedAt);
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
        if (options?.reconcileMaterializedEvents || updateCursor !== undefined) {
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
        if (!options?.reconcileMaterializedEvents) await sendPreparationSnapshots();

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

        return new Response(null, { status: 101, webSocket: client });
      } catch (error) {
        logger
          .withFields({
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          })
          .error('Client stream handshake failed');
        closeWebSocketQuietly(server, 1011, 'Stream handshake failed');
        // Keep the Worker's 503 mapping: the stream did not fail, the hop did.
        if (isTransientDurableObjectFailure(error)) throw error;
        return new Response('Stream handshake failed', { status: 500 });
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
     * @param ws - The WebSocket connection to send events to
     * @param filters - The client's filter preferences
     */
    async replayEvents(
      ws: WebSocket,
      filters: StreamFilters,
      materialized?: 'updates' | 'removals',
      throughCursor = options?.getUpdateCursor?.(),
      authorization?: StreamAttachment
    ): Promise<boolean> {
      const startedAt = Date.now();
      let totalBytesSent = 0;
      let totalEventsSent = 0;
      let replayRounds = 0;
      try {
        let cursor: EventId | undefined = materialized ? undefined : filters.fromId;
        let afterCursor = throughCursor === undefined ? undefined : filters.afterCursor;

        for (;;) {
          if (ws.readyState !== WebSocket.OPEN) break;
          if (!socketMaySend(ws, authorization)) return false;
          if (
            afterCursor !== undefined &&
            throughCursor !== undefined &&
            afterCursor >= throughCursor
          )
            break;

          let bytesSent = 0;
          let batchLimitReached = false;
          replayRounds++;

          for (const event of eventQueries.iterateByFilters({
            ...(afterCursor === undefined ? { fromId: cursor } : { afterCursor, throughCursor }),
            executionIds: filters.executionIds,
            eventTypes: filters.eventTypes,
            startTime: filters.startTime,
            endTime: filters.endTime,
            ...(materialized ? { materialized } : {}),
          })) {
            cursor = event.id;
            if (afterCursor !== undefined) {
              if (event.mutation_cursor === undefined || event.mutation_cursor <= afterCursor)
                throw new Error('Historical replay did not advance its mutation cursor');
              afterCursor = event.mutation_cursor;
            }
            if (
              !materialized &&
              options?.reconcileMaterializedEvents &&
              event.stream_event_type === 'kilocode'
            )
              continue;
            const mutationCursor = event.mutation_cursor;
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
            const message = serializeStreamEvent(
              event,
              sessionId,
              materialized ? 0 : event.id,
              serializedData
            );
            if (!socketMaySend(ws, authorization)) return false;
            ws.send(message);
            bytesSent += message.length;
            totalBytesSent += message.length;
            totalEventsSent++;

            if (bytesSent >= REPLAY_BATCH_BYTES) {
              batchLimitReached = true;
              break;
            }
          }

          if (!batchLimitReached) break;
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
      }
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
    async broadcastEvent(event: StoredEvent): Promise<void> {
      const allWs = state.getWebSockets('stream');
      let frame: string | undefined;
      const sendFrame = (ws: WebSocket) => {
        frame ??= serializeStreamEvent(event, sessionId);
        ws.send(frame);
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
