/* eslint-disable max-lines -- the persistent terminal lifecycle shares one connection harness. */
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
  const dataCalls: { bytes: Uint8Array; suppressResponses: boolean }[] = [];
  const ptyChanges: (string | null)[] = [];
  const closed: { exitStatus: number | null; error: string | null }[] = [];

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
    },
    onPtyIdChange: ptyId => {
      ptyChanges.push(ptyId);
    },
    onData: (bytes, suppressResponses = false) => {
      data.push(bytes);
      dataCalls.push({ bytes, suppressResponses });
    },
    onClosed: notice => {
      closed.push(notice);
    },
  });

  return { connection, operations, sockets, states, data, dataCalls, ptyChanges, closed };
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
    // Closing the screen detaches the socket and leaves the pty alive for the
    // next open; a late ticket for it is simply dropped.
    expect(harness.operations.close).not.toHaveBeenCalled();
    expect(harness.ptyChanges).toEqual(['pty_1']);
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

    expect(harness.data).toEqual([new Uint8Array([0x68, 0x69]), new TextEncoder().encode('ok\n')]);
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

  it('detaches the socket without closing the retained pty or reporting another state', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();
    const socket = harness.sockets.at(-1);
    const stateCount = harness.states.length;

    harness.connection.stop();

    expect(socket?.closed).toEqual([{ code: 1000, reason: 'Terminal closed' }]);
    expect(harness.operations.close).not.toHaveBeenCalled();
    expect(harness.ptyChanges).toEqual(['pty_1']);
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

describe('TerminalConnection persistent terminal protocol', () => {
  const snapshot = (checkpoint = 'screen') =>
    JSON.stringify({
      type: 'snapshot',
      size: { cols: 80, rows: 24 },
      checkpoint: btoa(checkpoint),
    });
  const attached = (fields: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: 'attached',
      attachmentID: 'att_1',
      inputProtocol: 1,
      info: { size: { cols: 80, rows: 24 } },
      role: 'controller',
      ...fields,
    });
  const REPLAY_COMPLETE = JSON.stringify({ type: 'replay_complete' });
  const decoder = new TextDecoder();

  function frameOf(bytes: Uint8Array): {
    input: boolean;
    cols: number;
    rows: number;
    data: string;
  } {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      input: bytes[0] === 1,
      cols: view.getUint16(1),
      rows: view.getUint16(3),
      data: decoder.decode(bytes.subarray(5)),
    };
  }

  it('replays a checkpoint, buffers input, and attaches with a size-prefixed input frame', async () => {
    const harness = createHarness();
    harness.connection.setSize(90, 20);
    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();

    socket?.message(snapshot('$ ls\r\n'));
    expect(harness.dataCalls).toEqual([
      { bytes: new TextEncoder().encode('\u001Bc$ ls\r\n'), suppressResponses: true },
    ]);

    socket?.message(attached());
    harness.connection.send(new TextEncoder().encode('ls\r'));
    expect(socket?.sent).toEqual([]);

    socket?.message(REPLAY_COMPLETE);
    expect(socket?.sent).toHaveLength(1);
    expect(frameOf(socket?.sent[0] ?? new Uint8Array())).toEqual({
      input: true,
      cols: 90,
      rows: 20,
      data: 'ls\r',
    });

    socket?.message(new Uint8Array([111, 107]).buffer);
    expect(harness.dataCalls.at(-1)?.suppressResponses).toBe(true);

    harness.connection.send(new TextEncoder().encode('pwd\r'));
    expect(frameOf(socket?.sent.at(-1) ?? new Uint8Array())).toEqual({
      input: true,
      cols: 90,
      rows: 20,
      data: 'pwd\r',
    });
  });

  it('ignores input and skips replay frames while another attachment controls the pty', async () => {
    const harness = createHarness();
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();
    socket?.message(snapshot());
    socket?.message(attached({ role: 'observer' }));
    socket?.message(REPLAY_COMPLETE);

    expect(socket?.sent).toEqual([]);
    harness.connection.send(new TextEncoder().encode('x'));
    expect(socket?.sent).toEqual([]);

    socket?.message(JSON.stringify({ type: 'controller_changed', attachmentID: 'att_1' }));
    expect(socket?.sent).toHaveLength(1);
    expect(frameOf(socket?.sent[0] ?? new Uint8Array())).toEqual({
      input: false,
      cols: 80,
      rows: 24,
      data: '',
    });
  });

  it('sends a size frame for a new viewport without issuing a legacy resize request', async () => {
    const harness = createHarness();
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();
    socket?.message(snapshot());
    socket?.message(attached());
    socket?.message(REPLAY_COMPLETE);
    const resizeCalls = vi.mocked(harness.operations.resize).mock.calls.length;

    harness.connection.setSize(120, 40);
    expect(vi.mocked(harness.operations.resize).mock.calls).toHaveLength(resizeCalls);
    expect(frameOf(socket?.sent.at(-1) ?? new Uint8Array())).toEqual({
      input: false,
      cols: 120,
      rows: 40,
      data: '',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails a replay that never completes at the replay deadline and retires the pty', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();
    socket?.message(snapshot());

    await vi.advanceTimersByTimeAsync(10_000);

    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'disconnected' });
    expect(harness.operations.close).toHaveBeenCalledWith({ ptyId: 'pty_1' });
    expect(harness.ptyChanges).toEqual(['pty_1', null]);
    expect(socket?.closed).toEqual([{ code: 1000, reason: 'Terminal failed' }]);
  });

  it('fails an attachment that does not speak the size-prefixed input protocol', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();
    socket?.message(snapshot());
    socket?.message(attached({ inputProtocol: undefined }));

    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'unavailable' });
    expect(harness.operations.close).toHaveBeenCalledWith({ ptyId: 'pty_1' });
    harness.connection.send(new TextEncoder().encode('x'));
    expect(socket?.sent).toEqual([]);
  });
});
