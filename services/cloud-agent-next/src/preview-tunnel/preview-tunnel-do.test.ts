import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as PreviewTunnelProtocol from '../shared/preview-tunnel-protocol.js';
import type * as UtsSocketRevocation from '../uts-socket-revocation.js';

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

const utsSpies = vi.hoisted(() => ({ check: vi.fn() }));

vi.mock('../uts-socket-revocation.js', async importOriginal => {
  const actual = await importOriginal<typeof UtsSocketRevocation>();
  return {
    ...actual,
    checkUtsSocketRevocation: (...args: Parameters<typeof actual.checkUtsSocketRevocation>) =>
      utsSpies.check(...args),
  };
});

import { orgMembershipRevocationKey } from '@kilocode/uts-contracts';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import type { Env } from '../types.js';
import { PREVIEW_REQUEST_TOO_LARGE_TEXT } from './failures.js';
import {
  decodeWorkerTunnelFrame,
  decodeWrapperTunnelFrame,
  encodePreviewTunnelFrame,
  PREVIEW_TUNNEL_JSON_MAX_BYTES,
  type PreviewTunnelFrame,
} from '../shared/preview-tunnel-protocol.js';
import { setPreviewParentMarkers } from '../preview/socket-auth.js';
import { PREVIEW_MARKER_EXPIRES_HEADER } from '../shared/preview-headers.js';
import { UTS_SOCKET_RECHECK_INTERVAL_MS } from '../uts-socket-revocation.js';
import { BROWSER_TAG, TUNNEL_TAG } from './browser-sockets.js';
import { PreviewTunnel } from './preview-tunnel-do.js';
import { TunnelState } from './tunnel-state.js';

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
  getAlarmCalls = 0;
  setAlarmCalls = 0;
  alarm: number | null = null;
  readonly storage = {
    getAlarm: async (): Promise<number | null> => {
      this.getAlarmCalls += 1;
      return this.alarm;
    },
    setAlarm: async (at: number | Date): Promise<void> => {
      this.setAlarmCalls += 1;
      this.alarm = typeof at === 'number' ? at : at.getTime();
    },
  };

  constructor(private readonly sockets: Array<{ socket: FakeSocket; tags: readonly string[] }>) {}

  getWebSockets(tag?: string): WebSocket[] {
    this.getWebSocketsCalls += 1;
    return this.sockets
      .filter(entry => tag === undefined || entry.tags.includes(tag))
      .map(entry => entry.socket as unknown as WebSocket);
  }

  acceptWebSocket(socket: WebSocket, tags: readonly string[] = []): void {
    this.sockets.push({ socket: socket as unknown as FakeSocket, tags });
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
  ctx.getAlarmCalls = 0;
  ctx.setAlarmCalls = 0;
  return { instance, tunnel, browser, ctx };
}

const ALARM_BASE = 1_900_000_000_000;
const UTS_SID_ONE = '00000000-0000-4000-8000-000000000001';
const UTS_SID_TWO = '00000000-0000-4000-8000-000000000002';

function browserSocket(stream: number, attachment: Record<string, unknown>): FakeSocket {
  const socket = new FakeSocket([BROWSER_TAG, `ws:${stream}`]);
  socket.serializeAttachment({ tunnelSeq: 7, ...attachment });
  return socket;
}

function utsAttachment(sid: string, checkedAt: number): Record<string, unknown> {
  return {
    expiresAtMs: ALARM_BASE + 100_000,
    utsSid: sid,
    utsSub: 'user_1',
    utsIssuedAt: Math.floor(ALARM_BASE / 1000),
    utsAuthorizedAt: ALARM_BASE,
    utsRevocationCheckedAt: checkedAt,
  };
}

function setupWithBrowsers(browsers: FakeSocket[]) {
  const tunnel = new FakeSocket([TUNNEL_TAG]);
  tunnel.serializeAttachment({ tunnelSeq: 7 });
  const ctx = new FakeContext([
    { socket: tunnel, tags: tunnel.tags },
    ...browsers.map(socket => ({ socket, tags: socket.tags })),
  ]);
  const instance = new PreviewTunnel(ctx as unknown as DurableObjectState, {} as Env);
  tunnel.deserializeCalls = 0;
  tunnel.serializeCalls = 0;
  for (const browser of browsers) {
    browser.deserializeCalls = 0;
    browser.serializeCalls = 0;
  }
  ctx.getWebSocketsCalls = 0;
  ctx.getTagsCalls = 0;
  ctx.getAlarmCalls = 0;
  ctx.setAlarmCalls = 0;
  ctx.alarm = null;
  return { instance, tunnel, browsers, ctx };
}

function wakeWithBrowsers(browsers: FakeSocket[]) {
  const tunnel = new FakeSocket([TUNNEL_TAG]);
  tunnel.serializeAttachment({ tunnelSeq: 7 });
  const ctx = new FakeContext([
    { socket: tunnel, tags: tunnel.tags },
    ...browsers.map(socket => ({ socket, tags: socket.tags })),
  ]);
  const closes = browsers.map(browser => vi.spyOn(browser, 'close'));
  const instance = new PreviewTunnel(ctx as unknown as DurableObjectState, {} as Env);
  return { instance, tunnel, browsers, ctx, closes };
}

function tunnelFrames(tunnel: FakeSocket): PreviewTunnelFrame[] {
  return tunnel.sent.map(frame => {
    const decoded = decodeWorkerTunnelFrame(frame as Uint8Array);
    if (!decoded.ok)
      throw new Error(
        `unexpected tunnel frame violation: ${decoded.violation.code} ${decoded.violation.reason}`
      );
    return decoded.frame;
  });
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
  utsSpies.check.mockReset();
});

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error('condition was not met');
}

function previewRequest(body: string | null, extraHeaders: Record<string, string> = {}): Request {
  const headers = new Headers({
    'x-kilo-preview-port': '3000',
    'x-kilo-preview-allocation': 'alloc_test',
    'content-type': 'text/plain',
    ...extraHeaders,
  });
  return new Request('https://preview.test/api', {
    method: body === null ? 'GET' : 'POST',
    ...(body === null ? {} : { body }),
    headers,
  });
}

function stalledRequestBody() {
  const cancel = vi.fn();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(source) {
      controller = source;
    },
    cancel,
  });
  return {
    body,
    cancel,
    enqueue: (bytes: Uint8Array) => controller.enqueue(bytes),
  };
}

