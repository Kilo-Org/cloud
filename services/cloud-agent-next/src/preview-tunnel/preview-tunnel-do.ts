import { DurableObject } from 'cloudflare:workers';
import { logger } from '../logger.js';
import { isValidPreviewPort } from '../preview/host.js';
import { readPreviewCheckedAtMarker, readPreviewParentMarkers } from '../preview/socket-auth.js';
import { armExpiryTimer, gateResponseStream, utsSocketGate } from '../preview/websocket-bridge.js';
import { getSandboxControlStub } from '../sandbox-control/stub.js';
import {
  PREVIEW_MARKER_ALLOCATION_HEADER,
  PREVIEW_MARKER_EXPIRES_HEADER,
  PREVIEW_MARKER_PORT_HEADER,
  PREVIEW_MARKER_PREFIX,
  PREVIEW_TUNNEL_CONNECT_HEADER,
} from '../shared/preview-headers.js';
import {
  PREVIEW_TUNNEL_ACCEPT_BACKSTOP_MS,
  PREVIEW_TUNNEL_ACK_TIMEOUT_MS,
  PREVIEW_TUNNEL_CLOSE,
  PREVIEW_TUNNEL_CONNECT_WAIT_MS,
  PREVIEW_TUNNEL_HEAD_BACKSTOP_MS,
  PREVIEW_TUNNEL_MAX_HTTP_STREAMS,
  PREVIEW_TUNNEL_MAX_STREAM_WAITERS,
  PREVIEW_TUNNEL_MAX_WS_STREAMS,
  PREVIEW_TUNNEL_STREAM_WAIT_MS,
  PREVIEW_TUNNEL_WS_ID_BASE,
  PreviewTunnelFrameTooLargeError,
  decodeWrapperTunnelFrame,
  encodePreviewTunnelFrame,
  isPreviewTunnelWebSocketId,
  isValidPreviewTunnelOpen,
  isValidPreviewTunnelWebSocketOpen,
  parsePreviewTunnelName,
  setPreviewTunnelFrameStream,
  type PreviewTunnelFrame,
} from '../shared/preview-tunnel-protocol.js';
import {
  closeWebSocketQuietly,
  sendableCloseCode,
  sendableCloseReason,
} from '../shared/websocket-close.js';
import type { Env } from '../types.js';
import {
  checkUtsSocketRevocation,
  nextUtsSocketAlarm,
  revalidateUtsSocket,
  utsSocketAuthorizationExpired,
  utsSocketRecheckDue,
  utsSocketUncheckedGap,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
} from '../uts-socket-revocation.js';
import {
  BROWSER_TAG,
  TUNNEL_TAG,
  browserMessageFrame,
  browserStreamId,
  offeredProtocols,
  readBrowserAttachment,
  readBrowserExpiry,
  readTunnelSeq,
  streamTag,
  writeTunnelSeq,
  type BrowserSocketAttachment,
} from './browser-sockets.js';
import { previewTunnelFailureResponse, type PreviewTunnelFailure } from './failures.js';
import { HttpTunnelStream, RequestBodyPipeline } from './http-stream.js';
import { StreamSlots, type StreamSlotLimits } from './stream-slots.js';
import { TunnelDemand, type PreviewTunnelDemandResult, type TunnelWait } from './tunnel-demand.js';
import { TunnelState, type TunnelStream } from './tunnel-state.js';
import { WebSocketTunnelStream } from './websocket-stream.js';

export type PreviewTunnelLimits = {
  http: StreamSlotLimits;
  webSocket: StreamSlotLimits;
  ackTimeoutMs: number;
  connectWaitMs: number;
  headBackstopMs: number;
  acceptBackstopMs: number;
};

export const PREVIEW_TUNNEL_LIMITS: PreviewTunnelLimits = {
  http: {
    capacity: PREVIEW_TUNNEL_MAX_HTTP_STREAMS,
    maxWaiters: PREVIEW_TUNNEL_MAX_STREAM_WAITERS,
    waitMs: PREVIEW_TUNNEL_STREAM_WAIT_MS,
  },
  webSocket: {
    capacity: PREVIEW_TUNNEL_MAX_WS_STREAMS,
    maxWaiters: PREVIEW_TUNNEL_MAX_STREAM_WAITERS,
    waitMs: PREVIEW_TUNNEL_STREAM_WAIT_MS,
  },
  ackTimeoutMs: PREVIEW_TUNNEL_ACK_TIMEOUT_MS,
  connectWaitMs: PREVIEW_TUNNEL_CONNECT_WAIT_MS,
  headBackstopMs: PREVIEW_TUNNEL_HEAD_BACKSTOP_MS,
  acceptBackstopMs: PREVIEW_TUNNEL_ACCEPT_BACKSTOP_MS,
};

