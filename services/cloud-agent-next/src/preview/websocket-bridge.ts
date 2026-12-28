import { closeWebSocketQuietly as closeQuietly } from '../shared/websocket-close.js';
import {
  gateUtsSocketFrame,
  utsSocketLiveness,
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  type UtsSocketRecord,
  type UtsSocketRevocationChecker,
  type UtsSocketRevocationOutcome,
} from '../uts-socket-revocation.js';

export type PreviewSocketAuthorization = {
  record: UtsSocketRecord;
  check: UtsSocketRevocationChecker;
};

const frameEncoder = new TextEncoder();

async function messageData(event: MessageEvent): Promise<string | ArrayBuffer> {
  const raw: unknown = event.data;
  return raw instanceof Blob ? raw.arrayBuffer() : (raw as string | ArrayBuffer);
}

function frameBytes(data: string | ArrayBuffer): number {
  return typeof data === 'string' ? frameEncoder.encode(data).byteLength : data.byteLength;
}

/** The most one direction may hold while a frame waits for the gate or a Blob conversion. */
export const RELAY_MAX_QUEUED_BYTES = 16 * 1024 * 1024;
/** Counted per queued frame, so a flood of empty frames is bounded too. */
const QUEUED_FRAME_OVERHEAD_BYTES = 256;

function queuedFrameBytes(event: MessageEvent): number {
  const raw: unknown = event.data;
  const size =
    typeof raw === 'string'
      ? frameEncoder.encode(raw).byteLength
      : raw instanceof Blob
        ? raw.size
        : (raw as ArrayBuffer).byteLength;
  return size + QUEUED_FRAME_OVERHEAD_BYTES;
}

type ForwardOptions = {
  isClosed: () => boolean;
  onQueueFull: () => void;
  maxFrameBytes?: number;
  onFrameTooLarge?: () => void;
  onIdle?: () => void;
};

type ForwardQueue = { pending: () => number };

/**
 * Forwards one direction in arrival order. A binary frame can arrive as a Blob,
 * which converts asynchronously, so each send waits for the one before it. A frame that would
 * push the waiting ones past `RELAY_MAX_QUEUED_BYTES` ends the relay; a lone frame always passes.
 */
function forwardMessages(
  from: WebSocket,
  to: WebSocket,
  failureReason: string,
  mayForward: (() => Promise<boolean>) | undefined,
  options: ForwardOptions
): ForwardQueue {
  let previous: Promise<void> = Promise.resolve();
  let pending = 0;
  let queuedBytes = 0;
  from.addEventListener('message', event => {
    if (options.isClosed()) return;
    const bytes = queuedFrameBytes(event);
    if (pending > 0 && queuedBytes + bytes > RELAY_MAX_QUEUED_BYTES) {
      options.onQueueFull();
      return;
    }
    pending += 1;
    queuedBytes += bytes;
    previous = previous
      .then(async () => {
        if (options.isClosed()) return;
        const payload = await messageData(event);
        if (options.maxFrameBytes !== undefined && frameBytes(payload) > options.maxFrameBytes) {
          options.onFrameTooLarge?.();
          return;
        }
        if (mayForward !== undefined && !(await mayForward())) return;
        if (options.isClosed()) return;
        to.send(payload);
      })
      .catch(() => closeQuietly(from, 1011, failureReason))
      .finally(() => {
        pending -= 1;
        queuedBytes -= bytes;
        if (pending === 0) options.onIdle?.();
      });
  });
  return { pending: () => pending };
}

const MAX_TIMER_MS = 2_147_483_647;
const UPSTREAM_CLOSE_DRAIN_MS = 5_000;

/** Decides whether frames may still cross a relay; a close decision ends both sockets. */
export type SocketRelayGate = {
  check(
    signal?: AbortSignal
  ): Promise<{ action: 'allow' } | { action: 'close'; closeCode: number; reason: string }>;
  /** How often the gate also runs while no frame crosses. */
  intervalMs: number;
};

export type SocketRelayOptions = {
  /** Closes both sockets at this time with this code. */
  deadline?: { atMs: number; closeCode: number; reason: string };
  gate?: SocketRelayGate;
  /** Closes both sockets with 1009 instead of forwarding a larger frame. */
  maxFrameBytes?: { bytes: number; reason: string };
};

