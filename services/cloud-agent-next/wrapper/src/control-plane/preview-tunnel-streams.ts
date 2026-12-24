import {
  PREVIEW_TUNNEL_FRAME_HEADER_BYTES,
  PREVIEW_TUNNEL_JSON_MAX_BYTES,
  PREVIEW_TUNNEL_MAX_HTTP_STREAMS,
  PREVIEW_TUNNEL_WINDOW_BYTES,
  PREVIEW_TUNNEL_WS_MESSAGE_MAX_BYTES,
  PreviewTunnelFrameTooLargeError,
  previewResponseHasNoBody,
  type PreviewTunnelFrame,
  type PreviewTunnelOpen,
  type PreviewTunnelResetCode,
  type PreviewTunnelWebSocketOpen,
} from '../../../src/shared/preview-tunnel-protocol.js';
import { CreditGate, InboundBody, pumpBody } from '../../../src/shared/preview-tunnel-stream.js';
import {
  closeWebSocketQuietly,
  sendableCloseCode,
  sendableCloseReason,
} from '../../../src/shared/websocket-close.js';
import type { PreviewForwarder, PreviewForwardFailure } from './preview-forwarder.js';

/**
 * The wrapper end of one tunnel stream. The tunnel acknowledges the open
 * before `start`, so the Durable Object knows the tunnel is alive while the
 * loopback connect runs.
 */

/** Messages one dev server socket can leave unread before its stream closes. */
export const PREVIEW_SOCKET_MAX_BUFFERED_BYTES = 4 * PREVIEW_TUNNEL_WS_MESSAGE_MAX_BYTES;
/** Messages all dev server sockets of one tunnel can leave unread together. */
export const PREVIEW_TUNNEL_MAX_DOWNSTREAM_BUFFERED_BYTES = 32 * 1024 * 1024;
/**
 * Unsent tunnel bytes an HTTP head or body frame can reach: one full head and
 * one full credit window for each stream. Frames of streams that already ended
 * count too, so a stream that would go over the bound resets.
 */
export const PREVIEW_TUNNEL_MAX_HTTP_BUFFERED_BYTES =
  PREVIEW_TUNNEL_MAX_HTTP_STREAMS * (PREVIEW_TUNNEL_JSON_MAX_BYTES + PREVIEW_TUNNEL_WINDOW_BYTES);
/**
 * Unsent tunnel bytes a WebSocket message can reach. HTTP stops below it, so
 * HTTP traffic alone always leaves room for WebSocket messages.
 */
export const PREVIEW_TUNNEL_MAX_BUFFERED_BYTES =
  PREVIEW_TUNNEL_MAX_HTTP_BUFFERED_BYTES + PREVIEW_SOCKET_MAX_BUFFERED_BYTES;

/** Whether a frame with this payload keeps the unsent tunnel bytes within `maxBytes`. */
function fitsTunnel(port: TunnelStreamPort, payloadBytes: number, maxBytes: number): boolean {
  return port.bufferedBytes() + PREVIEW_TUNNEL_FRAME_HEADER_BYTES + payloadBytes <= maxBytes;
}

/** What a stream needs from its tunnel. `send` is false when the tunnel is gone. */
export type TunnelStreamPort = {
  send(frame: PreviewTunnelFrame): boolean;
  /** Bytes accepted by `send` that the tunnel socket has not written out yet. */
  bufferedBytes(): number;
  /** Makes room for `bytes` more to a dev server socket; it can close slow streams. */
  reserveDownstream(bytes: number, requester?: WebSocketWrapperStream): void;
  /** The stream is over; the tunnel forgets its id. */
  finish(id: number): void;
};

export type WrapperTunnelStream = {
  readonly id: number;
  start(): Promise<void>;
  /** A frame from the Durable Object; a string is a violation that closes the tunnel. */
  onFrame(frame: PreviewTunnelFrame): string | null;
  /** The tunnel closed. */
  fail(): void;
};

function resetCode(failure: PreviewForwardFailure): PreviewTunnelResetCode {
  return failure === 'invalid' ? 'protocol' : failure;
}

/** The head header list; `Headers` iteration joins `set-cookie`, so it goes one by one. */
function headerList(headers: Headers): [string, string][] {
  const list: [string, string][] = [];
  for (const [name, value] of headers) {
    if (name.toLowerCase() !== 'set-cookie') list.push([name, value]);
  }
  for (const cookie of headers.getSetCookie()) list.push(['set-cookie', cookie]);
  return list;
}

/**
 * One HTTP request. The request body arrives within the wrapper's credit and
 * waits in an `InboundBody` until the loopback fetch reads it. The response
 * body goes out within the Durable Object's credit.
 */
