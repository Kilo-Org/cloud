import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PREVIEW_TUNNEL_DATA_MAX_BYTES,
  PREVIEW_TUNNEL_WINDOW_BYTES,
  type PreviewTunnelFrame,
} from '../shared/preview-tunnel-protocol.js';
import {
  HttpTunnelStream,
  PREVIEW_TUNNEL_RESPONSE_CREDIT_THRESHOLD_BYTES,
  RequestBodyPipeline,
} from './http-stream.js';
import { CreditGate, pumpBody } from '../shared/preview-tunnel-stream.js';
import type { TunnelPort } from './tunnel-state.js';
import { StreamSlots } from './stream-slots.js';
import {
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  type UtsSocketRecord,
} from '../uts-socket-revocation.js';

afterEach(() => {
  vi.useRealTimers();
});

function fakePort() {
  const sent: PreviewTunnelFrame[] = [];
  const finished: number[] = [];
  const port: TunnelPort = {
    send: frame => {
      sent.push(frame);
      return true;
    },
    finish: id => finished.push(id),
    forget: () => undefined,
  };
  return { port, sent, finished };
}

const chunk = new Uint8Array(PREVIEW_TUNNEL_DATA_MAX_BYTES);
const head = (status: number, headers: [string, string][] = []): PreviewTunnelFrame => ({
  type: 'head',
  stream: 1,
  head: { status, headers },
});
const UTS_SID = '00000000-0000-4000-8000-000000000001';
const UTS_BASE_MS = 1_900_000_000_000;

function utsRecord(overrides: Partial<UtsSocketRecord> = {}): UtsSocketRecord {
  return {
    sub: 'user_1',
    sid: UTS_SID,
    issuedAt: Math.floor(UTS_BASE_MS / 1000),
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0));
}

function bodyOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const bytes of chunks) controller.enqueue(bytes);
      controller.close();
    },
  });
}