/**
 * Joins a client-facing socket and an upstream socket until either side closes. Frames cross in
 * arrival order; the gate is checked while idle and before each frame.
 */
export function relaySockets(
  client: WebSocket,
  upstream: WebSocket,
  options: SocketRelayOptions = {}
): void {
  upstream.accept();
  client.accept();
  let closed = false;
  let clientEnded = false;
  let upstreamEnded = false;
  let pendingUpstreamClose: { code: number; reason: string } | null = null;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let recheckTimer: ReturnType<typeof setInterval> | undefined;
  let upstreamCloseTimer: ReturnType<typeof setTimeout> | undefined;
  const abort = new AbortController();
  const finish = () => {
    closed = true;
    abort.abort();
    clearTimeout(expiryTimer);
    clearInterval(recheckTimer);
    clearTimeout(upstreamCloseTimer);
  };
  const closeBoth = (code: number, reason: string) => {
    finish();
    closeQuietly(client, code, reason);
    closeQuietly(upstream, code, reason);
  };
  function closeDeferredUpstream(): void {
    if (closed || pendingUpstreamClose === null) return;
    const { code, reason } = pendingUpstreamClose;
    pendingUpstreamClose = null;
    finish();
    closeQuietly(client, code, reason);
  }
  function finalizeUpstreamClose(): void {
    if (upstreamToClient.pending() > 0) return;
    closeDeferredUpstream();
  }

  let mayForward: (() => Promise<boolean>) | undefined;
  const gate = options.gate;
  if (gate !== undefined) {
    mayForward = async () => {
      if (closed) return false;
      const result = await gate.check(abort.signal);
      if (closed) return false;
      if (result.action === 'close') {
        closeBoth(result.closeCode, result.reason);
        return false;
      }
      return true;
    };
    const recheck = mayForward;
    recheckTimer = setInterval(() => {
      void recheck();
    }, gate.intervalMs);
  }
  const maxFrameBytes = options.maxFrameBytes;
  const frameOptions = {
    onQueueFull: () => closeBoth(1013, 'Connection is too slow'),
    ...(maxFrameBytes === undefined
      ? {}
      : {
          maxFrameBytes: maxFrameBytes.bytes,
          onFrameTooLarge: () => closeBoth(1009, maxFrameBytes.reason),
        }),
  };
  const upstreamToClient = forwardMessages(
    upstream,
    client,
    'Failed to forward message to client',
    mayForward,
    {
      ...frameOptions,
      isClosed: () => closed || clientEnded,
      onIdle: finalizeUpstreamClose,
    }
  );
  forwardMessages(client, upstream, 'Failed to forward message to container', mayForward, {
    ...frameOptions,
    isClosed: () => closed || upstreamEnded,
  });
  const deadline = options.deadline;
  if (deadline !== undefined) {
    // A timer longer than 2^31-1 ms fires at once, and a PAT can be valid for a year. A relay
    // that lives longer than the clamp (about 24.8 days) keeps its gate as the bound.
    expiryTimer = setTimeout(
      () => closeBoth(deadline.closeCode, deadline.reason),
      Math.min(MAX_TIMER_MS, Math.max(0, deadline.atMs - Date.now()))
    );
  }
  client.addEventListener('close', event => {
    clientEnded = true;
    finish();
    closeQuietly(upstream, event.code, event.reason);
  });
  upstream.addEventListener('close', event => {
    if (closed) return;
    upstreamEnded = true;
    if (upstreamToClient.pending() === 0) {
      finish();
      closeQuietly(client, event.code, event.reason);
      return;
    }
    pendingUpstreamClose = { code: event.code, reason: event.reason };
    upstreamCloseTimer = setTimeout(closeDeferredUpstream, UPSTREAM_CLOSE_DRAIN_MS);
  });
  client.addEventListener('error', () => {
    if (clientEnded) return;
    closeBoth(1011, 'Client WebSocket error');
  });
  upstream.addEventListener('error', () => {
    if (upstreamEnded) return;
    closeBoth(1011, 'Container WebSocket error');
  });
}

export type PreviewSocketGateOptions = {
  check: () => Promise<UtsSocketRevocationOutcome>;
  expiresAtMs?: number;
  intervalMs?: number;
};

type PreviewSocketCheck =
  | { kind: 'live' }
  | { kind: 'revoked' }
  | { kind: 'unavailable' }
  | { kind: 'expired' }
  | { kind: 'unchecked' };

