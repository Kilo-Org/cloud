import {
  isValidCloudAgentEvent,
  isStreamError,
  type CloudAgentEvent,
  type StreamError,
} from '@kilocode/cloud-agent-sdk';

/** Terminal failure codes callers can report without any free-text or identifying data. */
export const WEB_SOCKET_FAILURE_CODES = ['handshake_exhausted', 'ticket_refresh_failed'] as const;
export type WebSocketFailureCode = (typeof WEB_SOCKET_FAILURE_CODES)[number];

export type ConnectionState =
  | { status: 'disconnected' }
  | { status: 'connecting' }
  | { status: 'connected'; executionId?: string }
  | { status: 'reconnecting'; lastEventId: number; attempt: number }
  | { status: 'refreshing_ticket' }
  | { status: 'error'; error: string; retryable: boolean; code?: WebSocketFailureCode };

export type WebSocketManagerConfig = {
  url: string;
  ticket: string;
  onEvent: (event: CloudAgentEvent) => void;
  onStateChange: (state: ConnectionState) => void;
  onError?: (error: StreamError) => void;
  /** Mints a fresh single-use stream ticket for every reconnect attempt. */
  onRefreshTicket: () => Promise<string>;
};

type ParsedMessage =
  | { type: 'event'; event: CloudAgentEvent }
  | { type: 'error'; error: StreamError };

function parseMessage(data: unknown): ParsedMessage | null {
  if (typeof data !== 'string') {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(data);
    if (isValidCloudAgentEvent(parsed)) {
      return { type: 'event', event: parsed };
    }
    if (isStreamError(parsed)) {
      return { type: 'error', error: parsed };
    }
    return null;
  } catch {
    return null;
  }
}

const MAX_RECONNECT_ATTEMPTS = 8;
const MAX_TICKET_REFRESH_ATTEMPTS = 3;
const TICKET_REFRESH_RETRY_MS = 500;
const MAX_TICKET_REFRESH_RETRY_AFTER_MS = 60_000;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_CAP_MS = 30000;
const STABLE_CONNECTION_MS = 10000;

/**
 * Calculate reconnect delay with exponential backoff and jitter.
 * Formula: min(cap, base * 2^attempt) * (0.5 + random)
 * This gives roughly: 1s, 2s, 4s, 8s, 16s, 30s, 30s... with 50-150% jitter
 */
function calculateBackoffDelay(attempt: number): number {
  const exponentialDelay = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * Math.pow(2, attempt));
  const jitter = 0.5 + Math.random(); // 0.5 to 1.5
  return Math.floor(exponentialDelay * jitter);
}

