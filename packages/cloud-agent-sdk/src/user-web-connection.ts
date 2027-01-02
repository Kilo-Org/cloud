import { VIEWER_KEEPALIVE_NONCE, VIEWER_PING_FRAME } from '@kilocode/session-ingest-contracts';
import {
  createBaseConnection,
  MAX_RECONNECT_ATTEMPTS,
  type Connection,
  type ConnectionLifecycleHooks,
  type SocketPhase,
} from './base-connection';
import { cloudAgentSdkRuntime } from './runtime';
import {
  sessionEventPayloadSchema,
  userWebCommandErrorDataSchema,
  webInboundMessageSchema,
  type SessionEventPayload,
  type WebInboundMessage,
} from './schemas';

export const COMMAND_TIMEOUT_MS = 30_000;
const GENERIC_COMMAND_ERROR_MESSAGE = 'Command failed';
export const VIEWER_PING_INTERVAL_MS = 20_000;
export const VIEWER_PONG_TIMEOUT_MS = 10_000;
export const CONNECTION_LOST_DURING_RECONNECT_ERROR = 'Connection lost during reconnect';
export const COMMAND_TIMED_OUT_ERROR = 'Command timed out';
export const WEBSOCKET_NOT_CONNECTED_ERROR = 'WebSocket is not connected';
export const CONNECTION_DISCONNECTED_ERROR = 'Connection disconnected';

type UserWebSessionEventName = SessionEventPayload['type'];
type UserWebSessionEventData<T extends UserWebSessionEventName> = Extract<
  SessionEventPayload,
  { type: T }
>['data'];
type CliEvent = Omit<Extract<WebInboundMessage, { type: 'event' }>, 'type'>;
type SystemEvent = Omit<Extract<WebInboundMessage, { type: 'system' }>, 'type'>;

class UserWebCommandError extends Error {
  readonly code: string;

  constructor(error: { code: string; message: string }) {
    super(error.message);
    this.name = 'UserWebCommandError';
    this.code = error.code;
  }
}

/**
 * Error class used to wrap a *delivered* (non-structured, bare-string) command
 * error response. A non-blank message is preserved verbatim so generic
 * `catch (e)` consumers see the same string the relay/CLI emitted; a blank one
 * is replaced by the generic message so no surface shows empty error copy. The
 * new class only lets downstream callers distinguish a delivered error from a
 * transport-level failure (timeout, connection destroyed, socket gone — those
 * stay plain `Error`).
 *
 * Structured `UserWebCommandError` responses (relay envelopes with a `.code`)
 * are NOT wrapped — they already carry enough info.
 */
class CommandDeliveredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandDeliveredError';
  }
}

type UserWebConnectionConfig = {
  websocketUrl: string;
  getAuthToken: () => string | Promise<string>;
  onError?: (message: string) => void;
  onReconnect?: () => void;
  lifecycleHooks?: ConnectionLifecycleHooks;
  maxReconnectAttempts?: number;
};

type SendCommandToConnectionInput = {
  command: string;
  data: unknown;
  expectedConnectionId: string;
  // Stable intent id forwarded to the relay for durable dedupe (D8).
  mutationId?: string;
};

