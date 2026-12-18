import { closeWebSocketQuietly as closeQuietly } from '../shared/websocket-close.js';
import {
  gateUtsSocketFrame,
  utsSocketLiveness,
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

type ForwardOptions = {
  isClosed?: () => boolean;
  maxFrameBytes?: number;
  onFrameTooLarge?: () => void;
  onIdle?: () => void;
};

type ForwardQueue = { pending: () => number };

/**
 * Forwards one direction in arrival order. A binary frame can arrive as a Blob,
 * which converts asynchronously, so each send waits for the one before it.
 */
function forwardMessages(
  from: WebSocket,
  to: WebSocket,
  failureReason: string,
  mayForward: (() => Promise<boolean>) | undefined,
  options: ForwardOptions = {}
): ForwardQueue {
  let previous: Promise<void> = Promise.resolve();
  let pending = 0;
  from.addEventListener('message', event => {
    pending += 1;
    previous = previous
      .then(async () => {
        if (options.isClosed?.() === true) return;
        const payload = await messageData(event);
        if (options.maxFrameBytes !== undefined && frameBytes(payload) > options.maxFrameBytes) {
          options.onFrameTooLarge?.();
          return;
        }
        if (mayForward !== undefined && !(await mayForward())) return;
        if (options.isClosed?.() === true) return;
        to.send(payload);
      })
      .catch(() => closeQuietly(from, 1011, failureReason))
      .finally(() => {
        pending -= 1;
        if (pending === 0) options.onIdle?.();
      });
  });
  return { pending: () => pending };
}

const MAX_TIMER_MS = 2_147_483_647;
const UPSTREAM_CLOSE_DRAIN_MS = 5_000;

/** Decides whether frames may still cross a relay; a close decision ends both sockets. */
export type SocketRelayGate = {
  check(): Promise<{ action: 'allow' } | { action: 'close'; closeCode: number; reason: string }>;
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
  const finish = () => {
    closed = true;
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
      const result = await gate.check();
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
  const frameOptions: ForwardOptions =
    maxFrameBytes === undefined
      ? {}
      : {
          maxFrameBytes: maxFrameBytes.bytes,
          onFrameTooLarge: () => closeBoth(1009, maxFrameBytes.reason),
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

/**
 * Joins the browser-facing socket and the container socket until either side closes. When set,
 * the preview credential deadline bounds the bridge lifetime. Parent authorization is checked
 * while idle and before relaying due frames.
 */
export function bridgeSockets(
  browser: WebSocket,
  container: WebSocket,
  expiresAtMs?: number,
  authorization?: PreviewSocketAuthorization,
  gate?: SocketRelayGate
): void {
  const relayGate =
    gate ?? (authorization === undefined ? undefined : utsSocketGate(authorization));
  relaySockets(browser, container, {
    ...(expiresAtMs === undefined
      ? {}
      : { deadline: { atMs: expiresAtMs, closeCode: 1008, reason: 'Preview session expired' } }),
    ...(relayGate === undefined ? {} : { gate: relayGate }),
  });
}