export function createWebSocketManager(config: WebSocketManagerConfig): {
  connect: () => void;
  disconnect: () => void;
  getState: () => ConnectionState;
} {
  let state: ConnectionState = { status: 'disconnected' };
  let ws: WebSocket | null = null;
  let lastEventId = 0;
  let reconnectAttempt = 0;
  let socketOpenedAt: number | null = null;
  let reconnectTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let cancelTicketRefreshRetry: (() => void) | null = null;
  let intentionalDisconnect = false;
  let connectionEpoch = 0;
  let currentTicket: string | undefined = config.ticket;

  function setState(newState: ConnectionState) {
    state = newState;
    config.onStateChange(state);
  }

  function buildUrl(ticket: string, fromId: number): string {
    const url = new URL(config.url);
    url.searchParams.set('ticket', ticket);
    if (fromId > 0) {
      url.searchParams.set('fromId', String(fromId));
    }
    return url.toString();
  }

  async function refreshTicketAndReconnect() {
    const epoch = connectionEpoch;
    setState({ status: 'refreshing_ticket' });

    for (let attempt = 1; ; attempt++) {
      try {
        console.log('[WebSocketManager] Calling onRefreshTicket...');
        const newTicket = await config.onRefreshTicket();
        if (epoch !== connectionEpoch) return;
        console.log('[WebSocketManager] Got new ticket, reconnecting...');
        currentTicket = newTicket;
        connectInternal();
        return;
      } catch (err) {
        if (epoch !== connectionEpoch) return;
        const retryable =
          typeof err === 'object' && err !== null && 'retryable' in err && err.retryable === true;
        if (attempt < MAX_TICKET_REFRESH_ATTEMPTS && retryable) {
          console.error('[WebSocketManager] Ticket refresh failed, retrying:', err);
          const retryAfterMs =
            typeof err === 'object' &&
            err !== null &&
            'retryAfterMs' in err &&
            typeof err.retryAfterMs === 'number' &&
            Number.isFinite(err.retryAfterMs) &&
            err.retryAfterMs > 0
              ? Math.min(err.retryAfterMs, MAX_TICKET_REFRESH_RETRY_AFTER_MS)
              : 0;
          const delayMs = Math.max(attempt * TICKET_REFRESH_RETRY_MS, retryAfterMs);
          const { promise, resolve } = Promise.withResolvers<void>();
          const timerId = setTimeout(() => {
            cancelTicketRefreshRetry = null;
            resolve();
          }, delayMs);
          cancelTicketRefreshRetry = () => {
            clearTimeout(timerId);
            cancelTicketRefreshRetry = null;
            resolve();
          };
          await promise;
          if (epoch !== connectionEpoch) return;
          continue;
        }
        console.error('[WebSocketManager] Failed to refresh ticket:', err);
        setState({
          status: 'error',
          error: 'Failed to refresh authentication ticket',
          retryable: false,
          code: 'ticket_refresh_failed',
        });
        return;
      }
    }
  }

  function scheduleReconnect(attempt: number) {
    if (attempt >= MAX_RECONNECT_ATTEMPTS) {
      setState({
        status: 'error',
        error: 'Max reconnection attempts exceeded',
        retryable: false,
        code: 'handshake_exhausted',
      });
      return;
    }

    const delay = calculateBackoffDelay(attempt);
    reconnectAttempt = attempt + 1;
    setState({
      status: 'reconnecting',
      lastEventId,
      attempt: attempt + 1,
    });

    reconnectTimeoutId = setTimeout(() => {
      reconnectTimeoutId = null;
      connectInternal();
    }, delay);
  }

  function connectInternal() {
    if (currentTicket === undefined) {
      void refreshTicketAndReconnect();
      return;
    }
    // Close existing socket if any - store reference so onclose handler can ignore it
    const oldWs = ws;
    if (oldWs !== null) {
      ws = null; // Clear reference BEFORE closing so onclose handler knows it's being replaced
      oldWs.close();
    }

    // Always include lastEventId if we have one - this enables replay after any reconnection.
    // Stream tickets are single-use, so consume the ticket as soon as the upgrade URL is built.
    const urlWithReplay = buildUrl(currentTicket, lastEventId);
    currentTicket = undefined;
    socketOpenedAt = null;
    setState({ status: 'connecting' });

    const newWs = new WebSocket(urlWithReplay);
    ws = newWs;

    newWs.onmessage = (messageEvent: MessageEvent) => {
      const parsed = parseMessage(messageEvent.data);
      if (parsed === null) {
        return;
      }

      if (parsed.type === 'error') {
        config.onError?.(parsed.error);
        return;
      }

      const event = parsed.event;
      socketOpenedAt ??= Date.now();
      // Only advance the cursor for persisted events (positive IDs).
      // Volatile events (e.g. preparing progress) use id 0; allowing them
      // to regress the cursor causes a full replay on the next reconnect.
      if (event.eventId > lastEventId) {
        lastEventId = event.eventId;
      }

      if (state.status !== 'connected') {
        setState({
          status: 'connected',
          ...(event.executionId != null && { executionId: event.executionId }),
        });
      }

      try {
        config.onEvent(event);
      } catch (error) {
        console.error('[WebSocketManager] Error in onEvent handler:', error);
      }
    };

    newWs.onerror = (errorEvent: Event) => {
      // WebSocket errors during HTTP upgrade (like 401) may not give us useful close codes
      console.log('[WebSocketManager] WebSocket error', {
        type: errorEvent.type,
        currentState: state.status,
      });
      // The actual handling happens in onclose which fires after onerror
    };

    newWs.onclose = (event: CloseEvent) => {
      // Ignore close events from replaced sockets - a new socket has already been created
      if (ws !== newWs) {
        console.log('[WebSocketManager] Ignoring close from replaced socket');
        return;
      }
      ws = null;

      console.log('[WebSocketManager] WebSocket closed', {
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
        intentionalDisconnect,
        currentState: state.status,
      });

      if (intentionalDisconnect) {
        setState({ status: 'disconnected' });
        return;
      }

      const wasStable =
        socketOpenedAt !== null && Date.now() - socketOpenedAt >= STABLE_CONNECTION_MS;
      socketOpenedAt = null;
      if (wasStable) {
        reconnectAttempt = 0;
      }
      scheduleReconnect(reconnectAttempt);
    };
  }

  function connect() {
    console.log('[WebSocketManager] connect() called - resetting state');
    connectionEpoch++;
    intentionalDisconnect = false;
    lastEventId = 0;
    reconnectAttempt = 0;
    socketOpenedAt = null;
    if (reconnectTimeoutId !== null) {
      clearTimeout(reconnectTimeoutId);
      reconnectTimeoutId = null;
    }
    cancelTicketRefreshRetry?.();
    connectInternal();
  }

  function disconnect() {
    connectionEpoch++;
    intentionalDisconnect = true;
    reconnectAttempt = 0;
    socketOpenedAt = null;

    if (reconnectTimeoutId !== null) {
      clearTimeout(reconnectTimeoutId);
      reconnectTimeoutId = null;
    }
    cancelTicketRefreshRetry?.();

    if (ws !== null) {
      ws.close();
      ws = null;
    }

    setState({ status: 'disconnected' });
  }

  function getState(): ConnectionState {
    return state;
  }

  return { connect, disconnect, getState };
}
