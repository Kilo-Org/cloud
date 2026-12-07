import {
  isValidCloudAgentEvent,
  isStreamError,
  type CloudAgentEvent,
  type StreamError,
} from './event-types';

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
  singleUseTicket?: true;
  onEvent: (event: CloudAgentEvent) => void;
  onStateChange: (state: ConnectionState) => void;
  onError?: (error: StreamError) => void;
  /** Refreshes reusable tickets on auth failure and supplies a fresh single-use ticket for each retry. */
  onRefreshTicket?: () => Promise<string>;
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

const AUTH_FAILURE_CLOSE_CODES = [1008, 4001] as const;
const AUTH_FAILURE_KEYWORDS = ['unauthorized', '401', 'auth', 'ticket'] as const;

/**
 * Detect if a WebSocket close event indicates an authentication failure.
 * Auth failures can be signaled via:
 * - Close code 1008 (Policy Violation) - often used for auth failures
 * - Close code 4001 (custom) - explicit auth failure code
 * - Close reason containing auth-related keywords
 */
function isAuthFailureCode(code: number): boolean {
  return AUTH_FAILURE_CLOSE_CODES.some(authFailureCode => authFailureCode === code);
}

function isAuthFailureClose(event: CloseEvent): boolean {
  if (isAuthFailureCode(event.code)) {
    return true;
  }
  const reason = event.reason?.toLowerCase() ?? '';
  return AUTH_FAILURE_KEYWORDS.some(keyword => reason.includes(keyword));
}

function isAmbiguousAbnormalClose(event: CloseEvent): boolean {
  return event.code === 1006 && event.reason === '';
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
  let intentionalDisconnect = false;
  let connectionEpoch = 0;
  let currentTicket: string | undefined = config.ticket;
  let ticketRefreshAttempted = false;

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
    console.log('[WebSocketManager] refreshTicketAndReconnect called', {
      hasRefreshHandler: !!config.onRefreshTicket,
    });

    if (!config.onRefreshTicket) {
      console.log('[WebSocketManager] No refresh handler configured');
      setState({
        status: 'error',
        error: 'Authentication failed and no ticket refresh handler configured',
        retryable: false,
      });
      return;
    }

    const epoch = connectionEpoch;
    setState({ status: 'refreshing_ticket' });

    for (let attempt = 1; ; attempt++) {
      try {
        console.log('[WebSocketManager] Calling onRefreshTicket...');
        const newTicket = await config.onRefreshTicket();
        if (epoch !== connectionEpoch) return;
        console.log('[WebSocketManager] Got new ticket, reconnecting...');
        currentTicket = newTicket;
        ticketRefreshAttempted = true;
        connectInternal();
        return;
      } catch (err) {
        if (epoch !== connectionEpoch) return;
        const retryable =
          typeof err === 'object' && err !== null && 'retryable' in err && err.retryable === true;
        if (attempt < MAX_TICKET_REFRESH_ATTEMPTS && retryable) {
          console.error('[WebSocketManager] Ticket refresh failed, retrying:', err);
          const { promise, resolve } = Promise.withResolvers<void>();
          setTimeout(resolve, attempt * TICKET_REFRESH_RETRY_MS);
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

    // Always include lastEventId if we have one - this enables replay after any reconnection
    // (whether from network issues, ticket refresh, or other disconnects)
    const urlWithReplay = buildUrl(currentTicket, lastEventId);
    if (config.singleUseTicket) currentTicket = undefined;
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

      config.onEvent(event);
    };

    newWs.onerror = (errorEvent: Event) => {
      // WebSocket errors during HTTP upgrade (like 401) may not give us useful close codes
      console.log('[WebSocketManager] WebSocket error', {
        type: errorEvent.type,
        ticketRefreshAttempted,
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
        ticketRefreshAttempted,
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
        ticketRefreshAttempted = false;
      }
      if (config.singleUseTicket) {
        scheduleReconnect(reconnectAttempt);
        return;
      }

      const isAuthFailure = isAuthFailureClose(event);
      const isAmbiguousAbnormal = isAmbiguousAbnormalClose(event);
      const shouldRefreshTicket = isAuthFailure || isAmbiguousAbnormal;

      console.log('[WebSocketManager] Auth failure check', {
        isAuthFailure,
        isAmbiguousAbnormalClose: isAmbiguousAbnormal,
        ticketRefreshAttempted,
        hasRefreshHandler: !!config.onRefreshTicket,
        willRefresh: shouldRefreshTicket && !ticketRefreshAttempted && !!config.onRefreshTicket,
      });

      if (shouldRefreshTicket && !ticketRefreshAttempted && config.onRefreshTicket) {
        console.log('[WebSocketManager] Auth failure detected, attempting ticket refresh');
        void refreshTicketAndReconnect();
        return;
      }

      // If we already tried refreshing the ticket and still get an explicit auth close,
      // don't keep retrying - the issue is likely not the ticket.
      if (isAuthFailure && ticketRefreshAttempted) {
        console.log(
          '[WebSocketManager] Explicit auth failure after ticket refresh - stopping retries (likely origin/config issue)'
        );
        setState({
          status: 'error',
          error: 'Authentication failed after ticket refresh. Check server configuration.',
          retryable: false,
        });
        return;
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
    ticketRefreshAttempted = false;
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