function previewBodyRequest(body: ReadableStream<Uint8Array>): Request {
  const headers = new Headers({
    'x-kilo-preview-port': '3000',
    'x-kilo-preview-allocation': 'alloc_test',
    'content-type': 'text/plain',
  });
  return new Request('https://preview.test/api', {
    method: 'POST',
    body,
    headers,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

function openStreamId(tunnel: FakeSocket): number {
  const open = tunnel.sent[0] as Uint8Array;
  return new DataView(open.buffer, open.byteOffset).getUint32(1);
}

afterEach(() => {
  vi.useRealTimers();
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

  it('closes a browser with malformed persisted UTS liveness on wake instead of relaying', async () => {
    const now = Date.now();
    const browser = browserSocket(STREAM, {
      expiresAtMs: now + 100_000,
      utsSid: '00000000-0000-4000-8000-000000000000',
      utsIssuedAt: 'not-a-number',
    });
    const { instance, tunnel, closes } = wakeWithBrowsers([browser]);
    const { message } = binaryFrame([7]);

    await instance.webSocketMessage(tunnel as unknown as WebSocket, message);

    expect(browser.sent).toHaveLength(0);
    expect(closes[0]).toHaveBeenCalledWith(1008, 'Session expired');
    expect(browser.readyState).toBe(3);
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

  const malformedUtsCases: Array<[string, Record<string, unknown>]> = [
    [
      'a partial UTS identity without utsSid',
      {
        expiresAtMs: ALARM_BASE + 100_000,
        utsSub: 'user_1',
        utsIssuedAt: Math.floor(ALARM_BASE / 1000),
        utsAuthorizedAt: ALARM_BASE,
        utsRevocationCheckedAt: ALARM_BASE,
      },
    ],
    [
      'an incomplete UTS identity without utsIssuedAt',
      {
        expiresAtMs: ALARM_BASE + 100_000,
        utsSid: UTS_SID_ONE,
        utsSub: 'user_1',
        utsAuthorizedAt: ALARM_BASE,
        utsRevocationCheckedAt: ALARM_BASE,
      },
    ],
    [
      'invalid UTS liveness metadata',
      {
        expiresAtMs: ALARM_BASE + 100_000,
        utsSid: UTS_SID_ONE,
        utsSub: 'user_1',
        utsIssuedAt: 'not-a-number',
        utsAuthorizedAt: ALARM_BASE,
        utsRevocationCheckedAt: ALARM_BASE,
      },
    ],
  ];
  it.each(malformedUtsCases)(
    'closes a browser with %s on wake without relaying',
    async (_label, attachment) => {
      vi.useFakeTimers();
      vi.setSystemTime(ALARM_BASE);
      const browser = browserSocket(STREAM, attachment);
      const { instance, tunnel, closes } = wakeWithBrowsers([browser]);

      expect(closes[0]).toHaveBeenCalledWith(1008, 'Session expired');
      expect(browser.readyState).toBe(3);
      expect(tunnelFrames(tunnel)).toContainEqual({
        type: 'ws_close',
        stream: STREAM,
        code: 1008,
        reason: 'Session expired',
      });

      const before = tunnel.sent.length;
      const { message } = binaryFrame([7]);
      await instance.webSocketMessage(tunnel as unknown as WebSocket, message);
      await instance.webSocketMessage(browser as unknown as WebSocket, message);
      expect(browser.sent).toHaveLength(0);
      expect(tunnel.sent).toHaveLength(before);
      expect(tunnel.readyState).toBe(FakeSocket.OPEN);
    }
  );

  it('closes a browser with malformed expiry on wake, releases its slot, and keeps the tunnel alive', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const browser = browserSocket(STREAM, { expiresAtMs: 'not-a-number' });
    const { instance, tunnel, closes } = wakeWithBrowsers([browser]);
    const limited = instance as unknown as {
      limits: {
        http: { capacity: number; maxWaiters: number; waitMs: number };
        webSocket: { capacity: number; maxWaiters: number; waitMs: number };
        ackTimeoutMs: number;
        connectWaitMs: number;
        headBackstopMs: number;
        acceptBackstopMs: number;
      };
      webSocketSlots: { inUse: number; acquire(): Promise<boolean> };
    };
    limited.limits = {
      ...limited.limits,
      webSocket: { capacity: 1, maxWaiters: 0, waitMs: 1 },
    };

    expect(closes[0]).toHaveBeenCalledWith(1008, 'Session expired');
    expect(browser.readyState).toBe(3);
    expect(tunnelFrames(tunnel)).toContainEqual({
      type: 'ws_close',
      stream: STREAM,
      code: 1008,
      reason: 'Session expired',
    });
    expect(limited.webSocketSlots.inUse).toBe(0);
    await expect(limited.webSocketSlots.acquire()).resolves.toBe(true);
    expect(limited.webSocketSlots.inUse).toBe(1);

    const before = tunnel.sent.length;
    const { message } = binaryFrame([4]);
    await instance.webSocketMessage(tunnel as unknown as WebSocket, message);
    expect(browser.sent).toHaveLength(0);
    expect(tunnel.sent).toHaveLength(before);
    expect(tunnel.readyState).toBe(FakeSocket.OPEN);
  });

  it('closes a browser with a malformed stream tag or sequence on wake and releases its slot', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const missingStream = new FakeSocket([BROWSER_TAG]);
    missingStream.serializeAttachment({ tunnelSeq: 7, expiresAtMs: ALARM_BASE + 100_000 });
    const invalidSequence = browserSocket(STREAM, { tunnelSeq: 'not-a-number' });
    const { instance, tunnel, closes } = wakeWithBrowsers([missingStream, invalidSequence]);
    const internal = instance as unknown as { webSocketSlots: { inUse: number } };

    expect(closes[0]).toHaveBeenCalledWith(1008, 'Session expired');
    expect(closes[1]).toHaveBeenCalledWith(1008, 'Session expired');
    expect(missingStream.readyState).toBe(3);
    expect(invalidSequence.readyState).toBe(3);
    expect(internal.webSocketSlots.inUse).toBe(0);
    expect(tunnelFrames(tunnel)).toHaveLength(0);
    expect(tunnel.readyState).toBe(FakeSocket.OPEN);
  });

  it('preserves legacy and older valid UTS sockets on wake and relays both directions', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const legacy = browserSocket(STREAM, {});
    const legacyWithExpiry = browserSocket(STREAM + 1, {
      expiresAtMs: ALARM_BASE + 100_000,
    });
    const olderUts = browserSocket(STREAM + 2, {
      utsSid: UTS_SID_ONE,
      utsSub: 'user_1',
      utsIssuedAt: Math.floor(ALARM_BASE / 1000),
    });
    const { instance, tunnel, closes } = wakeWithBrowsers([legacy, legacyWithExpiry, olderUts]);
    const internal = instance as unknown as { webSocketSlots: { inUse: number } };

    expect(internal.webSocketSlots.inUse).toBe(3);
    for (const close of closes) expect(close).not.toHaveBeenCalled();
    for (const browser of [legacy, legacyWithExpiry, olderUts]) {
      expect(browser.readyState).toBe(FakeSocket.OPEN);
    }

    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({
        type: 'ws_binary',
        stream: STREAM + 2,
        bytes: new Uint8Array([8]),
      }).buffer as ArrayBuffer
    );
    expect([...(olderUts.sent[0] as Uint8Array)]).toEqual([8]);

    const before = tunnel.sent.length;
    await instance.webSocketMessage(
      legacy as unknown as WebSocket,
      new Uint8Array([5]).buffer as ArrayBuffer
    );
    expect(tunnelFrames(tunnel).slice(before)).toContainEqual({
      type: 'ws_binary',
      stream: STREAM,
      bytes: new Uint8Array([5]),
    });
    expect(tunnel.readyState).toBe(FakeSocket.OPEN);
  });

  it('keeps valid expiry and UTS revocation alarms after closing a malformed neighbor on wake', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const malformed = browserSocket(STREAM, { expiresAtMs: 'not-a-number' });
    const expired = browserSocket(STREAM + 1, { expiresAtMs: ALARM_BASE - 1 });
    const healthy = browserSocket(STREAM + 2, { expiresAtMs: ALARM_BASE + 100_000 });
    const dueUts = browserSocket(
      STREAM + 3,
      utsAttachment(UTS_SID_ONE, ALARM_BASE - UTS_SOCKET_RECHECK_INTERVAL_MS)
    );
    const { instance, tunnel, closes } = wakeWithBrowsers([malformed, expired, healthy, dueUts]);
    utsSpies.check.mockResolvedValue('revoked');
    const internal = instance as unknown as { webSocketSlots: { inUse: number } };

    expect(closes[0]).toHaveBeenCalledWith(1008, 'Session expired');
    expect(internal.webSocketSlots.inUse).toBe(3);

    await instance.alarm();

    expect(utsSpies.check).toHaveBeenCalledTimes(1);
    expect(closes[1]).toHaveBeenCalledWith(1008, 'Preview session expired');
    expect(closes[3]).toHaveBeenCalledWith(1008, 'Session revoked');
    expect(closes[2]).not.toHaveBeenCalled();
    expect(healthy.readyState).toBe(FakeSocket.OPEN);
    expect(internal.webSocketSlots.inUse).toBe(1);
    expect(tunnel.readyState).toBe(FakeSocket.OPEN);
    expect(tunnelFrames(tunnel)).toContainEqual({
      type: 'ws_close',
      stream: STREAM + 1,
      code: 1008,
      reason: 'Preview session expired',
    });

    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({
        type: 'ws_binary',
        stream: STREAM + 2,
        bytes: new Uint8Array([6]),
      }).buffer as ArrayBuffer
    );
    expect([...(healthy.sent[0] as Uint8Array)]).toEqual([6]);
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

  it.each([
    ['a malformed expiry', 'not-a-number'],
    ['an already expired session', String(Date.now() - 1)],
  ])('rejects %s with 401 before opening a stream', async (_label, expires) => {
    const { instance, tunnel } = setup();
    const response = await instance.fetch(
      previewRequest(null, { [PREVIEW_MARKER_EXPIRES_HEADER]: expires })
    );

    expect(response.status).toBe(401);
    expect(await response.text()).toBe('Preview session expired');
    expect(tunnel.sent).toHaveLength(0);
  });

  it('returns 401 without opening a stream when the session expires during the tunnel wait', async () => {
    vi.useFakeTimers();
    const { instance, tunnel } = setup();
    let deliver!: (wait: { ok: true; tunnel: TunnelState }) => void;
    const waiting = new Promise<{ ok: true; tunnel: TunnelState }>(resolve => {
      deliver = resolve;
    });
    vi.spyOn(
      instance as unknown as {
        currentOrDemandedTunnel: () => Promise<{ ok: true; tunnel: TunnelState }>;
      },
      'currentOrDemandedTunnel'
    ).mockReturnValue(waiting);
    const request = previewRequest(null, {
      [PREVIEW_MARKER_EXPIRES_HEADER]: String(Date.now() + 1_000),
    });
    const pending = instance.fetch(request);
    await flushMicrotasks();

    vi.advanceTimersByTime(1_000);
    deliver({ ok: true, tunnel: new TunnelState(tunnel as unknown as WebSocket, 7) });
    const response = await pending;

    expect(response.status).toBe(401);
    expect(await response.text()).toBe('Preview session expired');
    expect(tunnel.sent).toHaveLength(0);
  });

  it('returns 401 for a WebSocket upgrade that expires during the tunnel wait', async () => {
    vi.useFakeTimers();
    const { instance, tunnel } = setup();
    let deliver!: (wait: { ok: true; tunnel: TunnelState }) => void;
    const waiting = new Promise<{ ok: true; tunnel: TunnelState }>(resolve => {
      deliver = resolve;
    });
    vi.spyOn(
      instance as unknown as {
        currentOrDemandedTunnel: () => Promise<{ ok: true; tunnel: TunnelState }>;
      },
      'currentOrDemandedTunnel'
    ).mockReturnValue(waiting);
    const request = previewRequest(null, {
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      [PREVIEW_MARKER_EXPIRES_HEADER]: String(Date.now() + 1_000),
    });
    const pending = instance.fetch(request);
    await flushMicrotasks();

    vi.advanceTimersByTime(1_000);
    deliver({ ok: true, tunnel: new TunnelState(tunnel as unknown as WebSocket, 7) });
    const response = await pending;

    expect(response.status).toBe(401);
    expect(await response.text()).toBe('Preview session expired');
    expect(tunnel.sent).toHaveLength(0);
  });

  it.each([
    ['HTTP', {}],
    ['WebSocket', { Upgrade: 'websocket', Connection: 'Upgrade' }],
  ] as const)(
    'returns 401 for a %s request when the session expires during a failed tunnel wait',
    async (_label, upgradeHeaders) => {
      vi.useFakeTimers();
      const { instance, tunnel } = setup();
      let deliver!: (wait: { ok: false; reason: 'unavailable' }) => void;
      const waiting = new Promise<{ ok: false; reason: 'unavailable' }>(resolve => {
        deliver = resolve;
      });
      vi.spyOn(
        instance as unknown as {
          currentOrDemandedTunnel: () => Promise<{ ok: false; reason: 'unavailable' }>;
        },
        'currentOrDemandedTunnel'
      ).mockReturnValue(waiting);
      const request = previewRequest(null, {
        ...upgradeHeaders,
        [PREVIEW_MARKER_EXPIRES_HEADER]: String(Date.now() + 1_000),
      });
      const pending = instance.fetch(request);
      await flushMicrotasks();

      vi.advanceTimersByTime(1_000);
      deliver({ ok: false, reason: 'unavailable' });
      const response = await pending;

      expect(response.status).toBe(401);
      expect(await response.text()).toBe('Preview session expired');
      expect(tunnel.sent).toHaveLength(0);
    }
  );

  it.each([
    { method: 'HEAD', status: 200 },
    { method: 'GET', status: 204 },
    { method: 'POST', status: 205 },
    { method: 'GET', status: 304 },
  ])(
    'releases bodyless $method $status slots immediately when the stub tunnel omits trailing end frames',
    async ({ method, status }) => {
      vi.useFakeTimers();
      const { instance, tunnel } = setup();
      const limited = instance as unknown as {
        limits: {
          http: { capacity: number; maxWaiters: number; waitMs: number };
          webSocket: { capacity: number; maxWaiters: number; waitMs: number };
          ackTimeoutMs: number;
          connectWaitMs: number;
          headBackstopMs: number;
          acceptBackstopMs: number;
        };
        tunnel: {
          streams: Map<number, unknown>;
          recent: { has(id: number): boolean };
        };
        httpSlots: { inUse: number };
      };
      limited.limits = {
        ...limited.limits,
        http: { capacity: 2, maxWaiters: 0, waitMs: 1 },
      };
      const headers = new Headers({
        'x-kilo-preview-port': '3000',
        'x-kilo-preview-allocation': 'alloc_test',
      });
      for (let index = 0; index < 4; index += 1) {
        const before = tunnel.sent.length;
        const pending = instance.fetch(
          new Request('https://preview.test/api', { method, headers })
        );
        await flushMicrotasks();
        const open = tunnel.sent
          .slice(before)
          .map(frame => decodeWorkerTunnelFrame(frame as Uint8Array))
          .find(decoded => decoded.ok && decoded.frame.type === 'open');
        if (open === undefined || !open.ok || open.frame.type !== 'open') {
          throw new Error(`expected an open frame for request ${index}`);
        }
        const stream = open.frame.stream;
        await instance.webSocketMessage(
          tunnel as unknown as WebSocket,
          encodePreviewTunnelFrame({
            type: 'head',
            stream,
            head: { status, headers: [] },
          }).buffer as ArrayBuffer
        );
        const response = await pending;
        expect(response.status).toBe(status);
        expect(response.body).toBeNull();
        expect(limited.tunnel.streams.has(stream)).toBe(false);
        expect(limited.tunnel.recent.has(stream)).toBe(true);
        expect(limited.httpSlots.inUse).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      }
      expect(limited.tunnel.streams.size).toBe(0);
      expect(limited.httpSlots.inUse).toBe(0);
    }
  );

  it('drops a compliant trailing end frame after a bodyless head without closing the tunnel', async () => {
    vi.useFakeTimers();
    const { instance, tunnel } = setup();
    const limited = instance as unknown as {
      tunnel: { streams: Map<number, unknown>; recent: { has(id: number): boolean } };
    };
    const pending = instance.fetch(
      new Request('https://preview.test/api', {
        method: 'HEAD',
        headers: {
          'x-kilo-preview-port': '3000',
          'x-kilo-preview-allocation': 'alloc_test',
        },
      })
    );
    await flushMicrotasks();
    const open = decodeWorkerTunnelFrame(tunnel.sent[0] as Uint8Array);
    if (!open.ok || open.frame.type !== 'open') throw new Error('expected an open frame');
    const stream = open.frame.stream;
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({
        type: 'head',
        stream,
        head: { status: 200, headers: [] },
      }).buffer as ArrayBuffer
    );
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(limited.tunnel.streams.has(stream)).toBe(false);
    expect(limited.tunnel.recent.has(stream)).toBe(true);

    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'end', stream }).buffer as ArrayBuffer
    );
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'credit', stream, bytes: 0 }).buffer as ArrayBuffer
    );
    expect(tunnel.readyState).toBe(1);
    expect(limited.tunnel.streams.size).toBe(0);
  });

  it('returns 401 and resets an opened stream when the session expires before the head', async () => {
    vi.useFakeTimers();
    const { instance, tunnel } = setup();
    const request = previewRequest(null, {
      [PREVIEW_MARKER_EXPIRES_HEADER]: String(Date.now() + 1_000),
    });
    const pending = instance.fetch(request);
    await flushMicrotasks();
    expect(tunnel.sent.length).toBeGreaterThan(0);
    const stream = openStreamId(tunnel);

    vi.advanceTimersByTime(1_000);
    const response = await pending;

    expect(response.status).toBe(401);
    expect(await response.text()).toBe('Preview session expired');
    const frames = tunnel.sent.slice(1).map(frame => decodeWrapperTunnelFrame(frame as Uint8Array));
    expect(frames).toContainEqual({
      ok: true,
      frame: { type: 'reset', stream, code: 'cancelled' },
    });
  });

  it('expires an active streaming response and keeps the tunnel alive for late frames', async () => {
    vi.useFakeTimers();
    const { instance, tunnel } = setup();
    const request = previewRequest(null, {
      [PREVIEW_MARKER_EXPIRES_HEADER]: String(Date.now() + 1_000),
    });
    const pending = instance.fetch(request);
    await flushMicrotasks();
    const stream = openStreamId(tunnel);

    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({
        type: 'head',
        stream,
        head: { status: 200, headers: [['content-type', 'text/event-stream']] },
      }).buffer as ArrayBuffer
    );
    const response = await pending;
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({
        type: 'data',
        stream,
        bytes: new TextEncoder().encode('a'),
      }).buffer as ArrayBuffer
    );
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('a');

    vi.advanceTimersByTime(1_000);

    await expect(reader.read()).rejects.toThrow('Preview session expired');
    const sent = tunnel.sent.slice(1).map(frame => decodeWrapperTunnelFrame(frame as Uint8Array));
    expect(sent).toContainEqual({
      ok: true,
      frame: { type: 'reset', stream, code: 'cancelled' },
    });

    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({
        type: 'data',
        stream,
        bytes: new Uint8Array([2]),
      }).buffer as ArrayBuffer
    );
    expect(tunnel.readyState).toBe(1);
  });

  it('cancels an active HTTP stream when the parent session is revoked', async () => {
    vi.useFakeTimers();
    utsSpies.check.mockResolvedValue('revoked');
    const { instance, tunnel } = setup();
    const headers = new Headers({
      'x-kilo-preview-port': '3000',
      'x-kilo-preview-allocation': 'alloc_test',
      [PREVIEW_MARKER_EXPIRES_HEADER]: String(Date.now() + 100_000),
    });
    setPreviewParentMarkers(headers, {
      sub: 'user_1',
      sid: UTS_SID_ONE,
      issuedAt: Math.floor(Date.now() / 1000),
    });
    const pending = instance.fetch(new Request('https://preview.test/api', { headers }));
    await flushMicrotasks();
    const stream = openStreamId(tunnel);

    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({
        type: 'head',
        stream,
        head: { status: 200, headers: [['content-type', 'text/event-stream']] },
      }).buffer as ArrayBuffer
    );
    const response = await pending;
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({
        type: 'data',
        stream,
        bytes: new TextEncoder().encode('a'),
      }).buffer as ArrayBuffer
    );
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('a');
    expect(utsSpies.check).not.toHaveBeenCalled();

    const next = reader.read();
    const rejection = expect(next).rejects.toThrow('Session revoked');
    await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
    await rejection;
    expect(utsSpies.check).toHaveBeenCalledTimes(1);
    const sent = tunnel.sent.slice(1).map(frame => decodeWrapperTunnelFrame(frame as Uint8Array));
    expect(sent).toContainEqual({
      ok: true,
      frame: { type: 'reset', stream, code: 'cancelled' },
    });
  });

  it('aborts a stalled upload body when the tunnel drops before the head', async () => {
    const { instance, tunnel } = setup();
    const { body, cancel } = stalledRequestBody();
    const pending = instance.fetch(previewBodyRequest(body));
    await flushMicrotasks();
    const stream = openStreamId(tunnel);
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'credit', stream, bytes: 0 }).buffer as ArrayBuffer
    );
    await flushMicrotasks();
    expect(body.locked).toBe(true);

    await instance.webSocketClose(tunnel as unknown as WebSocket, 1006, 'Tunnel dropped');
    const response = await pending;
    await flushMicrotasks();

    expect(response.status).toBe(503);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it('aborts a stalled upload body when the preview server resets the stream', async () => {
    const { instance, tunnel } = setup();
    const { body, cancel } = stalledRequestBody();
    const pending = instance.fetch(previewBodyRequest(body));
    await flushMicrotasks();
    const stream = openStreamId(tunnel);
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'credit', stream, bytes: 0 }).buffer as ArrayBuffer
    );
    await flushMicrotasks();
    expect(body.locked).toBe(true);

    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'reset', stream, code: 'cancelled' }).buffer as ArrayBuffer
    );
    const response = await pending;
    await flushMicrotasks();

    expect(response.status).toBe(503);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it('aborts a stalled upload body when the head backstop times out', async () => {
    vi.useFakeTimers();
    const { instance, tunnel } = setup();
    const limited = instance as unknown as { limits: { headBackstopMs: number } };
    limited.limits = { ...limited.limits, headBackstopMs: 50 };
    const { body, cancel } = stalledRequestBody();
    const pending = instance.fetch(previewBodyRequest(body));
    await flushMicrotasks();
    const stream = openStreamId(tunnel);
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'credit', stream, bytes: 0 }).buffer as ArrayBuffer
    );
    await flushMicrotasks();

    vi.advanceTimersByTime(50);
    const response = await pending;
    await flushMicrotasks();

    expect(response.status).toBe(504);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it('aborts a stalled upload body on a tunnel drop after the response ended', async () => {
    const { instance, tunnel } = setup();
    const { body, cancel } = stalledRequestBody();
    const pending = instance.fetch(previewBodyRequest(body));
    await flushMicrotasks();
    const stream = openStreamId(tunnel);
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'credit', stream, bytes: 0 }).buffer as ArrayBuffer
    );
    await flushMicrotasks();
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'head', stream, head: { status: 200, headers: [] } })
        .buffer as ArrayBuffer
    );
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'data', stream, bytes: new Uint8Array([97]) })
        .buffer as ArrayBuffer
    );
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'end', stream }).buffer as ArrayBuffer
    );
    const response = await pending;
    expect(response.status).toBe(200);
    expect(body.locked).toBe(true);

    await instance.webSocketClose(tunnel as unknown as WebSocket, 1006, 'Tunnel dropped');
    await flushMicrotasks();

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(await response.text()).toBe('a');
  });

  it('keeps a stalled upload alive when a dead tunnel is retried with a new stream', async () => {
    vi.useFakeTimers();
    const { instance, tunnel } = setup();
    const limited = instance as unknown as { limits: { ackTimeoutMs: number } };
    limited.limits = { ...limited.limits, ackTimeoutMs: 50 };
    const secondSocket = new FakeSocket([TUNNEL_TAG]);
    secondSocket.serializeAttachment({ tunnelSeq: 8 });
    const firstTunnel = new TunnelState(tunnel as unknown as WebSocket, 7);
    const secondTunnel = new TunnelState(secondSocket as unknown as WebSocket, 8);
    const tunnels = [firstTunnel, secondTunnel];
    vi.spyOn(
      instance as unknown as {
        currentOrDemandedTunnel: () => Promise<{ ok: true; tunnel: TunnelState }>;
      },
      'currentOrDemandedTunnel'
    ).mockImplementation(async () => {
      const next = tunnels.shift();
      if (next === undefined) throw new Error('unexpected tunnel demand');
      return { ok: true, tunnel: next };
    });
    const { body, cancel, enqueue } = stalledRequestBody();
    const pending = instance.fetch(previewBodyRequest(body));
    await flushMicrotasks();

    vi.advanceTimersByTime(50);
    await flushMicrotasks();
    expect(cancel).not.toHaveBeenCalled();
    const secondOpen = decodeWorkerTunnelFrame(secondSocket.sent[0] as Uint8Array);
    if (!secondOpen.ok || secondOpen.frame.type !== 'open') {
      throw new Error('expected a retried open frame');
    }
    const secondStream = secondOpen.frame.stream;
    (instance as unknown as { tunnel: TunnelState | null }).tunnel = secondTunnel;

    enqueue(new Uint8Array([7]));
    await flushMicrotasks();
    expect(cancel).not.toHaveBeenCalled();
    const retried = secondSocket.sent
      .slice(1)
      .map(frame => decodeWrapperTunnelFrame(frame as Uint8Array));
    expect(retried).toContainEqual({
      ok: true,
      frame: { type: 'data', stream: secondStream, bytes: new Uint8Array([7]) },
    });

    await instance.webSocketClose(secondSocket as unknown as WebSocket, 1006, 'Tunnel dropped');
    await flushMicrotasks();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect((await pending).status).toBe(503);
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

describe('PreviewTunnel browser liveness alarms', () => {
  it('arms an accepted browser from its cached deadline without attachment reads', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const accepted = new FakeSocket([]);
    const client = new FakeSocket([]);
    vi.stubGlobal(
      'WebSocketPair',
      class {
        0 = client;
        1 = accepted;
      }
    );
    vi.stubGlobal(
      'Response',
      class {
        readonly status: number;
        readonly headers: Headers;
        constructor(
          readonly body: unknown,
          init?: { status?: number; headers?: Headers; webSocket?: unknown }
        ) {
          this.status = init?.status ?? 200;
          this.headers = init?.headers ?? new Headers();
        }
      }
    );
    const { instance, tunnel, ctx } = setupWithBrowsers([]);
    const expiry = ALARM_BASE + 100_000;
    const headers = new Headers({
      'x-kilo-preview-port': '3000',
      'x-kilo-preview-allocation': 'alloc_test',
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      [PREVIEW_MARKER_EXPIRES_HEADER]: String(expiry),
    });
    setPreviewParentMarkers(headers, {
      sub: 'user_1',
      sid: UTS_SID_ONE,
      issuedAt: Math.floor(ALARM_BASE / 1000),
    });
    const pending = instance.fetch(new Request('https://preview.test/api', { headers }));
    await flushMicrotasks();
    const stream = openStreamId(tunnel);

    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'credit', stream, bytes: 0 }).buffer as ArrayBuffer
    );
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'ws_accept', stream, protocol: '' }).buffer as ArrayBuffer
    );
    const response = await pending;

    expect(response.status).toBe(101);
    expect(ctx.alarm).toBe(ALARM_BASE + UTS_SOCKET_RECHECK_INTERVAL_MS);
    expect(ctx.getAlarmCalls).toBe(1);
    expect(ctx.setAlarmCalls).toBe(1);
    // One tag lookup rejects the random stream id; arming itself scans no sockets.
    expect(ctx.getWebSocketsCalls).toBe(1);
    expect(ctx.getTagsCalls).toBe(0);
    expect(tunnel.deserializeCalls).toBe(0);
    expect(accepted.serializeCalls).toBe(1);
    expect(accepted.deserializeCalls).toBe(0);
  });

  it('keeps the earliest deadline when concurrent arm calls race on storage', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const early = ALARM_BASE + 10_000;
    const late = ALARM_BASE + 100_000;
    const { instance, ctx } = setupWithBrowsers([]);
    const gate = Promise.withResolvers<void>();
    const getAlarm = vi.spyOn(ctx.storage, 'getAlarm').mockImplementation(async () => {
      const snapshot = ctx.alarm;
      await gate.promise;
      return snapshot;
    });

    const first = instance['armBrowserAlarm'](early);
    await flushMicrotasks();
    const second = instance['armBrowserAlarm'](late);
    await flushMicrotasks();
    gate.resolve();
    await Promise.all([first, second]);

    expect(getAlarm).toHaveBeenCalledTimes(1);
    expect(ctx.setAlarmCalls).toBe(1);
    expect(ctx.alarm).toBe(early);
    expect(instance['armedAlarmAtMs']).toBe(early);
  });

  it('recomputes the earliest browser deadline when the stored alarm is stale', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const early = browserSocket(STREAM, { expiresAtMs: ALARM_BASE + 20_000 });
    const { instance, ctx } = setupWithBrowsers([early]);
    ctx.alarm = ALARM_BASE - 10 * 60_000;

    await instance['armBrowserAlarm'](ALARM_BASE + 100_000);

    expect(ctx.setAlarmCalls).toBe(1);
    expect(ctx.alarm).toBe(ALARM_BASE + 20_000);
  });

  it('only caches an armed alarm after storage.setAlarm succeeds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const browser = browserSocket(STREAM, utsAttachment(UTS_SID_ONE, ALARM_BASE));
    const { instance, ctx } = setupWithBrowsers([browser]);
    const deadline = ALARM_BASE + UTS_SOCKET_RECHECK_INTERVAL_MS;
    const setAlarm = vi
      .spyOn(ctx.storage, 'setAlarm')
      .mockRejectedValueOnce(new Error('alarm write failed'));

    await expect(instance['armBrowserAlarm'](deadline)).rejects.toThrow('alarm write failed');
    expect(instance['armedAlarmAtMs']).toBeNull();

    await instance['armBrowserAlarm'](deadline);

    expect(setAlarm).toHaveBeenCalledTimes(2);
    expect(ctx.getAlarmCalls).toBe(2);
    expect(ctx.alarm).toBe(deadline);
    expect(instance['armedAlarmAtMs']).toBe(deadline);
  });

  it('coalesces staggered UTS browser sockets onto one alarm tick without deserializing attachments', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const due = browserSocket(
      STREAM,
      utsAttachment(UTS_SID_ONE, ALARM_BASE - UTS_SOCKET_RECHECK_INTERVAL_MS)
    );
    const staggered = browserSocket(STREAM + 1, utsAttachment(UTS_SID_TWO, ALARM_BASE - 10_000));
    const { instance, browsers, ctx } = setupWithBrowsers([due, staggered]);
    utsSpies.check.mockResolvedValue('live');

    await instance.alarm();

    expect(utsSpies.check).toHaveBeenCalledTimes(2);
    expect(ctx.getWebSocketsCalls).toBe(0);
    expect(due.deserializeCalls).toBe(0);
    expect(staggered.deserializeCalls).toBe(0);
    expect(due.serializeCalls).toBe(1);
    expect(staggered.serializeCalls).toBe(1);
    for (const browser of browsers) {
      expect(
        (browser as unknown as { attachment: Record<string, unknown> }).attachment
      ).toMatchObject({ utsRevocationCheckedAt: ALARM_BASE });
    }
    expect(ctx.setAlarmCalls).toBe(1);
    expect(ctx.alarm).toBe(ALARM_BASE + UTS_SOCKET_RECHECK_INTERVAL_MS);
  });

  it('does not recheck UTS sockets when the alarm only expires a session', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const expired = browserSocket(STREAM, { expiresAtMs: ALARM_BASE - 1 });
    const healthy = browserSocket(STREAM + 1, utsAttachment(UTS_SID_ONE, ALARM_BASE - 10_000));
    const { instance, ctx } = setupWithBrowsers([expired, healthy]);
    const close = vi.spyOn(expired, 'close');

    await instance.alarm();

    expect(utsSpies.check).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith(1008, 'Preview session expired');
    expect(healthy.deserializeCalls).toBe(0);
    expect(healthy.serializeCalls).toBe(0);
    expect(ctx.getWebSocketsCalls).toBe(0);
  });

  it('does not force UTS rechecks on a stale alarm tick when nothing is due', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const healthy = browserSocket(STREAM, utsAttachment(UTS_SID_ONE, ALARM_BASE - 10_000));
    const { instance, ctx } = setupWithBrowsers([healthy]);

    await instance.alarm();

    expect(utsSpies.check).not.toHaveBeenCalled();
    expect(healthy.deserializeCalls).toBe(0);
    expect(healthy.serializeCalls).toBe(0);
    expect(ctx.alarm).toBe(ALARM_BASE + UTS_SOCKET_RECHECK_INTERVAL_MS - 10_000);
    expect(ctx.setAlarmCalls).toBe(1);
  });

  it('deduplicates in-flight revocation checks and reuses a confirmed live result briefly', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const shared = utsAttachment(UTS_SID_ONE, ALARM_BASE - UTS_SOCKET_RECHECK_INTERVAL_MS);
    const first = browserSocket(STREAM, shared);
    const second = browserSocket(STREAM + 1, shared);
    const { instance } = setupWithBrowsers([first, second]);
    const deferred = Promise.withResolvers<'live'>();
    utsSpies.check.mockReturnValue(deferred.promise);

    const alarm = instance.alarm();
    await flushMicrotasks();
    expect(utsSpies.check).toHaveBeenCalledTimes(1);

    deferred.resolve('live');
    await alarm;
    expect(utsSpies.check).toHaveBeenCalledTimes(1);

    utsSpies.check.mockResolvedValue('live');
    const record = {
      sub: 'user_1',
      sid: UTS_SID_ONE,
      issuedAt: Math.floor(ALARM_BASE / 1000),
      kid: undefined,
    };
    await expect(instance['checkUtsRecord'](record)).resolves.toBe('live');
    expect(utsSpies.check).toHaveBeenCalledTimes(1);

    vi.setSystemTime(ALARM_BASE + 1_000);
    await expect(instance['checkUtsRecord'](record)).resolves.toBe('live');
    expect(utsSpies.check).toHaveBeenCalledTimes(2);
  });

  it('does not coalesce in-flight revocation checks across different orgs for the same personal sid', async () => {
    const { instance } = setupWithBrowsers([]);
    const orgA = '11111111-1111-4111-8111-111111111111';
    const orgB = '22222222-2222-4222-8222-222222222222';
    const deferredA = Promise.withResolvers<'revoked'>();
    const deferredB = Promise.withResolvers<'live'>();
    utsSpies.check.mockReturnValueOnce(deferredA.promise).mockReturnValueOnce(deferredB.promise);

    const base = {
      sub: 'user_1',
      sid: UTS_SID_ONE,
      issuedAt: Math.floor(ALARM_BASE / 1000),
      kid: undefined,
    };
    const checkA = instance['checkUtsRecord']({ ...base, org: orgA });
    const checkB = instance['checkUtsRecord']({ ...base, org: orgB });
    expect(utsSpies.check).toHaveBeenCalledTimes(2);

    deferredA.resolve('revoked');
    deferredB.resolve('live');
    await expect(checkA).resolves.toBe('revoked');
    await expect(checkB).resolves.toBe('live');
  });

  it('closes only the removed org preview socket when its membership cutoff is published', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(ALARM_BASE);
    const org = '11111111-1111-4111-8111-11111111111a';
    const issuedAt = Math.floor(ALARM_BASE / 1000);
    const fixture = await createUtsFixture();
    const actual = await vi.importActual<typeof UtsSocketRevocation>('../uts-socket-revocation.js');
    const feedEnv = { ENVIRONMENT: 'development', UTS_FEED: fixture.feed } as unknown as Env;
    const check: typeof actual.checkUtsSocketRevocation = (_env, waitUntil, record) =>
      actual.checkUtsSocketRevocation(feedEnv, waitUntil, record);
    utsSpies.check.mockImplementation(check);
    const accepted: FakeSocket[] = [];
    vi.stubGlobal(
      'WebSocketPair',
      class {
        readonly 0 = new FakeSocket([]);
        readonly 1 = new FakeSocket([]);
        constructor() {
          accepted.push(this[1]);
        }
      }
    );
    vi.stubGlobal(
      'Response',
      class {
        readonly status: number;
        constructor(_body: unknown, init?: { status?: number }) {
          this.status = init?.status ?? 200;
        }
      }
    );
    const { instance, tunnel } = setupWithBrowsers([]);
    const openBrowser = async (parentOrg?: string): Promise<FakeSocket> => {
      tunnel.sent.length = 0;
      const headers = new Headers({
        'x-kilo-preview-port': '3000',
        'x-kilo-preview-allocation': 'alloc_test',
        Upgrade: 'websocket',
        Connection: 'Upgrade',
      });
      setPreviewParentMarkers(headers, {
        sub: 'user_1',
        sid: UTS_SID_ONE,
        issuedAt,
        org: parentOrg,
      });
      const pending = instance.fetch(new Request('https://preview.test/api', { headers }));
      await waitFor(() => tunnel.sent.length > 0);
      const stream = openStreamId(tunnel);
      await instance.webSocketMessage(
        tunnel as unknown as WebSocket,
        encodePreviewTunnelFrame({ type: 'ws_accept', stream, protocol: '' }).buffer as ArrayBuffer
      );
      expect((await pending).status).toBe(101);
      return accepted[accepted.length - 1];
    };
    const orgBrowser = await openBrowser(org);
    const personalBrowser = await openBrowser();
    const orgClose = vi.spyOn(orgBrowser, 'close');
    const personalClose = vi.spyOn(personalBrowser, 'close');

    await fixture.setRevokedBefore({
      [await orgMembershipRevocationKey('user_1', org)]: issuedAt,
    });
    vi.setSystemTime(ALARM_BASE + UTS_SOCKET_RECHECK_INTERVAL_MS);
    await instance.alarm();

    expect(orgClose).toHaveBeenCalledWith(1008, 'Session revoked');
    expect(personalClose).not.toHaveBeenCalled();
    expect(personalBrowser.readyState).toBe(FakeSocket.OPEN);
  });
});

