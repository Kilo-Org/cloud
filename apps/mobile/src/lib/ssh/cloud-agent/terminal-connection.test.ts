import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  TerminalConnection,
  type TerminalOperations,
  type TerminalSocket,
  type TerminalState,
} from './terminal-connection';
import { parseTerminalFrame, type TerminalFrame } from './terminal-protocol';

const SANDBOX_SLEEPING = 'The sandbox is sleeping. Send a message to resume.';
/** Leading-edge cooldown window for coalescing rapid geometry bursts. */
const RESIZE_COALESCE_MS = 100;
/** Fixed deadline for coalescing terminal output before crossing to native. */
const OUTPUT_COALESCE_MS = 16;

type FakeSocket = TerminalSocket & {
  url: string;
  sent: Uint8Array[];
  closed: { code: number; reason: string }[];
  open(): void;
  message(data: string | ArrayBuffer): void;
  fail(): void;
  end(code: number, reason: string): void;
};

function createSocket(url: string): FakeSocket {
  const openListeners: (() => void)[] = [];
  const messageListeners: ((frame: TerminalFrame) => void)[] = [];
  const errorListeners: (() => void)[] = [];
  const closeListeners: ((event: { code: number; reason: string }) => void)[] = [];

  const socket: FakeSocket = {
    url,
    sent: [],
    closed: [],
    send(bytes) {
      socket.sent.push(bytes);
    },
    close(code, reason) {
      socket.closed.push({ code, reason });
    },
    onOpen(listener) {
      openListeners.push(listener);
    },
    onMessage(listener) {
      messageListeners.push(listener);
    },
    onError(listener) {
      errorListeners.push(listener);
    },
    onClose(listener) {
      closeListeners.push(listener);
    },
    open() {
      for (const listener of openListeners) {
        listener();
      }
    },
    fail() {
      for (const listener of errorListeners) {
        listener();
      }
    },
    message(raw) {
      const frame = parseTerminalFrame(raw);
      if (frame === null) {
        throw new Error('A socket message is text or binary');
      }
      for (const listener of messageListeners) {
        listener(frame);
      }
    },
    end(code, reason) {
      for (const listener of closeListeners) {
        listener({ code, reason });
      }
    },
  };

  return socket;
}

function trpcError(code: string, message: string) {
  return Object.assign(new Error(message), { data: { code, message } });
}

function createHarness(overrides: { operations?: Partial<TerminalOperations> } = {}) {
  const sockets: FakeSocket[] = [];
  const states: TerminalState[] = [];
  const data: Uint8Array[] = [];
  const closed: { exitStatus: number | null; error: string | null }[] = [];
  const events: string[] = [];

  const operations: TerminalOperations = {
    create: vi.fn<TerminalOperations['create']>(() =>
      Promise.resolve({ ptyId: 'pty_1', wsUrl: '/terminal?ptyId=pty_1' })
    ),
    refreshTicket: vi.fn<TerminalOperations['refreshTicket']>(() =>
      Promise.resolve({ wsUrl: '/terminal?ptyId=pty_1&ticket=2' })
    ),
    resize: vi.fn<TerminalOperations['resize']>(),
    close: vi.fn<TerminalOperations['close']>(),
    ...overrides.operations,
  };

  const connection = new TerminalConnection({
    baseUrl: 'https://worker.test',
    operations,
    socketFor: url => {
      const socket = createSocket(url);
      sockets.push(socket);
      return socket;
    },
    onState: state => {
      states.push(state);
      events.push(`state:${state.kind}`);
    },
    onData: bytes => {
      data.push(bytes);
      events.push('data');
    },
    onClosed: notice => {
      closed.push(notice);
      events.push('closed');
    },
  });

  return { connection, operations, sockets, states, data, closed, events };
}

