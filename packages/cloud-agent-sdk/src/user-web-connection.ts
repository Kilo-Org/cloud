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
import {
  VIEWER_KEEPALIVE_NONCE,
  VIEWER_PING_MESSAGE,
  VIEWER_PONG_MESSAGE,
} from './user-web-keepalive';
export { VIEWER_KEEPALIVE_NONCE, VIEWER_PING_MESSAGE, VIEWER_PONG_MESSAGE };

const COMMAND_TIMEOUT_MS = 30_000;
const GENERIC_COMMAND_ERROR_MESSAGE = 'Command failed';
// How long a lifecycle resume joins a pre-socket token request instead of
// starting its own. One resume can arrive from several triggers at once (a wake
// reports both `online` and a visibility change), and superseding on each would
// abandon every attempt before it resolves. Mirrors `REFRESH_JOIN_DEADLINE_MS`,
// which the base connection applies to a post-open ticket refresh.
const PRE_SOCKET_JOIN_WINDOW_MS = 15_000;
const INITIAL_AUTH_RETRY_BASE_MS = 1_000;
const INITIAL_AUTH_RETRY_CAP_MS = 30_000;
export const VIEWER_PING_INTERVAL_MS = 20_000;
export const VIEWER_PONG_TIMEOUT_MS = 10_000;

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
  /** @deprecated Retain the connection explicitly with retain() instead. */
  connect: () => void;
  /** @deprecated Release the function returned by retain() instead. */
  disconnect: () => void;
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
  let started = false;
  let generation = 0;
  let connectPromise: Promise<void> | null = null;
  let retainCount = 0;
  let commandRetainCount = 0;
  // The deprecated connect()/disconnect() pair owns one legacy lifetime. Its
  // phase is explicit because a `disconnect()` can run synchronously inside
  // `retainConnection()` (an `onError` or connection-signal listener), before
  // the release closure that call returns exists.
  type LegacyLifetime =
    | { status: 'idle' }
    | { status: 'retaining' }
    | { status: 'held'; release: () => void };
  let legacyLifetime: LegacyLifetime = { status: 'idle' };
  // True once the current base connection's socket has opened (i.e. the one-use
  // ingest ticket was consumed at the upgrade). Drives the pre-connect auth
  // refresh so only reconnects mint a fresh ticket, not the initial connect.
  let hasEverOpened = false;
  let pingTimer: ReturnType<typeof setTimeout> | null = null;
  let pongTimeout: ReturnType<typeof setTimeout> | null = null;
  let lastInboundAt = 0;
  let initialAuthRetryTimeout: ReturnType<typeof setTimeout> | null = null;
  // Deadline on the in-flight pre-socket token request this generation owns.
  let initialAuthTimeout: ReturnType<typeof setTimeout> | null = null;
  // When that request was started, so a resume can tell a fresh one from a
  // stuck one.
  let initialAuthStartedAt = 0;
  // Consecutive pre-socket token fetches allowed before the wrapper publishes
  // exhaustion. Shares the socket reconnect cap so both transport retry series
  // stop at the same point and exhaustion means one thing to recovery UI.
  const maxInitialAuthAttempts = config.maxReconnectAttempts ?? MAX_RECONNECT_ATTEMPTS;
  // Retries scheduled since the last successful token; `+ 1` is the failure
  // that just happened, so this equals the current consecutive failure count - 1.
  let initialAuthRetryAttempt = 0;
  let outstandingPingNonce: string | null = null;
  const preSocketLifecycleCleanupFns: Array<() => void> = [];
  let preSocketLifecycleRegistered = false;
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

  function clearPingTimer(): void {
    if (pingTimer !== null) {
      clearTimeout(pingTimer);
      pingTimer = null;
    }
  }

  function clearLiveness(): void {
    clearPingTimer();
    clearPongTimeout();
  }

  function clearInitialAuthRetry(): void {
    if (initialAuthRetryTimeout !== null) {
      clearTimeout(initialAuthRetryTimeout);
      initialAuthRetryTimeout = null;
    }
    initialAuthRetryAttempt = 0;
  }

  function clearInitialAuthTimeout(): void {
    if (initialAuthTimeout !== null) {
      clearTimeout(initialAuthTimeout);
      initialAuthTimeout = null;
    }
  }

  /**
   * Give up the in-flight pre-socket token request, if this generation owns one,
   * so the caller can start a fresh attempt. The generation bump makes a ticket
   * that arrives later a no-op, which is what keeps a superseded `getAuthToken`
   * from opening a socket over the attempt that replaced it. `getAuthToken`
   * takes no abort signal, so the abandoned call still runs to completion and
   * its result is dropped.
   */
  function supersedePendingTokenAttempt(): void {
    if (!started && connectPromise === null) return;
    clearInitialAuthTimeout();
    connectPromise = null;
    started = false;
    generation += 1;
  }

  /**
   * Publish one failed pre-socket token attempt: reject what waited on the open,
   * report it, and either schedule the next bounded retry or publish the
   * exhaustion edge. `retryGeneration` is the generation that retry belongs to.
   * Callers have already cleared the single-flight latch.
   */
  function failAuthAttempt(retryGeneration: number): void {
    rejectPending('Failed to get auth token');
    config.onError?.('Failed to get auth token');
    // Bound the series the same way the base connection bounds socket
    // reconnects: once the cap is reached, publish the exhaustion edge so the
    // recovery surface renders instead of retrying silently forever. The
    // counter stays spent here; only `retryConnection()` or a lifecycle
    // resume restarts the series, and both go through
    // `restartPreSocketAttemptSeries`.
    if (initialAuthRetryAttempt + 1 >= maxInitialAuthAttempts) {
      exhaustionSignal.set(true);
      return;
    }
    scheduleInitialAuthRetry(retryGeneration);
  }

  /**
   * Restart the pre-socket attempt series: drop the pending retry timer and its
   * spent budget, drop any token request still in flight, clear exhaustion, and
   * ask for a token again. A user retry or a lifecycle resume must never be
   * parked behind a request that has not answered yet.
   */
  function restartPreSocketAttemptSeries(): void {
    clearInitialAuthRetry();
    exhaustionSignal.set(false);
    supersedePendingTokenAttempt();
    startConnection(false);
  }

  function scheduleInitialAuthRetry(expectedGeneration: number): void {
    if (destroyed || !hasLifetime() || expectedGeneration !== generation) return;

    const exponentialDelay = Math.min(
      INITIAL_AUTH_RETRY_CAP_MS,
      INITIAL_AUTH_RETRY_BASE_MS * Math.pow(2, initialAuthRetryAttempt)
    );
    const delay = Math.floor(exponentialDelay * (0.5 + Math.random()));
    initialAuthRetryAttempt += 1;
    initialAuthRetryTimeout = setTimeout(() => {
      initialAuthRetryTimeout = null;
      if (destroyed || !hasLifetime() || expectedGeneration !== generation) return;
      startConnection(false);
    }, delay);
  }

  function requestPreSocketRecovery(): void {
    if (destroyed || !hasLifetime() || baseConnection) return;
    // One resume reports several triggers at once (a wake fires `online` and a
    // visibility change). Joining a token request that is still young keeps one
    // resume at one ticket; superseding on every trigger would abandon each
    // attempt before any could resolve.
    const joiningPendingToken =
      connectPromise !== null && Date.now() - initialAuthStartedAt < PRE_SOCKET_JOIN_WINDOW_MS;
    if (joiningPendingToken) return;
    // Mirrors the base connection's resume paths: a fresh network or visibility
    // signal restarts the attempt series and clears exhaustion before the probe,
    // so the surface reads "reconnecting" rather than terminal while it tries.
    // Past the join window the request counts as stuck and is superseded.
    restartPreSocketAttemptSeries();
  }

  function addPreSocketLifecycleListeners(): void {
    if (!config.lifecycleHooks || preSocketLifecycleRegistered || baseConnection) return;
    preSocketLifecycleRegistered = true;
    if (config.lifecycleHooks.onVisibilityChange) {
      preSocketLifecycleCleanupFns.push(
        config.lifecycleHooks.onVisibilityChange(requestPreSocketRecovery, () => {})
      );
    }
    if (config.lifecycleHooks.onPageshow) {
      preSocketLifecycleCleanupFns.push(
        config.lifecycleHooks.onPageshow(event => {
          if (event.persisted) requestPreSocketRecovery();
        })
      );
    }
    if (config.lifecycleHooks.onOnline) {
      preSocketLifecycleCleanupFns.push(config.lifecycleHooks.onOnline(requestPreSocketRecovery));
    }
  }

  function removePreSocketLifecycleListeners(): void {
    for (const cleanup of preSocketLifecycleCleanupFns) cleanup();
    preSocketLifecycleCleanupFns.length = 0;
    preSocketLifecycleRegistered = false;
  }

  function replaceUnresponsiveSocket(): void {
    if (destroyed || !hasLifetime()) return;
    clearLiveness();
    currentWs = null;
    baseConnection?.reconnectWithRefreshedAuth?.();
  }

  function sendPing(): void {
    if (destroyed || !hasLifetime() || pongTimeout !== null) return;
    if (!currentWs || currentWs.readyState !== WebSocket.OPEN) return;

    clearPingTimer();
    outstandingPingNonce = VIEWER_KEEPALIVE_NONCE;
    currentWs.send(VIEWER_PING_MESSAGE);
    pongTimeout = setTimeout(replaceUnresponsiveSocket, VIEWER_PONG_TIMEOUT_MS);
  }

  function armPingTimer(delayMs: number): void {
    pingTimer = setTimeout(() => {
      pingTimer = null;
      if (destroyed || !hasLifetime() || pongTimeout !== null) return;
      const remainingMs = lastInboundAt + VIEWER_PING_INTERVAL_MS - Date.now();
      if (remainingMs > 0) {
        armPingTimer(remainingMs);
        return;
      }
      sendPing();
    }, delayMs);
  }

  function schedulePing(): void {
    if (destroyed || !hasLifetime()) return;
    clearPingTimer();
    lastInboundAt = Date.now();
    armPingTimer(VIEWER_PING_INTERVAL_MS);
  }

  function startLiveness(): void {
    clearLiveness();
    schedulePing();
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
        addPreSocketLifecycleListeners();
        startConnection();
      } catch (error) {
        // A caller-supplied hook or auth callback threw during the start; roll
        // the count back so a failed start does not hold a lifetime forever.
        retainCount -= 1;
        throw error;
      }
    }

    let released = false;
    return () => {
      if (released || destroyed) return;
      released = true;
      retainCount -= 1;
      if (retainCount === 0) stopConnection('Connection disconnected');
    };
  }

  function waitForOpen(): Promise<WebSocket> {
    if (destroyed) return Promise.reject(new Error('Connection destroyed'));
    if (currentWs && currentWs.readyState === WebSocket.OPEN) return Promise.resolve(currentWs);
    if (!started && !connectPromise) return Promise.reject(new Error('Failed to get auth token'));
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          pendingOpenWaiters.delete(waiter);
          reject(new Error('WebSocket is not connected'));
        }, COMMAND_TIMEOUT_MS),
      };
      pendingOpenWaiters.add(waiter);
    });
  }

  function handleInboundMessage(msg: WebInboundMessage): void {
    if (msg.type === 'pong') {
      if (msg.nonce === outstandingPingNonce) {
        clearPongTimeout();
        schedulePing();
      }
      return;
    }
    // Active traffic proves the socket is alive, so an idle probe is not due
    // yet. An in-flight probe keeps its deadline until its pong or timeout.
    // Record the timestamp instead of re-arming the timer on every frame; the
    // timer itself checks how much idle time remains when it fires.
    if (pongTimeout === null) {
      lastInboundAt = Date.now();
      if (pingTimer === null) schedulePing();
    }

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
    removePreSocketLifecycleListeners();
    hasEverOpened = false;
    baseConnection = createBaseConnection({
      lifecycleHooks: createLifecycleHooks(),
      maxReconnectAttempts: config.maxReconnectAttempts,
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
        rejectPending('Connection lost during reconnect');
      },
      onDisconnected: () => {
        currentWs = null;
        clearLiveness();
        connectionSignal.set(false);
      },
      onUnexpectedDisconnect: () => {
        rejectPending('Connection lost during reconnect');
        connectionSignal.set(false);
      },
      onError: config.onError,
      isAuthFailure: event => event.code === 4001 || event.code === 1008,
      // The ingest ticket is one-use (consumed at the `/api/user/web` upgrade).
      // Refresh it before a reconnect so a non-auth-failure close (e.g. 1006)
      // does not retry with an already-consumed ticket and loop forever. The
      // initial connect already mints a fresh ticket in `startConnection`, so
      // `hasEverOpened` (set on first `onOpen`) scopes the refresh to reconnects.
      shouldRefreshAuthBeforeConnect: () => hasEverOpened,
      refreshAuth: async () => {
        token = await config.getAuthToken();
      },
    });
  }

  function startConnection(newLifetime = true): void {
    if (destroyed || started || connectPromise) return;

    started = true;
    if (newLifetime) {
      generation += 1;
      clearInitialAuthRetry();
    }
    const expectedGeneration = generation;

    const openWithToken = (value: string): void => {
      if (!started || destroyed || !hasLifetime() || expectedGeneration !== generation) return;
      clearInitialAuthRetry();
      // Before the first base connection exists, exhaustion is wrapper-owned and
      // only a token that finally resolves (manual retry, or lifecycle recovery
      // after signing in again) can clear it. Afterwards the base connection
      // emits its own edges, so the flag is left alone.
      if (!baseConnection) exhaustionSignal.set(false);
      token = value;
      ensureBaseConnection();
      baseConnection?.connect();
    };
    const rejectAuthFailure = (): void => {
      if (expectedGeneration !== generation) return;
      started = false;
      connectPromise = null;
      failAuthAttempt(expectedGeneration);
    };

    try {
      const tokenResult = config.getAuthToken();
      if (typeof tokenResult === 'string') {
        openWithToken(tokenResult);
        return;
      }

      // Each attempt owns its latch and its deadline. A consumer may start a
      // new attempt synchronously from `onError` or a signal listener, and the
      // attempt that just settled must then leave the newer attempt's latch and
      // shared deadline slot alone. Its own timer handle is never shared, so it
      // is always cancelled.
      const attemptDeadline: { timer?: ReturnType<typeof setTimeout> } = {};
      const attempt = tokenResult.then(openWithToken, rejectAuthFailure).finally(() => {
        clearTimeout(attemptDeadline.timer);
        if (initialAuthTimeout === attemptDeadline.timer) initialAuthTimeout = null;
        if (connectPromise === attempt) connectPromise = null;
      });
      connectPromise = attempt;
      initialAuthStartedAt = Date.now();
      // One bound for "the connection did not open": the same wait a queued
      // command tolerates. A token call that outlives it is abandoned so the
      // bounded retry series owns the failure, instead of a promise that never
      // settles parking every later retry and resume behind its latch.
      attemptDeadline.timer = setTimeout(() => {
        if (destroyed || connectPromise !== attempt || expectedGeneration !== generation) return;
        initialAuthTimeout = null;
        // The token call never answered. Abandon this attempt the way a
        // superseded one is abandoned — the generation bump makes a ticket that
        // arrives later a no-op — then route into the same bounded backoff or
        // exhaustion path a rejected token takes, so the series keeps moving
        // instead of parking every later retry and resume.
        generation += 1;
        started = false;
        connectPromise = null;
        failAuthAttempt(generation);
      }, COMMAND_TIMEOUT_MS);
      initialAuthTimeout = attemptDeadline.timer;
    } catch {
      rejectAuthFailure();
    }
  }

  function stopConnection(message: string): void {
    generation += 1;
    connectPromise = null;
    started = false;
    currentWs = null;
    clearLiveness();
    clearInitialAuthRetry();
    clearInitialAuthTimeout();
    removePreSocketLifecycleListeners();
    rejectPending(message);
    baseConnection?.destroy();
    baseConnection = null;
    // `base-connection.destroy()` deliberately emits no `onDisconnected`
    // callback, so the wrapper must drive the disconnected transition itself
    // before the next `startConnection()` reopens from a false baseline.
    connectionSignal.set(false);
    exhaustionSignal.set(false);
  }

  function connect(): void {
    if (destroyed || legacyLifetime.status !== 'idle') return;
    legacyLifetime = { status: 'retaining' };
    let release: () => void;
    try {
      release = retainConnection();
    } catch (error) {
      legacyLifetime = { status: 'idle' };
      throw error;
    }
    // A `disconnect()` that ran synchronously inside `retainConnection()` has
    // already cleared the intent, so release this retain now instead of
    // holding a lifetime nobody owns.
    if (legacyLifetime.status !== 'retaining') {
      release();
      return;
    }
    legacyLifetime = { status: 'held', release };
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
              new Error(destroyed ? 'Connection destroyed' : 'Connection disconnected')
            );
            return;
          }

          const id = cloudAgentSdkRuntime.randomUUID();
          const timer = setTimeout(() => {
            pendingCommands.delete(id);
            rejectCommand(new Error('Command timed out'));
          }, COMMAND_TIMEOUT_MS);
          pendingCommands.set(id, { resolve: resolveCommand, reject: rejectCommand, timer });
          ws.send(
            JSON.stringify({
              type: 'command',
              id,
              command: wire.command,
              ...(wire.sessionId ? { sessionId: wire.sessionId } : {}),
              ...(wire.connectionId ? { connectionId: wire.connectionId } : {}),
              ...(wire.mutationId ? { mutationId: wire.mutationId } : {}),
              data: wire.data,
            })
          );
        },
        reason => {
          rejectCommand(reason instanceof Error ? reason : new Error('WebSocket is not connected'));
        }
      );
    });
  }

  return {
    retain: retainConnection,
    connect,
    disconnect() {
      if (legacyLifetime.status === 'idle') return;
      if (legacyLifetime.status === 'retaining') {
        legacyLifetime = { status: 'idle' };
        return;
      }
      const { release } = legacyLifetime;
      legacyLifetime = { status: 'idle' };
      release();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      legacyLifetime = { status: 'idle' };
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
      if (baseConnection) {
        baseConnection.reconnectWithRefreshedAuth?.();
        return;
      }
      if (destroyed || !hasLifetime()) return;
      // No base connection yet means the failure was token acquisition, which
      // the wrapper owns: clear that state, restart the attempt budget, and ask
      // for a token again so the user can recover after signing in again. An
      // explicit retry supersedes a token request that is still in flight,
      // because the user is asking for a fresh attempt now.
      restartPreSocketAttemptSeries();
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