describe('PreviewTunnel UTS check cache', () => {
  it('reuses one live check across staggered WebSocket and HTTP rechecks', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const interval = UTS_SOCKET_RECHECK_INTERVAL_MS;
    const checkStart = ALARM_BASE + interval - 500;
    const issuedAt = Math.floor(ALARM_BASE / 1000);
    const browser = browserSocket(STREAM, {
      expiresAtMs: ALARM_BASE + 10 * interval,
      utsSid: UTS_SID_ONE,
      utsSub: 'user_1',
      utsIssuedAt: issuedAt,
      utsAuthorizedAt: ALARM_BASE,
      utsRevocationCheckedAt: checkStart - interval,
    });
    const { instance, tunnel } = setupWithBrowsers([browser]);
    utsSpies.check.mockResolvedValue('live');
    const headers = new Headers({
      'x-kilo-preview-port': '3000',
      'x-kilo-preview-allocation': 'alloc_test',
      [PREVIEW_MARKER_EXPIRES_HEADER]: String(ALARM_BASE + 10 * interval),
    });
    setPreviewParentMarkers(headers, { sub: 'user_1', sid: UTS_SID_ONE, issuedAt });
    const pending = instance.fetch(new Request('https://preview.test/api', { headers }));
    await flushMicrotasks();
    const stream = openStreamId(tunnel);
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({
        type: 'head',
        stream,
        head: { status: 200, headers: [['content-type', 'text/event-stream']] },
      }).buffer as ArrayBuffer
    );
    const response = await pending;
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({
        type: 'data',
        stream,
        bytes: new TextEncoder().encode('a'),
      }).buffer as ArrayBuffer
    );

    vi.setSystemTime(checkStart);
    await instance.webSocketMessage(
      browser as unknown as WebSocket,
      new Uint8Array([9]).buffer as ArrayBuffer
    );
    expect(utsSpies.check).toHaveBeenCalledTimes(1);
    expect(
      tunnel.sent
        .slice(1)
        .map(frame => decodeWrapperTunnelFrame(frame as Uint8Array))
        .some(decoded => decoded.ok && decoded.frame.type === 'ws_binary')
    ).toBe(true);

    vi.setSystemTime(ALARM_BASE + interval);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('a');
    expect(utsSpies.check).toHaveBeenCalledTimes(1);

    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'end', stream }).buffer as ArrayBuffer
    );
    expect((await reader.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('isolates cached live checks by the full authorization identity', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const { instance } = setupWithBrowsers([]);
    utsSpies.check.mockResolvedValue('live');
    const record = {
      sub: 'user_1',
      sid: UTS_SID_ONE,
      issuedAt: Math.floor(ALARM_BASE / 1000),
    };
    const check = instance['checkUtsRecord'].bind(instance);
    await expect(check(record)).resolves.toBe('live');
    await expect(check({ ...record })).resolves.toBe('live');
    expect(utsSpies.check).toHaveBeenCalledTimes(1);

    const variants = [
      { ...record, sub: 'user_2' },
      { ...record, sid: UTS_SID_TWO },
      { ...record, issuedAt: record.issuedAt + 1 },
      { ...record, kid: 'kid_1' },
      { ...record, kid: 'kid_2' },
      { ...record, org: '11111111-1111-4111-8111-111111111111' },
      { ...record, org: '22222222-2222-4222-8222-222222222222' },
    ];
    for (const variant of variants) {
      await expect(check(variant)).resolves.toBe('live');
    }
    expect(utsSpies.check).toHaveBeenCalledTimes(1 + variants.length);
  });

  it('expires cached live checks after one second and on clock rollback', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const { instance } = setupWithBrowsers([]);
    utsSpies.check.mockResolvedValue('live');
    const record = {
      sub: 'user_1',
      sid: UTS_SID_ONE,
      issuedAt: Math.floor(ALARM_BASE / 1000),
    };
    await instance['checkUtsRecord'](record);
    await instance['checkUtsRecord'](record);
    expect(utsSpies.check).toHaveBeenCalledTimes(1);

    vi.setSystemTime(ALARM_BASE + 999);
    await instance['checkUtsRecord'](record);
    expect(utsSpies.check).toHaveBeenCalledTimes(1);

    vi.setSystemTime(ALARM_BASE + 1_000);
    await instance['checkUtsRecord'](record);
    expect(utsSpies.check).toHaveBeenCalledTimes(2);

    vi.setSystemTime(ALARM_BASE + 500);
    await instance['checkUtsRecord'](record);
    expect(utsSpies.check).toHaveBeenCalledTimes(3);
  });

  it('caps the live check cache at 128 entries with deterministic oldest-entry eviction', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const { instance } = setupWithBrowsers([]);
    utsSpies.check.mockResolvedValue('live');
    const base = {
      sid: UTS_SID_ONE,
      issuedAt: Math.floor(ALARM_BASE / 1000),
    };
    for (let index = 0; index < 128; index += 1) {
      await instance['checkUtsRecord']({ ...base, sub: `user_${index}` });
    }
    expect(utsSpies.check).toHaveBeenCalledTimes(128);

    await instance['checkUtsRecord']({ ...base, sub: 'user_0' });
    expect(utsSpies.check).toHaveBeenCalledTimes(128);

    await instance['checkUtsRecord']({ ...base, sub: 'user_128' });
    expect(utsSpies.check).toHaveBeenCalledTimes(129);

    await instance['checkUtsRecord']({ ...base, sub: 'user_1' });
    expect(utsSpies.check).toHaveBeenCalledTimes(129);

    await instance['checkUtsRecord']({ ...base, sub: 'user_0' });
    expect(utsSpies.check).toHaveBeenCalledTimes(130);
  });

  it('does not cache non-live or failed checks and invalidates a matching cached result', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const { instance } = setupWithBrowsers([]);
    const record = {
      sub: 'user_1',
      sid: UTS_SID_ONE,
      issuedAt: Math.floor(ALARM_BASE / 1000),
    };
    utsSpies.check.mockResolvedValueOnce('unavailable');
    await expect(instance['checkUtsRecord'](record)).resolves.toBe('unavailable');
    expect(utsSpies.check).toHaveBeenCalledTimes(1);

    utsSpies.check.mockResolvedValueOnce('live');
    await expect(instance['checkUtsRecord'](record)).resolves.toBe('live');
    expect(utsSpies.check).toHaveBeenCalledTimes(2);

    vi.setSystemTime(ALARM_BASE + 1_000);
    utsSpies.check.mockRejectedValueOnce(new Error('feed error'));
    await expect(instance['checkUtsRecord'](record)).rejects.toThrow('feed error');
    expect(utsSpies.check).toHaveBeenCalledTimes(3);

    utsSpies.check.mockResolvedValueOnce('live');
    await expect(instance['checkUtsRecord'](record)).resolves.toBe('live');
    expect(utsSpies.check).toHaveBeenCalledTimes(4);

    vi.setSystemTime(ALARM_BASE + 2_000);
    const deferred = Promise.withResolvers<'revoked'>();
    utsSpies.check.mockReturnValueOnce(deferred.promise);
    const pending = instance['checkUtsRecord'](record);
    const cache = (instance as unknown as { utsLiveChecks: Map<string, number> }).utsLiveChecks;
    const key = `user_1\0${UTS_SID_ONE}\0${record.issuedAt}\0\0`;
    cache.set(key, Date.now());
    deferred.resolve('revoked');
    await expect(pending).resolves.toBe('revoked');
    expect(cache.has(key)).toBe(false);
  });

  it('clears cached and in-flight checks on tunnel teardown so late completions do not repopulate', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const { instance, tunnel } = setupWithBrowsers([]);
    const record = {
      sub: 'user_1',
      sid: UTS_SID_ONE,
      issuedAt: Math.floor(ALARM_BASE / 1000),
    };
    const deferred = Promise.withResolvers<'live'>();
    utsSpies.check.mockReturnValueOnce(deferred.promise);
    const pending = instance['checkUtsRecord'](record);
    expect(utsSpies.check).toHaveBeenCalledTimes(1);

    await instance.webSocketClose(tunnel as unknown as WebSocket, 1006, 'Tunnel closed');
    deferred.resolve('live');
    await expect(pending).resolves.toBe('live');

    utsSpies.check.mockResolvedValue('live');
    await expect(instance['checkUtsRecord'](record)).resolves.toBe('live');
    expect(utsSpies.check).toHaveBeenCalledTimes(2);
  });

  it('returns the tunnel response body verbatim without a per-chunk wrapper or duplicate timer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ALARM_BASE);
    const { instance, tunnel } = setup();
    utsSpies.check.mockResolvedValue('live');
    const headers = new Headers({
      'x-kilo-preview-port': '3000',
      'x-kilo-preview-allocation': 'alloc_test',
      'content-type': 'text/plain',
      [PREVIEW_MARKER_EXPIRES_HEADER]: String(ALARM_BASE + 100_000),
    });
    setPreviewParentMarkers(headers, {
      sub: 'user_1',
      sid: UTS_SID_ONE,
      issuedAt: Math.floor(ALARM_BASE / 1000),
    });
    const pending = instance.fetch(new Request('https://preview.test/api', { headers }));
    await flushMicrotasks();
    const stream = openStreamId(tunnel);
    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({
        type: 'head',
        stream,
        head: {
          status: 201,
          headers: [
            ['content-type', 'text/event-stream'],
            ['x-preview-check', 'kept'],
          ],
        },
      }).buffer as ArrayBuffer
    );
    const response = await pending;
    expect(response.status).toBe(201);
    expect(response.headers.get('x-preview-check')).toBe('kept');
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const internal = instance as unknown as {
      tunnel: { streams: Map<number, { body: { stream: ReadableStream } | null }> };
    };
    const body = internal.tunnel.streams.get(stream)?.body;
    expect(response.body).toBe(body?.stream);
    expect(vi.getTimerCount()).toBe(2);

    const reader = response.body!.getReader();
    for (const byte of [97, 98, 99]) {
      await instance.webSocketMessage(
        tunnel as unknown as WebSocket,
        encodePreviewTunnelFrame({
          type: 'data',
          stream,
          bytes: new Uint8Array([byte]),
        }).buffer as ArrayBuffer
      );
      expect((await reader.read()).value).toEqual(new Uint8Array([byte]));
    }
    expect(utsSpies.check).not.toHaveBeenCalled();

    await instance.webSocketMessage(
      tunnel as unknown as WebSocket,
      encodePreviewTunnelFrame({ type: 'end', stream }).buffer as ArrayBuffer
    );
    expect((await reader.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect((instance as unknown as { httpSlots: { inUse: number } }).httpSlots.inUse).toBe(0);
  });
});
