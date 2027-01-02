import { INBOUND_FRAME_MAX_LENGTH } from './limits';

export type WebSocketHeaders = Record<string, string>;

type WebSocketConstructorWithHeaders = {
  new (
    url: string | URL,
    protocols?: string | string[],
    options?: { headers?: WebSocketHeaders }
  ): WebSocket;
};

export type ConnectionLifecycleHooks = {
  /** Subscribe to visibility changes. `onResume` fires when the tab becomes
   *  visible; `onHidden` fires when it becomes hidden. Returns a cleanup fn. */
  onVisibilityChange?: ((onResume: () => void, onHidden: () => void) => () => void) | undefined;
  /** Called when BFCache restore is detected (pageshow event with persisted=true) */
  onPageshow?: ((handler: (e: { persisted: boolean }) => void) => () => void) | undefined;
  /** Called when the browser comes back online */
  onOnline?: ((handler: () => void) => () => void) | undefined;
  /** Close the socket this long after `onHidden`, and open no socket and mint no
   *  auth until `onResume`. A socket that drops while hidden is not replaced.
   *  Omit to keep the socket open and reconnecting while hidden. */
  hiddenPauseDelayMs?: number | undefined;
};

export type BaseConnectionConfig<T = unknown> = {
  buildUrl: () => string;
  parseMessage: (
    data: unknown
  ) => { type: 'event'; payload: T } | { type: 'error'; message: string } | null;
  onEvent: (payload: T) => void;
  onConnected: () => void;
  onDisconnected: () => void;
  onReconnected?: (() => void) | undefined;
  onUnexpectedDisconnect?: (() => void) | undefined;
  onReplacingConnection?: (() => void) | undefined;
  onError?: ((message: string) => void) | undefined;
  isAuthFailure?: ((event: CloseEvent) => boolean) | undefined;
  /** Refresh the auth before a connect. A rejection leaves this attempt without
   *  the auth it was refreshing: the connection reports the loss and retries the
   *  refresh after backoff instead of opening a socket with the old auth.
   *  Returning `void` completes synchronously without changing async ordering. */
  refreshAuth?: (() => Promise<void> | void) | undefined;
  /** Called when `refreshAuth` fails while this attempt still owns the
   *  connection. Throwing propagates a synchronous refresh failure out of
   *  `connect()` so callers can roll back startup state. */
  onAuthRefreshError?: ((error: unknown) => void) | undefined;
  shouldRefreshAuthBeforeConnect?: (() => boolean) | undefined;
  onOpen?: ((ws: WebSocket) => void) | undefined;
  websocketHeaders?: WebSocketHeaders | undefined;
  /** How long to wait for a server message (e.g. heartbeat) on tab resume before
   *  treating the connection as stale. Should exceed the server's heartbeat interval. */
  stalenessTimeoutMs?: number | undefined;
  /** Optional lifecycle hooks for browser-specific reconnection behavior.
   *  If not provided, no automatic reconnection on lifecycle events occurs.
   *  For browser usage, use `createBrowserLifecycleHooks()`.
   *  For CLI usage, omit this or provide custom hooks. */
  lifecycleHooks?: ConnectionLifecycleHooks | undefined;
  /** Cap on automatic reconnect attempts before the connection is considered
   *  exhausted. Defaults to `MAX_RECONNECT_ATTEMPTS`. */
  maxReconnectAttempts?: number | undefined;
  /** Cap on pre-socket auth refresh attempts before exhaustion, counting the
   *  first attempt. Defaults to `maxReconnectAttempts + 1`. */
  maxInitialAuthAttempts?: number | undefined;
  /** Fires on both edges of the reconnect-exhaustion state: `true` when the
   *  automatic retry cap is reached (or a terminal auth failure stops retries),
   *  and `false` when any recovery path resets the state. */
  onReconnectExhaustionChange?: ((exhausted: boolean) => void) | undefined;
};

export type SocketPhase = 'absent' | 'connecting' | 'open';

