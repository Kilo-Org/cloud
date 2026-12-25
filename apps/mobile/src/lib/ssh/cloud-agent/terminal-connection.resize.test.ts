import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  TerminalConnection,
  type TerminalOperations,
  type TerminalSocket,
  type TerminalState,
} from './terminal-connection';

type FakeSocket = TerminalSocket & {
  readonly url: string;
  open: () => void;
  end: (code: number, reason: string) => void;
};

function createFakeSocket(url: string): FakeSocket {
  let openListener: (() => void) | null = null;
  let closeListener: ((event: { code: number; reason: string }) => void) | null = null;
  return {
    url,
    send: () => undefined,
    close: (code, reason) => {
      closeListener?.({ code, reason });
    },
    onOpen: listener => {
      openListener = listener;
    },
    onMessage: () => undefined,
    onError: () => undefined,
    onClose: listener => {
      closeListener = listener;
    },
    open: () => {
      openListener?.();
    },
    end: (code, reason) => {
      closeListener?.({ code, reason });
    },
  };
}

function createHarness(overrides: Partial<TerminalOperations> = {}) {
  const sockets: FakeSocket[] = [];
  const states: TerminalState[] = [];
  const operations: TerminalOperations = {
    create: vi.fn<TerminalOperations['create']>(() =>
      Promise.resolve({ ptyId: 'pty_1', wsUrl: '/terminal?ptyId=pty_1' })
    ),
    refreshTicket: vi.fn<TerminalOperations['refreshTicket']>(() =>
      Promise.resolve({ wsUrl: '/terminal?ptyId=pty_1&refreshed=1' })
    ),
    resize: vi.fn<TerminalOperations['resize']>(() => Promise.resolve(true)),
    close: vi.fn<TerminalOperations['close']>(),
    ...overrides,
  };
  const connection = new TerminalConnection({
    baseUrl: 'https://worker.test',
    operations,
    socketFor: url => {
      const socket = createFakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    onData: () => undefined,
    onState: state => {
      states.push(state);
    },
    onClosed: () => undefined,
  });
  return { connection, operations, sockets, states };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('TerminalConnection resize deduplication and coalescing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('skips resize when the socket opens with the geometry used to create the pty', async () => {
    const harness = createHarness();
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();

    harness.sockets.at(-1)?.open();

    expect(harness.operations.resize).not.toHaveBeenCalled();
  });

  it('ignores duplicate setSize calls without resetting a pending resize', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();

    harness.connection.setSize(100, 30);
    await vi.advanceTimersByTimeAsync(100);
    harness.connection.setSize(100, 30);
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.operations.resize).toHaveBeenCalledExactlyOnceWith({
      ptyId: 'pty_1',
      cols: 100,
      rows: 30,
    });
  });

  it('coalesces animation bursts into a single resize with the final geometry', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();

    harness.connection.setSize(81, 24);
    await vi.advanceTimersByTimeAsync(100);
    harness.connection.setSize(82, 25);
    await vi.advanceTimersByTimeAsync(100);
    harness.connection.setSize(83, 26);
    await vi.advanceTimersByTimeAsync(149);
    expect(harness.operations.resize).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(harness.operations.resize).toHaveBeenCalledExactlyOnceWith({
      ptyId: 'pty_1',
      cols: 83,
      rows: 26,
    });
  });

  it('cancels a pending resize when geometry returns to the applied size', async () => {
    const harness = createHarness();
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();

    harness.connection.setSize(120, 40);
    harness.connection.setSize(80, 24);
    await vi.advanceTimersByTimeAsync(500);

    expect(harness.operations.resize).not.toHaveBeenCalled();
  });

  it('flushes geometry that changed while create was in flight on socket open', async () => {
    const created = Promise.withResolvers<{ ptyId: string; wsUrl: string }>();
    const harness = createHarness({ create: vi.fn(() => created.promise) });
    harness.connection.setSize(80, 24);
    harness.connection.start();
    harness.connection.setSize(120, 40);
    created.resolve({ ptyId: 'pty_1', wsUrl: '/terminal?ptyId=pty_1' });
    await flush();

    harness.sockets.at(-1)?.open();

    expect(harness.operations.resize).toHaveBeenCalledExactlyOnceWith({
      ptyId: 'pty_1',
      cols: 120,
      rows: 40,
    });
  });

  it('defers resizes while disconnected and flushes only the final geometry on reconnect', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();

    harness.sockets.at(-1)?.end(1006, '');
    harness.connection.setSize(90, 30);
    harness.connection.setSize(100, 35);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(harness.operations.resize).not.toHaveBeenCalled();

    harness.sockets.at(-1)?.open();
    expect(harness.operations.resize).toHaveBeenCalledExactlyOnceWith({
      ptyId: 'pty_1',
      cols: 100,
      rows: 35,
    });
  });

  it('does not resize on reconnect when geometry is unchanged', async () => {
    const harness = createHarness();
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();

    harness.sockets.at(-1)?.end(1006, '');
    await vi.advanceTimersByTimeAsync(1_000);
    harness.sockets.at(-1)?.open();

    expect(harness.operations.resize).not.toHaveBeenCalled();
  });

  it('creates a new pty after sleep with the latest geometry and skips a redundant resize', async () => {
    const create = vi
      .fn<TerminalOperations['create']>()
      .mockRejectedValueOnce(
        Object.assign(new Error('The sandbox is sleeping. Send a message to resume.'), {
          data: { code: 'SERVICE_UNAVAILABLE' },
        })
      )
      .mockResolvedValue({ ptyId: 'pty_2', wsUrl: '/terminal?ptyId=pty_2' });
    const harness = createHarness({ create });
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    expect(harness.states.at(-1)).toEqual({ kind: 'stopped' });
    harness.connection.setSize(120, 40);

    harness.connection.retry();
    await flush();

    expect(harness.operations.create).toHaveBeenLastCalledWith({ cols: 120, rows: 40 });
    harness.sockets.at(-1)?.open();
    expect(harness.operations.resize).not.toHaveBeenCalled();
  });

  it('does not remember a refused resize and flushes geometry again on reconnect', async () => {
    const resize = vi
      .fn<TerminalOperations['resize']>()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const harness = createHarness({ resize });
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();

    harness.connection.setSize(100, 30);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(resize).toHaveBeenCalledExactlyOnceWith({ ptyId: 'pty_1', cols: 100, rows: 30 });

    harness.sockets.at(-1)?.end(1006, '');
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    harness.sockets.at(-1)?.open();
    await flush();

    expect(resize).toHaveBeenCalledTimes(2);
    expect(resize).toHaveBeenLastCalledWith({ ptyId: 'pty_1', cols: 100, rows: 30 });
  });

  it('retries a refused resize when the view reports the same geometry again', async () => {
    const resize = vi
      .fn<TerminalOperations['resize']>()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const harness = createHarness({ resize });
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();

    harness.connection.setSize(100, 30);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    harness.connection.setSize(100, 30);
    await vi.advanceTimersByTimeAsync(150);
    await flush();

    expect(resize).toHaveBeenCalledTimes(2);
    expect(resize).toHaveBeenLastCalledWith({ ptyId: 'pty_1', cols: 100, rows: 30 });
  });

  it('cancels a pending resize when the socket closes', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();

    harness.connection.setSize(100, 30);
    harness.sockets.at(-1)?.end(1006, '');
    await vi.advanceTimersByTimeAsync(500);

    expect(harness.operations.resize).not.toHaveBeenCalled();
    harness.connection.stop();
  });

  it('cancels a pending resize on teardown', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();

    harness.connection.setSize(110, 35);
    harness.connection.stop();
    await vi.advanceTimersByTimeAsync(500);

    expect(harness.operations.resize).not.toHaveBeenCalled();
  });
});