export class HttpWrapperStream implements WrapperTunnelStream {
  private readonly abort = new AbortController();
  private readonly gate = new CreditGate();
  private readonly requestBody: InboundBody;
  private done = false;

  constructor(
    readonly id: number,
    private readonly open: PreviewTunnelOpen,
    private readonly port: TunnelStreamPort,
    private readonly forwarder: PreviewForwarder
  ) {
    this.requestBody = new InboundBody({
      onConsumed: bytes => {
        if (!this.done) this.port.send({ type: 'credit', stream: this.id, bytes });
      },
      onCancel: () => undefined,
    });
  }

  async start(): Promise<void> {
    const result = await this.forwarder.fetch({
      port: this.open.port,
      method: this.open.method,
      path: this.open.path,
      headers: new Headers(this.open.headers),
      body: this.requestBody.stream,
      signal: this.abort.signal,
    });
    if (this.done) {
      if (result.ok) void result.value.body?.cancel().catch(() => undefined);
      return;
    }
    if (!result.ok) return this.reset(resetCode(result.reason));
    await this.respond(result.value);
  }

  onFrame(frame: PreviewTunnelFrame): string | null {
    switch (frame.type) {
      case 'data':
        return this.requestBody.push(frame.bytes)
          ? null
          : 'Preview request data is over the credit';
      case 'end':
        this.requestBody.end();
        return null;
      case 'credit':
        return this.gate.grant(frame.bytes) ? null : 'Preview response credit is over the window';
      case 'reset':
        this.finish();
        return null;
      default:
        return 'Preview tunnel frame does not match an HTTP stream';
    }
  }

  fail(): void {
    this.finish();
  }

  private async respond(response: Response): Promise<void> {
    const body = previewResponseHasNoBody(this.open.method, response.status) ? null : response.body;
    if (response.status < 200 || response.status > 599) {
      void response.body?.cancel().catch(() => undefined);
      return this.reset('bad_response');
    }
    if (
      !fitsTunnel(this.port, PREVIEW_TUNNEL_JSON_MAX_BYTES, PREVIEW_TUNNEL_MAX_HTTP_BUFFERED_BYTES)
    ) {
      void response.body?.cancel().catch(() => undefined);
      return this.reset('busy');
    }
    const head = { status: response.status, headers: headerList(response.headers) };
    try {
      if (!this.port.send({ type: 'head', stream: this.id, head })) return this.finish();
    } catch (error) {
      if (!(error instanceof PreviewTunnelFrameTooLargeError)) throw error;
      void response.body?.cancel().catch(() => undefined);
      return this.reset('bad_response');
    }
    if (body !== null) {
      try {
        await pumpBody(body, this.gate, bytes => {
          if (!fitsTunnel(this.port, bytes.byteLength, PREVIEW_TUNNEL_MAX_HTTP_BUFFERED_BYTES)) {
            throw new Error('Preview tunnel is too slow');
          }
          if (!this.port.send({ type: 'data', stream: this.id, bytes })) {
            throw new Error('Preview tunnel closed');
          }
        });
      } catch {
        // The stream ended first, or the dev server broke the body.
        if (!this.done) this.reset('bad_response');
        return;
      }
    } else {
      void response.body?.cancel().catch(() => undefined);
    }
    if (this.done) return;
    this.port.send({ type: 'end', stream: this.id });
    this.finish();
  }

  private reset(code: PreviewTunnelResetCode): void {
    if (this.done) return;
    this.port.send({ type: 'reset', stream: this.id, code });
    this.finish();
  }

  private finish(): void {
    if (this.done) return;
    this.done = true;
    const closed = new Error('Preview stream closed');
    this.abort.abort(closed);
    this.requestBody.fail(closed);
    this.gate.fail(closed);
    this.port.finish(this.id);
  }
}

/**
 * Closes the slowest dev server streams until `bytes` more fit the bound of the
 * tunnel, so stuck dev servers never cost a stream that keeps up.
 */
export function reserveDownstream(
  streams: Iterable<WrapperTunnelStream>,
  bytes: number,
  requester?: WebSocketWrapperStream
): void {
  const slow: WebSocketWrapperStream[] = [];
  let total = bytes;
  for (const stream of streams) {
    if (!(stream instanceof WebSocketWrapperStream) || stream.downstreamBufferedBytes === 0) {
      continue;
    }
    slow.push(stream);
    total += stream.downstreamBufferedBytes;
  }
  if (total <= PREVIEW_TUNNEL_MAX_DOWNSTREAM_BUFFERED_BYTES) return;
  slow.sort((a, b) => b.downstreamBufferedBytes - a.downstreamBufferedBytes);
  for (const stream of slow) {
    if (total <= PREVIEW_TUNNEL_MAX_DOWNSTREAM_BUFFERED_BYTES) return;
    total -= stream.downstreamBufferedBytes;
    if (stream === requester) {
      total -= bytes;
    }
    stream.closeSlowServer();
  }
}