export type Connection = {
  connect: () => void;
  disconnect: () => void;
  reconnectWithRefreshedAuth?: () => void;
  retryReconnect: () => void;
  recoverAfterSuccessfulMutation: () => void;
  destroy: () => void;
  /** Phase of the socket this connection holds now: `connecting` while a
   *  handshake is in flight, `open` when it is usable, `absent` for no socket
   *  and every closed or closing state. */
  socketPhase: () => SocketPhase;
};

export const AUTH_FAILURE_CLOSE_CODES = [1008, 4001] as const;
// Bad tickets are rejected before the upgrade, so the browser reports 1006: only an explicit
// unauthorized/401 reason counts as auth; bare mentions describe transient faults.
const AUTH_FAILURE_REASON = /\b(?:unauthorized|401)\b/;
export function isAuthFailureClose(event: CloseEvent): boolean {
  return (
    AUTH_FAILURE_CLOSE_CODES.some(code => code === event.code) ||
    AUTH_FAILURE_REASON.test(event.reason?.toLowerCase() ?? '')
  );
}

export const MAX_RECONNECT_ATTEMPTS = 8;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_CAP_MS = 30000;
export const DEFAULT_STALENESS_TIMEOUT_MS = 30_000;
/** How long a socket must stay established before an auth close counts as a fresh one. */
const AUTH_CLOSE_STABLE_MS = 30_000;
/** How long a resume trigger joins an in-flight auth refresh before starting over. */
const REFRESH_JOIN_DEADLINE_MS = 15_000;

function calculateBackoffDelay(attempt: number): number {
  const exponentialDelay = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * Math.pow(2, attempt));
  const jitter = 0.5 + Math.random();
  return Math.floor(exponentialDelay * jitter);
}