async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('TerminalConnection', () => {
  it('does not open a refreshed socket after unmount during ticket refresh', async () => {
    const ticket = Promise.withResolvers<{ wsUrl: string }>();
    const refreshTicket = vi.fn(() => ticket.promise);
    const harness = createHarness({ operations: { refreshTicket } });
    harness.connection.start();
    await flush();
    harness.connection.retry();
    expect(refreshTicket).toHaveBeenCalledOnce();
    harness.connection.stop();
    ticket.resolve({ wsUrl: '/terminal?ticket=late' });
    await flush();
    expect(harness.sockets).toHaveLength(1);
    expect(harness.operations.close).toHaveBeenCalledExactlyOnceWith({ ptyId: 'pty_1' });
  });

  it('creates a pty, opens its socket, and feeds the bytes the shell prints', async () => {
    const harness = createHarness();

    harness.connection.start();
    await flush();

    expect(harness.states).toEqual([{ kind: 'connecting' }]);
    expect(harness.operations.create).toHaveBeenCalledWith({});
    expect(harness.sockets.at(-1)?.url).toBe('wss://worker.test/terminal?ptyId=pty_1');

    harness.sockets.at(-1)?.open();
    expect(harness.states.at(-1)).toEqual({ kind: 'connected' });

    harness.sockets.at(-1)?.message(new Uint8Array([0x68, 0x69]).buffer);
    harness.sockets.at(-1)?.message('ok\n');

    expect(harness.data).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS);

    expect(harness.data).toEqual([new TextEncoder().encode('hiok\n')]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops the control frames a socket carries instead of painting them', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();

    harness.sockets.at(-1)?.message('\u0000{"cursor":3}');
    harness.sockets.at(-1)?.message(new Uint8Array([0x00, 0x01]).buffer);
    harness.sockets.at(-1)?.message('{"cursor":"12"}');

    expect(harness.data).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('coalesces a burst of mixed output into one native feed in arrival order', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();

    socket?.message(new Uint8Array([0x61, 0x62]).buffer);
    socket?.message('\u0000{"cursor":4}');
    socket?.message('78');
    socket?.message(new Uint8Array([0x79]).buffer);
    for (let index = 0; index < 60; index += 1) {
      socket?.message(new Uint8Array([(index % 255) + 1]).buffer);
    }

    expect(harness.data).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS);

    const expected = new Uint8Array([
      0x61,
      0x62,
      0x37,
      0x38,
      0x79,
      ...Array.from({ length: 60 }, (_, index) => (index % 255) + 1),
    ]);
    expect(harness.data).toHaveLength(1);
    expect(harness.data[0]).toEqual(expected);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flushes a burst on one fixed deadline without resetting it for later chunks', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();

    socket?.message('a');
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS - 1);
    socket?.message('b');
    expect(harness.data).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(harness.data).toEqual([new TextEncoder().encode('ab')]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('delivers consecutive coalesce windows separately in order', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();

    socket?.message('one');
    socket?.message('two');
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS);
    socket?.message('three');

    expect(harness.data).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS);
    expect(harness.data).toEqual([
      new TextEncoder().encode('onetwo'),
      new TextEncoder().encode('three'),
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flushes immediately at the chunk bound and the byte bound', async () => {
    const chunks = createHarness();
    chunks.connection.start();
    await flush();
    const chunkSocket = chunks.sockets.at(-1);
    chunkSocket?.open();
    for (let index = 0; index < 64; index += 1) {
      chunkSocket?.message(new Uint8Array([index + 1]).buffer);
    }
    expect(chunks.data).toHaveLength(1);
    expect(chunks.data[0]).toEqual(new Uint8Array(Array.from({ length: 64 }, (_, i) => i + 1)));
    expect(vi.getTimerCount()).toBe(0);

    const bytes = createHarness();
    bytes.connection.start();
    await flush();
    const byteSocket = bytes.sockets.at(-1);
    byteSocket?.open();
    byteSocket?.message(new Uint8Array(32 * 1024).fill(122).buffer);
    byteSocket?.message(new Uint8Array(32 * 1024).fill(122).buffer);
    expect(bytes.data).toHaveLength(1);
    expect(bytes.data[0]?.byteLength).toBe(64 * 1024);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes a lone and an oversized chunk through without copying or concatenating', async () => {
    const lone = createHarness();
    lone.connection.start();
    await flush();
    const loneSocket = lone.sockets.at(-1);
    loneSocket?.open();
    const loneBuffer = new Uint8Array([0x68, 0x69]).buffer;
    loneSocket?.message(loneBuffer);
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS);
    expect(lone.data).toHaveLength(1);
    expect(lone.data[0]?.buffer).toBe(loneBuffer);
    expect(lone.data[0]).toEqual(new Uint8Array([0x68, 0x69]));

    const oversized = createHarness();
    oversized.connection.start();
    await flush();
    const oversizedSocket = oversized.sockets.at(-1);
    oversizedSocket?.open();
    const largeBuffer = new Uint8Array(64 * 1024).fill(122).buffer;
    oversizedSocket?.message(largeBuffer);
    expect(oversized.data).toHaveLength(1);
    expect(oversized.data[0]?.buffer).toBe(largeBuffer);
    expect(oversized.data[0]?.byteLength).toBe(64 * 1024);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flushes pending output before a final close notification', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();

    socket?.message('last output\n');
    expect(harness.data).toEqual([]);
    socket?.end(1000, 'PTY session ended');

    expect(harness.data).toEqual([new TextEncoder().encode('last output\n')]);
    expect(harness.events.slice(-3)).toEqual(['data', 'state:exited', 'closed']);
    expect(harness.closed).toEqual([{ exitStatus: 0, error: null }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flushes pending output before scheduling a reconnect', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();
    socket?.message('retry me');

    socket?.end(1006, '');

    expect(harness.data).toEqual([new TextEncoder().encode('retry me')]);
    expect(harness.states.at(-1)).toEqual({ kind: 'reconnecting', attempt: 1 });
    expect(vi.getTimerCount()).toBe(1);
  });

  it('flushes pending output before an error schedules a reconnect', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.message('before error');
    expect(harness.data).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);

    socket?.fail();

    expect(harness.data).toEqual([new TextEncoder().encode('before error')]);
    expect(harness.states.at(-1)).toEqual({ kind: 'reconnecting', attempt: 0 });
    expect(harness.events.slice(-2)).toEqual(['data', 'state:reconnecting']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flushes pending output synchronously when an open socket errors', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();
    socket?.message('last before error');
    expect(harness.data).toEqual([]);

    socket?.fail();

    expect(harness.data).toEqual([new TextEncoder().encode('last before error')]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flushes pending output before stop and cancels the scheduled flush', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();

    socket?.message('before stop');
    harness.connection.stop();
    expect(harness.data).toEqual([new TextEncoder().encode('before stop')]);
    expect(vi.getTimerCount()).toBe(0);

    socket?.message('after stop');
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS);
    expect(harness.data).toEqual([new TextEncoder().encode('before stop')]);
    expect(harness.closed).toEqual([]);
  });

  it('closes the superseded socket and ignores its events after replacement', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    const first = harness.sockets.at(-1);
    first?.open();
    first?.message('old');
    harness.connection.retry();
    await flush();

    expect(harness.data).toEqual([new TextEncoder().encode('old')]);
    expect(first?.closed).toEqual([{ code: 1000, reason: 'Terminal reconnecting' }]);
    expect(harness.operations.close).not.toHaveBeenCalled();
    const second = harness.sockets.at(-1);
    expect(second).not.toBe(first);
    second?.open();
    first?.message('stale');
    second?.message('new');
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS);
    expect(harness.data).toEqual([
      new TextEncoder().encode('old'),
      new TextEncoder().encode('new'),
    ]);
  });

  it('sends the geometry the view holds when the socket opens and on every later change', async () => {
    const harness = createHarness();

    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();

    expect(harness.operations.create).toHaveBeenCalledWith({ cols: 80, rows: 24 });
    expect(harness.operations.resize).not.toHaveBeenCalled();

    harness.sockets.at(-1)?.open();
    expect(harness.operations.resize).toHaveBeenLastCalledWith({
      ptyId: 'pty_1',
      cols: 80,
      rows: 24,
    });

    harness.connection.setSize(120, 40);
    expect(harness.operations.resize).toHaveBeenLastCalledWith({
      ptyId: 'pty_1',
      cols: 120,
      rows: 40,
    });
  });

  it('shows a reconnect while a socket still cannot open', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();

    harness.sockets.at(-1)?.fail();
    expect(harness.states.at(-1)).toEqual({ kind: 'reconnecting', attempt: 0 });

    harness.sockets.at(-1)?.open();
    harness.sockets.at(-1)?.fail();
    expect(harness.states.at(-1)).toEqual({ kind: 'connected' });
  });

  it('reconnects with a fresh ticket for the same pty', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();

    harness.sockets.at(-1)?.end(1006, '');
    expect(harness.states.at(-1)).toEqual({ kind: 'reconnecting', attempt: 1 });

    await vi.advanceTimersByTimeAsync(1_000);

    expect(harness.operations.refreshTicket).toHaveBeenCalledWith({ ptyId: 'pty_1' });
    expect(harness.operations.create).toHaveBeenCalledTimes(1);
    expect(harness.sockets).toHaveLength(2);
    expect(harness.sockets.at(-1)?.url).toBe('wss://worker.test/terminal?ptyId=pty_1&ticket=2');

    harness.sockets.at(-1)?.open();
    expect(harness.states.at(-1)).toEqual({ kind: 'connected' });
  });

  it('stops on a sleeping sandbox and creates a new pty on retry', async () => {
    const create = vi
      .fn<TerminalOperations['create']>()
      .mockRejectedValueOnce(trpcError('SERVICE_UNAVAILABLE', SANDBOX_SLEEPING))
      .mockResolvedValue({ ptyId: 'pty_2', wsUrl: '/terminal?ptyId=pty_2' });
    const harness = createHarness({ operations: { create } });

    harness.connection.start();
    await flush();

    expect(harness.states.at(-1)).toEqual({ kind: 'stopped' });
    expect(harness.sockets).toHaveLength(0);

    harness.connection.retry();
    await flush();

    expect(create).toHaveBeenCalledTimes(2);
    expect(harness.sockets.at(-1)?.url).toBe('wss://worker.test/terminal?ptyId=pty_2');
  });

  it('gives up on a session that never allows a terminal', async () => {
    const harness = createHarness({
      operations: {
        create: vi.fn<TerminalOperations['create']>(() =>
          Promise.reject(new Error('Only interactive Cloud Agent sessions have a terminal'))
        ),
      },
    });

    harness.connection.start();
    await flush();

    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'forbidden' });
    expect(harness.sockets).toHaveLength(0);
  });

  it('closes the pty on exit and reports the exit', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();

    harness.sockets.at(-1)?.end(1000, 'PTY session ended');

    expect(harness.states.at(-1)).toEqual({ kind: 'exited' });
    expect(harness.closed).toEqual([{ exitStatus: 0, error: null }]);
    expect(harness.operations.close).toHaveBeenCalledWith({ ptyId: 'pty_1' });
  });

  it('drops input while no socket is open', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();

    harness.connection.send(new TextEncoder().encode('ls'));
    expect(harness.sockets.at(-1)?.sent).toEqual([]);

    harness.sockets.at(-1)?.open();
    harness.connection.send(new TextEncoder().encode('ls'));
    expect(harness.sockets.at(-1)?.sent).toEqual([new TextEncoder().encode('ls')]);
  });

  it('tears the socket and the pty down without reporting another state', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();
    const socket = harness.sockets.at(-1);
    const stateCount = harness.states.length;

    harness.connection.stop();

    expect(socket?.closed).toEqual([{ code: 1000, reason: 'Terminal closed' }]);
    expect(harness.operations.close).toHaveBeenCalledWith({ ptyId: 'pty_1' });
    expect(harness.states).toHaveLength(stateCount);
  });

  it('closes a pty whose create lands after the screen unmounted', async () => {
    const created = Promise.withResolvers<{ ptyId: string; wsUrl: string }>();
    const harness = createHarness({ operations: { create: vi.fn(() => created.promise) } });

    harness.connection.start();
    harness.connection.stop();
    created.resolve({ ptyId: 'pty_late', wsUrl: '/terminal?ptyId=pty_late' });
    await flush();

    expect(harness.operations.close).toHaveBeenCalledWith({ ptyId: 'pty_late' });
    expect(harness.sockets).toHaveLength(0);
    // The screen saw this terminal connect, and nothing after it unmounted.
    expect(harness.states).toEqual([{ kind: 'connecting' }]);
  });

  it('ignores setSize calls with unchanged geometry', async () => {
    const harness = createHarness();
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    expect(harness.operations.create).toHaveBeenCalledWith({ cols: 80, rows: 24 });

    harness.sockets.at(-1)?.open();
    expect(harness.operations.resize).toHaveBeenCalledExactlyOnceWith({
      ptyId: 'pty_1',
      cols: 80,
      rows: 24,
    });
    expect(vi.getTimerCount()).toBe(0);

    harness.connection.setSize(80, 24);
    harness.connection.setSize(80, 24);
    expect(harness.operations.resize).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resends geometry on reconnect to the same pty in case the previous resize was dropped', async () => {
    const harness = createHarness();
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();
    expect(harness.operations.resize).toHaveBeenCalledExactlyOnceWith({
      ptyId: 'pty_1',
      cols: 80,
      rows: 24,
    });

    harness.sockets.at(-1)?.end(1006, '');
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(harness.sockets).toHaveLength(2);

    harness.sockets.at(-1)?.open();
    expect(harness.operations.resize).toHaveBeenCalledTimes(2);
    expect(harness.operations.resize).toHaveBeenLastCalledWith({
      ptyId: 'pty_1',
      cols: 80,
      rows: 24,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('delivers initial and immediate subsequent resizes on a new pty after retry', async () => {
    const create = vi
      .fn<TerminalOperations['create']>()
      .mockRejectedValueOnce(trpcError('SERVICE_UNAVAILABLE', SANDBOX_SLEEPING))
      .mockResolvedValue({ ptyId: 'pty_2', wsUrl: '/terminal?ptyId=pty_2' });
    const harness = createHarness({ operations: { create } });
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    expect(harness.states.at(-1)).toEqual({ kind: 'stopped' });

    harness.connection.retry();
    await flush();
    harness.sockets.at(-1)?.open();
    expect(harness.operations.resize).toHaveBeenCalledExactlyOnceWith({
      ptyId: 'pty_2',
      cols: 80,
      rows: 24,
    });
    expect(vi.getTimerCount()).toBe(0);

    harness.connection.setSize(100, 30);
    expect(harness.operations.resize).toHaveBeenLastCalledWith({
      ptyId: 'pty_2',
      cols: 100,
      rows: 30,
    });
    expect(harness.operations.resize).toHaveBeenCalledTimes(2);
  });

  it('coalesces a burst of geometry changes into a leading and trailing resize', async () => {
    const harness = createHarness();
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();
    expect(harness.operations.resize).toHaveBeenCalledOnce();

    harness.connection.setSize(81, 24);
    expect(harness.operations.resize).toHaveBeenCalledTimes(2);
    expect(harness.operations.resize).toHaveBeenLastCalledWith({
      ptyId: 'pty_1',
      cols: 81,
      rows: 24,
    });

    harness.connection.setSize(82, 24);
    harness.connection.setSize(83, 24);
    harness.connection.setSize(84, 24);
    expect(harness.operations.resize).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(RESIZE_COALESCE_MS);
    expect(harness.operations.resize).toHaveBeenCalledTimes(3);
    expect(harness.operations.resize).toHaveBeenLastCalledWith({
      ptyId: 'pty_1',
      cols: 84,
      rows: 24,
    });

    await vi.advanceTimersByTimeAsync(RESIZE_COALESCE_MS);
    expect(harness.operations.resize).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('re-arms the coalesce window during a sustained burst', async () => {
    const harness = createHarness();
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();
    expect(harness.operations.resize).toHaveBeenCalledOnce();

    harness.connection.setSize(81, 24);
    expect(harness.operations.resize).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(50);
    harness.connection.setSize(82, 24);
    expect(harness.operations.resize).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(50);
    expect(harness.operations.resize).toHaveBeenCalledTimes(3);
    expect(harness.operations.resize).toHaveBeenLastCalledWith({
      ptyId: 'pty_1',
      cols: 82,
      rows: 24,
    });

    await vi.advanceTimersByTimeAsync(50);
    harness.connection.setSize(83, 24);
    expect(harness.operations.resize).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(50);
    expect(harness.operations.resize).toHaveBeenCalledTimes(4);
    expect(harness.operations.resize).toHaveBeenLastCalledWith({
      ptyId: 'pty_1',
      cols: 83,
      rows: 24,
    });
    expect(vi.getTimerCount()).toBe(1);
  });

  it('skips the trailing resize when a burst returns to the last sent geometry', async () => {
    const harness = createHarness();
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();
    expect(harness.operations.resize).toHaveBeenCalledOnce();

    harness.connection.setSize(81, 24);
    expect(harness.operations.resize).toHaveBeenCalledTimes(2);
    harness.connection.setSize(82, 24);
    harness.connection.setSize(81, 24);

    await vi.advanceTimersByTimeAsync(RESIZE_COALESCE_MS);
    expect(harness.operations.resize).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears pending resize state on sleep so the next pty receives its geometry', async () => {
    const refreshTicket = vi
      .fn<TerminalOperations['refreshTicket']>()
      .mockRejectedValueOnce(trpcError('SERVICE_UNAVAILABLE', SANDBOX_SLEEPING));
    const create = vi
      .fn<TerminalOperations['create']>()
      .mockResolvedValueOnce({ ptyId: 'pty_1', wsUrl: '/terminal?ptyId=pty_1' })
      .mockResolvedValueOnce({ ptyId: 'pty_2', wsUrl: '/terminal?ptyId=pty_2' });
    const harness = createHarness({ operations: { create, refreshTicket } });
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();
    expect(harness.operations.resize).toHaveBeenCalledOnce();

    harness.connection.setSize(81, 24);
    expect(harness.operations.resize).toHaveBeenCalledTimes(2);
    harness.connection.retry();
    await flush();
    expect(harness.states.at(-1)).toEqual({ kind: 'stopped' });
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(RESIZE_COALESCE_MS);
    expect(harness.operations.resize).toHaveBeenCalledTimes(2);

    harness.connection.retry();
    await flush();
    harness.sockets.at(-1)?.open();
    expect(harness.operations.resize).toHaveBeenLastCalledWith({
      ptyId: 'pty_2',
      cols: 81,
      rows: 24,
    });
    expect(harness.operations.resize).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears pending and recorded resizes when a pty closes or the screen stops', async () => {
    const exited = createHarness();
    exited.connection.setSize(80, 24);
    exited.connection.start();
    await flush();
    exited.sockets.at(-1)?.open();
    exited.connection.setSize(81, 24);
    expect(vi.getTimerCount()).toBe(1);

    exited.sockets.at(-1)?.end(1000, 'PTY session ended');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(RESIZE_COALESCE_MS);
    expect(exited.operations.resize).toHaveBeenCalledTimes(2);

    exited.connection.retry();
    await flush();
    exited.sockets.at(-1)?.open();
    expect(exited.operations.resize).toHaveBeenLastCalledWith({
      ptyId: 'pty_1',
      cols: 81,
      rows: 24,
    });
    expect(exited.operations.resize).toHaveBeenCalledTimes(3);

    const stopped = createHarness();
    stopped.connection.setSize(80, 24);
    stopped.connection.start();
    await flush();
    stopped.sockets.at(-1)?.open();
    stopped.connection.setSize(81, 24);
    expect(vi.getTimerCount()).toBe(1);

    stopped.connection.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(RESIZE_COALESCE_MS);
    expect(stopped.operations.resize).toHaveBeenCalledTimes(2);
  });
});