const TUNNEL_CLOSED_REASON = 'Preview tunnel closed';
const UNFORWARDED_HEADERS = new Set(['host', 'upgrade', 'connection']);

type CloseFrame = { code: number; reason: string };
type OpenTarget = { port: number; path: string; headers: [string, string][] };
type Opened<S> = { ok: true; stream: S } | { ok: false; failure: PreviewTunnelFailure };
type OpenFrame = Extract<PreviewTunnelFrame, { type: 'open' | 'ws_open' }>;
type EncodedOpen =
  | { ok: true; encoded: Uint8Array<ArrayBuffer> }
  | { ok: false; failure: PreviewTunnelFailure };
type OpenStreamPipeline<S> = {
  attach(stream: S): void;
  acknowledged(): void;
  detach(): void;
  abort(): void;
};
type BrowserSocketEntry = {
  stream: number;
  tunnelSeq: number;
  expiresAtMs: number | undefined;
  uts: UtsSocketLivenessState;
};

function tunnelRequestHeaders(headers: Headers): [string, string][] {
  const kept: [string, string][] = [];
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (UNFORWARDED_HEADERS.has(lower)) continue;
    if (lower.startsWith('sec-websocket-') || lower.startsWith(PREVIEW_MARKER_PREFIX)) continue;
    kept.push([name, value]);
  }
  return kept;
}

/**
 * Encodes an open frame once and validates its payload directly, keeping the
 * wrapper's size bound ahead of its structural check.
 */
function prepareOpenFrame(frame: OpenFrame): EncodedOpen {
  let encoded: Uint8Array<ArrayBuffer>;
  try {
    encoded = encodePreviewTunnelFrame(frame);
  } catch (error) {
    if (error instanceof PreviewTunnelFrameTooLargeError) {
      return { ok: false, failure: 'request_too_large' };
    }
    throw error;
  }
  const valid =
    frame.type === 'open'
      ? isValidPreviewTunnelOpen(frame.open)
      : isValidPreviewTunnelWebSocketOpen(frame.open);
  if (!valid) return { ok: false, failure: 'unsupported_request' };
  return { ok: true, encoded };
}

function sendQuietly(socket: WebSocket, data: string | Uint8Array): void {
  try {
    socket.send(data);
  } catch {
    // The browser left; its close event cleans up.
  }
}

function previewExpiredResponse(): Response {
  return new Response('Preview session expired', { status: 401 });
}

type PreviewRequestAuthorization = {
  readonly expiresAtMs: number | undefined;
  readonly parent: UtsSocketRecord | null;
  readonly checkedAtMs: number;
};

function readPreviewRequestAuthorization(request: Request): PreviewRequestAuthorization | Response {
  const expiryHeader = request.headers.get(PREVIEW_MARKER_EXPIRES_HEADER);
  const expiresAtMs = expiryHeader === null ? undefined : Number(expiryHeader);
  const receivedAtMs = Date.now();
  const parent = readPreviewParentMarkers(request.headers);
  const checkedAtMs = readPreviewCheckedAtMarker(request.headers) ?? receivedAtMs;
  if (
    expiresAtMs !== undefined &&
    (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now())
  ) {
    return previewExpiredResponse();
  }
  return { expiresAtMs, parent, checkedAtMs };
}

type ExpiryWatch = {
  readonly signal: Promise<'expired'>;
  isExpired(): boolean;
  cancel(): void;
};

function watchExpiry(
  expiresAtMs: number | undefined,
  onExpired: () => void
): ExpiryWatch | undefined {
  if (expiresAtMs === undefined) return undefined;
  const deferred = Promise.withResolvers<'expired'>();
  let expired = false;
  const expire = () => {
    if (expired) return;
    expired = true;
    onExpired();
    deferred.resolve('expired');
  };
  const stop = armExpiryTimer(expiresAtMs, expire);
  return {
    signal: deferred.promise,
    isExpired: () => {
      if (!expired && Date.now() >= expiresAtMs) expire();
      return expired;
    },
    cancel: stop,
  };
}