function stalledBody() {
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

async function settleMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

function dataFrames(stream: number, chunks: readonly Uint8Array[]): PreviewTunnelFrame[] {
  return chunks.map((bytes): PreviewTunnelFrame => ({ type: 'data', stream, bytes }));
}

function expectSentFrames(
  actual: readonly PreviewTunnelFrame[],
  expected: readonly PreviewTunnelFrame[]
): void {
  expect(actual).toHaveLength(expected.length);
  for (const [index, frame] of actual.entries()) {
    const wanted = expected[index]!;
    if (frame.type === 'data' && wanted.type === 'data') {
      const sameBytes = Buffer.from(frame.bytes).equals(Buffer.from(wanted.bytes));
      expect({ ...frame, bytes: sameBytes ? 'same' : 'different' }).toEqual({
        ...wanted,
        bytes: 'same',
      });
    } else {
      expect(frame).toEqual(wanted);
    }
  }
}

describe('HttpTunnelStream', () => {
  it('treats response data over the credit as a violation while the browser does not read', async () => {
    const { port } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'GET');
    expect(stream.onFrame(head(200))).toBeNull();
    const result = await stream.headResult();
    expect(result.ok).toBe(true);
    const windowChunks = PREVIEW_TUNNEL_WINDOW_BYTES / PREVIEW_TUNNEL_DATA_MAX_BYTES;
    for (let index = 0; index < windowChunks; index += 1) {
      expect(stream.onFrame({ type: 'data', stream: 1, bytes: chunk })).toBeNull();
    }
    expect(stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array(1) })).toBe(
      'Preview tunnel data is over the credit'
    );
  });

  it('suppresses response credit below the threshold and keeps the slot until the body drains', async () => {
    const { port, sent, finished } = fakePort();
    const release = vi.fn();
    const stream = new HttpTunnelStream(1, port, 'GET');
    stream.adoptSlot(release);
    stream.onFrame(head(200));
    stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array([1, 2, 3]) });
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    const reader = result.response.body!.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1, 2, 3]));
    expect(sent.filter(frame => frame.type === 'credit')).toEqual([]);
    expect(release).not.toHaveBeenCalled();
    stream.onFrame({ type: 'end', stream: 1 });
    expect((await reader.read()).done).toBe(true);
    expect(sent.filter(frame => frame.type === 'credit')).toEqual([]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([1]);
  });

  it('coalesces response credit into one frame per half window consumed', async () => {
    const { port, sent } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'GET');
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    const reader = result.response.body!.getReader();
    const frameChunk = new Uint8Array(PREVIEW_TUNNEL_DATA_MAX_BYTES);
    const creditFrames = () => sent.filter(frame => frame.type === 'credit');

    expect(stream.onFrame({ type: 'data', stream: 1, bytes: frameChunk })).toBeNull();
    await reader.read();
    expect(creditFrames()).toEqual([]);

    expect(stream.onFrame({ type: 'data', stream: 1, bytes: frameChunk })).toBeNull();
    await reader.read();
    expect(creditFrames()).toEqual([
      { type: 'credit', stream: 1, bytes: PREVIEW_TUNNEL_RESPONSE_CREDIT_THRESHOLD_BYTES },
    ]);

    expect(stream.onFrame({ type: 'data', stream: 1, bytes: frameChunk })).toBeNull();
    await reader.read();
    expect(creditFrames()).toHaveLength(1);

    expect(stream.onFrame({ type: 'data', stream: 1, bytes: frameChunk })).toBeNull();
    await reader.read();
    expect(creditFrames()).toEqual([
      { type: 'credit', stream: 1, bytes: PREVIEW_TUNNEL_RESPONSE_CREDIT_THRESHOLD_BYTES },
      { type: 'credit', stream: 1, bytes: PREVIEW_TUNNEL_RESPONSE_CREDIT_THRESHOLD_BYTES },
    ]);
  });

  it.each([
    {
      label: 'non-aligned chunks',
      sizes: [70_000, 6_000, 100_001, 33_333, 200_019, 1_019],
    },
    { label: '1 MiB in tiny chunks', sizes: Array.from({ length: 512 }, () => 2_048) },
  ])('streams $label without deadlock or over-window credit', async ({ sizes }) => {
    const senderGate = new CreditGate();
    const sent: PreviewTunnelFrame[] = [];
    let grantedBytes = 0;
    const responseBytes = sizes.reduce((total, size) => total + size, 0);
    const port: TunnelPort = {
      send: frame => {
        sent.push(frame);
        if (frame.type === 'credit') {
          grantedBytes += frame.bytes;
          expect(senderGate.grant(frame.bytes)).toBe(true);
        }
        return true;
      },
      finish: () => undefined,
      forget: () => undefined,
    };
    const stream = new HttpTunnelStream(1, port, 'GET');
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const size of sizes) controller.enqueue(new Uint8Array(size).fill(size % 251));
        controller.close();
      },
    });
    const pumping = pumpBody(source, senderGate, part => {
      expect(stream.onFrame({ type: 'data', stream: 1, bytes: part })).toBeNull();
    });
    const reader = result.response.body!.getReader();
    let received = 0;
    const consuming = (async () => {
      while (received < responseBytes) {
        const next = await reader.read();
        if (next.done) break;
        received += next.value.byteLength;
      }
    })();
    await pumping;
    await consuming;
    expect(received).toBe(responseBytes);
    stream.onFrame({ type: 'end', stream: 1 });
    expect((await reader.read()).done).toBe(true);
    const creditFrames = sent.filter(frame => frame.type === 'credit');
    expect(creditFrames.length).toBeGreaterThan(0);
    expect(creditFrames.length).toBeLessThanOrEqual(
      Math.floor(responseBytes / PREVIEW_TUNNEL_RESPONSE_CREDIT_THRESHOLD_BYTES) + 1
    );
    expect(creditFrames.every(frame => frame.type === 'credit' && frame.bytes > 0)).toBe(true);
    expect(creditFrames.length).toBeLessThan(sizes.length);
    expect(grantedBytes).toBeLessThanOrEqual(responseBytes);
  });

  it.each(['end', 'cancel', 'reset', 'fail'] as const)(
    'clears pending response credit on %s without emitting a trailing frame',
    async action => {
      const { port, sent, finished } = fakePort();
      const stream = new HttpTunnelStream(1, port, 'GET');
      stream.onFrame(head(200));
      const result = await stream.headResult();
      if (!result.ok) throw new Error('expected a response');
      const reader = result.response.body!.getReader();
      expect(
        stream.onFrame({
          type: 'data',
          stream: 1,
          bytes: new Uint8Array(PREVIEW_TUNNEL_RESPONSE_CREDIT_THRESHOLD_BYTES - 1),
        })
      ).toBeNull();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value!.byteLength).toBe(PREVIEW_TUNNEL_DATA_MAX_BYTES);
      const second = await reader.read();
      expect(second.done).toBe(false);
      expect(second.value!.byteLength).toBe(
        PREVIEW_TUNNEL_RESPONSE_CREDIT_THRESHOLD_BYTES - 1 - PREVIEW_TUNNEL_DATA_MAX_BYTES
      );
      expect(sent.filter(frame => frame.type === 'credit')).toEqual([]);

      if (action === 'end') stream.onFrame({ type: 'end', stream: 1 });
      else if (action === 'cancel') await reader.cancel();
      else if (action === 'reset') stream.onFrame({ type: 'reset', stream: 1, code: 'cancelled' });
      else stream.fail();

      expect(sent.filter(frame => frame.type === 'credit')).toEqual([]);
      if (action === 'end') {
        expect((await reader.read()).done).toBe(true);
        expect(finished).toEqual([1]);
      } else if (action === 'reset' || action === 'fail') {
        expect(finished).toEqual([1]);
      }
    }
  );

  it.each(['disconnect', 'reset'] as const)(
    'keeps completed response slots through %s until the browser drains or cancels',
    async failure => {
      const slots = new StreamSlots(() => ({ capacity: 2, maxWaiters: 0, waitMs: 1 }));
      const responses: Response[] = [];
      for (let id = 1; id <= 2; id += 1) {
        expect(await slots.acquire()).toBe(true);
        const stream = new HttpTunnelStream(id, fakePort().port, 'GET');
        stream.adoptSlot(() => slots.release());
        stream.onFrame(head(200));
        for (let bytes = 0; bytes < PREVIEW_TUNNEL_WINDOW_BYTES; bytes += chunk.length) {
          stream.onFrame({ type: 'data', stream: id, bytes: chunk });
        }
        stream.onFrame({ type: 'end', stream: id });
        const result = await stream.headResult();
        if (!result.ok) throw new Error('Expected a complete response');
        responses.push(result.response);
        if (failure === 'disconnect') stream.fail();
        else stream.onFrame({ type: 'reset', stream: id, code: 'cancelled' });
      }
      expect(slots.inUse).toBe(2);
      expect(await slots.acquire()).toBe(false);
      expect((await responses[0].arrayBuffer()).byteLength).toBe(PREVIEW_TUNNEL_WINDOW_BYTES);
      expect(await slots.acquire()).toBe(true);
      await responses[1].body?.cancel();
      expect(slots.inUse).toBe(1);
      slots.release();
    }
  );

  it('treats request credit over the window as a violation', () => {
    const { port } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'POST');
    expect(stream.onFrame({ type: 'credit', stream: 1, bytes: 0 })).toBeNull();
    expect(stream.onFrame({ type: 'credit', stream: 1, bytes: 1 })).toBe(
      'Preview tunnel credit is over the window'
    );
  });

  it('fails only the stream when a header cannot be sent', async () => {
    const { port, sent, finished } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'GET');
    expect(stream.onFrame(head(200, [['bad header', 'x']]))).toBeNull();
    expect(await stream.headResult()).toEqual({ ok: false, failure: 'bad_response' });
    expect(sent).toContainEqual({ type: 'reset', stream: 1, code: 'bad_response' });
    expect(finished).toEqual([1]);
  });

  it('answers a no-body status without a body and finishes without waiting for an end', async () => {
    const { port, finished } = fakePort();
    const release = vi.fn();
    const stream = new HttpTunnelStream(1, port, 'GET');
    stream.adoptSlot(release);
    stream.onFrame(head(304));
    const result = await stream.headResult();
    expect(result.ok && result.response.body).toBeNull();
    expect(stream.finished).toBe(true);
    expect(stream.onFrame({ type: 'data', stream: 1, bytes: chunk })).toBe(
      'Preview tunnel data has no open body'
    );
    expect(stream.onFrame({ type: 'end', stream: 1 })).toBe('Preview tunnel end has no open body');
    expect(release).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([1]);
  });

  it.each([
    { method: 'HEAD', status: 200 },
    { method: 'GET', status: 204 },
    { method: 'POST', status: 205 },
    { method: 'GET', status: 304 },
  ])(
    'releases bodyless $method $status streams immediately under a fault-injected tunnel that omits end frames',
    async ({ method, status }) => {
      vi.useFakeTimers();
      const slots = new StreamSlots(() => ({ capacity: 3, maxWaiters: 0, waitMs: 1 }));
      const { port, finished } = fakePort();
      const releases = Array.from({ length: 6 }, () => vi.fn());
      for (const [index, release] of releases.entries()) {
        expect(await slots.acquire()).toBe(true);
        const stream = new HttpTunnelStream(index + 1, port, method, {
          expiresAtMs: Date.now() + 1_000,
        });
        stream.adoptSlot(() => {
          release();
          slots.release();
        });
        stream.onFrame({
          type: 'head',
          stream: index + 1,
          head: { status, headers: [] },
        });
        const result = await stream.headResult();
        expect(result.ok).toBe(true);
        expect(result.ok && result.response.body).toBeNull();
        expect(stream.finished).toBe(true);
        stream.startHeadBackstop(1_000);
        expect(release).toHaveBeenCalledTimes(1);
        expect(slots.inUse).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      }
      expect(finished).toEqual([1, 2, 3, 4, 5, 6]);
      expect(slots.waiting).toBe(0);
      expect(await slots.acquire()).toBe(true);
      slots.release();
    }
  );

  it('releases the slot synchronously when a bodyless head arrives before adoptSlot', async () => {
    vi.useFakeTimers();
    const { port, finished } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'HEAD');
    stream.onFrame(head(200));
    expect(stream.finished).toBe(true);
    const release = vi.fn();
    stream.adoptSlot(release);
    stream.startHeadBackstop(1_000);
    expect(release).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects end frames before a head or after a body has already ended', async () => {
    const { port } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'GET');
    expect(stream.onFrame({ type: 'end', stream: 1 })).toBe('Preview tunnel end has no open body');
    stream.onFrame(head(200));
    stream.onFrame({ type: 'end', stream: 1 });
    expect(stream.onFrame({ type: 'end', stream: 1 })).toBe('Preview tunnel end has no open body');
  });

  it('cancels the request and answers timeout when no head comes before the backstop', async () => {
    vi.useFakeTimers();
    const { port, sent } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'GET');
    stream.startHeadBackstop(1_000);
    vi.advanceTimersByTime(1_000);
    expect(await stream.headResult()).toEqual({ ok: false, failure: 'timeout' });
    expect(sent).toContainEqual({ type: 'reset', stream: 1, code: 'cancelled' });
  });

  it('errors the body when the tunnel closes after the head', async () => {
    const { port } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'GET');
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    stream.fail();
    await expect(result.response.arrayBuffer()).rejects.toThrow('Preview stream closed');
  });

  it('releases an adopted slot at once when the stream already ended', () => {
    const { port } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'GET');
    stream.onFrame({ type: 'reset', stream: 1, code: 'not_listening' });
    const release = vi.fn();
    stream.adoptSlot(release);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('expires before a head and reports the session expired', async () => {
    vi.useFakeTimers();
    const { port, sent, finished } = fakePort();
    const release = vi.fn();
    const stream = new HttpTunnelStream(1, port, 'GET', { expiresAtMs: Date.now() + 1_000 });
    stream.adoptSlot(release);
    vi.advanceTimersByTime(1_000);
    expect(await stream.headResult()).toEqual({ ok: false, failure: 'expired' });
    expect(sent).toEqual([{ type: 'reset', stream: 1, code: 'cancelled' }]);
    expect(finished).toEqual([1]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('expires an active response body, resets the stream, and releases the slot', async () => {
    vi.useFakeTimers();
    const { port, sent, finished } = fakePort();
    const release = vi.fn();
    const stream = new HttpTunnelStream(1, port, 'GET', { expiresAtMs: Date.now() + 1_000 });
    stream.adoptSlot(release);
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array([1]) });
    const reader = result.response.body!.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1]));

    vi.advanceTimersByTime(1_000);

    expect(sent).toContainEqual({ type: 'reset', stream: 1, code: 'cancelled' });
    expect(finished).toEqual([1]);
    expect(release).toHaveBeenCalledTimes(1);
    await expect(reader.read()).rejects.toThrow('Preview session expired');
  });

  it('re-arms expiry timers past the 32-bit timeout bound', async () => {
    vi.useFakeTimers();
    const { port, finished } = fakePort();
    const expiresAtMs = Date.now() + 0x8000_0000 + 1_000;
    const stream = new HttpTunnelStream(1, port, 'GET', { expiresAtMs });
    vi.advanceTimersByTime(0x7fff_ffff);
    expect(stream.finished).toBe(false);
    expect(finished).toEqual([]);
    vi.advanceTimersByTime(expiresAtMs - Date.now());
    expect(stream.finished).toBe(true);
    expect(await stream.headResult()).toEqual({ ok: false, failure: 'expired' });
    expect(finished).toEqual([1]);
  });

  it('checks expiry synchronously on frames and request sends', async () => {
    vi.useFakeTimers();
    const { port, sent } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'POST', { expiresAtMs: Date.now() + 1_000 });
    vi.setSystemTime(Date.now() + 1_000);
    expect(stream.sendRequestData(new Uint8Array([1]))).toBe(false);
    expect(stream.sendRequestEnd()).toBe(false);
    expect(stream.onFrame(head(200))).toBeNull();
    expect(await stream.headResult()).toEqual({ ok: false, failure: 'expired' });
    expect(sent).toEqual([{ type: 'reset', stream: 1, code: 'cancelled' }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('checks expiry synchronously before delivering buffered response bytes', async () => {
    vi.useFakeTimers();
    const { port, sent, finished } = fakePort();
    const release = vi.fn();
    const stream = new HttpTunnelStream(1, port, 'GET', { expiresAtMs: Date.now() + 1_000 });
    stream.adoptSlot(release);
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array([97]) });
    vi.setSystemTime(Date.now() + 1_000);
    await expect(result.response.body!.getReader().read()).rejects.toThrow(
      'Preview session expired'
    );
    expect(sent).toEqual([{ type: 'reset', stream: 1, code: 'cancelled' }]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts the request body pipeline when the session expires', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
      cancel,
    });
    const { port, sent } = fakePort();
    const pipeline = new RequestBodyPipeline(body);
    const stream = new HttpTunnelStream(1, port, 'POST', {
      expiresAtMs: Date.now() + 1_000,
      onExpired: () => pipeline.abort(),
    });
    pipeline.attach(stream);

    vi.advanceTimersByTime(1_000);
    for (let index = 0; index < 10; index += 1) await Promise.resolve();

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(sent).toContainEqual({ type: 'reset', stream: 1, code: 'cancelled' });
    expect(await stream.headResult()).toEqual({ ok: false, failure: 'expired' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the expiry timer on normal completion', () => {
    vi.useFakeTimers();
    const { port, finished } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'GET', { expiresAtMs: Date.now() + 1_000 });
    stream.onFrame(head(304));
    expect(finished).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps one expiry timer before the response head and adds only the recheck timer', () => {
    vi.useFakeTimers();
    vi.setSystemTime(UTS_BASE_MS);
    const { port } = fakePort();
    const expiryOnly = new HttpTunnelStream(1, port, 'GET', {
      expiresAtMs: UTS_BASE_MS + 100_000,
    });
    expect(vi.getTimerCount()).toBe(1);
    const withAuth = new HttpTunnelStream(2, port, 'GET', {
      expiresAtMs: UTS_BASE_MS + 100_000,
      authorization: { record: utsRecord(), check: vi.fn().mockResolvedValue('live') },
    });
    expect(vi.getTimerCount()).toBe(2);
    const timersBeforeHead = vi.getTimerCount();
    withAuth.onFrame({ type: 'head', stream: 2, head: { status: 200, headers: [] } });
    expect(vi.getTimerCount()).toBe(timersBeforeHead + 1);
    expect(expiryOnly.finished).toBe(false);
    expect(withAuth.finished).toBe(false);
  });

  it('delivers authorized response bytes without async gate work during the recheck interval', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(UTS_BASE_MS);
    const { port, finished } = fakePort();
    const release = vi.fn();
    const check = vi.fn().mockResolvedValue('live');
    const stream = new HttpTunnelStream(1, port, 'GET', {
      expiresAtMs: UTS_BASE_MS + 100_000,
      authorization: { record: utsRecord(), check },
    });
    stream.adoptSlot(release);
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    const reader = result.response.body!.getReader();
    for (let index = 0; index < 4; index += 1) {
      stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array([index]) });
      expect((await reader.read()).value).toEqual(new Uint8Array([index]));
      expect(check).not.toHaveBeenCalled();
    }
    stream.onFrame({ type: 'end', stream: 1 });
    expect((await reader.read()).done).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('awaits a due or pending authorization check before delivering bytes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(UTS_BASE_MS);
    const { port, finished } = fakePort();
    const check = vi.fn();
    const deferred = Promise.withResolvers<'live'>();
    check.mockReturnValue(deferred.promise);
    const stream = new HttpTunnelStream(1, port, 'GET', {
      authorization: { record: utsRecord(), check },
    });
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    const reader = result.response.body!.getReader();
    stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array([97]) });
    vi.setSystemTime(UTS_BASE_MS + UTS_SOCKET_RECHECK_INTERVAL_MS);
    const read = reader.read();
    let delivered = false;
    void read.then(() => {
      delivered = true;
    });
    await settleMicrotasks();
    expect(check).toHaveBeenCalledTimes(1);
    expect(delivered).toBe(false);

    deferred.resolve('live');
    expect((await read).value).toEqual(new Uint8Array([97]));
    stream.onFrame({ type: 'end', stream: 1 });
    expect((await reader.read()).done).toBe(true);
    expect(finished).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails closed when an authorization check is unavailable', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(UTS_BASE_MS);
    const { port, sent, finished } = fakePort();
    const release = vi.fn();
    const check = vi.fn().mockRejectedValue(new Error('feed down'));
    const stream = new HttpTunnelStream(1, port, 'GET', {
      authorization: { record: utsRecord(), check },
    });
    stream.adoptSlot(release);
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    const reader = result.response.body!.getReader();
    stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array([97]) });
    vi.setSystemTime(UTS_BASE_MS + UTS_SOCKET_RECHECK_INTERVAL_MS);
    await expect(reader.read()).rejects.toThrow('Session check unavailable');
    expect(check).toHaveBeenCalledTimes(1);
    expect(sent).toContainEqual({ type: 'reset', stream: 1, code: 'cancelled' });
    expect(release).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('revokes an idle authorized response on the recheck timer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(UTS_BASE_MS);
    const { port, sent, finished } = fakePort();
    const release = vi.fn();
    const check = vi.fn().mockResolvedValue('revoked');
    const stream = new HttpTunnelStream(1, port, 'GET', {
      authorization: { record: utsRecord(), check },
    });
    stream.adoptSlot(release);
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array([97]) });
    await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(1);
    expect(sent).toContainEqual({ type: 'reset', stream: 1, code: 'cancelled' });
    await expect(result.response.body!.getReader().read()).rejects.toThrow('Session revoked');
    expect(release).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('discards buffered response bytes after end when authorization is revoked', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(UTS_BASE_MS);
    const { port, finished } = fakePort();
    const release = vi.fn();
    const check = vi.fn().mockResolvedValue('revoked');
    const stream = new HttpTunnelStream(1, port, 'GET', {
      authorization: { record: utsRecord(), check },
    });
    stream.adoptSlot(release);
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array([97]) });
    stream.onFrame({ type: 'end', stream: 1 });
    await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
    await expect(result.response.body!.getReader().read()).rejects.toThrow('Session revoked');
    expect(release).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('discards buffered response bytes after end when the session expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(UTS_BASE_MS);
    const { port, finished } = fakePort();
    const release = vi.fn();
    const stream = new HttpTunnelStream(1, port, 'GET', {
      expiresAtMs: UTS_BASE_MS + 1_000,
    });
    stream.adoptSlot(release);
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array([97]) });
    stream.onFrame({ type: 'end', stream: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result.response.body!.getReader().read()).rejects.toThrow(
      'Preview session expired'
    );
    expect(release).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('enforces the authorization deadline without a revocation check', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(UTS_BASE_MS);
    const { port, finished } = fakePort();
    const release = vi.fn();
    const check = vi.fn().mockResolvedValue('live');
    const stream = new HttpTunnelStream(1, port, 'GET', {
      authorization: {
        record: utsRecord({ expiresAt: Math.floor(UTS_BASE_MS / 1000) + 2 }),
        check,
      },
    });
    stream.adoptSlot(release);
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array([97]) });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(check).not.toHaveBeenCalled();
    await expect(result.response.body!.getReader().read()).rejects.toThrow('Session expired');
    expect(release).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a live check that completes past the maximum unchecked gap', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(UTS_BASE_MS);
    const { port, finished } = fakePort();
    const check = vi.fn();
    const deferred = Promise.withResolvers<'live'>();
    check.mockReturnValue(deferred.promise);
    const stream = new HttpTunnelStream(1, port, 'GET', {
      authorization: { record: utsRecord(), check },
    });
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    const reader = result.response.body!.getReader();
    stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array([97]) });
    vi.setSystemTime(UTS_BASE_MS + UTS_SOCKET_RECHECK_INTERVAL_MS);
    const read = reader.read();
    await settleMicrotasks();
    expect(check).toHaveBeenCalledTimes(1);
    vi.setSystemTime(UTS_BASE_MS + UTS_SOCKET_MAX_UNCHECKED_MS + 1);
    deferred.resolve('live');
    await expect(read).rejects.toThrow('Session revalidation required');
    expect(finished).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles cancellation while an authorization check is pending without late bytes or timers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(UTS_BASE_MS);
    const { port, finished } = fakePort();
    const release = vi.fn();
    const check = vi.fn();
    const deferred = Promise.withResolvers<'live'>();
    check.mockReturnValue(deferred.promise);
    const stream = new HttpTunnelStream(1, port, 'GET', {
      authorization: { record: utsRecord(), check },
    });
    stream.adoptSlot(release);
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    const reader = result.response.body!.getReader();
    stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array([97]) });
    vi.setSystemTime(UTS_BASE_MS + UTS_SOCKET_RECHECK_INTERVAL_MS);
    const read = reader.read();
    await settleMicrotasks();
    expect(check).toHaveBeenCalledTimes(1);
    await reader.cancel();
    deferred.resolve('live');
    await settleMicrotasks();
    const settled = await read.then(
      next => (next.done ? 'done' : 'value'),
      () => 'rejected'
    );
    expect(settled).not.toBe('value');
    expect(release).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps response credit accounting with integrated authorization', async () => {
    const { port, sent, finished } = fakePort();
    const release = vi.fn();
    const check = vi.fn().mockResolvedValue('live');
    const stream = new HttpTunnelStream(1, port, 'GET', {
      authorization: { record: utsRecord(), check },
    });
    stream.adoptSlot(release);
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    const reader = result.response.body!.getReader();
    const halfWindowFrames =
      PREVIEW_TUNNEL_RESPONSE_CREDIT_THRESHOLD_BYTES / PREVIEW_TUNNEL_DATA_MAX_BYTES;
    for (let index = 0; index < halfWindowFrames; index += 1) {
      stream.onFrame({ type: 'data', stream: 1, bytes: chunk });
      await reader.read();
    }
    expect(sent).toContainEqual({
      type: 'credit',
      stream: 1,
      bytes: PREVIEW_TUNNEL_RESPONSE_CREDIT_THRESHOLD_BYTES,
    });
    expect(check).not.toHaveBeenCalled();
    stream.onFrame({ type: 'end', stream: 1 });
    while (!(await reader.read()).done) {
      // Drain the rest of the response.
    }
    expect(release).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([1]);
  });
});