/**
 * Gate for an upgraded preview WebSocket whose credential is revalidated live.
 * Concurrent in-flight checks are coalesced, and the socket is closed before
 * relaying any frame once its credential expires or its recheck window lapses.
 */
export function previewSocketGate(options: PreviewSocketGateOptions): SocketRelayGate {
  const intervalMs = options.intervalMs ?? UTS_SOCKET_RECHECK_INTERVAL_MS;
  const { expiresAtMs } = options;
  // Cadence follows check start time so latency cannot push rechecks to ~2x intervalMs;
  // the unchecked bound follows confirmed completions.
  let lastCheckStartedAt = Date.now();
  let lastConfirmedAt = lastCheckStartedAt;
  let pending: Promise<PreviewSocketCheck> | undefined;
  const close = (closeCode: number, reason: string) => ({
    action: 'close' as const,
    closeCode,
    reason,
  });
  return {
    intervalMs,
    async check() {
      const now = Date.now();
      if (expiresAtMs !== undefined && now >= expiresAtMs) {
        return close(1008, 'Preview session expired');
      }
      if (now - lastConfirmedAt > UTS_SOCKET_MAX_UNCHECKED_MS) {
        return close(1013, 'Session revalidation required');
      }
      if (now - lastCheckStartedAt < intervalMs) return { action: 'allow' };
      if (pending === undefined) {
        const checkStartedAt = now;
        const created = Promise.resolve()
          .then(options.check)
          .catch((): UtsSocketRevocationOutcome => 'unavailable')
          .then((outcome): PreviewSocketCheck => {
            const confirmedAt = Date.now();
            if (expiresAtMs !== undefined && confirmedAt >= expiresAtMs) {
              return { kind: 'expired' };
            }
            if (confirmedAt - lastConfirmedAt > UTS_SOCKET_MAX_UNCHECKED_MS) {
              return { kind: 'unchecked' };
            }
            if (outcome === 'live') {
              lastCheckStartedAt = checkStartedAt;
              lastConfirmedAt = confirmedAt;
              return { kind: 'live' };
            }
            return { kind: outcome === 'revoked' ? 'revoked' : 'unavailable' };
          });
        pending = created;
        created
          .finally(() => {
            if (pending === created) pending = undefined;
          })
          .catch(() => {});
      }
      const result = await pending;
      if (result.kind === 'live') return { action: 'allow' };
      if (result.kind === 'expired') return close(1008, 'Preview session expired');
      if (result.kind === 'unchecked') return close(1013, 'Session revalidation required');
      if (result.kind === 'revoked') return close(1008, 'Preview session revoked');
      return close(1013, 'Session check unavailable');
    },
  };
}

/** The preview's UTS parent-authorization gate. */
export function utsSocketGate({ record, check }: PreviewSocketAuthorization): SocketRelayGate {
  const state = utsSocketLiveness(record);
  let pending: Promise<UtsSocketRevocationOutcome> | undefined;
  return {
    intervalMs: UTS_SOCKET_RECHECK_INTERVAL_MS,
    async check() {
      const result = await gateUtsSocketFrame(state, () => {
        pending ??= check(record).finally(() => {
          pending = undefined;
        });
        return pending;
      });
      if (result.action === 'close') return result;
      Object.assign(state, result.patch);
      return { action: 'allow' };
    },
  };
}

export type ResponseBodyGateOptions = {
  expiresAtMs?: number;
  gate?: SocketRelayGate;
};

/**
 * Wraps an HTTP response body so its credential deadline and gate revoke an
 * active stream, including while idle. Timers start on the first pull and are
 * cleared when the body ends, errors, or the reader cancels.
 */