async function raceExpiry<T>(
  pending: Promise<T>,
  expiry: ExpiryWatch | undefined
): Promise<{ kind: 'value'; value: T } | { kind: 'expired' }> {
  if (expiry === undefined) return { kind: 'value', value: await pending };
  if (expiry.isExpired()) return { kind: 'expired' };
  const settled = pending.then(
    value => ({ kind: 'value' as const, value }),
    (error: unknown) => ({ kind: 'error' as const, error })
  );
  const outcome = await Promise.race([
    settled,
    expiry.signal.then(() => ({ kind: 'expired' as const })),
  ]);
  if (outcome.kind === 'error') throw outcome.error;
  return outcome;
}

/**
 * The preview tunnel of one allocation, named `<sandboxId>:<allocationId>`.
 * The wrapper connects one binary WebSocket after the Worker admits it; each
 * browser request becomes a stream on that socket. HTTP streams live in
 * memory; browser tags and attachments hold WebSocket state across hibernation.
 *
 * The wrapper is untrusted. A frame that breaks the protocol closes the
 * tunnel, and no tunnel byte reaches a control path.
 */
export class PreviewTunnel extends DurableObject<Env> {
  /** Integration tests shorten these. */
  protected limits: PreviewTunnelLimits = PREVIEW_TUNNEL_LIMITS;
  private readonly identity: { sandboxId: string; allocationId: string } | null;
  private tunnel: TunnelState | null = null;
  private nextTunnelSeq = 1;
  private nextHttpId = 1;
  private readonly httpSlots = new StreamSlots(() => this.limits.http);
  private readonly webSocketSlots = new StreamSlots(() => this.limits.webSocket);
  private readonly releasedBrowsers = new WeakSet<WebSocket>();
  private readonly browserMeta = new WeakMap<WebSocket, BrowserSocketEntry>();
  private readonly browsersByStream = new Map<number, WebSocket>();
  private readonly demand = new TunnelDemand<TunnelState>({
    request: () => this.requestTunnel(),
    waitMs: () => this.limits.connectWaitMs,
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.identity = parsePreviewTunnelName(ctx.id.name);
    this.restoreAfterWake();
  }

  async fetch(request: Request): Promise<Response> {
    const identity = this.identity;
    if (identity === null) return new Response('Not found', { status: 404 });
    const port = request.headers.get(PREVIEW_MARKER_PORT_HEADER);
    if (port !== null) return this.proxy(request, identity.allocationId, port);
    const admitted = request.headers.get(PREVIEW_TUNNEL_CONNECT_HEADER);
    if (admitted !== null) return this.connectTunnel(request, identity.allocationId, admitted);
    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const tunnel = this.tunnel;
    if (tunnel !== null && tunnel.socket === socket) {
      await this.onTunnelMessage(socket, message);
      return;
    }
    const browser = this.browserMeta.get(socket);
    if (browser !== undefined) await this.onBrowserMessage(socket, browser.stream, message);
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    this.onSocketClosed(socket, code, reason);
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    this.onSocketClosed(socket, 1011, 'WebSocket error');
  }

  async alarm(): Promise<void> {
    await Promise.all(
      this.ctx.getWebSockets(BROWSER_TAG).map(socket => this.browserMayRelay(socket))
    );
    await this.armBrowserAlarm();
  }

  private async armBrowserAlarm(): Promise<void> {
    const browsers = this.ctx.getWebSockets(BROWSER_TAG);
    let next = nextUtsSocketAlarm(browsers) ?? Infinity;
    for (const socket of browsers) {
      if (socket.readyState !== WebSocket.OPEN || this.releasedBrowsers.has(socket)) continue;
      const expiry = this.browserMeta.get(socket)?.expiresAtMs ?? readBrowserExpiry(socket);
      next = Math.min(next, expiry ?? Infinity);
    }
    if (Number.isFinite(next)) {
      const existing = await this.ctx.storage.getAlarm();
      if (existing === null || next < existing) await this.ctx.storage.setAlarm(next);
    }
  }

  private async browserMayRelay(socket: WebSocket): Promise<boolean> {
    if (socket.readyState !== WebSocket.OPEN || this.releasedBrowsers.has(socket)) return false;
    const entry = this.browserMeta.get(socket);
    if (entry === undefined) return false;
    const now = Date.now();
    if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= now) {
      this.onSocketClosed(socket, 1008, 'Preview session expired');
      return false;
    }
    const uts = entry.uts;
    if (uts.utsSid === undefined) return true;
    if (
      !utsSocketAuthorizationExpired(uts, now) &&
      !utsSocketUncheckedGap(uts, now) &&
      !utsSocketRecheckDue(uts, now)
    )
      return true;
    const live = await revalidateUtsSocket(
      socket,
      uts,
      record => checkUtsSocketRevocation(this.env, promise => this.ctx.waitUntil(promise), record),
      (code, reason) => this.onSocketClosed(socket, code, reason)
    );
    if (live) {
      const refreshed = readBrowserAttachment(socket);
      if (refreshed !== null) entry.uts = refreshed.uts;
    }
    return live;
  }

