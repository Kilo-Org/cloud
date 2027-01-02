import { describe, expect, it, vi } from 'vitest';
import {
  gateResponseBody,
  previewSocketGate,
  RELAY_MAX_QUEUED_BYTES,
  relaySockets,
  utsSocketGate,
} from './websocket-bridge.js';
import {
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
} from '../uts-socket-revocation.js';

type Listener = (event: unknown) => void;

/** Mirrors workerd: `close()` throws once this side has closed or on an unsendable frame. */
class FakeSocket {
  readonly sent: unknown[] = [];
  readonly closes: Array<{ code: number; reason: string }> = [];
  private closed = false;
  private readonly listeners = new Map<string, Listener[]>();

  accept(): void {}

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(code: number, reason: string): void {
    if (this.closed) throw new TypeError('WebSocket already closed');
    if (code === 1005 || code === 1006 || code === 1015) throw new TypeError('Invalid close code');
    if (new TextEncoder().encode(reason).length > 123) throw new TypeError('Reason too long');
    this.closed = true;
    this.closes.push({ code, reason });
  }

  /** A close frame from the far side; workerd replies to it, so this side is closed too. */
  receiveClose(code: number, reason: string): void {
    this.closed = true;
    this.emit('close', { code, reason });
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function bridge(): { browser: FakeSocket; container: FakeSocket } {
  const browser = new FakeSocket();
  const container = new FakeSocket();
  relaySockets(browser as unknown as WebSocket, container as unknown as WebSocket);
  return { browser, container };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
}

describe('relaySockets message forwarding', () => {
  it('keeps frame order when a Blob frame is followed by a text frame', async () => {
    const { browser, container } = bridge();
    container.emit('message', { data: new Blob([new Uint8Array([1, 2, 3])]) });
    container.emit('message', { data: 'after' });
    await settle();
    expect(browser.sent).toHaveLength(2);
    expect(new Uint8Array(browser.sent[0] as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
    expect(browser.sent[1]).toBe('after');
  });

  it('forwards immediately available text and binary frames before the handler returns', () => {
    const { browser, container } = bridge();
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      const binary = new Uint8Array([1, 2, 3]).buffer;
      container.emit('message', { data: 'now' });
      container.emit('message', { data: binary });
      expect(browser.sent).toEqual(['now', binary]);
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  });

  it('forwards immediately when a fresh UTS gate allows without rechecking', () => {
    const browser = new FakeSocket();
    const container = new FakeSocket();
    const check = vi.fn(async () => 'live' as const);
    const record = {
      sub: 'user-1',
      sid: 'abcdefab-0000-4000-8000-000000000001',
      issuedAt: Math.floor(Date.now() / 1000),
    };
    relaySockets(browser as unknown as WebSocket, container as unknown as WebSocket, {
      gate: utsSocketGate({ record, check }),
    });
    container.emit('message', { data: 'sync' });
    expect(browser.sent).toEqual(['sync']);
    expect(check).not.toHaveBeenCalled();
    browser.emit('close', { code: 1000, reason: '' });
  });

  it('does not throw when the close echoes back to a side that already closed', () => {
    const { browser, container } = bridge();
    container.receiveClose(1000, 'done');
    expect(browser.closes).toEqual([{ code: 1000, reason: 'done' }]);
    expect(() => browser.receiveClose(1000, 'done')).not.toThrow();
    expect(container.closes).toEqual([]);
  });

  it.each([1005, 1006, 1015, 999, 5000])('sends close code %i to the peer as 1000', code => {
    const { browser, container } = bridge();
    container.receiveClose(code, '');
    expect(browser.closes).toEqual([{ code: 1000, reason: '' }]);
  });

  it('keeps an application close code', () => {
    const { browser, container } = bridge();
    container.receiveClose(4001, 'app');
    expect(browser.closes).toEqual([{ code: 4001, reason: 'app' }]);
  });

  it('cuts a close reason to 123 bytes without splitting a character', () => {
    const { browser, container } = bridge();
    container.receiveClose(1000, 'é'.repeat(100));
    const reason = browser.closes[0]?.reason ?? '';
    expect(new TextEncoder().encode(reason).length).toBeLessThanOrEqual(123);
    expect(reason).toBe('é'.repeat(61));
  });

  it('closes the source with 1011 when a send to the peer fails', async () => {
    const { browser, container } = bridge();
    container.send = () => {
      throw new Error('send failed');
    };
    browser.emit('message', { data: 'hello' });
    await settle();
    expect(browser.closes).toEqual([
      { code: 1011, reason: 'Failed to forward message to container' },
    ]);
  });

  it('closes both sockets when the preview credential deadline passes', () => {
    vi.useFakeTimers();
    try {
      const browser = new FakeSocket();
      const container = new FakeSocket();
      relaySockets(browser as unknown as WebSocket, container as unknown as WebSocket, {
        deadline: {
          atMs: Date.now() + 1000,
          closeCode: 1008,
          reason: 'Preview session expired',
        },
      });
      vi.advanceTimersByTime(999);
      expect(browser.closes).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(browser.closes).toEqual([{ code: 1008, reason: 'Preview session expired' }]);
      expect(container.closes).toEqual([{ code: 1008, reason: 'Preview session expired' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['revoked', 1008],
    ['unavailable', 1013],
  ] as const)('closes both idle sockets when the parent check is %s', async (outcome, code) => {
    vi.useFakeTimers();
    try {
      const browser = new FakeSocket();
      const container = new FakeSocket();
      const record = {
        sub: 'user-1',
        sid: 'abcdefab-0000-4000-8000-000000000001',
        issuedAt: Math.floor(Date.now() / 1000),
      };
      const check = vi.fn().mockResolvedValueOnce('live').mockResolvedValueOnce(outcome);
      relaySockets(browser as unknown as WebSocket, container as unknown as WebSocket, {
        gate: utsSocketGate({ record, check }),
      });

      await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
      expect(browser.closes).toEqual([]);
      await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
      expect(check).toHaveBeenLastCalledWith(expect.objectContaining(record));
      expect(browser.closes).toEqual([expect.objectContaining({ code })]);
      expect(container.closes).toEqual(browser.closes);
      await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not relay a frame after missing the revocation window', async () => {
    vi.useFakeTimers();
    try {
      const browser = new FakeSocket();
      const container = new FakeSocket();
      const now = Date.now();
      const check = vi.fn(async () => 'live' as const);
      relaySockets(browser as unknown as WebSocket, container as unknown as WebSocket, {
        gate: utsSocketGate({
          record: {
            sub: 'user-1',
            sid: 'abcdefab-0000-4000-8000-000000000001',
            issuedAt: Math.floor(now / 1000),
          },
          check,
        }),
      });
      vi.setSystemTime(now + 21 * 60_000);
      container.emit('message', { data: 'must not relay' });
      await vi.advanceTimersByTimeAsync(0);
      expect(browser.sent).toEqual([]);
      expect(browser.closes).toEqual([{ code: 1013, reason: 'Session revalidation required' }]);
      expect(check).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('previewSocketGate', () => {
  it('returns immediate allow and close decisions when no check is needed', () => {
    vi.useFakeTimers();
    try {
      const check = vi.fn(async () => 'live' as const);
      const now = Date.now();
      const gate = previewSocketGate({ check, expiresAtMs: now + 1_000 });
      const fresh = gate.check();
      expect(fresh).toEqual({ action: 'allow' });
      expect(fresh).not.toBeInstanceOf(Promise);

      vi.setSystemTime(now + 1_000);
      const expired = gate.check();
      expect(expired).toEqual({
        action: 'close',
        closeCode: 1008,
        reason: 'Preview session expired',
      });
      expect(expired).not.toBeInstanceOf(Promise);

      vi.setSystemTime(now);
      const uncheckedGate = previewSocketGate({ check });
      vi.setSystemTime(now + UTS_SOCKET_MAX_UNCHECKED_MS + 1);
      const unchecked = uncheckedGate.check();
      expect(unchecked).toEqual({
        action: 'close',
        closeCode: 1013,
        reason: 'Session revalidation required',
      });
      expect(unchecked).not.toBeInstanceOf(Promise);
      expect(check).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces concurrent revalidation checks from both directions', async () => {
    vi.useFakeTimers();
    try {
      let resolveCheck: ((outcome: 'live') => void) | undefined;
      const check = vi.fn(
        () =>
          new Promise<'live'>(resolve => {
            resolveCheck = resolve;
          })
      );
      const gate = previewSocketGate({ check });
      vi.setSystemTime(Date.now() + UTS_SOCKET_RECHECK_INTERVAL_MS);
      const first = gate.check();
      const second = gate.check();
      await Promise.resolve();
      expect(check).toHaveBeenCalledTimes(1);
      resolveCheck?.('live');
      expect(await Promise.all([first, second])).toEqual([
        { action: 'allow' },
        { action: 'allow' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the idle cadence anchored to check start when verification has latency', async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      let resolveFirst: ((outcome: 'live') => void) | undefined;
      const check = vi.fn(
        () =>
          new Promise<'live'>(resolve => {
            resolveFirst = resolve;
          })
      );
      const gate = previewSocketGate({ check });
      vi.setSystemTime(start + UTS_SOCKET_RECHECK_INTERVAL_MS);
      const first = gate.check();
      await Promise.resolve();
      expect(check).toHaveBeenCalledTimes(1);

      vi.setSystemTime(start + UTS_SOCKET_RECHECK_INTERVAL_MS + 100);
      resolveFirst?.('live');
      expect(await first).toEqual({ action: 'allow' });

      vi.setSystemTime(start + 2 * UTS_SOCKET_RECHECK_INTERVAL_MS);
      void gate.check();
      await Promise.resolve();
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['revoked', 1008],
    ['unavailable', 1013],
  ] as const)('closes both idle sockets when preview revalidation is %s', async (outcome, code) => {
    vi.useFakeTimers();
    try {
      const browser = new FakeSocket();
      const container = new FakeSocket();
      const check = vi.fn().mockResolvedValueOnce('live').mockResolvedValueOnce(outcome);
      relaySockets(browser as unknown as WebSocket, container as unknown as WebSocket, {
        gate: previewSocketGate({ check }),
      });
      await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
      expect(browser.closes).toEqual([]);
      await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
      expect(browser.closes).toEqual([expect.objectContaining({ code })]);
      expect(container.closes).toEqual(browser.closes);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes before relaying a frame once the credential expires', async () => {
    vi.useFakeTimers();
    try {
      const browser = new FakeSocket();
      const container = new FakeSocket();
      const check = vi.fn(async () => 'live' as const);
      const expiresAtMs = Date.now() + 1000;
      relaySockets(browser as unknown as WebSocket, container as unknown as WebSocket, {
        gate: previewSocketGate({ check, expiresAtMs }),
      });
      vi.setSystemTime(expiresAtMs);
      container.emit('message', { data: 'must not relay' });
      await vi.advanceTimersByTimeAsync(0);
      expect(browser.sent).toEqual([]);
      expect(browser.closes).toEqual([{ code: 1008, reason: 'Preview session expired' }]);
      expect(check).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes with 1013 before relaying a frame after the unchecked window lapses', async () => {
    vi.useFakeTimers();
    try {
      const browser = new FakeSocket();
      const container = new FakeSocket();
      const check = vi.fn(async () => 'live' as const);
      relaySockets(browser as unknown as WebSocket, container as unknown as WebSocket, {
        gate: previewSocketGate({ check }),
      });
      vi.setSystemTime(Date.now() + UTS_SOCKET_MAX_UNCHECKED_MS + 1);
      container.emit('message', { data: 'must not relay' });
      await vi.advanceTimersByTimeAsync(0);
      expect(browser.sent).toEqual([]);
      expect(browser.closes).toEqual([{ code: 1013, reason: 'Session revalidation required' }]);
      expect(check).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('utsSocketGate', () => {
  it('allows immediately before recheck and delegates due and expired checks', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const record = {
        sub: 'user-1',
        sid: 'abcdefab-0000-4000-8000-000000000001',
        issuedAt: Math.floor(now / 1000),
      };
      const check = vi.fn(async () => 'live' as const);
      const gate = utsSocketGate({ record, check });
      const immediate = gate.check();
      expect(immediate).toEqual({ action: 'allow' });
      expect(immediate).not.toBeInstanceOf(Promise);
      expect(check).not.toHaveBeenCalled();

      vi.setSystemTime(now + UTS_SOCKET_RECHECK_INTERVAL_MS);
      const due = gate.check();
      expect(due).toBeInstanceOf(Promise);
      await expect(due).resolves.toEqual({ action: 'allow' });
      expect(check).toHaveBeenCalledTimes(1);

      const afterCheck = gate.check();
      expect(afterCheck).toEqual({ action: 'allow' });
      expect(afterCheck).not.toBeInstanceOf(Promise);

      vi.setSystemTime(now);
      const expiring = utsSocketGate({
        record: { ...record, expiresAt: Math.floor((now + 1_000) / 1000) },
        check,
      });
      expect(expiring.check()).toEqual({ action: 'allow' });
      vi.setSystemTime(now + 2_000);
      await expect(expiring.check()).resolves.toEqual({
        action: 'close',
        closeCode: 1008,
        reason: 'Session expired',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('gateResponseBody', () => {
  it('accepts immediate and asynchronous gate decisions', async () => {
    const allowed = vi.fn(() => ({ action: 'allow' as const }));
    const allowedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk'));
        controller.close();
      },
    });
    const allowedReader = gateResponseBody(allowedBody, {
      gate: { intervalMs: 60_000, check: allowed },
    }).getReader();
    await expect(allowedReader.read()).resolves.toMatchObject({ done: false });
    await expect(allowedReader.read()).resolves.toMatchObject({ done: true });
    expect(allowed).toHaveBeenCalledTimes(1);

    const closed = vi.fn(() => ({
      action: 'close' as const,
      closeCode: 1008,
      reason: 'Preview session revoked',
    }));
    const closedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk'));
      },
    });
    const closedReader = gateResponseBody(closedBody, {
      gate: { intervalMs: 60_000, check: closed },
    }).getReader();
    await expect(closedReader.read()).rejects.toThrow('Preview session revoked');
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('errors and cancels an idle stream when the session expires', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('first'));
        },
        cancel,
      });
      const gated = gateResponseBody(body, { expiresAtMs: Date.now() + 1_000 });
      const reader = gated.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');

      const next = reader.read();
      const rejection = expect(next).rejects.toThrow('Preview session expired');
      await vi.advanceTimersByTimeAsync(1_000);
      await rejection;
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a chunk when the gate allows only after the deadline', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const deadline = Date.now() + 1_000;
      let resolveCheck!: (result: { action: 'allow' }) => void;
      const check = vi.fn(
        () =>
          new Promise<{ action: 'allow' }>(resolve => {
            resolveCheck = resolve;
          })
      );
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('late'));
        },
        cancel,
      });
      const gated = gateResponseBody(body, {
        expiresAtMs: deadline,
        gate: { intervalMs: 60_000, check },
      });
      const reader = gated.getReader();
      const read = reader.read();
      await vi.advanceTimersByTimeAsync(0);
      expect(check).toHaveBeenCalledTimes(1);

      vi.setSystemTime(deadline);
      resolveCheck({ action: 'allow' });
      await expect(read).rejects.toThrow('Preview session expired');
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves no timers when the first pull arrives after expiry', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const check = vi.fn(async () => ({ action: 'allow' as const }));
      const gated = gateResponseBody(
        new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}), cancel }),
        {
          expiresAtMs: Date.now() + 1_000,
          gate: { intervalMs: 60_000, check },
        }
      );
      const reader = gated.getReader();
      await vi.advanceTimersByTimeAsync(2_000);

      await expect(reader.read()).rejects.toThrow('Preview session expired');
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(check).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears timers and closes when upstream ends between downstream reads', async () => {
    vi.useFakeTimers();
    try {
      let upstream!: ReadableStreamDefaultController<Uint8Array>;
      const gate = { intervalMs: 60_000, check: vi.fn(async () => ({ action: 'allow' as const })) };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          upstream = controller;
          controller.enqueue(new TextEncoder().encode('first'));
        },
      });
      const gated = gateResponseBody(body, { expiresAtMs: Date.now() + 1_000, gate });
      const reader = gated.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      upstream.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(61_000);
      await expect(reader.read()).resolves.toMatchObject({ done: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves an upstream error between downstream reads', async () => {
    vi.useFakeTimers();
    try {
      let upstream!: ReadableStreamDefaultController<Uint8Array>;
      const gate = { intervalMs: 60_000, check: vi.fn(async () => ({ action: 'allow' as const })) };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          upstream = controller;
          controller.enqueue(new TextEncoder().encode('first'));
        },
      });
      const gated = gateResponseBody(body, { expiresAtMs: Date.now() + 1_000, gate });
      const reader = gated.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');

      upstream.error(new Error('upstream failed'));
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(61_000);
      await expect(reader.read()).rejects.toThrow('upstream failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('delivers a final chunk awaiting authorization before closing', async () => {
    vi.useFakeTimers();
    try {
      let resolveCheck!: (result: { action: 'allow' }) => void;
      const check = vi.fn(
        () =>
          new Promise<{ action: 'allow' }>(resolve => {
            resolveCheck = resolve;
          })
      );
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('final'));
          controller.close();
        },
      });
      const gated = gateResponseBody(body, { gate: { intervalMs: 60_000, check } });
      const reader = gated.getReader();
      const first = reader.read();
      await vi.advanceTimersByTimeAsync(0);
      expect(check).toHaveBeenCalledTimes(1);

      resolveCheck({ action: 'allow' });
      await expect(first).resolves.toMatchObject({ done: false });
      await expect(reader.read()).resolves.toMatchObject({ done: true });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('errors the stream before emitting a chunk once the gate closes', async () => {
    const cancel = vi.fn();
    const check = vi.fn().mockResolvedValueOnce({ action: 'allow' }).mockResolvedValueOnce({
      action: 'close',
      closeCode: 1008,
      reason: 'Preview session revoked',
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first'));
        controller.enqueue(new TextEncoder().encode('second'));
      },
      cancel,
    });
    const gated = gateResponseBody(body, { gate: { intervalMs: 60_000, check } });
    const reader = gated.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
    await expect(reader.read()).rejects.toThrow('Preview session revoked');
    expect(check).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('clears timers on EOF and after downstream cancellation', async () => {
    vi.useFakeTimers();
    try {
      const gate = { intervalMs: 60_000, check: vi.fn(async () => ({ action: 'allow' as const })) };
      const completed = gateResponseBody(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('done'));
            controller.close();
          },
        }),
        { expiresAtMs: Date.now() + 60_000, gate }
      );
      const completedReader = completed.getReader();
      expect(new TextDecoder().decode((await completedReader.read()).value)).toBe('done');
      await expect(completedReader.read()).resolves.toMatchObject({ done: true });
      expect(vi.getTimerCount()).toBe(0);

      const pending = gateResponseBody(
        new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }),
        { expiresAtMs: Date.now() + 60_000, gate }
      );
      const pendingReader = pending.getReader();
      const read = pendingReader.read();
      await vi.advanceTimersByTimeAsync(0);
      await pendingReader.cancel('stop');
      await expect(read).resolves.toMatchObject({ done: true });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('relaySockets', () => {
  it('forwards immediately allowed text frames synchronously through the real preview gate', () => {
    const client = new FakeSocket();
    const upstream = new FakeSocket();
    const check = vi.fn(async () => 'live' as const);
    relaySockets(client as unknown as WebSocket, upstream as unknown as WebSocket, {
      gate: previewSocketGate({ check }),
    });
    upstream.emit('message', { data: 'sync' });
    expect(client.sent).toEqual(['sync']);
    expect(check).not.toHaveBeenCalled();
    client.emit('close', { code: 1000, reason: '' });
  });

  it('waits for a pending gate result before starting the next frame check', async () => {
    const client = new FakeSocket();
    const upstream = new FakeSocket();
    const first = Promise.withResolvers<{ action: 'allow' }>();
    let calls = 0;
    const check = vi.fn(() => {
      calls += 1;
      return calls === 1 ? first.promise : { action: 'allow' as const };
    });
    relaySockets(client as unknown as WebSocket, upstream as unknown as WebSocket, {
      gate: { intervalMs: 60_000, check },
    });
    upstream.emit('message', { data: 'one' });
    upstream.emit('message', { data: 'two' });
    expect(client.sent).toEqual([]);
    expect(check).toHaveBeenCalledTimes(1);

    first.resolve({ action: 'allow' });
    await settle();
    expect(client.sent).toEqual(['one', 'two']);
    expect(check).toHaveBeenCalledTimes(2);
    client.emit('close', { code: 1000, reason: '' });
  });

  it('keeps order when a gate reentrantly emits another frame before allowing', async () => {
    const client = new FakeSocket();
    const upstream = new FakeSocket();
    let reentered = false;
    relaySockets(client as unknown as WebSocket, upstream as unknown as WebSocket, {
      gate: {
        intervalMs: 60_000,
        check() {
          if (!reentered) {
            reentered = true;
            upstream.emit('message', { data: 'second' });
          }
          return { action: 'allow' };
        },
      },
    });
    upstream.emit('message', { data: 'first' });
    expect(client.sent).toEqual(['first']);
    await settle();
    expect(client.sent).toEqual(['first', 'second']);
    client.emit('close', { code: 1000, reason: '' });
  });

  it.each([
    ['ascii', 'hello', 5],
    ['two-byte', 'café', 5],
    ['three-byte', '€€', 6],
    ['surrogate pair', '😀', 4],
    ['unpaired high surrogate', '\ud83d', 3],
    ['unpaired low surrogate', '\ude00', 3],
    ['mixed', 'aé€😀\ud800', 13],
  ] as const)('measures %s text frames as %i UTF-8 bytes', (_, text, bytes) => {
    const client = new FakeSocket();
    const upstream = new FakeSocket();
    relaySockets(client as unknown as WebSocket, upstream as unknown as WebSocket, {
      maxFrameBytes: { bytes, reason: 'Terminal frame too large' },
    });
    upstream.emit('message', { data: text });
    expect(client.sent).toEqual([text]);
    expect(client.closes).toEqual([]);

    const oversizedClient = new FakeSocket();
    const oversizedUpstream = new FakeSocket();
    relaySockets(
      oversizedClient as unknown as WebSocket,
      oversizedUpstream as unknown as WebSocket,
      { maxFrameBytes: { bytes: bytes - 1, reason: 'Terminal frame too large' } }
    );
    oversizedUpstream.emit('message', { data: text });
    expect(oversizedClient.closes).toEqual([{ code: 1009, reason: 'Terminal frame too large' }]);
    expect(oversizedUpstream.sent).toEqual([]);
  });

  it('counts unpaired surrogates at three UTF-8 bytes each toward the queue bound', () => {
    const client = new FakeSocket();
    const upstream = new FakeSocket();
    relaySockets(client as unknown as WebSocket, upstream as unknown as WebSocket, {
      gate: { check: () => new Promise(() => undefined), intervalMs: 60_000 },
    });
    const frame = '\ud800'.repeat(4 * 1024 * 1024);
    upstream.emit('message', { data: frame });
    expect(client.closes).toEqual([]);
    upstream.emit('message', { data: frame });
    const closed = [{ code: 1013, reason: 'Connection is too slow' }];
    expect(client.closes).toEqual(closed);
    expect(upstream.closes).toEqual(closed);
    expect(client.sent).toEqual([]);
  });

  it('applies the frame limit to a Blob after conversion', async () => {
    const client = new FakeSocket();
    const upstream = new FakeSocket();
    relaySockets(client as unknown as WebSocket, upstream as unknown as WebSocket, {
      maxFrameBytes: { bytes: 2, reason: 'Terminal frame too large' },
    });
    upstream.emit('message', { data: new Blob([new Uint8Array([1, 2, 3])]) });
    await settle();
    expect(client.closes).toEqual([{ code: 1009, reason: 'Terminal frame too large' }]);
    expect(upstream.sent).toEqual([]);
  });

  it('keeps a relay open when its deadline is beyond the longest timer', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      const ninetyDays = 90 * 24 * 60 * 60 * 1000;
      relaySockets(client as unknown as WebSocket, upstream as unknown as WebSocket, {
        deadline: { atMs: Date.now() + ninetyDays, closeCode: 4001, reason: 'Credential expired' },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.closes).toEqual([]);
      expect(upstream.closes).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes both sockets with 1009 when a frame exceeds the relay frame limit', async () => {
    const client = new FakeSocket();
    const upstream = new FakeSocket();
    relaySockets(client as unknown as WebSocket, upstream as unknown as WebSocket, {
      maxFrameBytes: { bytes: 4, reason: 'Terminal frame too large' },
    });
    client.emit('message', { data: 'hello' });
    await settle();
    expect(client.closes).toEqual([{ code: 1009, reason: 'Terminal frame too large' }]);
    expect(upstream.closes).toEqual([{ code: 1009, reason: 'Terminal frame too large' }]);
    expect(upstream.sent).toEqual([]);
    client.emit('message', { data: 'ok' });
    await settle();
    expect(upstream.sent).toEqual([]);
  });

  it.each([
    { name: 'large frames', data: 'x'.repeat(1024 * 1024), frames: 32 },
    // 3 MiB each in UTF-8, so the sixth frame passes the 16 MiB bound.
    { name: 'multibyte frames', data: '\u20ac'.repeat(1024 * 1024), frames: 6 },
    { name: 'empty frames', data: '', frames: 100_000 },
  ])('closes both sockets when $name queue behind a slow gate', ({ data, frames }) => {
    const client = new FakeSocket();
    const upstream = new FakeSocket();
    relaySockets(client as unknown as WebSocket, upstream as unknown as WebSocket, {
      gate: { check: () => new Promise(() => undefined), intervalMs: 60_000 },
    });
    for (let index = 0; index < frames; index += 1) upstream.emit('message', { data });
    const closed = [{ code: 1013, reason: 'Connection is too slow' }];
    expect(client.closes).toEqual(closed);
    expect(upstream.closes).toEqual(closed);
    expect(client.sent).toEqual([]);
  });

  it('relays one frame larger than the queue bound', async () => {
    const client = new FakeSocket();
    const upstream = new FakeSocket();
    relaySockets(client as unknown as WebSocket, upstream as unknown as WebSocket);
    const frame = new ArrayBuffer(RELAY_MAX_QUEUED_BYTES + 1);
    upstream.emit('message', { data: frame });
    await settle();
    expect(client.sent).toEqual([frame]);
    expect(client.closes).toEqual([]);
  });

  it('fails closed when the recheck gate throws synchronously', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      relaySockets(client as unknown as WebSocket, upstream as unknown as WebSocket, {
        gate: {
          intervalMs: 60_000,
          check() {
            throw new Error('gate failed');
          },
        },
      });
      expect(client.closes).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      const closed = [{ code: 1013, reason: 'Session check unavailable' }];
      expect(client.closes).toEqual(closed);
      expect(upstream.closes).toEqual(closed);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed when the recheck gate rejects', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      relaySockets(client as unknown as WebSocket, upstream as unknown as WebSocket, {
        gate: {
          intervalMs: 60_000,
          check: () => Promise.reject(new Error('gate failed')),
        },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      const closed = [{ code: 1013, reason: 'Session check unavailable' }];
      expect(client.closes).toEqual(closed);
      expect(upstream.closes).toEqual(closed);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a deferred upstream close when a queued frame gate never settles', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      const check = vi.fn(() => new Promise<never>(() => {}));
      relaySockets(client as unknown as WebSocket, upstream as unknown as WebSocket, {
        gate: { intervalMs: 60_000, check },
      });
      upstream.emit('message', { data: 'exit' });
      upstream.receiveClose(1000, 'Terminal exited');
      await vi.advanceTimersByTimeAsync(4_999);
      expect(check).toHaveBeenCalledTimes(1);
      expect(client.closes).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(client.closes).toEqual([{ code: 1000, reason: 'Terminal exited' }]);
    } finally {
      vi.useRealTimers();
    }
  });
});
