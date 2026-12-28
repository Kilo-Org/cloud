import { describe, expect, it } from 'bun:test';
import {
  PREVIEW_TUNNEL_WS_ID_BASE,
  encodePreviewTunnelFrame,
  type PreviewTunnelFrame,
} from '../../../src/shared/preview-tunnel-protocol.js';
import {
  HttpWrapperStream,
  PREVIEW_SOCKET_MAX_BUFFERED_BYTES,
  PREVIEW_TUNNEL_MAX_BUFFERED_BYTES,
  PREVIEW_TUNNEL_MAX_DOWNSTREAM_BUFFERED_BYTES,
  PREVIEW_TUNNEL_MAX_HTTP_BUFFERED_BYTES,
  WebSocketWrapperStream,
  reserveDownstream,
} from './preview-tunnel-streams.js';

const STREAM = PREVIEW_TUNNEL_WS_ID_BASE + 1;

/** A dev server socket whose state and unread bytes the test controls. */
class DevServerSocket extends EventTarget {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  protocol = '';
  sendFails = false;
  received: unknown[] = [];
  closeCode: number | null = null;
  terminated = false;

  send(data: unknown): void {
    if (this.sendFails) throw new Error('socket is broken');
    this.received.push(data);
  }

  close(code: number): void {
    this.closeCode = code;
  }

  terminate(): void {
    this.terminated = true;
  }
}

/** `streams` holds the open streams of the tunnel that this stream shares. */
async function openStream(streams = new Map<number, WebSocketWrapperStream>(), id = STREAM) {
  const socket = new DevServerSocket();
  const sent: PreviewTunnelFrame[] = [];
  const finished: number[] = [];
  const tunnel = { bufferedBytes: 0 };
  const stream = new WebSocketWrapperStream(
    id,
    { port: 3000, path: '/hmr', headers: [], protocols: [] },
    {
      send: frame => {
        sent.push(frame);
        return true;
      },
      bufferedBytes: () => tunnel.bufferedBytes,
      reserveDownstream: (bytes, requester) =>
        reserveDownstream(streams.values(), bytes, requester),
      finish: ended => {
        streams.delete(ended);
        finished.push(ended);
      },
    },
    {
      fetch: async () => ({ ok: false, reason: 'invalid' }),
      openSocket: async () => ({ ok: true, value: socket as unknown as WebSocket }),
    }
  );
  streams.set(id, stream);
  await stream.start();
  sent.length = 0;
  return { socket, sent, finished, tunnel, stream };
}

describe('preview HTTP stream on a tunnel that does not drain', () => {
  async function respond(buffered: { beforeHead: number; afterHead: number }) {
    const sent: PreviewTunnelFrame[] = [];
    const finished: number[] = [];
    let bufferedBytes = buffered.beforeHead;
    const stream = new HttpWrapperStream(
      1,
      { port: 3000, method: 'GET', path: '/', headers: [] },
      {
        send: frame => {
          sent.push(frame);
          if (frame.type === 'head') bufferedBytes = buffered.afterHead;
          return true;
        },
        bufferedBytes: () => bufferedBytes,
        reserveDownstream: () => undefined,
        finish: id => finished.push(id),
      },
      {
        fetch: async () => ({ ok: true, value: new Response('body') }),
        openSocket: async () => ({ ok: false, reason: 'invalid' }),
      }
    );
    await stream.start();
    return { sent, finished };
  }

  it('relays a response while the tunnel has room', async () => {
    const { sent, finished } = await respond({ beforeHead: 0, afterHead: 0 });
    expect(sent.map(frame => frame.type)).toEqual(['head', 'data', 'end']);
    expect(finished).toEqual([1]);
  });

  it('resets instead of sending a head or a body frame over the HTTP bound', async () => {
    const full = PREVIEW_TUNNEL_MAX_HTTP_BUFFERED_BYTES;
    const head = await respond({ beforeHead: full, afterHead: full });
    expect(head.sent).toEqual([{ type: 'reset', stream: 1, code: 'busy' }]);
    expect(head.finished).toEqual([1]);

    const body = await respond({ beforeHead: 0, afterHead: full });
    expect(body.sent).toMatchObject([{ type: 'head' }, { type: 'reset', code: 'bad_response' }]);
    expect(body.finished).toEqual([1]);
  });
});