export function createBaseConnection<T>(config: BaseConnectionConfig<T>): Connection {
  let ws: WebSocket | null = null;
  let intentionalDisconnect = false;
  let destroyed = false;
  let reconnectTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let authRefreshAttempted = false;
  // Auth closes of established sockets since one last stayed up. An inbound event resets
  // `authRefreshAttempted`, so a peer that sends one event before every auth close is
  // bounded only by this count.
  let authCloseStreak = 0;
  let connected = false;
  let reconnectAttempt = 0;
  let exhaustionReason: 'retry-limit' | 'auth-failure' | null = null;
  let generation = 0;
  let hasConnectedOnce = false;
  let stalenessTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let lastMessageTime = 0;
  let hiddenAt = 0;
  // Both stay false unless `lifecycleHooks.hiddenPauseDelayMs` is set.
  let hidden = false;
  let paused = false;
  let hiddenPauseTimeoutId: ReturnType<typeof setTimeout> | null = null;
  // Counted, not boolean: an abandoned refresh must not clear the gate that a
  // newer refresh owns.
  let preconnectRefreshes = 0;
  // Coalesce successful mutations into one retry budget at a time. A later mutation may
  // request another bounded cycle after that budget exhausts without any inbound event.
  let mutationRecovery: 'idle' | 'pending' | 'active' = 'idle';
  const stalenessTimeoutMs = config.stalenessTimeoutMs ?? DEFAULT_STALENESS_TIMEOUT_MS;
  const maxReconnectAttempts = config.maxReconnectAttempts ?? MAX_RECONNECT_ATTEMPTS;
  const maxInitialAuthAttempts = config.maxInitialAuthAttempts ?? maxReconnectAttempts + 1;
  // True once any socket has been created, so a refresh triggered by a later
  // reconnect is never mistaken for the initial-auth series even if its
  // handshake has not opened.
  let hasCreatedSocket = false;
  // True once any ticket refresh has succeeded. The smaller initial-auth cap
  // applies only until the first ticket is minted, even if that socket closes
  // before its handshake opens.
  let initialAuthCompleted = false;

  const cleanupFns: Array<() => void> = [];
  let lifecycleListenersRegistered = false;

  function clearReconnectTimer(): void {
    if (reconnectTimeoutId !== null) {
      clearTimeout(reconnectTimeoutId);
      reconnectTimeoutId = null;
    }
  }

  function clearStalenessTimeout(): void {
    if (stalenessTimeoutId !== null) {
      clearTimeout(stalenessTimeoutId);
      stalenessTimeoutId = null;
    }
  }

  function clearHiddenPause(): void {
    hidden = false;
    paused = false;
    if (hiddenPauseTimeoutId !== null) {
      clearTimeout(hiddenPauseTimeoutId);
      hiddenPauseTimeoutId = null;
    }
  }

  // Close the socket and stop every reconnect path until the next resume.
  function pauseWhileHidden(): void {
    if (destroyed || intentionalDisconnect) return;
    paused = true;
    if (hiddenPauseTimeoutId !== null) {
      clearTimeout(hiddenPauseTimeoutId);
      hiddenPauseTimeoutId = null;
    }
    clearReconnectTimer();
    clearStalenessTimeout();
    if (ws !== null && !closeCurrentSocket()) return;
    if (connected) {
      connected = false;
      config.onDisconnected();
    }
  }

  function clearExhausted(): void {
    if (exhaustionReason !== null) {
      exhaustionReason = null;
      config.onReconnectExhaustionChange?.(false);
    }
  }

  // Tell consumers the current route is going away before its socket is dropped.
  // Callers notify first and then check the gate, so an aborted replacement still
  // reports the route loss consumers already saw.
  function notifyReplacingConnection(): void {
    config.onReplacingConnection?.();
  }

  function isConnectionReplacementAllowed(expectedGeneration = generation): boolean {
    return !destroyed && !intentionalDisconnect && expectedGeneration === generation;
  }

  // Single owner of the replacement order: notify route loss, then drop the
  // old socket with its reference cleared first so its onclose is ignored.
  // Callers decide whether the replacement also reports a disconnection.
  function closeCurrentSocket(expectedGeneration = generation): boolean {
    notifyReplacingConnection();
    if (!isConnectionReplacementAllowed(expectedGeneration)) return false;
    const staleWs = ws;
    if (staleWs !== null) {
      ws = null;
      staleWs.close();
    }
    return true;
  }

  // One resume can arrive from several triggers at once (NetInfo online, a
  // visibility resume, a BFCache restore). The first starts the refresh; the
  // rest join it, so one resume costs one ticket refresh and one socket.
  type RefreshAttempt = {
    generation: number;
    promise: Promise<void>;
    startedAt: number;
    /** Cleared once this attempt gives its gate back, so it can never release another's. */
    holdingGate: boolean;
    /** What started this refresh. An auth-classified close owns a stricter failure policy. */
    trigger: 'resume' | 'auth-close';
  };
  let inflightRefresh: RefreshAttempt | null = null;

  function releaseRefreshGate(entry: RefreshAttempt, expectedGeneration: number): void {
    // An abandoned attempt already gave its gate back; releasing it again
    // would open the gate a newer attempt owns.
    if (entry.holdingGate && expectedGeneration === generation) {
      entry.holdingGate = false;
      preconnectRefreshes -= 1;
    }
  }

  function completeRefresh(
    attempt: number,
    expectedGeneration: number,
    socketBeforeRefresh: WebSocket | null,
    entry: RefreshAttempt
  ): void {
    if (destroyed || intentionalDisconnect || expectedGeneration !== generation) return;
    // This attempt was abandoned: a newer one owns the connection state and
    // its ticket, so opening a socket here would replace the socket that
    // attempt is opening.
    if (!entry.holdingGate || inflightRefresh !== entry) return;
    // An auth-classified close spends its one refresh before it checks the
    // socket, so a second auth close stops retrying instead of refreshing
    // again.
    if (entry.trigger === 'auth-close') authRefreshAttempted = true;
    // The first successful ticket acquisition ends the initial-auth series:
    // later refresh failures use the full reconnect budget, and attempts
    // spent acquiring that ticket no longer count against it.
    const endedInitialAuth = !initialAuthCompleted && !hasCreatedSocket;
    initialAuthCompleted = true;
    if (endedInitialAuth) reconnectAttempt = 0;
    // The refresh gap can let the in-flight socket finish its handshake and
    // receive its first message. If it did, there is nothing to replace —
    // reconnecting would close a healthy socket and open a duplicate (the
    // two-socket `/stream` open). This is the NetInfo `unknown → online`
    // race: handleOnline decides to reconnect while the socket is still
    // CONNECTING, but the socket establishes before the refresh resolves.
    if (connected && ws !== null && ws.readyState === WebSocket.OPEN) return;
    // A socket that appeared during the gap belongs to another recovery path
    // that is already opening it for this generation. Replacing it would
    // report route loss for a connection this resume never superseded.
    if (ws !== null && ws !== socketBeforeRefresh && ws.readyState === WebSocket.CONNECTING) return;
    connectInternal(endedInitialAuth ? 0 : attempt, expectedGeneration, true);
  }

  function reportRefreshFailure(
    error: unknown,
    socketBeforeRefresh: WebSocket | null,
    entry: RefreshAttempt,
    expectedGeneration: number
  ): void {
    if (entry.trigger === 'auth-close') {
      // An auth-classified close must not open a socket with the ticket that
      // just failed auth. Report the loss and retry with backoff.
      console.error('[Connection] Failed to refresh auth:', error);
      if (destroyed || intentionalDisconnect || expectedGeneration !== generation) return;
      // An abandoned attempt does not own the connection state any more:
      // reporting its loss or spending the retry budget would disturb the
      // socket the attempt that replaced it is opening or holding.
      if (!entry.holdingGate || inflightRefresh !== entry) return;
      config.onAuthRefreshError?.(error);
      if (!entry.holdingGate || inflightRefresh !== entry) return;
      config.onUnexpectedDisconnect?.();
      scheduleReconnect(reconnectAttempt, expectedGeneration);
      return;
    }
    // The refresh could not mint a replacement credential. The credential
    // refreshed here is a one-use or expiring ticket, so the old one is spent
    // or expired: connecting with it is a guaranteed rejection. Report the
    // loss and spend this attempt's retry on a fresh refresh.
    if (destroyed || intentionalDisconnect || paused || expectedGeneration !== generation) return;
    if (!entry.holdingGate || inflightRefresh !== entry) return;
    // A socket that existed when the refresh started and has since closed
    // already reported the loss from its own close handler. Its reconnect may
    // have fired while this refresh held the gate, so keep a retry scheduled
    // when none is pending; do not report the loss twice. A terminal stop
    // recorded during the gap stays stopped: only a resume, online, or
    // explicit retry trigger starts the next attempt.
    const initialAuth =
      !initialAuthCompleted && !hasCreatedSocket && socketBeforeRefresh === null
        ? maxInitialAuthAttempts - 1
        : maxReconnectAttempts;
    if (socketBeforeRefresh !== null && ws === null) {
      if (exhaustionReason === null && reconnectTimeoutId === null) {
        scheduleReconnect(reconnectAttempt, expectedGeneration, initialAuth);
      }
      return;
    }
    // The refresh gap can let the in-flight socket finish its handshake and
    // receive its first message. A socket that became healthy during the gap
    // is the route this attempt was refreshing for: keeping it replaces
    // nothing and reports no loss.
    if (connected && ws !== null && ws.readyState === WebSocket.OPEN) return;
    // A socket another recovery path opened during the gap is already the
    // route this generation owns; replacing it would report its loss.
    if (ws !== null && ws !== socketBeforeRefresh && ws.readyState === WebSocket.CONNECTING) return;
    config.onAuthRefreshError?.(error);
    // The failure reporter may synchronously supersede this attempt (for
    // example, a listener that immediately retries); the replacement owns the
    // next retry.
    if (!entry.holdingGate || inflightRefresh !== entry) return;
    config.onUnexpectedDisconnect?.();
    scheduleReconnect(reconnectAttempt, expectedGeneration, initialAuth);
  }

  function runRefreshAndConnect(
    expectedGeneration: number,
    attempt: number,
    socketBeforeRefresh: WebSocket | null,
    entry: RefreshAttempt
  ): Promise<void> {
    const finish = (work: () => void): void => {
      try {
        work();
      } finally {
        releaseRefreshGate(entry, expectedGeneration);
      }
    };

    if (config.refreshAuth) {
      let result: Promise<void> | void;
      try {
        result = config.refreshAuth();
      } catch (error) {
        finish(() => reportRefreshFailure(error, socketBeforeRefresh, entry, expectedGeneration));
        return Promise.resolve();
      }
      if (result !== undefined && typeof result.then === 'function') {
        return Promise.resolve(result).then(
          () =>
            finish(() => completeRefresh(attempt, expectedGeneration, socketBeforeRefresh, entry)),
          error =>
            finish(() =>
              reportRefreshFailure(error, socketBeforeRefresh, entry, expectedGeneration)
            )
        );
      }
      finish(() => completeRefresh(attempt, expectedGeneration, socketBeforeRefresh, entry));
      return Promise.resolve();
    }
    finish(() => connectInternal(attempt, expectedGeneration, true));
    return Promise.resolve();
  }

  /** Give up the in-flight refresh so the next trigger starts a fresh attempt. */
  function abandonInflightRefresh(): void {
    const abandoned = inflightRefresh;
    if (abandoned === null) return;
    inflightRefresh = null;
    if (abandoned.holdingGate) {
      abandoned.holdingGate = false;
      preconnectRefreshes -= 1;
    }
  }

  function refreshAndConnect(
    expectedGeneration: number,
    attempt = 0,
    trigger: 'resume' | 'auth-close' = 'resume'
  ): Promise<void> {
    if (paused) return Promise.resolve();

    const joined = inflightRefresh;
    // A refresh that never settles must not wedge the generation: before this
    // change every trigger started its own attempt, so a later trigger could
    // recover from a hung one. Past the window a new trigger starts over.
    if (
      joined !== null &&
      joined.holdingGate &&
      joined.generation === expectedGeneration &&
      Date.now() - joined.startedAt < REFRESH_JOIN_DEADLINE_MS
    ) {
      // An auth-classified close that joins a pending refresh needs that
      // refresh's auth failure policy: a failed ticket must still stop the
      // socket open and consume the `authRefreshAttempted` loop bound.
      if (trigger === 'auth-close') joined.trigger = 'auth-close';
      return joined.promise;
    }
    abandonInflightRefresh();

    const entry: RefreshAttempt = {
      generation: expectedGeneration,
      promise: Promise.resolve(),
      startedAt: Date.now(),
      holdingGate: true,
      trigger,
    };
    preconnectRefreshes += 1;
    inflightRefresh = entry;
    let promise: Promise<void>;
    try {
      promise = runRefreshAndConnect(expectedGeneration, attempt, ws, entry);
    } catch (error) {
      if (inflightRefresh === entry) inflightRefresh = null;
      throw error;
    }
    entry.promise = promise.finally(() => {
      if (inflightRefresh === entry) inflightRefresh = null;
    });
    // A synchronous refresh already completed; do not leave it joinable.
    if (!entry.holdingGate && inflightRefresh === entry) {
      inflightRefresh = null;
    }
    return entry.promise;
  }

  function scheduleReconnect(
    attempt: number,
    expectedGeneration: number,
    maxAttempts = maxReconnectAttempts
  ) {
    if (destroyed || intentionalDisconnect || paused || expectedGeneration !== generation) return;
    // One pending timer owns the next attempt for this generation. A socket
    // close can schedule it while a resume refresh is still pending; the
    // refresh's rejection must not schedule a second timer and lose the first.
    if (reconnectTimeoutId !== null) return;

    if (attempt >= maxAttempts) {
      if (mutationRecovery === 'pending') {
        mutationRecovery = 'active';
        retryReconnect();
        return;
      }
      mutationRecovery = 'idle';
      if (exhaustionReason === null) {
        exhaustionReason = 'retry-limit';
        config.onReconnectExhaustionChange?.(true);
      }
      return;
    }

    const delay = calculateBackoffDelay(attempt);
    reconnectAttempt = attempt + 1;

    reconnectTimeoutId = setTimeout(() => {
      reconnectTimeoutId = null;
      if (!destroyed && !intentionalDisconnect && expectedGeneration === generation) {
        connectInternal(reconnectAttempt, expectedGeneration);
      }
    }, delay);
  }

  function connectInternal(attempt = 0, expectedGeneration = generation, skipAuthRefresh = false) {
    if (destroyed || intentionalDisconnect || paused || expectedGeneration !== generation) return;

    // A pre-connect refresh is in flight: its completion opens the socket with
    // the refreshed ticket. Connecting now would present the pre-refresh
    // ticket that the refresh is replacing.
    if (config.refreshAuth && !skipAuthRefresh && preconnectRefreshes > 0) return;

    if (
      config.refreshAuth &&
      (config.shouldRefreshAuthBeforeConnect?.() ?? false) &&
      !skipAuthRefresh
    ) {
      void refreshAndConnect(expectedGeneration, attempt);
      return;
    }

    reconnectAttempt = attempt;
    clearStalenessTimeout();
    // Anchor the staleness clock to this socket so visibility checks don't
    // inherit timing from a previous connection.
    lastMessageTime = Date.now();

    // Close existing socket - clear reference first so onclose ignores it.
    // Notify route loss because onOpen consumers may already have sent commands.
    if (ws !== null && !closeCurrentSocket(expectedGeneration)) return;

    const url = config.buildUrl();

    const newWs = config.websocketHeaders
      ? new (WebSocket as WebSocketConstructorWithHeaders)(url, undefined, {
          headers: config.websocketHeaders,
        })
      : new WebSocket(url);
    ws = newWs;
    hasCreatedSocket = true;
    let establishedAt: number | null = null;

    newWs.onopen = () => {
      config.onOpen?.(newWs);
    };

    newWs.onmessage = (messageEvent: MessageEvent) => {
      // Ignore messages from replaced sockets: a late event from a socket we
      // already closed must not re-anchor the staleness clock, clear
      // exhaustion, or report the transport recovered.
      if (ws !== newWs) {
        return;
      }

      clearStalenessTimeout();
      lastMessageTime = Date.now();

      const data: unknown = messageEvent.data;
      if (typeof data === 'string' && data.length > INBOUND_FRAME_MAX_LENGTH) {
        config.onError?.('Inbound message exceeded the size limit');
        return;
      }

      const parsed = config.parseMessage(data);
      if (parsed === null) {
        return;
      }

      if (parsed.type === 'error') {
        config.onError?.(parsed.message);
        return;
      }

      establishedAt ??= Date.now();
      authRefreshAttempted = false;
      reconnectAttempt = 0;
      mutationRecovery = 'idle';
      clearExhausted();

      if (!connected) {
        connected = true;
        if (hasConnectedOnce) {
          config.onReconnected?.();
        } else {
          hasConnectedOnce = true;
          config.onConnected();
        }
      }

      config.onEvent(parsed.payload);
    };

    newWs.onerror = () => {};

    newWs.onclose = (event: CloseEvent) => {
      if (ws !== newWs) {
        return;
      }
      ws = null;

      if (destroyed) return;

      if (intentionalDisconnect) {
        if (connected) {
          connected = false;
          config.onDisconnected();
        }
        return;
      }

      const wasConnected = connected;
      if (connected) {
        connected = false;
        config.onDisconnected();
      }

      if (hidden) {
        config.onUnexpectedDisconnect?.();
        pauseWhileHidden();
        return;
      }

      const isAuthFailure = config.isAuthFailure?.(event) ?? isAuthFailureClose(event);

      if (isAuthFailure && !authRefreshAttempted && config.refreshAuth) {
        // A socket that received nothing is already bounded by `authRefreshAttempted` and the
        // retry budget, so only an established one counts towards the streak.
        if (establishedAt !== null) {
          if (Date.now() - establishedAt >= AUTH_CLOSE_STABLE_MS) authCloseStreak = 0;
          authCloseStreak += 1;
        }
        notifyReplacingConnection();
        if (!isConnectionReplacementAllowed(expectedGeneration)) return;
        if (establishedAt !== null && authCloseStreak > 1) {
          config.onUnexpectedDisconnect?.();
          scheduleReconnect(authCloseStreak - 2, expectedGeneration);
          return;
        }
        void refreshAndConnect(expectedGeneration, 0, 'auth-close');
        return;
      }

      // Already tried refreshing auth and still failing - stop retrying.
      // The current physical route is gone even though no new socket follows.
      if (isAuthFailure && authRefreshAttempted) {
        mutationRecovery = 'idle';
        notifyReplacingConnection();
        if (exhaustionReason === null) {
          exhaustionReason = 'auth-failure';
          config.onReconnectExhaustionChange?.(true);
        }
        return;
      }

      config.onUnexpectedDisconnect?.();

      if (wasConnected || attempt === 0) {
        scheduleReconnect(0, expectedGeneration);
      } else {
        scheduleReconnect(reconnectAttempt, expectedGeneration);
      }
    };
  }

  // Notify route loss, report the disconnection, then re-auth and open a fresh
  // connection. Callers reset only the state that is specific to their
  // recovery path.
  function replaceSocketAndReconnect(expectedGeneration: number): void {
    if (destroyed || intentionalDisconnect || expectedGeneration !== generation) return;
    if (!closeCurrentSocket(expectedGeneration)) return;
    if (connected) {
      connected = false;
      config.onDisconnected();
    }
    void refreshAndConnect(expectedGeneration);
  }

  function handleVisibilityResume(): void {
    if (destroyed || intentionalDisconnect) return;
    clearHiddenPause();

    reconnectAttempt = 0;
    clearExhausted();
    const wasHiddenSince = hiddenAt;
    hiddenAt = 0;

    if (ws === null || ws.readyState !== WebSocket.OPEN) {
      clearReconnectTimer();
      void refreshAndConnect(generation);
      return;
    }

    // If a message arrived recently, the connection is verified alive
    if (Date.now() - lastMessageTime < stalenessTimeoutMs) {
      return;
    }

    // If we were hidden for at least a full staleness window, JS may have been
    // suspended (e.g. mobile backgrounding) long enough for the OS to silently
    // drop the socket while readyState still reports OPEN. Waiting another full
    // timeout for a heartbeat that will never arrive on a zombie socket just
    // freezes the UI — reconnect immediately instead.
    if (wasHiddenSince !== 0 && Date.now() - wasHiddenSince >= stalenessTimeoutMs) {
      replaceSocketAndReconnect(generation);
      return;
    }

    // Socket appears open but no recent message — wait for the next server
    // heartbeat to confirm liveness; if nothing arrives, treat as stale.
    const currentGeneration = generation;
    stalenessTimeoutId = setTimeout(() => {
      stalenessTimeoutId = null;
      replaceSocketAndReconnect(currentGeneration);
    }, stalenessTimeoutMs);
  }

  function handleVisibilityHidden(): void {
    if (destroyed || intentionalDisconnect) return;
    hiddenAt = Date.now();
    clearStalenessTimeout();
    const pauseDelayMs = config.lifecycleHooks?.hiddenPauseDelayMs;
    if (pauseDelayMs === undefined || hidden) return;
    hidden = true;
    hiddenPauseTimeoutId = setTimeout(pauseWhileHidden, pauseDelayMs);
  }

  function handlePageshow(event: { persisted: boolean }): void {
    if (destroyed || intentionalDisconnect) return;

    if (!event.persisted) return;

    // BFCache restore - WebSocket is guaranteed dead
    reconnectAttempt = 0;
    clearExhausted();
    clearReconnectTimer();
    clearStalenessTimeout();
    replaceSocketAndReconnect(generation);
  }

  function handleOnline(): void {
    if (destroyed || intentionalDisconnect || hidden) return;

    if (connected && ws !== null && ws.readyState === WebSocket.OPEN) return;

    reconnectAttempt = 0;
    clearExhausted();
    clearReconnectTimer();
    void refreshAndConnect(generation);
  }

  function addEventListeners(): void {
    if (!config.lifecycleHooks || lifecycleListenersRegistered) return;

    lifecycleListenersRegistered = true;

    if (config.lifecycleHooks.onVisibilityChange) {
      cleanupFns.push(
        config.lifecycleHooks.onVisibilityChange(handleVisibilityResume, handleVisibilityHidden)
      );
    }
    if (config.lifecycleHooks.onPageshow) {
      cleanupFns.push(config.lifecycleHooks.onPageshow(handlePageshow));
    }
    if (config.lifecycleHooks.onOnline) {
      cleanupFns.push(config.lifecycleHooks.onOnline(handleOnline));
    }
  }

  function removeEventListeners(): void {
    for (const cleanup of cleanupFns) cleanup();
    cleanupFns.length = 0;
    lifecycleListenersRegistered = false;
  }

  function connect() {
    intentionalDisconnect = false;
    destroyed = false;
    hasCreatedSocket = false;
    initialAuthCompleted = false;
    authRefreshAttempted = false;
    authCloseStreak = 0;
    preconnectRefreshes = 0;
    mutationRecovery = 'idle';
    connected = false;
    reconnectAttempt = 0;
    clearExhausted();
    hasConnectedOnce = false;
    lastMessageTime = 0;
    generation += 1;
    // A promise from the previous generation must never be joined by this one.
    inflightRefresh = null;
    clearReconnectTimer();
    clearStalenessTimeout();
    clearHiddenPause();
    addEventListeners();
    connectInternal(0, generation);
  }

  function disconnect() {
    intentionalDisconnect = true;
    generation += 1;
    preconnectRefreshes = 0;
    inflightRefresh = null;
    mutationRecovery = 'idle';

    clearReconnectTimer();
    clearStalenessTimeout();
    clearHiddenPause();
    removeEventListeners();

    if (ws !== null) {
      ws.close();
      ws = null;
    }

    if (connected) {
      connected = false;
      config.onDisconnected();
    }
  }

  function reconnectWithRefreshedAuth() {
    if (destroyed || intentionalDisconnect) return;

    reconnectAttempt = 0;
    clearExhausted();
    clearReconnectTimer();
    clearStalenessTimeout();
    replaceSocketAndReconnect(generation);
  }

  function retryReconnect() {
    if (destroyed || intentionalDisconnect) return;

    clearReconnectTimer();
    reconnectAttempt = 0;
    authCloseStreak = 0;
    clearExhausted();
    // An explicit retry is the escape from a refresh that never settled. It
    // starts a fresh attempt instead of joining the one it is escaping.
    abandonInflightRefresh();
    void refreshAndConnect(generation);
  }

  function recoverAfterSuccessfulMutation() {
    if (
      destroyed ||
      intentionalDisconnect ||
      connected ||
      exhaustionReason === 'auth-failure' ||
      mutationRecovery !== 'idle'
    )
      return;
    if (exhaustionReason === 'retry-limit') {
      mutationRecovery = 'active';
      retryReconnect();
      return;
    }
    mutationRecovery = 'pending';
  }

  function destroy() {
    destroyed = true;
    generation += 1;
    preconnectRefreshes = 0;
    inflightRefresh = null;
    mutationRecovery = 'idle';

    clearReconnectTimer();
    clearStalenessTimeout();
    clearHiddenPause();
    removeEventListeners();

    if (ws !== null) {
      ws.close();
      ws = null;
    }

    // No callbacks on destroy - permanent teardown
    connected = false;
  }

  function socketPhase(): SocketPhase {
    if (ws === null) return 'absent';
    if (ws.readyState === WebSocket.OPEN) return 'open';
    if (ws.readyState === WebSocket.CONNECTING) return 'connecting';
    return 'absent';
  }

  return {
    connect,
    disconnect,
    reconnectWithRefreshedAuth,
    retryReconnect,
    recoverAfterSuccessfulMutation,
    destroy,
    socketPhase,
  };
}

export function createBrowserLifecycleHooks(): ConnectionLifecycleHooks {
  return {
    onVisibilityChange: (onResume, onHidden) => {
      if (typeof document === 'undefined') return () => {};
      const handler = () => {
        if (document.visibilityState === 'hidden') {
          onHidden();
        } else {
          onResume();
        }
      };
      document.addEventListener('visibilitychange', handler);
      return () => document.removeEventListener('visibilitychange', handler);
    },
    onPageshow: handler => {
      if (typeof window === 'undefined') return () => {};
      const wrapped = (e: PageTransitionEvent) => handler({ persisted: e.persisted });
      window.addEventListener('pageshow', wrapped);
      return () => window.removeEventListener('pageshow', wrapped);
    },
    onOnline: handler => {
      if (typeof window === 'undefined') return () => {};
      window.addEventListener('online', handler);
      return () => window.removeEventListener('online', handler);
    },
  };
}