type UserWebConnection = {
  retain: () => () => void;
  destroy: () => void;
  /**
   * Returns the current high-level transport readiness. `true` once the base
   * connection has reported its first successful message after open (or
   * re-open); `false` otherwise — including during reconnect attempts and
   * after a final release or `destroy()`.
   */
  isConnected: () => boolean;
  /**
   * Reports the phase of the current viewer socket. Independent of
   * `isConnected`, which only turns true after the first parsed inbound
   * message.
   */
  socketPhase: () => SocketPhase;
  /**
   * Subscribes to transport-readiness transitions. The listener fires only
   * when the boolean value actually changes. The returned function
   * unsubscribes. Safe to call on a destroyed connection: the listener is
   * never invoked and the unsubscribe is a no-op.
   */
  onConnectionChange: (listener: (connected: boolean) => void) => () => void;
  // The boolean readiness API (old form) stays the readiness source for existing consumers; the exhaustion signal is additive and owns only recovery UI. Removal condition: none — the boolean API is permanent.
  isReconnectExhausted: () => boolean;
  onReconnectExhaustionChange: (listener: (exhausted: boolean) => void) => () => void;
  /** Replace the viewer socket and restore subscriptions without replaying interrupted commands. */
  retryConnection: () => void;
  subscribeToCliSession: (sessionId: string) => () => void;
  sendCommand: (
    sessionId: string,
    command: string,
    data: unknown,
    expectedOwnerConnectionId?: string,
    // Stable intent id forwarded to the relay for durable dedupe.
    // Absent on legacy paths that do not re-issue (D5).
    mutationId?: string
  ) => Promise<unknown>;
  /**
   * Send a viewer command that is scoped to a specific CLI connection and has
   * no associated session (e.g. a connection-scoped runtime probe). The wire
   * frame includes `connectionId` and omits `sessionId`. Shares the existing
   * correlated command lifecycle: timeout, open/disconnect handling, and
   * structured `UserWebCommandError` errors.
   */
  sendCommandToConnection: (input: SendCommandToConnectionInput) => Promise<unknown>;
  onCliEvent: (sessionId: string, listener: (event: CliEvent) => void) => () => void;
  onSystemEvent: (listener: (event: SystemEvent) => void) => () => void;
  onReconnect: (listener: () => void) => () => void;
  onSessionEvent: <T extends UserWebSessionEventName>(
    event: T,
    listener: (data: UserWebSessionEventData<T>) => void
  ) => () => void;
};

/**
 * Resolve a delivered command-error payload into an `Error` subclass.
 *
 * - A structured relay envelope that matches `userWebCommandErrorDataSchema`
 *   becomes a `UserWebCommandError` (already has a `.code`).
 * - A malformed structured payload collapses to a plain
 *   `Error(GENERIC_COMMAND_ERROR_MESSAGE)` — the relay envelope wasn't
 *   trustworthy so this is not a real "delivered" message.
 */
function parseCommandError(error: unknown): Error {
  if (typeof error === 'string') {
    return new CommandDeliveredError(
      error.trim().length > 0 ? error : GENERIC_COMMAND_ERROR_MESSAGE
    );
  }

  const parsed = userWebCommandErrorDataSchema.safeParse(error);
  if (parsed.success) return new UserWebCommandError(parsed.data);
  return new Error(GENERIC_COMMAND_ERROR_MESSAGE);
}

type EdgeSignal = {
  get: () => boolean;
  set: (value: boolean) => void;
  subscribe: (listener: (value: boolean) => void) => () => void;
  clear: () => void;
};

/**
 * One boolean edge signal: a synchronous snapshot plus listeners that fire
 * only when the value actually changes. `clear` drops every listener; a
 * subscription taken before it stays valid but never fires again.
 */
