import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as PreviewTunnelProtocol from '../shared/preview-tunnel-protocol.js';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const protocolSpies = vi.hoisted(() => ({
  encodeCalls: [] as Array<{ type: string }>,
  decodeCalls: 0,
}));

vi.mock('../shared/preview-tunnel-protocol.js', async importOriginal => {
  const actual = await importOriginal<typeof PreviewTunnelProtocol>();
  return {
    ...actual,
    encodePreviewTunnelFrame: (frame: PreviewTunnelFrame) => {
      protocolSpies.encodeCalls.push(frame);
      return actual.encodePreviewTunnelFrame(frame);
    },
    decodeWorkerTunnelFrame: (message: ArrayBuffer | ArrayBufferView) => {
      protocolSpies.decodeCalls += 1;
      return actual.decodeWorkerTunnelFrame(message);
    },
  };
});

import type { Env } from '../types.js';
import { PREVIEW_REQUEST_TOO_LARGE_TEXT } from './failures.js';
import {
  decodeWorkerTunnelFrame,
  decodeWrapperTunnelFrame,
  encodePreviewTunnelFrame,
  PREVIEW_TUNNEL_JSON_MAX_BYTES,
  type PreviewTunnelFrame,
} from '../shared/preview-tunnel-protocol.js';
import { BROWSER_TAG, TUNNEL_TAG } from './browser-sockets.js';
import { PreviewTunnel } from './preview-tunnel-do.js';

const STREAM = 0x8000_0000;

class FakeSocket {
  static OPEN = 1;
  readonly sent: Array<string | Uint8Array> = [];
  readyState = 1;
  deserializeCalls = 0;
  serializeCalls = 0;
  private attachment: unknown = null;

  constructor(readonly tags: readonly string[]) {}

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  serializeAttachment(value: unknown): void {
    this.serializeCalls += 1;
    this.attachment = value;
  }

  deserializeAttachment(): unknown {
    this.deserializeCalls += 1;
    return this.attachment;
  }
}

class FakeContext {
  readonly id = { name: 'sbx_test:alloc_test' };
  getWebSocketsCalls = 0;
  getTagsCalls = 0;

  constructor(private readonly sockets: Array<{ socket: FakeSocket; tags: readonly string[] }>) {}

  getWebSockets(tag?: string): WebSocket[] {
    this.getWebSocketsCalls += 1;
    return this.sockets
      .filter(entry => tag === undefined || entry.tags.includes(tag))
      .map(entry => entry.socket as unknown as WebSocket);
  }

  getTags(socket: WebSocket): string[] {
    this.getTagsCalls += 1;
    return [...(this.sockets.find(entry => (entry.socket as unknown) === socket)?.tags ?? [])];
  }

  waitUntil(promise: Promise<unknown>): void {
    void promise;
  }
}

function setup(
  options: {
    expiresAtMs?: number;
    browserAttachment?: Record<string, unknown>;
    browserReadyState?: number;
  } = {}
) {
  const tunnel = new FakeSocket([TUNNEL_TAG]);
  tunnel.serializeAttachment({ tunnelSeq: 7 });
  const browser = new FakeSocket([BROWSER_TAG, `ws:${STREAM}`]);
  browser.serializeAttachment(
    options.browserAttachment ?? { tunnelSeq: 7, expiresAtMs: options.expiresAtMs }
  );
  if (options.browserReadyState !== undefined) browser.readyState = options.browserReadyState;
  const ctx = new FakeContext([
    { socket: tunnel, tags: tunnel.tags },
    { socket: browser, tags: browser.tags },
  ]);
  const instance = new PreviewTunnel(ctx as unknown as DurableObjectState, {} as Env);
  tunnel.deserializeCalls = 0;
  browser.deserializeCalls = 0;
  ctx.getWebSocketsCalls = 0;
  ctx.getTagsCalls = 0;
  return { instance, tunnel, browser, ctx };
}