  /** Socket tags and attachments are the only state that survives hibernation. */
  private restoreAfterWake(): void {
    let highest = 0;
    let browsers = 0;
    for (const socket of this.ctx.getWebSockets()) {
      const tags = this.ctx.getTags(socket);
      if (tags.includes(TUNNEL_TAG)) {
        const attachment = readBrowserAttachment(socket);
        if (attachment === null) continue;
        highest = Math.max(highest, attachment.tunnelSeq);
        if (socket.readyState !== WebSocket.OPEN) continue;
        if (this.tunnel === null || attachment.tunnelSeq > this.tunnel.seq)
          this.tunnel = new TunnelState(socket, attachment.tunnelSeq);
        continue;
      }
      if (!tags.includes(BROWSER_TAG)) continue;
      const attachment = readBrowserAttachment(socket);
      if (attachment !== null) highest = Math.max(highest, attachment.tunnelSeq);
      if (socket.readyState !== WebSocket.OPEN) {
        // A closing browser socket gave its slot back before the wake.
        this.releasedBrowsers.add(socket);
        continue;
      }
      browsers += 1;
      const id = browserStreamId(tags);
      if (id !== null && attachment !== null) this.rememberBrowser(socket, id, attachment);
    }
    this.nextTunnelSeq = highest + 1;
    this.webSocketSlots.restore(browsers);
  }

  private rememberBrowser(
    socket: WebSocket,
    stream: number,
    attachment: BrowserSocketAttachment
  ): void {
    this.browserMeta.set(socket, {
      stream,
      tunnelSeq: attachment.tunnelSeq,
      expiresAtMs: attachment.expiresAtMs,
      uts: attachment.uts,
    });
    this.browsersByStream.set(stream, socket);
  }

  private forgetBrowser(socket: WebSocket): void {
    const entry = this.browserMeta.get(socket);
    if (entry === undefined) return;
    this.browserMeta.delete(socket);
    if (this.browsersByStream.get(entry.stream) === socket)
      this.browsersByStream.delete(entry.stream);
  }

  private requestTunnel(): Promise<PreviewTunnelDemandResult> {
    const identity = this.identity;
    if (identity === null) return Promise.resolve('not_ready');
    // A repeated demand only replaces the tunnel, so a retry is safe.
    return getSandboxControlStub(this.env, identity.sandboxId).requestPreviewTunnel(
      identity.allocationId
    );
  }