function createEdgeSignal(): EdgeSignal {
  let value = false;
  const listeners = new Set<(next: boolean) => void>();
  return {
    get: () => value,
    set(next) {
      if (value === next) return;
      value = next;
      for (const listener of listeners) listener(next);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    clear: () => listeners.clear(),
  };
}

function createUserWebConnection(config: UserWebConnectionConfig): UserWebConnection {
  const connectionId = cloudAgentSdkRuntime.randomUUID();
  let token = '';
  let baseConnection: Connection | null = null;
  let currentWs: WebSocket | null = null;
  let destroyed = false;
  let retainCount = 0;
  let commandRetainCount = 0;
  // True once the current base connection's socket has opened (i.e. the one-use
  // ingest ticket was consumed at the upgrade). Only post-open refreshes skip
  // the initial-auth failure reporting.
  let hasEverOpened = false;
  // True after a failed initial token acquisition while no auth request is
  // pending, so commands queued in the backoff window reject immediately with
  // the same reason instead of waiting for a socket.
  let initialAuthFailed = false;
  // Identity of the latest token request. Late-resolving tokens from a
  // superseded, released, or destroyed attempt must not update the ticket.
  let authAttemptGeneration = 0;
  const authDeadlines = new Set<ReturnType<typeof setTimeout>>();
  let pingTimer: ReturnType<typeof setTimeout> | null = null;
  let pongTimeout: ReturnType<typeof setTimeout> | null = null;
  let outstandingPingNonce: string | null = null;
  let lastInboundAt = 0;
  const subscriptionCounts = new Map<string, number>();
  const cliListeners = new Map<string, Set<(event: CliEvent) => void>>();
  const systemListeners = new Set<(event: SystemEvent) => void>();
  const reconnectListeners = new Set<() => void>();
  const sessionListeners = new Map<UserWebSessionEventName, Set<(data: never) => void>>();
  const pendingCommands = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (reason: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const pendingOpenWaiters = new Set<{
    resolve: (ws: WebSocket) => void;
    reject: (reason: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  // Wrapper-owned transport-readiness state. The base connection deliberately
  // emits no callback on `destroy()`, so transitions around full release /
  // destroy are driven here rather than from base-connection callbacks.
  const connectionSignal = createEdgeSignal();

  // Wrapper-owned reconnect-exhaustion snapshot, mirroring the readiness
  // signal. The base connection fires the two-edge callback; the wrapper keeps
  // a synchronous snapshot so `isReconnectExhausted()` reads it without
  // crossing the base boundary.
  const exhaustionSignal = createEdgeSignal();

  function hasLifetime(): boolean {
    return retainCount > 0;
  }

  function sendWire(value: unknown): void {
    if (!currentWs || currentWs.readyState !== WebSocket.OPEN) return;
    currentWs.send(JSON.stringify(value));
  }

  function sendSubscribe(sessionId: string): void {
    sendWire({ type: 'subscribe', sessionId });
  }

  function sendUnsubscribe(sessionId: string): void {
    sendWire({ type: 'unsubscribe', sessionId });
  }

  function clearPongTimeout(): void {
    if (pongTimeout !== null) {
      clearTimeout(pongTimeout);
      pongTimeout = null;
    }
    outstandingPingNonce = null;
  }

  function clearLiveness(): void {
    if (pingTimer !== null) {
      clearTimeout(pingTimer);
      pingTimer = null;
    }
    clearPongTimeout();
  }

  function clearAuthDeadlines(): void {
    for (const deadline of authDeadlines) clearTimeout(deadline);
    authDeadlines.clear();
  }

  /**
   * Report a failed initial token acquisition without reporting post-open
   * refresh failures. Rejects commands waiting behind the failed auth and
   * forwards the same message to `config.onError`; a throwing `onError`
   * propagates out of retain so startup can roll back.
   */
  function reportInitialAuthFailure(): void {
    if (destroyed || hasEverOpened || initialAuthFailed) return;
    initialAuthFailed = true;
    rejectPending('Failed to get auth token');
    config.onError?.('Failed to get auth token');
  }

  /**
   * Mint the ingest ticket for one base-connection auth refresh. A synchronous
   * `getAuthToken` result completes synchronously so the first socket still
   * opens during retain; an async result is bounded by the same 30s wait a
   * queued command tolerates, after which the rejection enters the base
   * connection's retry/exhaustion path.
   */
  function acquireAuthToken(): Promise<void> | void {
    const attemptGeneration = ++authAttemptGeneration;
    initialAuthFailed = false;
    const tokenResult = config.getAuthToken();
    if (typeof tokenResult === 'string') {
      if (attemptGeneration === authAttemptGeneration) token = tokenResult;
      return;
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const deadline = setTimeout(() => {
        if (settled) return;
        settled = true;
        authDeadlines.delete(deadline);
        // Reject before reporting so a throwing `onError` cannot leave the
        // base connection's refresh promise unsettled and its gate held. The
        // reporter still runs synchronously so commands queued behind the
        // current attempt reject before their own open timeout fires.
        reject(new Error('Failed to get auth token'));
        if (attemptGeneration === authAttemptGeneration) reportInitialAuthFailure();
      }, COMMAND_TIMEOUT_MS);
      authDeadlines.add(deadline);
      void tokenResult.then(
        value => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          authDeadlines.delete(deadline);
          if (attemptGeneration === authAttemptGeneration) token = value;
          resolve();
        },
        error => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          authDeadlines.delete(deadline);
          reject(error);
        }
      );
    });
  }

  function replaceUnresponsiveSocket(): void {
    if (destroyed || !hasLifetime()) return;
    clearLiveness();
    currentWs = null;
    baseConnection?.reconnectWithRefreshedAuth?.();
  }

  function scheduleNextPing(delayMs: number): void {
    if (pingTimer !== null) clearTimeout(pingTimer);
    pingTimer = setTimeout(onPingTimer, Math.max(0, delayMs));
  }

  function onPingTimer(): void {
    pingTimer = null;
    if (destroyed || !hasLifetime()) return;
    const elapsed = Date.now() - lastInboundAt;
    if (elapsed < VIEWER_PING_INTERVAL_MS) {
      scheduleNextPing(VIEWER_PING_INTERVAL_MS - elapsed);
      return;
    }
    sendPing();
    scheduleNextPing(VIEWER_PING_INTERVAL_MS);
  }

  function sendPing(): void {
    if (destroyed || !hasLifetime() || outstandingPingNonce !== null) return;
    if (!currentWs || currentWs.readyState !== WebSocket.OPEN) return;

    outstandingPingNonce = VIEWER_KEEPALIVE_NONCE;
    currentWs.send(VIEWER_PING_FRAME);
    pongTimeout = setTimeout(replaceUnresponsiveSocket, VIEWER_PONG_TIMEOUT_MS);
  }

  function startLiveness(): void {
    clearLiveness();
    if (!hasLifetime()) return;
    lastInboundAt = Date.now();
    scheduleNextPing(VIEWER_PING_INTERVAL_MS);
  }

  function rejectPending(message: string): void {
    for (const waiter of pendingOpenWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
      pendingOpenWaiters.delete(waiter);
    }
    for (const [id, pending] of pendingCommands) {
      clearTimeout(pending.timer);
      pendingCommands.delete(id);
      pending.reject(new Error(message));
    }
  }

  function resolveOpenWaiters(ws: WebSocket): void {
    for (const waiter of pendingOpenWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(ws);
      pendingOpenWaiters.delete(waiter);
    }
  }

  function retainConnection(): () => void {
    if (destroyed) return () => {};
    retainCount += 1;
    if (retainCount === 1) {
      try {
        startConnection();
      } catch (error) {
        // A caller-supplied hook or auth callback threw during the start; roll
        // the count back and tear down the partial connection so a failed
        // start does not hold a lifetime forever.
        retainCount -= 1;
        stopConnection(CONNECTION_DISCONNECTED_ERROR);
        throw error;
      }
    }

    let released = false;
    return () => {
      if (released || destroyed) return;
      released = true;
      retainCount -= 1;
      if (retainCount === 0) stopConnection(CONNECTION_DISCONNECTED_ERROR);
    };
  }

  function waitForOpen(): Promise<WebSocket> {
    if (destroyed) return Promise.reject(new Error('Connection destroyed'));
    if (currentWs && currentWs.readyState === WebSocket.OPEN) return Promise.resolve(currentWs);
    if (initialAuthFailed) return Promise.reject(new Error('Failed to get auth token'));
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          pendingOpenWaiters.delete(waiter);
          reject(new Error(WEBSOCKET_NOT_CONNECTED_ERROR));
        }, COMMAND_TIMEOUT_MS),
      };
      pendingOpenWaiters.add(waiter);
    });
  }

  function handleInboundMessage(msg: WebInboundMessage): void {
    if (msg.type === 'pong') {
      if (msg.nonce === outstandingPingNonce) clearPongTimeout();
      return;
    }

    lastInboundAt = Date.now();

    if (msg.type === 'event') {
      for (const key of [msg.sessionId, msg.parentSessionId]) {
        if (!key) continue;
        for (const listener of cliListeners.get(key) ?? []) listener(msg);
      }
      return;
    }

    if (msg.type === 'system') {
      for (const listener of systemListeners) listener(msg);
      const parsed = sessionEventPayloadSchema.safeParse({ type: msg.event, data: msg.data });
      if (parsed.success) {
        for (const listener of sessionListeners.get(parsed.data.type) ?? []) {
          listener(parsed.data.data as never);
        }
      }
      return;
    }

    const pending = pendingCommands.get(msg.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingCommands.delete(msg.id);
    if (msg.error !== undefined) pending.reject(parseCommandError(msg.error));
    else pending.resolve(msg.result);
  }

  function createLifecycleHooks(): ConnectionLifecycleHooks | undefined {
    const lifecycleHooks = config.lifecycleHooks;
    if (!lifecycleHooks) return undefined;
    return {
      onVisibilityChange: lifecycleHooks.onVisibilityChange
        ? (onResume, onHidden) =>
            lifecycleHooks.onVisibilityChange?.(() => {
              onResume();
              sendPing();
            }, onHidden) ?? (() => {})
        : undefined,
      onPageshow: lifecycleHooks.onPageshow,
      onOnline: lifecycleHooks.onOnline
        ? handler =>
            lifecycleHooks.onOnline?.(() => {
              handler();
              sendPing();
            }) ?? (() => {})
        : undefined,
      hiddenPauseDelayMs: lifecycleHooks.hiddenPauseDelayMs,
    };
  }

  function buildUrl(): string {
    const url = new URL(config.websocketUrl);
    url.searchParams.set('ticket', token);
    url.searchParams.set('connectionId', connectionId);
    return url.toString();
  }

  function ensureBaseConnection(): void {
    if (baseConnection) return;
    hasEverOpened = false;
    initialAuthFailed = false;
    baseConnection = createBaseConnection({
      lifecycleHooks: createLifecycleHooks(),
      maxReconnectAttempts: config.maxReconnectAttempts,
      maxInitialAuthAttempts: config.maxReconnectAttempts ?? MAX_RECONNECT_ATTEMPTS,
      onReconnectExhaustionChange: exhaustionSignal.set,
      buildUrl,
      parseMessage: (data: unknown) => {
        if (typeof data !== 'string') return null;
        try {
          const parsed: unknown = JSON.parse(data);
          const result = webInboundMessageSchema.safeParse(parsed);
          if (!result.success) return null;
          return { type: 'event', payload: result.data };
        } catch {
          return null;
        }
      },
      onEvent: handleInboundMessage,
      onOpen: ws => {
        hasEverOpened = true;
        initialAuthFailed = false;
        if (!hasLifetime()) return;
        currentWs = ws;
        resolveOpenWaiters(ws);
        for (const sessionId of subscriptionCounts.keys()) sendSubscribe(sessionId);
        startLiveness();
      },
      onConnected: () => {
        connectionSignal.set(true);
      },
      onReconnected: () => {
        connectionSignal.set(true);
        config.onReconnect?.();
        for (const listener of reconnectListeners) listener();
      },
      onReplacingConnection: () => {
        rejectPending(CONNECTION_LOST_DURING_RECONNECT_ERROR);
      },
      onDisconnected: () => {
        currentWs = null;
        clearLiveness();
        connectionSignal.set(false);
      },
      onUnexpectedDisconnect: () => {
        rejectPending(CONNECTION_LOST_DURING_RECONNECT_ERROR);
        connectionSignal.set(false);
      },
      onError: config.onError,
      onAuthRefreshError: reportInitialAuthFailure,
      isAuthFailure: event => event.code === 4001 || event.code === 1008,
      // The ingest ticket is one-use (consumed at the `/api/user/web` upgrade).
      // Always refresh before connecting so both the first connect and every
      // reconnect mint a fresh ticket through the base connection's one auth
      // retry/recovery path.
      shouldRefreshAuthBeforeConnect: () => true,
      refreshAuth: acquireAuthToken,
    });
  }

  function startConnection(): void {
    if (destroyed) return;
    ensureBaseConnection();
    baseConnection?.connect();
  }

  function stopConnection(message: string): void {
    authAttemptGeneration += 1;
    hasEverOpened = false;
    initialAuthFailed = false;
    token = '';
    currentWs = null;
    clearLiveness();
    clearAuthDeadlines();
    rejectPending(message);
    baseConnection?.destroy();
    baseConnection = null;
    // `base-connection.destroy()` deliberately emits no `onDisconnected`
    // callback, so the wrapper must drive the disconnected transition itself
    // before the next `startConnection()` reopens from a false baseline.
    connectionSignal.set(false);
    exhaustionSignal.set(false);
  }

  type RawCommandWire = {
    command: string;
    data: unknown;
    connectionId?: string;
    sessionId?: string;
    // Stable intent id forwarded to the relay for durable dedupe (D8).
    // Absent on legacy paths that do not re-issue; the relay falls back to
    // a per-wire random correlation id.
    mutationId?: string;
  };

  /**
   * Shared private sender for both `sendCommand` and `sendCommandToConnection`.
   * Owns the command-scoped connection retain, the pending-commands map
   * entry, and the 30s timeout — so the two public entry points only differ in
   * the wire shape (`sessionId` present vs omitted). `connectionId` rides the
   * wire whenever the caller knows one; the relay tolerates it without a
   * `sessionId`.
   */
  function sendRawCommand(wire: RawCommandWire): Promise<unknown> {
    const hasOwnerLifetime = retainCount > commandRetainCount;
    const releaseCommandLifetime = hasOwnerLifetime ? null : retainConnection();
    if (releaseCommandLifetime) commandRetainCount += 1;
    let commandLifetimeReleased = false;
    const releaseLifetime = () => {
      if (commandLifetimeReleased) return;
      commandLifetimeReleased = true;
      if (releaseCommandLifetime) {
        commandRetainCount -= 1;
        releaseCommandLifetime();
      }
    };

    return new Promise((resolve, reject) => {
      const resolveCommand = (value: unknown) => {
        releaseLifetime();
        resolve(value);
      };
      const rejectCommand = (reason: Error) => {
        releaseLifetime();
        reject(reason);
      };
      void waitForOpen().then(
        ws => {
          if (destroyed || !hasLifetime() || ws.readyState !== WebSocket.OPEN) {
            rejectCommand(
              new Error(destroyed ? 'Connection destroyed' : CONNECTION_DISCONNECTED_ERROR)
            );
            return;
          }

          const id = cloudAgentSdkRuntime.randomUUID();
          let payload: string;
          try {
            payload = JSON.stringify({
              type: 'command',
              id,
              command: wire.command,
              ...(wire.sessionId ? { sessionId: wire.sessionId } : {}),
              ...(wire.connectionId ? { connectionId: wire.connectionId } : {}),
              ...(wire.mutationId ? { mutationId: wire.mutationId } : {}),
              data: wire.data,
            });
          } catch (error) {
            rejectCommand(error instanceof Error ? error : new Error(String(error)));
            return;
          }

          const timer = setTimeout(() => {
            pendingCommands.delete(id);
            rejectCommand(new Error(COMMAND_TIMED_OUT_ERROR));
          }, COMMAND_TIMEOUT_MS);
          pendingCommands.set(id, { resolve: resolveCommand, reject: rejectCommand, timer });
          try {
            ws.send(payload);
          } catch (error) {
            clearTimeout(timer);
            pendingCommands.delete(id);
            rejectCommand(error instanceof Error ? error : new Error(String(error)));
          }
        },
        reason => {
          rejectCommand(
            reason instanceof Error ? reason : new Error(WEBSOCKET_NOT_CONNECTED_ERROR)
          );
        }
      );
    });
  }

  return {
    retain: retainConnection,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      retainCount = 0;
      commandRetainCount = 0;
      stopConnection('Connection destroyed');
      subscriptionCounts.clear();
      cliListeners.clear();
      systemListeners.clear();
      reconnectListeners.clear();
      sessionListeners.clear();
      connectionSignal.clear();
      exhaustionSignal.clear();
    },
    isConnected: connectionSignal.get,
    socketPhase: () => baseConnection?.socketPhase() ?? 'absent',
    onConnectionChange(listener) {
      if (destroyed) return () => {};
      return connectionSignal.subscribe(listener);
    },
    isReconnectExhausted: exhaustionSignal.get,
    onReconnectExhaustionChange(listener) {
      if (destroyed) return () => {};
      return exhaustionSignal.subscribe(listener);
    },
    retryConnection() {
      if (!baseConnection || destroyed) return;
      if (hasEverOpened || baseConnection.socketPhase() !== 'absent') {
        baseConnection.reconnectWithRefreshedAuth?.();
        return;
      }
      if (!hasLifetime()) return;
      // Before any socket exists, an explicit retry starts a fresh token
      // attempt and abandons a request still in flight.
      baseConnection.retryReconnect();
    },
    subscribeToCliSession(sessionId) {
      if (destroyed) return () => {};
      const releaseConnection = retainConnection();
      const current = subscriptionCounts.get(sessionId) ?? 0;
      subscriptionCounts.set(sessionId, current + 1);
      if (current === 0) sendSubscribe(sessionId);
      let released = false;
      return () => {
        if (released || destroyed) return;
        released = true;
        const count = subscriptionCounts.get(sessionId) ?? 0;
        if (count <= 1) {
          subscriptionCounts.delete(sessionId);
          sendUnsubscribe(sessionId);
        } else {
          subscriptionCounts.set(sessionId, count - 1);
        }
        releaseConnection();
      };
    },
    sendCommand(sessionId, command, data, expectedOwnerConnectionId, mutationId) {
      return sendRawCommand({
        command,
        // A missing owner id leaves `connectionId` off the wire; `sessionId`
        // still addresses the command.
        ...(expectedOwnerConnectionId ? { connectionId: expectedOwnerConnectionId } : {}),
        sessionId,
        data,
        ...(mutationId ? { mutationId } : {}),
      });
    },
    sendCommandToConnection(input) {
      return sendRawCommand({
        command: input.command,
        connectionId: input.expectedConnectionId,
        data: input.data,
        ...(input.mutationId ? { mutationId: input.mutationId } : {}),
      });
    },
    onCliEvent(sessionId, listener) {
      const listeners = cliListeners.get(sessionId) ?? new Set<(event: CliEvent) => void>();
      listeners.add(listener);
      cliListeners.set(sessionId, listeners);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) cliListeners.delete(sessionId);
      };
    },
    onSystemEvent(listener) {
      systemListeners.add(listener);
      return () => systemListeners.delete(listener);
    },
    onReconnect(listener) {
      reconnectListeners.add(listener);
      return () => reconnectListeners.delete(listener);
    },
    onSessionEvent(event, listener) {
      const listeners = sessionListeners.get(event) ?? new Set<(data: never) => void>();
      listeners.add(listener);
      sessionListeners.set(event, listeners);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) sessionListeners.delete(event);
      };
    },
  };
}

export { createUserWebConnection, CommandDeliveredError, UserWebCommandError };
export type {
  SendCommandToConnectionInput,
  UserWebConnection,
  UserWebConnectionConfig,
  UserWebSessionEventName,
  UserWebSessionEventData,
  SessionEventPayload,
  CliEvent as UserWebCliEvent,
  SystemEvent as UserWebSystemEvent,
};
