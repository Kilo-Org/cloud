import { DurableObject } from 'cloudflare:workers';
import { isStalePastAlarm, shouldReplaceAlarm } from '@kilocode/worker-utils';
import { logger } from '../logger.js';
import { isValidPreviewPort } from '../preview/host.js';
import { readPreviewParentMarkers } from '../preview/socket-auth.js';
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
  nextUtsLivenessAlarm,
  revalidateUtsSocket,
  utsSocketAuthorizationExpired,
  utsSocketRecheckDue,
  utsSocketUncheckedGap,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
  type UtsSocketRevocationOutcome,
} from '../uts-socket-revocation.js';
import {
  BROWSER_TAG,
  TUNNEL_TAG,
  browserMessageFrame,
  browserStreamId,
  offeredProtocols,
  readBrowserAttachmentState,
  readTunnelSeq,
  streamTag,
  writeBrowserAttachment,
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
const UTS_LIVE_CHECK_TTL_MS = 1_000;
const UTS_LIVE_CHECK_MAX_ENTRIES = 128;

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
type BrowserSocketEntry = BrowserSocketAttachment & { stream: number };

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

function isPreviewSessionExpired(expiresAtMs: number | undefined, now = Date.now()): boolean {
  return expiresAtMs !== undefined && expiresAtMs <= now;
}

function nextBrowserDeadline(expiresAtMs: number | undefined, uts: UtsSocketLivenessState): number {
  let at = expiresAtMs ?? Infinity;
  const utsAlarm = nextUtsLivenessAlarm(uts);
  if (utsAlarm !== null) at = Math.min(at, utsAlarm);
  return at;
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
  private readonly utsChecks = new Map<string, Promise<UtsSocketRevocationOutcome>>();
  private readonly utsLiveChecks = new Map<string, number>();
  private utsCacheEpoch = 0;
  private armedAlarmAtMs: number | null = null;
  private alarmEpoch = 0;
  private alarmArmQueue: Promise<void> = Promise.resolve();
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
    this.alarmEpoch += 1;
    this.armedAlarmAtMs = null;
    const now = Date.now();
    const browsers: WebSocket[] = [];
    let utsDue = false;
    for (const socket of [...this.browsersByStream.values()]) {
      const entry = this.browserMeta.get(socket);
      if (entry === undefined) continue;
      if (socket.readyState !== WebSocket.OPEN || this.releasedBrowsers.has(socket)) continue;
      if (isPreviewSessionExpired(entry.expiresAtMs, now)) {
        this.onSocketClosed(socket, 1008, 'Preview session expired');
        continue;
      }
      const uts = entry.uts;
      if (
        uts.utsSid !== undefined &&
        (utsSocketAuthorizationExpired(uts, now) ||
          utsSocketUncheckedGap(uts, now) ||
          utsSocketRecheckDue(uts, now))
      )
        utsDue = true;
      browsers.push(socket);
    }
    // Staggered UTS sockets coalesce onto one revocation recheck when any is due,
    // while a stale tick with nothing due leaves healthy sockets untouched.
    await Promise.all(browsers.map(socket => this.browserMayRelay(socket, utsDue)));
    await this.armBrowserAlarm();
  }

  private nextBrowserAlarm(): number {
    let next = Infinity;
    for (const socket of this.browsersByStream.values()) {
      if (socket.readyState !== WebSocket.OPEN || this.releasedBrowsers.has(socket)) continue;
      const entry = this.browserMeta.get(socket);
      if (entry === undefined) continue;
      next = Math.min(next, nextBrowserDeadline(entry.expiresAtMs, entry.uts));
    }
    return next;
  }

  private armBrowserAlarm(candidateAt?: number): Promise<void> {
    const epoch = this.alarmEpoch;
    const run = this.alarmArmQueue.then(() => this.armBrowserAlarmNow(epoch, candidateAt));
    this.alarmArmQueue = run.catch(() => {});
    return run;
  }

  private async armBrowserAlarmNow(epoch: number, candidateAt?: number): Promise<void> {
    if (epoch !== this.alarmEpoch) return;
    const now = Date.now();
    let next: number;
    if (candidateAt === undefined) {
      next = this.nextBrowserAlarm();
    } else {
      if (
        this.armedAlarmAtMs !== null &&
        this.armedAlarmAtMs <= candidateAt &&
        !isStalePastAlarm(this.armedAlarmAtMs, now)
      )
        return;
      next = candidateAt;
    }
    if (!Number.isFinite(next)) return;
    if (
      this.armedAlarmAtMs !== null &&
      this.armedAlarmAtMs <= next &&
      !isStalePastAlarm(this.armedAlarmAtMs, now)
    )
      return;
    const existing = await this.ctx.storage.getAlarm();
    if (epoch !== this.alarmEpoch) return;
    if (existing !== null && isStalePastAlarm(existing, now)) {
      next = Math.min(next, this.nextBrowserAlarm());
      if (!Number.isFinite(next)) return;
    }
    if (existing !== null && !shouldReplaceAlarm(existing, next, now)) {
      this.armedAlarmAtMs = existing;
      return;
    }
    await this.ctx.storage.setAlarm(next);
    if (epoch === this.alarmEpoch) this.armedAlarmAtMs = next;
  }

  private checkUtsRecord(record: UtsSocketRecord): Promise<UtsSocketRevocationOutcome> {
    const key = `${record.sub}\0${record.sid}\0${record.issuedAt}\0${record.kid ?? ''}\0${record.org ?? ''}`;
    const existing = this.utsChecks.get(key);
    if (existing !== undefined) return existing;
    const now = Date.now();
    const liveSince = this.utsLiveChecks.get(key);
    if (liveSince !== undefined) {
      if (now >= liveSince && now - liveSince < UTS_LIVE_CHECK_TTL_MS) {
        return Promise.resolve('live');
      }
      this.utsLiveChecks.delete(key);
    }
    const epoch = this.utsCacheEpoch;
    const pending: Promise<UtsSocketRevocationOutcome> = checkUtsSocketRevocation(
      this.env,
      promise => this.ctx.waitUntil(promise),
      record
    ).then(
      outcome => {
        if (this.utsChecks.get(key) === pending) this.utsChecks.delete(key);
        if (outcome === 'live') {
          if (epoch === this.utsCacheEpoch) this.rememberLiveCheck(key, now);
        } else if (epoch === this.utsCacheEpoch) {
          this.utsLiveChecks.delete(key);
        }
        return outcome;
      },
      error => {
        if (this.utsChecks.get(key) === pending) this.utsChecks.delete(key);
        if (epoch === this.utsCacheEpoch) this.utsLiveChecks.delete(key);
        throw error;
      }
    );
    this.utsChecks.set(key, pending);
    return pending;
  }

  private rememberLiveCheck(key: string, startedAtMs: number): void {
    this.utsLiveChecks.delete(key);
    while (this.utsLiveChecks.size >= UTS_LIVE_CHECK_MAX_ENTRIES) {
      const oldest = this.utsLiveChecks.keys().next();
      if (oldest.done === true) break;
      this.utsLiveChecks.delete(oldest.value);
    }
    this.utsLiveChecks.set(key, startedAtMs);
  }

  private clearUtsCheckCache(): void {
    this.utsCacheEpoch += 1;
    this.utsChecks.clear();
    this.utsLiveChecks.clear();
  }

  private persistBrowserUtsPatch(
    socket: WebSocket,
    entry: BrowserSocketEntry,
    patch: Pick<UtsSocketLivenessState, 'utsRevocationCheckedAt'>
  ): void {
    entry.uts = { ...entry.uts, ...patch };
    writeBrowserAttachment(socket, entry);
  }

  private async browserMayRelay(socket: WebSocket, forceUtsRecheck = false): Promise<boolean> {
    if (socket.readyState !== WebSocket.OPEN || this.releasedBrowsers.has(socket)) return false;
    const entry = this.browserMeta.get(socket);
    if (entry === undefined) return false;
    const now = Date.now();
    if (isPreviewSessionExpired(entry.expiresAtMs, now)) {
      this.onSocketClosed(socket, 1008, 'Preview session expired');
      return false;
    }
    const uts = entry.uts;
    if (uts.utsSid === undefined) return true;
    if (
      !forceUtsRecheck &&
      !utsSocketAuthorizationExpired(uts, now) &&
      !utsSocketUncheckedGap(uts, now) &&
      !utsSocketRecheckDue(uts, now)
    )
      return true;
    const live = await revalidateUtsSocket(
      socket,
      uts,
      record => this.checkUtsRecord(record),
      (code, reason) => this.onSocketClosed(socket, code, reason),
      {
        force: forceUtsRecheck,
        persist: patch => this.persistBrowserUtsPatch(socket, entry, patch),
      }
    );
    return live;
  }

  /** Socket tags and attachments are the only state that survives hibernation. */
  private restoreAfterWake(): void {
    this.clearUtsCheckCache();
    let highest = 0;
    let browsers = 0;
    const invalidBrowsers: Array<{
      socket: WebSocket;
      stream: number | null;
      tunnelSeq: number | null;
    }> = [];
    for (const socket of this.ctx.getWebSockets()) {
      const tags = this.ctx.getTags(socket);
      if (tags.includes(TUNNEL_TAG)) {
        const state = readBrowserAttachmentState(socket);
        if (!state.valid) continue;
        const attachment = state.attachment;
        highest = Math.max(highest, attachment.tunnelSeq);
        if (socket.readyState !== WebSocket.OPEN) continue;
        if (this.tunnel === null || attachment.tunnelSeq > this.tunnel.seq)
          this.tunnel = new TunnelState(socket, attachment.tunnelSeq);
        continue;
      }
      if (!tags.includes(BROWSER_TAG)) continue;
      const state = readBrowserAttachmentState(socket);
      const tunnelSeq = state.valid ? state.attachment.tunnelSeq : state.tunnelSeq;
      if (tunnelSeq !== null) highest = Math.max(highest, tunnelSeq);
      if (socket.readyState !== WebSocket.OPEN) {
        // A closing browser socket gave its slot back before the wake.
        this.releasedBrowsers.add(socket);
        continue;
      }
      browsers += 1;
      const stream = browserStreamId(tags);
      if (state.valid && stream !== null) {
        this.rememberBrowser(socket, stream, state.attachment);
        continue;
      }
      invalidBrowsers.push({ socket, stream, tunnelSeq });
    }
    this.nextTunnelSeq = highest + 1;
    this.webSocketSlots.restore(browsers);
    for (const { socket, stream, tunnelSeq } of invalidBrowsers) {
      const tunnel =
        tunnelSeq !== null && this.tunnel !== null && this.tunnel.seq === tunnelSeq
          ? this.tunnel
          : null;
      if (stream === null) this.closeBrowser(socket, 1008, 'Session expired');
      else this.finishBrowserStream(socket, stream, tunnel, 1008, 'Session expired');
    }
  }

  private rememberBrowser(
    socket: WebSocket,
    stream: number,
    attachment: BrowserSocketAttachment
  ): void {
    this.browserMeta.set(socket, { stream, ...attachment });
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
    const expiryHeader = request.headers.get(PREVIEW_MARKER_EXPIRES_HEADER);
    const expiresAtMs = expiryHeader === null ? undefined : Number(expiryHeader);
    if (
      expiresAtMs !== undefined &&
      (!Number.isSafeInteger(expiresAtMs) || isPreviewSessionExpired(expiresAtMs))
    ) {
      return previewTunnelFailureResponse('expired');
    }
    return request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
      ? this.proxyWebSocket(request, target, expiresAtMs)
      : this.proxyHttp(request, target, expiresAtMs);
  }

  private async proxyHttp(
    request: Request,
    target: OpenTarget,
    expiresAtMs: number | undefined
  ): Promise<Response> {
    const parent = readPreviewParentMarkers(request.headers);
    const method = request.method;
    const prepared = prepareOpenFrame({ type: 'open', stream: 0, open: { ...target, method } });
    if (!prepared.ok) return previewTunnelFailureResponse(prepared.failure);
    const acquired = await this.httpSlots.acquire();
    if (isPreviewSessionExpired(expiresAtMs)) {
      if (acquired) this.httpSlots.release();
      return previewTunnelFailureResponse('expired');
    }
    if (!acquired) return previewTunnelFailureResponse('busy');
    let release: (() => void) | null = () => this.httpSlots.release();
    try {
      const pipeline = new RequestBodyPipeline(request.body);
      const opened = await this.openStream(
        tunnel =>
          new HttpTunnelStream(this.nextHttpStreamId(tunnel), tunnel, method, {
            expiresAtMs,
            onExpired: () => pipeline.abort(),
            ...(parent === null
              ? {}
              : {
                  authorization: {
                    record: parent,
                    check: (record: UtsSocketRecord) => this.checkUtsRecord(record),
                  },
                }),
          }),
        prepared.encoded,
        {
          attach: stream => pipeline.attach(stream),
          acknowledged: () => pipeline.acknowledged(),
          detach: () => pipeline.detach(),
          abort: () => pipeline.abort(),
        },
        expiresAtMs
      );
      if (!opened.ok) {
        if (isPreviewSessionExpired(expiresAtMs)) return previewTunnelFailureResponse('expired');
        return previewTunnelFailureResponse(opened.failure);
      }
      const stream = opened.stream;
      stream.adoptSlot(release);
      release = null;
      stream.startHeadBackstop(this.limits.headBackstopMs);
      const head = await stream.headResult();
      if (head.ok) return head.response;
      if (isPreviewSessionExpired(expiresAtMs)) return previewTunnelFailureResponse('expired');
      return previewTunnelFailureResponse(head.failure);
    } finally {
      release?.();
    }
  }

  private async proxyWebSocket(
    request: Request,
    target: OpenTarget,
    expiresAtMs: number | undefined
  ): Promise<Response> {
    const parent = readPreviewParentMarkers(request.headers);
    const protocols = offeredProtocols(request.headers.get('Sec-WebSocket-Protocol'));
    const prepared = prepareOpenFrame({
      type: 'ws_open',
      stream: 0,
      open: { ...target, protocols },
    });
    if (!prepared.ok) return previewTunnelFailureResponse(prepared.failure);
    if (!(await this.webSocketSlots.acquire())) return previewTunnelFailureResponse('busy');
    let release: (() => void) | null = () => this.webSocketSlots.release();
    let closeAcceptedBrowser: ((code?: number, reason?: string) => void) | undefined;
    let candidateAlarmAt: number | undefined;
    try {
      const opened = await this.openStream(
        tunnel => {
          const id = this.nextWebSocketId(tunnel);
          return new WebSocketTunnelStream(id, tunnel, {
            offered: protocols,
            accept: protocol => {
              const pair = new WebSocketPair();
              const socket = pair[1];
              this.ctx.acceptWebSocket(socket, [BROWSER_TAG, streamTag(id)]);
              release = null;
              closeAcceptedBrowser = (code = 1011, reason = 'Preview upgrade failed') =>
                this.onSocketClosed(socket, code, reason);
              const attachment = writeTunnelSeq(socket, tunnel.seq, expiresAtMs, parent);
              this.rememberBrowser(socket, id, attachment);
              candidateAlarmAt = nextBrowserDeadline(attachment.expiresAtMs, attachment.uts);
              const headers = new Headers();
              if (protocol !== '') headers.set('Sec-WebSocket-Protocol', protocol);
              return new Response(null, { status: 101, webSocket: pair[0], headers });
            },
          });
        },
        prepared.encoded,
        undefined,
        expiresAtMs
      );
      if (!opened.ok) return previewTunnelFailureResponse(opened.failure);
      opened.stream.startAcceptBackstop(this.limits.acceptBackstopMs);
      const result = await opened.stream.opened();
      if (!result.ok) {
        closeAcceptedBrowser?.();
        return previewTunnelFailureResponse(result.failure);
      }
      if (expiresAtMs !== undefined || parent !== null) {
        if (isPreviewSessionExpired(expiresAtMs)) {
          closeAcceptedBrowser?.(1008, 'Preview session expired');
          return previewTunnelFailureResponse('expired');
        }
        try {
          if (candidateAlarmAt === undefined) await this.armBrowserAlarm();
          else if (Number.isFinite(candidateAlarmAt)) await this.armBrowserAlarm(candidateAlarmAt);
        } catch (error) {
          closeAcceptedBrowser?.();
          logger
            .withFields({ error: error instanceof Error ? error.name : typeof error })
            .error('Failed to arm the preview browser liveness alarm');
          return previewTunnelFailureResponse('unavailable');
        }
        if (isPreviewSessionExpired(expiresAtMs)) {
          closeAcceptedBrowser?.(1008, 'Preview session expired');
          return previewTunnelFailureResponse('expired');
        }
      }
      return result.response;
    } catch (error) {
      closeAcceptedBrowser?.();
      throw error;
    } finally {
      release?.();
    }
  }

  /**
   * Sends the open and waits for the wrapper's acknowledgement. A tunnel that
   * sent no frame since the open is dead: the DO closes it, asks for a new one
   * and tries once more. A tunnel that sent other frames is alive but slow, so
   * the stream goes on and its head or accept backstop bounds the wait. An
   * expired session returns before an open frame is sent.
   */
  private async openStream<S extends TunnelStream>(
    create: (tunnel: TunnelState) => S,
    encodedOpen: Uint8Array,
    pipeline?: OpenStreamPipeline<S>,
    expiresAtMs?: number
  ): Promise<Opened<S>> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const wait = await this.currentOrDemandedTunnel();
      if (isPreviewSessionExpired(expiresAtMs)) {
        pipeline?.abort();
        return { ok: false, failure: 'expired' };
      }
      if (!wait.ok) {
        pipeline?.abort();
        return { ok: false, failure: wait.reason };
      }
      const tunnel = wait.tunnel;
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
      const outcome = await stream.ack.wait(this.limits.ackTimeoutMs);
      if (outcome === 'acked') {
        pipeline?.acknowledged();
        return { ok: true, stream };
      }
      if (outcome === 'failed') {
        pipeline?.abort();
        return { ok: false, failure: 'unavailable' };
      }
      if (outcome === 'timeout' && tunnel.framesReceived > heard) {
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
    this.clearUtsCheckCache();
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