function binaryFrame(bytes: number[]): { encoded: Uint8Array; message: ArrayBuffer } {
  const encoded = encodePreviewTunnelFrame({
    type: 'ws_binary',
    stream: STREAM,
    bytes: new Uint8Array(bytes),
  });
  return { encoded, message: encoded.slice().buffer as ArrayBuffer };
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeSocket);
  protocolSpies.encodeCalls.length = 0;
  protocolSpies.decodeCalls = 0;
});

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error('condition was not met');
}

function previewRequest(body: string | null): Request {
  const headers = new Headers({
    'x-kilo-preview-port': '3000',
    'x-kilo-preview-allocation': 'alloc_test',
    'content-type': 'text/plain',
  });
  return new Request('https://preview.test/api', {
    method: body === null ? 'GET' : 'POST',
    ...(body === null ? {} : { body }),
    headers,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PreviewTunnel relay hot path', () => {
  it('relays binary frames without per-frame lookups, attachment reads, or payload copies', async () => {
    const { instance, tunnel, browser, ctx } = setup();
    const { message } = binaryFrame([1, 2, 3]);

    await instance.webSocketMessage(tunnel as unknown as WebSocket, message);

    expect(browser.sent).toHaveLength(1);
    const sent = browser.sent[0];
    expect(sent).toBeInstanceOf(Uint8Array);
    const bytes = sent as Uint8Array;
    // The decoded subarray is sent as-is: same buffer as the tunnel message.
    expect(bytes.buffer).toBe(message);
    expect(bytes.byteOffset).toBe(5);
    expect([...bytes]).toEqual([1, 2, 3]);
    expect(ctx.getTagsCalls).toBe(0);
    expect(ctx.getWebSocketsCalls).toBe(0);
    expect(tunnel.deserializeCalls).toBe(0);
    expect(browser.deserializeCalls).toBe(0);

    tunnel.sent.length = 0;
    const reply = new Uint8Array([4, 5, 6]).buffer;
    await instance.webSocketMessage(browser as unknown as WebSocket, reply);

    expect(tunnel.sent).toHaveLength(1);
    const decoded = decodeWorkerTunnelFrame(tunnel.sent[0] as Uint8Array);
    expect(decoded.ok && decoded.frame).toMatchObject({ type: 'ws_binary', stream: STREAM });
    expect(ctx.getTagsCalls).toBe(0);
    expect(ctx.getWebSocketsCalls).toBe(0);
    expect(tunnel.deserializeCalls).toBe(0);
    expect(browser.deserializeCalls).toBe(0);
  });

  it('relays UTS-backed browser frames from cached liveness during the recheck interval', async () => {
    const now = Date.now();
    const { instance, tunnel, browser, ctx } = setup({
      browserAttachment: {
        tunnelSeq: 7,
        utsSid: '00000000-0000-4000-8000-000000000000',
        utsSub: 'user_1',
        utsIssuedAt: Math.floor(now / 1000),
        utsAuthorizedAt: now,
        utsRevocationCheckedAt: now,
      },
    });
    const { message } = binaryFrame([7]);

    await instance.webSocketMessage(tunnel as unknown as WebSocket, message);

    expect(browser.sent).toHaveLength(1);
    expect([...(browser.sent[0] as Uint8Array)]).toEqual([7]);
    expect(ctx.getTagsCalls).toBe(0);
    expect(ctx.getWebSocketsCalls).toBe(0);
    expect(tunnel.deserializeCalls).toBe(0);
    expect(browser.deserializeCalls).toBe(0);
  });

  it('closes an expired browser from cached metadata with the existing close reason', async () => {
    const { instance, tunnel, browser, ctx } = setup({ expiresAtMs: Date.now() - 1 });
    const close = vi.spyOn(browser, 'close');
    const { message } = binaryFrame([1]);

    await instance.webSocketMessage(tunnel as unknown as WebSocket, message);

    expect(browser.sent).toHaveLength(0);
    expect(close).toHaveBeenCalledWith(1008, 'Preview session expired');
    expect(ctx.getWebSocketsCalls).toBe(0);
    expect(browser.deserializeCalls).toBe(0);
  });

  it('drops a late frame from a replaced tunnel without disturbing the current tunnel', async () => {
    const oldTunnel = new FakeSocket([TUNNEL_TAG]);
    oldTunnel.serializeAttachment({ tunnelSeq: 3 });
    const tunnel = new FakeSocket([TUNNEL_TAG]);
    tunnel.serializeAttachment({ tunnelSeq: 7 });
    const browser = new FakeSocket([BROWSER_TAG, `ws:${STREAM}`]);
    browser.serializeAttachment({ tunnelSeq: 7 });
    const ctx = new FakeContext([
      { socket: oldTunnel, tags: oldTunnel.tags },
      { socket: tunnel, tags: tunnel.tags },
      { socket: browser, tags: browser.tags },
    ]);
    const instance = new PreviewTunnel(ctx as unknown as DurableObjectState, {} as Env);
    oldTunnel.deserializeCalls = 0;
    tunnel.deserializeCalls = 0;
    browser.deserializeCalls = 0;
    ctx.getWebSocketsCalls = 0;
    ctx.getTagsCalls = 0;

    const { message } = binaryFrame([9]);
    await instance.webSocketMessage(oldTunnel as unknown as WebSocket, message);
    expect(browser.sent).toHaveLength(0);

    await instance.webSocketMessage(tunnel as unknown as WebSocket, message);
    expect(browser.sent).toHaveLength(1);
    expect(tunnel.deserializeCalls).toBe(0);
    expect(browser.deserializeCalls).toBe(0);
    expect(ctx.getTagsCalls).toBe(0);
    expect(ctx.getWebSocketsCalls).toBe(0);
  });

  it('drops a late frame for a browser socket that closed before wake without dropping the tunnel', async () => {
    const { instance, tunnel, browser, ctx } = setup({ browserReadyState: 3 });
    const tunnelClose = vi.spyOn(tunnel, 'close');
    const { message } = binaryFrame([9]);

    await instance.webSocketMessage(tunnel as unknown as WebSocket, message);

    expect(browser.sent).toHaveLength(0);
    expect(tunnelClose).not.toHaveBeenCalled();
    expect(tunnel.readyState).toBe(1);
    expect(ctx.getWebSocketsCalls).toBe(1);
  });
});

describe('PreviewTunnel open preparation', () => {
  it('encodes an open once and pipelines HTTP body and end before acknowledgement', async () => {
    const { instance, tunnel } = setup();
    const pending = instance.fetch(previewRequest('hello'));
    await waitFor(() => tunnel.sent.length >= 3);

    const open = tunnel.sent[0] as Uint8Array;
    expect(open[0]).toBe(1);
    const stream = new DataView(open.buffer, open.byteOffset).getUint32(1);
    expect(JSON.parse(new TextDecoder().decode(open.subarray(5)))).toMatchObject({
      port: 3000,
      method: 'POST',
      path: '/api',
    });
    expect(tunnel.sent).toHaveLength(3);
    expect(decodeWrapperTunnelFrame(tunnel.sent[1] as Uint8Array)).toEqual({
      ok: true,
      frame: { type: 'data', stream, bytes: new TextEncoder().encode('hello') },
    });
    expect(decodeWrapperTunnelFrame(tunnel.sent[2] as Uint8Array)).toEqual({
      ok: true,
      frame: { type: 'end', stream },
    });
    expect(protocolSpies.encodeCalls.filter(frame => frame.type === 'open')).toHaveLength(1);
    expect(protocolSpies.decodeCalls).toBe(0);

    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'credit', stream, bytes: 0 }).buffer as ArrayBuffer
    );
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({
        type: 'head',
        stream,
        head: { status: 200, headers: [] },
      }).buffer as ArrayBuffer
    );
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'end', stream }).buffer as ArrayBuffer
    );
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
  });

  it('rejects an expired HTTP tunnel request before opening a stream', async () => {
    const { instance, tunnel } = setup();
    const request = new Request('https://preview.test/api', {
      headers: {
        'x-kilo-preview-port': '3000',
        'x-kilo-preview-allocation': 'alloc_test',
        'x-kilo-preview-expires-at': String(Date.now() - 1),
      },
    });

    const response = await instance.fetch(request);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Preview session expired');
    expect(tunnel.sent).toHaveLength(0);
  });

  it('returns 401 and resets the tunnel stream when the preview expires before headers', async () => {
    vi.useFakeTimers();
    try {
      const { instance, tunnel } = setup();
      const expiresAtMs = Date.now() + 1000;
      const request = new Request('https://preview.test/api', {
        headers: {
          'x-kilo-preview-port': '3000',
          'x-kilo-preview-allocation': 'alloc_test',
          'x-kilo-preview-expires-at': String(expiresAtMs),
        },
      });
      const pending = instance.fetch(request);
      for (let i = 0; i < 20 && tunnel.sent.length === 0; i += 1) await Promise.resolve();
      const open = tunnel.sent[0] as Uint8Array;
      const stream = new DataView(open.buffer, open.byteOffset).getUint32(1);
      await vi.advanceTimersByTimeAsync(1000);
      const response = await pending;
      expect(response.status).toBe(401);
      await expect(response.text()).resolves.toBe('Preview session expired');
      const frames = tunnel.sent.map(raw => {
        try {
          return decodeWrapperTunnelFrame(raw as Uint8Array);
        } catch {
          return { ok: false as const };
        }
      });
      expect(frames).toContainEqual(
        expect.objectContaining({
          ok: true,
          frame: expect.objectContaining({ type: 'reset', stream, code: 'cancelled' }),
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('terminates an HTTP tunnel stream when the preview credential expires', async () => {
    vi.useFakeTimers();
    try {
      const { instance, tunnel } = setup();
      const expiresAtMs = Date.now() + 1000;
      const request = new Request('https://preview.test/api', {
        headers: {
          'x-kilo-preview-port': '3000',
          'x-kilo-preview-allocation': 'alloc_test',
          'x-kilo-preview-expires-at': String(expiresAtMs),
        },
      });
      const pending = instance.fetch(request);
      for (let i = 0; i < 20 && tunnel.sent.length === 0; i += 1) await Promise.resolve();
      const open = tunnel.sent[0] as Uint8Array;
      const stream = new DataView(open.buffer, open.byteOffset).getUint32(1);
      await instance.webSocketMessage(
        tunnel as unknown as WebSocket,
        encodePreviewTunnelFrame({
          type: 'head',
          stream,
          head: { status: 200, headers: [] },
        }).buffer as ArrayBuffer
      );
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      const response = await pending;
      expect(response.status).toBe(200);
      await instance.webSocketMessage(
        tunnel as unknown as WebSocket,
        encodePreviewTunnelFrame({
          type: 'data',
          stream,
          bytes: new TextEncoder().encode('first'),
        }).buffer as ArrayBuffer
      );
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toBe('first');
      const next = reader.read();
      const rejected = expect(next).rejects.toThrow('Preview session expired');
      await vi.advanceTimersByTimeAsync(1000);
      await rejected;
      await vi.advanceTimersByTimeAsync(0);
      const frames = tunnel.sent.map(raw => {
        try {
          return decodeWrapperTunnelFrame(raw as Uint8Array);
        } catch {
          return { ok: false as const };
        }
      });
      expect(frames).toContainEqual(
        expect.objectContaining({
          ok: true,
          frame: expect.objectContaining({ type: 'reset', stream, code: 'cancelled' }),
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports request_too_large before an invalid open payload', async () => {
    const { instance, tunnel } = setup();
    const request = new Request('https://preview.test/', {
      method: 'ABCDEFGHIJKLMNOPQ',
      headers: {
        'x-kilo-preview-port': '3000',
        'x-kilo-preview-allocation': 'alloc_test',
        'x-large': 'x'.repeat(PREVIEW_TUNNEL_JSON_MAX_BYTES),
      },
    });

    const response = await instance.fetch(request);

    expect(response.status).toBe(431);
    expect(await response.text()).toBe(PREVIEW_REQUEST_TOO_LARGE_TEXT);
    expect(tunnel.sent).toHaveLength(0);
  });
});