describe('preview WebSocket stream', () => {
  it('ends only its own stream when the dev server socket refuses a message', async () => {
    const { socket, sent, finished, stream } = await openStream();
    socket.sendFails = true;

    expect(stream.onFrame({ type: 'ws_text', stream: STREAM, text: 'hi' })).toBeNull();
    expect(sent).toMatchObject([{ type: 'ws_close', stream: STREAM, code: 1011 }]);
    expect(finished).toEqual([STREAM]);
  });

  it('drops a message for a closing socket and still relays the close', async () => {
    const { socket, sent, finished, stream } = await openStream();
    socket.readyState = WebSocket.CLOSING;

    expect(
      stream.onFrame({ type: 'ws_binary', stream: STREAM, bytes: new Uint8Array([1]) })
    ).toBeNull();
    expect(socket.received).toEqual([]);
    expect(sent).toEqual([]);

    socket.dispatchEvent(Object.assign(new Event('close'), { code: 4000, reason: 'app closed' }));
    expect(sent).toEqual([{ type: 'ws_close', stream: STREAM, code: 4000, reason: 'app closed' }]);
    expect(finished).toEqual([STREAM]);
  });

  it('closes the stream when the dev server does not read its messages', async () => {
    const { socket, sent, finished, stream } = await openStream();
    socket.bufferedAmount = PREVIEW_SOCKET_MAX_BUFFERED_BYTES - 2;
    stream.onFrame({ type: 'ws_text', stream: STREAM, text: 'ok' });
    expect(socket.received).toEqual(['ok']);
    expect(finished).toEqual([]);

    stream.onFrame({ type: 'ws_text', stream: STREAM, text: 'too' });
    expect(socket.received).toEqual(['ok']);
    expect(socket.closeCode).toBe(1013);
    expect(sent).toMatchObject([{ type: 'ws_close', stream: STREAM, code: 1013 }]);
    expect(finished).toEqual([STREAM]);
  });

  it('closes only the slowest dev server when all sockets together hold too much', async () => {
    const streams = new Map<number, WebSocketWrapperStream>();
    const slowCount =
      PREVIEW_TUNNEL_MAX_DOWNSTREAM_BUFFERED_BYTES / PREVIEW_SOCKET_MAX_BUFFERED_BYTES;
    const slow = [];
    for (let index = 0; index < slowCount; index += 1) {
      const opened = await openStream(streams, STREAM + 1 + index);
      opened.socket.bufferedAmount = PREVIEW_SOCKET_MAX_BUFFERED_BYTES - 1;
      slow.push(opened);
    }
    const [slowest, ...others] = slow;
    slowest.socket.bufferedAmount = PREVIEW_SOCKET_MAX_BUFFERED_BYTES;
    const healthy = await openStream(streams);

    // The seven other sockets leave seven bytes of room.
    healthy.stream.onFrame({ type: 'ws_text', stream: STREAM, text: '1234567' });
    expect(slowest.finished).toEqual([]);

    healthy.stream.onFrame({ type: 'ws_text', stream: STREAM, text: '12345678' });
    expect(healthy.socket.received).toEqual(['1234567', '12345678']);
    expect(healthy.finished).toEqual([]);
    expect(slowest.sent).toMatchObject([{ type: 'ws_close', code: 1013 }]);
    expect(slowest.socket.closeCode).toBe(1013);
    expect(slowest.socket.terminated).toBe(true);
    expect(others.flatMap(other => other.finished)).toEqual([]);
  });

  it('does not close healthy peers when closing the requesting stream already frees enough budget', async () => {
    const streams = new Map<number, WebSocketWrapperStream>();
    const peerBuffer = Math.floor(PREVIEW_SOCKET_MAX_BUFFERED_BYTES / 2);
    const peerCount = PREVIEW_TUNNEL_MAX_DOWNSTREAM_BUFFERED_BYTES / peerBuffer;
    const peers = [];
    for (let index = 0; index < peerCount; index += 1) {
      const opened = await openStream(streams, STREAM + 1 + index);
      opened.socket.bufferedAmount = peerBuffer;
      peers.push(opened);
    }
    const requester = await openStream(streams, STREAM + 1 + peerCount);
    requester.socket.bufferedAmount = PREVIEW_SOCKET_MAX_BUFFERED_BYTES - 1024;

    // Requester passes the per-socket cap and sorts slowest; closing it drops both its buffer and the message bytes.
    requester.stream.onFrame({ type: 'ws_text', stream: STREAM + 1 + peerCount, text: '12345678' });
    expect(requester.finished).toEqual([STREAM + 1 + peerCount]);
    expect(peers.flatMap(peer => peer.finished)).toEqual([]);
  });

  it('closes the stream when the tunnel does not drain', async () => {
    const { socket, sent, finished, tunnel } = await openStream();
    const frame: PreviewTunnelFrame = { type: 'ws_text', stream: STREAM, text: 'ok' };
    tunnel.bufferedBytes =
      PREVIEW_TUNNEL_MAX_BUFFERED_BYTES - encodePreviewTunnelFrame(frame).byteLength;
    socket.dispatchEvent(new MessageEvent('message', { data: 'ok' }));
    expect(sent).toEqual([frame]);

    // One byte more than the room that is left.
    socket.dispatchEvent(new MessageEvent('message', { data: 'ok!' }));
    expect(sent.slice(1)).toMatchObject([{ type: 'ws_close', stream: STREAM, code: 1013 }]);
    expect(socket.closeCode).toBe(1013);
    expect(finished).toEqual([STREAM]);
  });
});