  private connectTunnel(request: Request, allocationId: string, admitted: string): Response {
    if (admitted !== allocationId) {
      return new Response('Preview tunnel allocation mismatch', { status: 403 });
    }
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    const pair = new WebSocketPair();
    const tunnel = new TunnelState(pair[1], this.nextTunnelSeq);
    this.nextTunnelSeq += 1;
    this.ctx.acceptWebSocket(pair[1], [TUNNEL_TAG]);
    writeTunnelSeq(pair[1], tunnel.seq);
    const previous = this.tunnel;
    this.tunnel = tunnel;
    if (previous !== null) {
      this.dropTunnel(previous, { code: PREVIEW_TUNNEL_CLOSE.replaced, reason: 'Replaced' });
    }
    this.demand.connected(tunnel);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private async proxy(
    request: Request,
    allocationId: string,
    portMarker: string
  ): Promise<Response> {
    if (request.headers.get(PREVIEW_MARKER_ALLOCATION_HEADER) !== allocationId) {
      return previewTunnelFailureResponse('not_running');
    }
    const port = /^\d{1,5}$/.test(portMarker) ? Number(portMarker) : Number.NaN;
    if (!isValidPreviewPort(port)) return previewTunnelFailureResponse('reserved');
    const url = new URL(request.url);
    const target: OpenTarget = {
      port,
      path: `${url.pathname}${url.search}`,
      headers: tunnelRequestHeaders(request.headers),
    };
    return request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
      ? this.proxyWebSocket(request, target)
      : this.proxyHttp(request, target);
  }

  private async proxyHttp(request: Request, target: OpenTarget): Promise<Response> {
    const authorization = readPreviewRequestAuthorization(request);
    if (authorization instanceof Response) return authorization;
    const { expiresAtMs, parent, checkedAtMs } = authorization;
    const method = request.method;
    const prepared = prepareOpenFrame({ type: 'open', stream: 0, open: { ...target, method } });
    if (!prepared.ok) return previewTunnelFailureResponse(prepared.failure);
    let pipeline: RequestBodyPipeline | undefined;
    let activeStream: HttpTunnelStream | undefined;
    const expiry = watchExpiry(expiresAtMs, () => {
      pipeline?.abort();
      activeStream?.cancel();
    });
    const slotPromise = this.httpSlots.acquire();
    const acquired = await raceExpiry(slotPromise, expiry);
    if (acquired.kind === 'expired') {
      void slotPromise.then(acquired => {
        if (acquired) this.httpSlots.release();
      });
      expiry?.cancel();
      return previewExpiredResponse();
    }
    if (!acquired.value) {
      expiry?.cancel();
      return previewTunnelFailureResponse('busy');
    }
    let release: (() => void) | null = () => this.httpSlots.release();
    try {
      pipeline = new RequestBodyPipeline(request.body);
      const opened = await this.openStream(
        tunnel => {
          const stream = new HttpTunnelStream(this.nextHttpStreamId(tunnel), tunnel, method);
          activeStream = stream;
          return stream;
        },
        prepared.encoded,
        {
          attach: stream => pipeline?.attach(stream),
          acknowledged: () => pipeline?.acknowledged(),
          detach: () => pipeline?.detach(),
          abort: () => pipeline?.abort(),
        },
        expiry
      );
      if (!opened.ok) {
        return expiry?.isExpired()
          ? previewExpiredResponse()
          : previewTunnelFailureResponse(opened.failure);
      }
      const stream = opened.stream;
      stream.adoptSlot(release);
      release = null;
      stream.startHeadBackstop(this.limits.headBackstopMs);
      const head = await raceExpiry(stream.headResult(), expiry);
      if (head.kind === 'expired') {
        stream.cancel();
        return previewExpiredResponse();
      }
      if (!head.value.ok) {
        return expiry?.isExpired()
          ? previewExpiredResponse()
          : previewTunnelFailureResponse(head.value.failure);
      }
      if (expiry?.isExpired() || (expiresAtMs !== undefined && expiresAtMs <= Date.now())) {
        stream.cancel();
        if (head.value.response.body !== null) {
          await head.value.response.body.cancel().catch(() => {});
        }
        return previewExpiredResponse();
      }
      return this.gateHttpResponse(head.value.response, expiresAtMs, parent, checkedAtMs);
    } finally {
      expiry?.cancel();
      release?.();
    }
  }

  private gateHttpResponse(
    response: Response,
    expiresAtMs: number | undefined,
    parent: UtsSocketRecord | null,
    checkedAtMs: number
  ): Response {
    const body = response.body;
    if (body === null) return response;
    if (expiresAtMs === undefined && parent === null) return response;
    const gate =
      parent === null
        ? undefined
        : utsSocketGate({
            record: parent,
            checkedAtMs,
            check: record =>
              checkUtsSocketRevocation(this.env, promise => this.ctx.waitUntil(promise), record),
          });
    return new Response(
      gateResponseStream(body as ReadableStream<Uint8Array>, { expiresAtMs, gate }),
      {
        status: response.status,
        headers: response.headers,
      }
    );
  }

  private async proxyWebSocket(request: Request, target: OpenTarget): Promise<Response> {
    const authorization = readPreviewRequestAuthorization(request);
    if (authorization instanceof Response) return authorization;
    const { expiresAtMs, parent, checkedAtMs } = authorization;
    const protocols = offeredProtocols(request.headers.get('Sec-WebSocket-Protocol'));
    const prepared = prepareOpenFrame({
      type: 'ws_open',
      stream: 0,
      open: { ...target, protocols },
    });
    if (!prepared.ok) return previewTunnelFailureResponse(prepared.failure);
    let activeStream: WebSocketTunnelStream | undefined;
    let closeAcceptedBrowser: ((code?: number, reason?: string) => void) | undefined;
    const expiry = watchExpiry(expiresAtMs, () => {
      activeStream?.cancel();
      closeAcceptedBrowser?.(1008, 'Preview session expired');
    });
    const slotPromise = this.webSocketSlots.acquire();
    const acquired = await raceExpiry(slotPromise, expiry);
    if (acquired.kind === 'expired') {
      void slotPromise.then(acquired => {
        if (acquired) this.webSocketSlots.release();
      });
      expiry?.cancel();
      return previewExpiredResponse();
    }
    if (!acquired.value) {
      expiry?.cancel();
      return previewTunnelFailureResponse('busy');
    }
    let release: (() => void) | null = () => this.webSocketSlots.release();
    try {
      const opened = await this.openStream(
        tunnel => {
          const id = this.nextWebSocketId(tunnel);
          const stream = new WebSocketTunnelStream(id, tunnel, {
            offered: protocols,
            accept: protocol => {
              const pair = new WebSocketPair();
              const socket = pair[1];
              this.ctx.acceptWebSocket(socket, [BROWSER_TAG, streamTag(id)]);
              release = null;
              closeAcceptedBrowser = (code = 1011, reason = 'Preview upgrade failed') =>
                this.onSocketClosed(socket, code, reason);
              const attachment = writeTunnelSeq(
                socket,
                tunnel.seq,
                expiresAtMs,
                parent,
                checkedAtMs
              );
              this.rememberBrowser(socket, id, attachment);
              const headers = new Headers();
              if (protocol !== '') headers.set('Sec-WebSocket-Protocol', protocol);
              return new Response(null, { status: 101, webSocket: pair[0], headers });
            },
          });
          activeStream = stream;
          return stream;
        },
        prepared.encoded,
        undefined,
        expiry
      );
      if (!opened.ok) {
        return expiry?.isExpired()
          ? previewExpiredResponse()
          : previewTunnelFailureResponse(opened.failure);
      }
      opened.stream.startAcceptBackstop(this.limits.acceptBackstopMs);
      const result = await raceExpiry(opened.stream.opened(), expiry);
      if (result.kind === 'expired') {
        activeStream?.cancel();
        closeAcceptedBrowser?.(1008, 'Preview session expired');
        return previewExpiredResponse();
      }
      if (!result.value.ok) {
        closeAcceptedBrowser?.();
        return previewTunnelFailureResponse(result.value.failure);
      }
      if (expiresAtMs !== undefined || parent !== null) {
        if (expiresAtMs !== undefined && expiresAtMs <= Date.now()) {
          closeAcceptedBrowser?.(1008, 'Preview session expired');
          return previewExpiredResponse();
        }
        try {
          await this.armBrowserAlarm();
        } catch (error) {
          closeAcceptedBrowser?.();
          logger
            .withFields({ error: error instanceof Error ? error.name : typeof error })
            .error('Failed to arm the preview browser liveness alarm');
          return previewTunnelFailureResponse('unavailable');
        }
        if (expiresAtMs !== undefined && expiresAtMs <= Date.now()) {
          closeAcceptedBrowser?.(1008, 'Preview session expired');
          return previewExpiredResponse();
        }
      }
      return result.value.response;
    } catch (error) {
      closeAcceptedBrowser?.();
      throw error;
    } finally {
      expiry?.cancel();
      release?.();
    }
  }

  /**
   * Sends the open and waits for the wrapper's acknowledgement. A tunnel that
   * sent no frame since the open is dead: the DO closes it, asks for a new one
   * and tries once more. A tunnel that sent other frames is alive but slow, so
   * the stream goes on and its head or accept backstop bounds the wait.
   */
  private async openStream<S extends TunnelStream>(
    create: (tunnel: TunnelState) => S,
    encodedOpen: Uint8Array,
    pipeline?: OpenStreamPipeline<S>,
    expiry?: ExpiryWatch
  ): Promise<Opened<S>> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (expiry?.isExpired()) {
        pipeline?.abort();
        return { ok: false, failure: 'unavailable' };
      }
      const wait = await raceExpiry(this.currentOrDemandedTunnel(), expiry);
      if (wait.kind === 'expired') {
        pipeline?.abort();
        return { ok: false, failure: 'unavailable' };
      }
      if (!wait.value.ok) {
        pipeline?.abort();
        return { ok: false, failure: wait.value.reason };
      }
      if (expiry?.isExpired()) {
        pipeline?.abort();
        return { ok: false, failure: 'unavailable' };
      }
      const tunnel = wait.value.tunnel;
      const stream = create(tunnel);
      tunnel.streams.set(stream.id, stream);
      const frame = encodedOpen.slice();
      setPreviewTunnelFrameStream(frame, stream.id);
      const heard = tunnel.framesReceived;
      if (!tunnel.sendEncoded(frame)) {
        this.dropTunnel(tunnel, { code: 1011, reason: TUNNEL_CLOSED_REASON });
        continue;
      }
      pipeline?.attach(stream);
      const ack = await raceExpiry(stream.ack.wait(this.limits.ackTimeoutMs), expiry);
      if (ack.kind === 'expired') {
        pipeline?.abort();
        return { ok: false, failure: 'unavailable' };
      }
      const outcome = ack.value;
      if (outcome === 'acked') {
        pipeline?.acknowledged();
        return { ok: true, stream };
      }
      if (outcome === 'failed') {
        pipeline?.abort();
        return { ok: false, failure: 'unavailable' };
      }
      if (outcome === 'timeout' && tunnel.framesReceived > heard) {
        if (expiry?.isExpired()) {
          pipeline?.abort();
          return { ok: false, failure: 'unavailable' };
        }
        pipeline?.acknowledged();
        return { ok: true, stream };
      }
      if (outcome === 'timeout') {
        pipeline?.detach();
        this.dropTunnel(tunnel, { code: PREVIEW_TUNNEL_CLOSE.noAck, reason: 'No acknowledgement' });
      }
    }
    pipeline?.abort();
    return { ok: false, failure: 'unavailable' };
  }

  private currentOrDemandedTunnel(): Promise<TunnelWait<TunnelState>> {
    if (this.tunnel !== null) return Promise.resolve({ ok: true, tunnel: this.tunnel });
    return this.demand.wait();
  }

  private nextHttpStreamId(tunnel: TunnelState): number {
    for (;;) {
      const id = this.nextHttpId;
      this.nextHttpId = id + 1 >= PREVIEW_TUNNEL_WS_ID_BASE ? 1 : id + 1;
      if (!tunnel.streams.has(id) && !tunnel.recent.has(id)) return id;
    }
  }

  private nextWebSocketId(tunnel: TunnelState): number {
    for (;;) {
      const [random = 0] = crypto.getRandomValues(new Uint32Array(1));
      const id = PREVIEW_TUNNEL_WS_ID_BASE + (random >>> 1);
      if (tunnel.streams.has(id) || tunnel.recent.has(id)) continue;
      if (this.ctx.getWebSockets(streamTag(id)).length === 0) return id;
    }
  }

  private currentTunnelOf(socket: WebSocket): TunnelState | null {
    const tunnel = this.tunnel;
    return tunnel !== null && readTunnelSeq(socket) === tunnel.seq ? tunnel : null;
  }

  private async onTunnelMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // A replaced tunnel's streams already ended, so its late frames are dropped.
    const tunnel = this.tunnel?.socket === socket ? this.tunnel : null;
    if (tunnel === null) return;
    if (typeof message === 'string') {
      this.dropTunnel(tunnel, {
        code: PREVIEW_TUNNEL_CLOSE.unsupportedData,
        reason: 'Preview tunnel frames are binary',
      });
      return;
    }
    const decoded = decodeWrapperTunnelFrame(message);
    if (!decoded.ok) {
      this.dropTunnel(tunnel, decoded.violation);
      return;
    }
    tunnel.framesReceived += 1;
    const dispatched = this.dispatch(tunnel, decoded.frame);
    const violation = dispatched instanceof Promise ? await dispatched : dispatched;
    if (violation !== null && this.tunnel === tunnel) {
      this.dropTunnel(tunnel, { code: PREVIEW_TUNNEL_CLOSE.violation, reason: violation });
    }
  }

  private dispatch(
    tunnel: TunnelState,
    frame: PreviewTunnelFrame
  ): string | null | Promise<string | null> {
    const stream = tunnel.streams.get(frame.stream);
    if (stream !== undefined) return stream.onFrame(frame);
    if (tunnel.recent.has(frame.stream)) return null;
    if (isPreviewTunnelWebSocketId(frame.stream)) {
      const browser = this.findBrowser(tunnel, frame.stream);
      if (browser !== undefined) return this.relayToBrowser(tunnel, browser, frame);
    }
    return 'Preview tunnel frame names a stream that is not open';
  }

  private findBrowser(tunnel: TunnelState, stream: number): WebSocket | undefined {
    const cached = this.browsersByStream.get(stream);
    if (cached !== undefined) {
      return this.browserMeta.get(cached)?.tunnelSeq === tunnel.seq ? cached : undefined;
    }
    // Wake restoration forgets browser sockets that were not OPEN; a late frame
    // for one is dropped by `browserMayRelay` instead of dropping the tunnel.
    return this.ctx
      .getWebSockets(streamTag(stream))
      .find(candidate => readTunnelSeq(candidate) === tunnel.seq);
  }

  private async relayToBrowser(
    tunnel: TunnelState,
    browser: WebSocket,
    frame: PreviewTunnelFrame
  ): Promise<string | null> {
    if (
      !(await this.browserMayRelay(browser)) ||
      this.tunnel !== tunnel ||
      this.releasedBrowsers.has(browser)
    )
      return null;
    switch (frame.type) {
      case 'ws_text':
        sendQuietly(browser, frame.text);
        return null;
      case 'ws_binary':
        sendQuietly(browser, frame.bytes);
        return null;
      case 'ws_close':
        tunnel.recent.add(frame.stream);
        this.closeBrowser(browser, frame.code, frame.reason);
        return null;
      case 'credit':
        return null;
      default:
        return 'Preview tunnel frame does not match a WebSocket stream';
    }
  }

  private async onBrowserMessage(
    socket: WebSocket,
    id: number,
    message: string | ArrayBuffer
  ): Promise<void> {
    if (!(await this.browserMayRelay(socket)) || this.releasedBrowsers.has(socket)) return;
    const entry = this.browserMeta.get(socket);
    const tunnel =
      entry !== undefined && this.tunnel !== null && entry.tunnelSeq === this.tunnel.seq
        ? this.tunnel
        : null;
    if (tunnel === null) {
      this.closeBrowser(socket, 1011, TUNNEL_CLOSED_REASON);
      return;
    }
    if (tunnel.recent.has(id)) return;
    const frame = browserMessageFrame(id, message);
    if (frame === null) {
      const tooBig = { code: PREVIEW_TUNNEL_CLOSE.tooBig, reason: 'Message too large' };
      tunnel.recent.add(id);
      tunnel.send({ type: 'ws_close', stream: id, ...tooBig });
      this.closeBrowser(socket, tooBig.code, tooBig.reason);
      return;
    }
    if (!tunnel.send(frame)) this.closeBrowser(socket, 1011, TUNNEL_CLOSED_REASON);
  }

  private onSocketClosed(socket: WebSocket, code: number, reason: string): void {
    if (this.tunnel?.socket === socket) {
      this.dropTunnel(this.tunnel, null);
      closeWebSocketQuietly(socket, code, reason);
      return;
    }
    const entry = this.browserMeta.get(socket);
    if (entry !== undefined) {
      this.finishBrowserStream(
        socket,
        entry.stream,
        this.tunnel !== null && entry.tunnelSeq === this.tunnel.seq ? this.tunnel : null,
        code,
        reason
      );
      return;
    }
    const tags = this.ctx.getTags(socket);
    if (tags.includes(TUNNEL_TAG)) {
      // A replaced tunnel socket: its streams already ended.
      closeWebSocketQuietly(socket, code, reason);
      return;
    }
    const id = browserStreamId(tags);
    if (id === null) return;
    this.finishBrowserStream(socket, id, this.currentTunnelOf(socket), code, reason);
  }

  private finishBrowserStream(
    socket: WebSocket,
    id: number,
    tunnel: TunnelState | null,
    code: number,
    reason: string
  ): void {
    if (tunnel !== null && !tunnel.recent.has(id)) {
      tunnel.recent.add(id);
      tunnel.send({
        type: 'ws_close',
        stream: id,
        code: sendableCloseCode(code),
        reason: sendableCloseReason(reason),
      });
    }
    this.closeBrowser(socket, code, reason);
  }

  private closeBrowser(socket: WebSocket, code: number, reason: string): void {
    closeWebSocketQuietly(socket, code, reason);
    this.forgetBrowser(socket);
    if (this.releasedBrowsers.has(socket)) return;
    this.releasedBrowsers.add(socket);
    this.webSocketSlots.release();
  }

  /** Ends every stream of a tunnel; a drop after the head errors the body, never a clean end. */
  private dropTunnel(tunnel: TunnelState, close: CloseFrame | null): void {
    if (this.tunnel?.seq === tunnel.seq) this.tunnel = null;
    if (close !== null) closeWebSocketQuietly(tunnel.socket, close.code, close.reason);
    const streams = [...tunnel.streams.values()];
    for (const stream of streams) stream.fail();
    let browsers = 0;
    for (const browser of this.ctx.getWebSockets(BROWSER_TAG)) {
      const seq = this.browserMeta.get(browser)?.tunnelSeq ?? readTunnelSeq(browser);
      if (seq !== tunnel.seq) continue;
      browsers += 1;
      this.closeBrowser(browser, 1011, TUNNEL_CLOSED_REASON);
    }
    logger
      .withFields({
        closeCode: close?.code ?? null,
        closeReason: close?.reason ?? null,
        streams: streams.length,
        browserSockets: browsers,
      })
      .info('Preview tunnel ended');
  }
}