export function gateResponseBody(
  body: ReadableStream<Uint8Array>,
  options: ResponseBodyGateOptions = {}
): ReadableStream<Uint8Array> {
  const { expiresAtMs, gate } = options;
  const reader = body.getReader();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let cleaned = false;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let recheckTimer: ReturnType<typeof setInterval> | undefined;
  let timersStarted = false;
  let pullPending = false;
  let upstreamTerminal: { kind: 'closed' } | { kind: 'error'; error: unknown } | undefined;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(expiryTimer);
    clearInterval(recheckTimer);
  };
  const terminate = (reason: string) => {
    if (cleaned) return;
    cleanup();
    void reader.cancel(reason).catch(() => {});
    try {
      controller?.error(new Error(reason));
    } catch {
      // The downstream may already be closed.
    }
  };
  const finishUpstream = () => {
    if (cleaned || upstreamTerminal === undefined) return;
    cleanup();
    try {
      if (upstreamTerminal.kind === 'error') controller?.error(upstreamTerminal.error);
      else controller?.close();
    } catch {
      // The downstream may already be closed.
    }
  };
  const recordUpstreamTerminal = (
    terminal: { kind: 'closed' } | { kind: 'error'; error: unknown }
  ) => {
    if (cleaned || upstreamTerminal !== undefined) return;
    upstreamTerminal = terminal;
    if (!pullPending) finishUpstream();
  };
  void reader.closed.then(
    () => recordUpstreamTerminal({ kind: 'closed' }),
    (error: unknown) => recordUpstreamTerminal({ kind: 'error', error })
  );
  const armExpiry = () => {
    if (cleaned || expiresAtMs === undefined) return;
    const remaining = expiresAtMs - Date.now();
    if (remaining <= 0) {
      terminate('Preview session expired');
      return;
    }
    // A timer longer than 2^31-1 ms fires at once; re-arm past the clamp.
    expiryTimer = setTimeout(
      () => {
        if (cleaned) return;
        if (Date.now() >= expiresAtMs) terminate('Preview session expired');
        else armExpiry();
      },
      Math.min(MAX_TIMER_MS, remaining)
    );
  };
  const checkGate = async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
    if (expiresAtMs !== undefined && Date.now() >= expiresAtMs) {
      return { ok: false, reason: 'Preview session expired' };
    }
    if (gate === undefined) return { ok: true };
    let result: Awaited<ReturnType<SocketRelayGate['check']>>;
    try {
      result = await gate.check();
    } catch {
      return { ok: false, reason: 'Session check unavailable' };
    }
    if (result.action === 'close') return { ok: false, reason: result.reason };
    if (expiresAtMs !== undefined && Date.now() >= expiresAtMs) {
      return { ok: false, reason: 'Preview session expired' };
    }
    return { ok: true };
  };
  const startTimers = () => {
    if (timersStarted) return;
    timersStarted = true;
    armExpiry();
    if (cleaned) return;
    if (gate !== undefined) {
      recheckTimer = setInterval(() => {
        if (cleaned) return;
        void checkGate().then(result => {
          if (!result.ok) terminate(result.reason);
        });
      }, gate.intervalMs);
    }
  };

  return new ReadableStream<Uint8Array>(
    {
      start(streamController) {
        controller = streamController;
      },
      async pull(streamController) {
        controller = streamController;
        if (cleaned) return;
        startTimers();
        if (cleaned) return;
        pullPending = true;
        try {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (error) {
            if (cleaned) return;
            cleanup();
            try {
              streamController.error(error);
            } catch {
              // The downstream may already be closed.
            }
            return;
          }
          if (cleaned) return;
          if (chunk.done) {
            cleanup();
            try {
              streamController.close();
            } catch {
              // The downstream may already be closed.
            }
            return;
          }
          const gateResult = await checkGate();
          if (cleaned) return;
          if (!gateResult.ok) {
            terminate(gateResult.reason);
            return;
          }
          if (expiresAtMs !== undefined && Date.now() >= expiresAtMs) {
            terminate('Preview session expired');
            return;
          }
          streamController.enqueue(chunk.value);
        } finally {
          pullPending = false;
        }
        finishUpstream();
      },
      cancel(reason) {
        cleanup();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 }
  );
}

/**
 * Joins the browser-facing socket and the container socket until either side closes. When set,
 * the preview credential deadline bounds the bridge lifetime. Parent authorization is checked
 * while idle and before relaying due frames.
 */
export function bridgeSockets(
  browser: WebSocket,
  container: WebSocket,
  expiresAtMs?: number,
  authorization?: PreviewSocketAuthorization
): void {
  relaySockets(browser, container, {
    ...(expiresAtMs === undefined
      ? {}
      : { deadline: { atMs: expiresAtMs, closeCode: 1008, reason: 'Preview session expired' } }),
    ...(authorization === undefined ? {} : { gate: utsSocketGate(authorization) }),
  });
}