describe('RequestBodyPipeline', () => {
  it.each([
    { label: 'a bodyless request', body: null, expected: ['end'] },
    {
      label: 'a small request body',
      body: bodyOf(new Uint8Array([1, 2, 3])),
      expected: ['data', 'end'],
    },
  ])('pipelines $label behind the open before any acknowledgement', async ({ body, expected }) => {
    const { port, sent } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'POST');
    const pipeline = new RequestBodyPipeline(body);
    pipeline.attach(stream);
    await flush();
    expect(sent.map(frame => frame.type)).toEqual(expected);
    expect(sent.at(-1)).toEqual({ type: 'end', stream: 1 });
    expect(await stream.ack.wait(1)).toBe('timeout');
  });

  it('replays one window and continues the remaining body on a retried tunnel', async () => {
    const firstPort = fakePort();
    const first = new HttpTunnelStream(1, firstPort.port, 'POST');
    const chunks = [1, 2, 3, 4].map(fill =>
      new Uint8Array(PREVIEW_TUNNEL_DATA_MAX_BYTES).fill(fill)
    );
    const tail = new Uint8Array([9]);
    const pipeline = new RequestBodyPipeline(bodyOf(...chunks, tail));
    pipeline.attach(first);
    await flush();
    expectSentFrames(firstPort.sent, dataFrames(1, chunks));

    pipeline.detach();
    first.fail();
    const secondPort = fakePort();
    const second = new HttpTunnelStream(2, secondPort.port, 'POST');
    pipeline.attach(second);
    await flush();
    expectSentFrames(secondPort.sent, dataFrames(2, chunks));

    second.onFrame({ type: 'credit', stream: 2, bytes: 1 });
    await flush();
    expectSentFrames(secondPort.sent, [
      ...dataFrames(2, chunks),
      { type: 'data', stream: 2, bytes: tail },
      { type: 'end', stream: 2 },
    ]);
  });

  it('coalesces replayed body parts into bounded frames', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(source) {
        for (let value = 0; value < 100; value += 1) {
          source.enqueue(new Uint8Array([value]));
        }
      },
    });
    const firstPort = fakePort();
    const first = new HttpTunnelStream(1, firstPort.port, 'POST');
    const pipeline = new RequestBodyPipeline(body);
    pipeline.attach(first);
    await flush();
    expect(firstPort.sent).toHaveLength(100);
    expect(firstPort.sent.every(frame => frame.type === 'data')).toBe(true);

    pipeline.detach();
    first.fail();
    const secondPort = fakePort();
    const second = new HttpTunnelStream(2, secondPort.port, 'POST');
    pipeline.attach(second);
    await flush();
    const expected = Uint8Array.from({ length: 100 }, (_, index) => index);
    expect(secondPort.sent).toEqual([{ type: 'data', stream: 2, bytes: expected }]);
    pipeline.abort();
  });

  it('splits coalesced replay data into frames at the data bound', async () => {
    const parts = [new Uint8Array(40_000).fill(1), new Uint8Array(40_000).fill(2)];
    const body = new ReadableStream<Uint8Array>({
      start(source) {
        for (const part of parts) source.enqueue(part);
      },
    });
    const firstPort = fakePort();
    const first = new HttpTunnelStream(1, firstPort.port, 'POST');
    const pipeline = new RequestBodyPipeline(body);
    pipeline.attach(first);
    await flush();
    expect(firstPort.sent).toHaveLength(2);

    pipeline.detach();
    first.fail();
    const secondPort = fakePort();
    const second = new HttpTunnelStream(2, secondPort.port, 'POST');
    pipeline.attach(second);
    await flush();
    const combined = new Uint8Array(80_000);
    combined.set(parts[0]!, 0);
    combined.set(parts[1]!, 40_000);
    expect(secondPort.sent).toEqual([
      {
        type: 'data',
        stream: 2,
        bytes: combined.subarray(0, PREVIEW_TUNNEL_DATA_MAX_BYTES),
      },
      {
        type: 'data',
        stream: 2,
        bytes: combined.subarray(PREVIEW_TUNNEL_DATA_MAX_BYTES),
      },
    ]);
    pipeline.abort();
  });

  it('sends end on the retried stream when detach races a bodyless end', async () => {
    const firstPort = fakePort();
    const first = new HttpTunnelStream(1, firstPort.port, 'POST');
    const secondPort = fakePort();
    const second = new HttpTunnelStream(2, secondPort.port, 'POST');
    const pipeline = new RequestBodyPipeline(null);
    pipeline.attach(first);
    pipeline.detach();
    first.fail();
    pipeline.attach(second);
    await flush();
    expect(secondPort.sent).toEqual([{ type: 'end', stream: 2 }]);
    expect(await second.ack.wait(1)).toBe('timeout');
    pipeline.abort();
  });

  it('fails the retried stream when the body errors during replay', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(source) {
        controller = source;
        source.enqueue(new Uint8Array([1]));
      },
    });
    const firstPort = fakePort();
    const first = new HttpTunnelStream(1, firstPort.port, 'POST');
    const pipeline = new RequestBodyPipeline(body);
    pipeline.attach(first);
    await flush();
    expect(firstPort.sent).toEqual([{ type: 'data', stream: 1, bytes: new Uint8Array([1]) }]);

    pipeline.detach();
    first.fail();
    const secondPort = fakePort();
    const second = new HttpTunnelStream(2, secondPort.port, 'POST');
    await second.takeRequestCredit(PREVIEW_TUNNEL_WINDOW_BYTES);
    pipeline.attach(second);
    await flush();
    expect(secondPort.sent).toEqual([]);

    controller.error(new Error('body failed'));
    await flush();
    expect(secondPort.sent).toEqual([{ type: 'reset', stream: 2, code: 'cancelled' }]);
    expect(await second.ack.wait(50)).toBe('failed');
    expect(await second.headResult()).toEqual({ ok: false, failure: 'unavailable' });
    pipeline.abort();
  });

  it('cancels the active body reader when the attempt fails before acknowledgement', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
      cancel,
    });
    const { port, sent } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'POST');
    const pipeline = new RequestBodyPipeline(body);
    pipeline.attach(stream);
    await flush();
    expect(sent).toEqual([{ type: 'data', stream: 1, bytes: new Uint8Array([1]) }]);

    stream.fail();
    pipeline.abort();
    await flush();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'a tunnel drop', terminate: (stream: HttpTunnelStream) => stream.fail() },
    {
      label: 'a preview server reset',
      terminate: (stream: HttpTunnelStream) =>
        stream.onFrame({ type: 'reset', stream: 1, code: 'cancelled' }),
    },
  ])('aborts a stalled request body on $label', async ({ terminate }) => {
    const { body, cancel } = stalledBody();
    const { port } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'POST');
    const pipeline = new RequestBodyPipeline(body);
    pipeline.attach(stream);
    await flush();
    expect(body.locked).toBe(true);

    terminate(stream);
    await flush();

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it('aborts a stalled request body when the head backstop times out', async () => {
    vi.useFakeTimers();
    const { body, cancel } = stalledBody();
    const { port, sent } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'POST');
    const pipeline = new RequestBodyPipeline(body);
    pipeline.attach(stream);
    await settleMicrotasks();
    expect(body.locked).toBe(true);

    stream.startHeadBackstop(50);
    vi.advanceTimersByTime(50);
    await settleMicrotasks();

    expect(sent).toContainEqual({ type: 'reset', stream: 1, code: 'cancelled' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it('aborts a stalled request body on a disconnect after the response ended', async () => {
    const { body, cancel } = stalledBody();
    const { port } = fakePort();
    const release = vi.fn();
    const stream = new HttpTunnelStream(1, port, 'POST');
    stream.adoptSlot(release);
    stream.onFrame(head(200));
    const result = await stream.headResult();
    if (!result.ok) throw new Error('expected a response');
    stream.onFrame({ type: 'data', stream: 1, bytes: new Uint8Array([97]) });
    stream.onFrame({ type: 'end', stream: 1 });
    const pipeline = new RequestBodyPipeline(body);
    pipeline.attach(stream);
    await flush();
    expect(body.locked).toBe(true);

    stream.fail();
    await flush();

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(release).not.toHaveBeenCalled();
    expect(await result.response.text()).toBe('a');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('aborts immediately without locking the upload reader when attached to a terminated stream', async () => {
    const { body, cancel } = stalledBody();
    const { port } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'POST');
    stream.fail();
    const pipeline = new RequestBodyPipeline(body);
    pipeline.attach(stream);
    await flush();

    expect(body.locked).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('keeps a stalled upload pipeline alive across a dead-tunnel retry', async () => {
    const { body, cancel, enqueue } = stalledBody();
    const firstPort = fakePort();
    const first = new HttpTunnelStream(1, firstPort.port, 'POST');
    const pipeline = new RequestBodyPipeline(body);
    pipeline.attach(first);
    await flush();
    expect(body.locked).toBe(true);

    pipeline.detach();
    first.fail();
    await flush();
    expect(cancel).not.toHaveBeenCalled();

    const secondPort = fakePort();
    const second = new HttpTunnelStream(2, secondPort.port, 'POST');
    pipeline.attach(second);
    await flush();
    enqueue(new Uint8Array([7]));
    await flush();

    expect(cancel).not.toHaveBeenCalled();
    expectSentFrames(secondPort.sent, [{ type: 'data', stream: 2, bytes: new Uint8Array([7]) }]);

    second.fail();
    await flush();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it('resets immediately without waiting for acknowledgement when the body errors', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('body failed'));
      },
    });
    const { port, sent } = fakePort();
    const stream = new HttpTunnelStream(1, port, 'POST');
    const pipeline = new RequestBodyPipeline(body);
    pipeline.attach(stream);
    await flush();
    expect(sent).toEqual([{ type: 'reset', stream: 1, code: 'cancelled' }]);
    expect(await stream.ack.wait(50)).toBe('failed');
    expect(await stream.headResult()).toEqual({ ok: false, failure: 'unavailable' });
    pipeline.abort();
  });
});