/**
 * One WebSocket. Messages pass both ways without credit, as on the Containers
 * path. A side that does not keep up closes the stream instead of growing the
 * wrapper's memory.
 */
export class WebSocketWrapperStream implements WrapperTunnelStream {
  private socket: WebSocket | null = null;
  private done = false;

  constructor(
    readonly id: number,
    private readonly open: PreviewTunnelWebSocketOpen,
    private readonly port: TunnelStreamPort,
    private readonly forwarder: PreviewForwarder
  ) {}

  async start(): Promise<void> {
    const result = await this.forwarder.openSocket({
      port: this.open.port,
      path: this.open.path,
      headers: new Headers(this.open.headers),
      protocols: this.open.protocols,
    });
    if (this.done) {
      if (result.ok) closeWebSocketQuietly(result.value, 1001, '');
      return;
    }
    if (!result.ok) {
      this.port.send({ type: 'reset', stream: this.id, code: resetCode(result.reason) });
      return this.finish();
    }
    const socket = result.value;
    this.socket = socket;
    socket.addEventListener('message', event => this.relayUp(event.data as string | ArrayBuffer));
    socket.addEventListener('close', event => {
      if (this.done) return;
      this.port.send({
        type: 'ws_close',
        stream: this.id,
        code: sendableCloseCode(event.code),
        reason: sendableCloseReason(event.reason),
      });
      this.finish();
    });
    this.port.send({ type: 'ws_accept', stream: this.id, protocol: socket.protocol });
  }

  onFrame(frame: PreviewTunnelFrame): string | null {
    const socket = this.socket;
    if (frame.type === 'reset') {
      this.finish();
      return null;
    }
    if (socket === null) return 'Preview tunnel frame came before the WebSocket accept';
    switch (frame.type) {
      case 'ws_text':
        this.relayDown(socket, frame.text, Buffer.byteLength(frame.text));
        return null;
      case 'ws_binary':
        // The codec decoded it from the ArrayBuffer of the tunnel message.
        this.relayDown(socket, frame.bytes as Uint8Array<ArrayBuffer>, frame.bytes.byteLength);
        return null;
      case 'ws_close':
        this.finish(frame.code, frame.reason);
        return null;
      default:
        return 'Preview tunnel frame does not match a WebSocket stream';
    }
  }

  fail(): void {
    this.finish(1001, 'Preview tunnel closed');
  }

  /** Message bytes that the dev server has not read yet. */
  get downstreamBufferedBytes(): number {
    return this.done || this.socket === null ? 0 : this.socket.bufferedAmount;
  }

  /** Ends the stream of a dev server that does not read, and drops its unread messages. */
  closeSlowServer(): void {
    const socket = this.socket;
    this.closeBoth(1013, 'Preview server is too slow');
    // A close waits for the unread messages, so only Bun's `terminate` frees them.
    if (socket && 'terminate' in socket && typeof socket.terminate === 'function') {
      (socket.terminate as () => void)();
    }
  }

  private relayDown(
    socket: WebSocket,
    data: string | Uint8Array<ArrayBuffer>,
    bytes: number
  ): void {
    // A closing socket reports its end through its own close event.
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount + bytes > PREVIEW_SOCKET_MAX_BUFFERED_BYTES) {
      this.closeSlowServer();
      return;
    }
    this.port.reserveDownstream(bytes, this);
    if (this.done) return;
    try {
      socket.send(data);
    } catch {
      this.closeBoth(1011, 'Preview server connection failed');
    }
  }

  private relayUp(data: string | ArrayBuffer): void {
    if (this.done) return;
    const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
    if (!fitsTunnel(this.port, bytes, PREVIEW_TUNNEL_MAX_BUFFERED_BYTES)) {
      this.closeBoth(1013, 'Preview client is too slow');
      return;
    }
    const frame: PreviewTunnelFrame =
      typeof data === 'string'
        ? { type: 'ws_text', stream: this.id, text: data }
        : { type: 'ws_binary', stream: this.id, bytes: new Uint8Array(data) };
    try {
      this.port.send(frame);
    } catch (error) {
      if (!(error instanceof PreviewTunnelFrameTooLargeError)) throw error;
      this.closeBoth(1009, 'Preview message is too large');
    }
  }

  /** Ends the stream for the browser and the dev server with the same close. */
  private closeBoth(code: number, reason: string): void {
    this.port.send({ type: 'ws_close', stream: this.id, code, reason });
    this.finish(code, reason);
  }

  private finish(code = 1000, reason = ''): void {
    if (this.done) return;
    this.done = true;
    if (this.socket !== null) closeWebSocketQuietly(this.socket, code, reason);
    this.port.finish(this.id);
  }
}
