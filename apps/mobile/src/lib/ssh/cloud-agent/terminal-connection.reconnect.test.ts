/* eslint-disable max-lines -- the persistent terminal lifecycle shares one connection harness. */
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
  message: (data: string | ArrayBuffer) => void;
  end: (code: number, reason: string) => void;
};

function createFakeSocket(url: string): FakeSocket {
  let openListener: (() => void) | null = null;
  let closeListener: ((event: { code: number; reason: string }) => void) | null = null;
  const messageListeners: ((
    frame: { kind: 'binary'; data: ArrayBuffer } | { kind: 'text'; text: string }
  ) => void)[] = [];
  return {
    url,
    send: () => undefined,
    close: (code, reason) => {
      closeListener?.({ code, reason });
    },
    onOpen: listener => {
      openListener = listener;
    },
    onMessage: listener => {
      messageListeners.push(listener);
    },
    onError: () => undefined,
    onClose: listener => {
      closeListener = listener;
    },
    open: () => {
      openListener?.();
    },
    message: data => {
      const frame =
        data instanceof ArrayBuffer
          ? { kind: 'binary' as const, data }
          : { kind: 'text' as const, text: data };
      for (const listener of messageListeners) {
        listener(frame);
      }
    },
    end: (code, reason) => {
      closeListener?.({ code, reason });
    },
  };
}

function createHarness(overrides: Partial<TerminalOperations> & { restoredPtyId?: string } = {}) {
  const { restoredPtyId, ...operationsOverrides } = overrides;
  const sockets: FakeSocket[] = [];
  const states: TerminalState[] = [];
  const ptyChanges: (string | null)[] = [];
  const operations: TerminalOperations = {
    create: vi.fn<TerminalOperations['create']>(() =>
      Promise.resolve({ ptyId: 'pty_1', wsUrl: '/terminal?ptyId=pty_1' })
    ),
    refreshTicket: vi.fn<TerminalOperations['refreshTicket']>(() =>
      Promise.resolve({ wsUrl: '/terminal?ptyId=pty_1&refreshed=1' })
    ),
    resize: vi.fn<TerminalOperations['resize']>(),
    close: vi.fn<TerminalOperations['close']>(),
    ...operationsOverrides,
  };
  const connection = new TerminalConnection({
    baseUrl: 'https://worker.test',
    operations,
    restoredPtyId,
    socketFor: url => {
      const socket = createFakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    onPtyIdChange: ptyId => {
      ptyChanges.push(ptyId);
    },
    onData: () => undefined,
    onState: state => {
      states.push(state);
    },
    onClosed: () => undefined,
  });
  return { connection, operations, sockets, states, ptyChanges };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('TerminalConnection reconnect bounds', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops reconnecting and releases the pty when another connection replaces it', async () => {
    const harness = createHarness();
    harness.connection.setSize(80, 24);
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();
    harness.connection.setSize(81, 24);
    const resizeCalls = vi.mocked(harness.operations.resize).mock.calls.length;
    expect(vi.getTimerCount()).toBe(1);

    harness.sockets.at(-1)?.end(4000, 'Terminal connection replaced');

    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'disconnected' });
    expect(harness.operations.close).not.toHaveBeenCalled();
    expect(harness.operations.refreshTicket).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(harness.sockets).toHaveLength(1);
    expect(harness.operations.refreshTicket).not.toHaveBeenCalled();
    expect(harness.operations.resize).toHaveBeenCalledTimes(resizeCalls);

    harness.connection.retry();
    await flush();
    expect(harness.operations.create).toHaveBeenCalledTimes(2);
  });

  it('treats a terminal that no longer exists as a final not-found failure', async () => {
    const harness = createHarness();
    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();

    harness.sockets.at(-1)?.end(4004, 'No such terminal');

    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'not-found' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(harness.sockets).toHaveLength(1);
    expect(harness.operations.refreshTicket).not.toHaveBeenCalled();
  });

  it('ignores an in-flight ticket refresh after a replaced close releases the pty', async () => {
    let resolveRefresh: (value: { wsUrl: string }) => void = () => undefined;
    const refreshTicket = vi.fn<TerminalOperations['refreshTicket']>().mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveRefresh = resolve;
        })
    );
    const harness = createHarness({ refreshTicket });
    harness.connection.start();
    await flush();
    expect(harness.sockets).toHaveLength(1);

    harness.connection.retry();
    await flush();
    expect(refreshTicket).toHaveBeenCalledTimes(1);

    harness.sockets[0]?.end(4000, 'Terminal connection replaced');
    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'disconnected' });

    resolveRefresh({ wsUrl: '/terminal?ptyId=pty_1&refreshed=1' });
    await flush();

    expect(harness.sockets).toHaveLength(1);
    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'disconnected' });
    expect(harness.operations.close).not.toHaveBeenCalled();
  });

  it('ignores an in-flight ticket refresh after a not-found close releases the pty', async () => {
    let resolveRefresh: (value: { wsUrl: string }) => void = () => undefined;
    const refreshTicket = vi.fn<TerminalOperations['refreshTicket']>().mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveRefresh = resolve;
        })
    );
    const harness = createHarness({ refreshTicket });
    harness.connection.start();
    await flush();
    expect(harness.sockets).toHaveLength(1);

    harness.connection.retry();
    await flush();
    expect(refreshTicket).toHaveBeenCalledTimes(1);

    harness.sockets[0]?.end(4004, 'No such terminal');
    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'not-found' });
    expect(harness.operations.close).toHaveBeenCalledWith({ ptyId: 'pty_1' });

    resolveRefresh({ wsUrl: '/terminal?ptyId=pty_1&refreshed=1' });
    await flush();

    expect(harness.sockets).toHaveLength(1);
    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'not-found' });
  });

  it('classifies structured terminal failure signals before legacy message wording', async () => {
    const create = vi.fn<TerminalOperations['create']>().mockRejectedValueOnce({
      data: {
        code: 'SERVICE_UNAVAILABLE',
        error: 'TERMINAL_PROTOCOL_ERROR',
        retryable: false,
      },
      message: 'Terminal is unavailable',
    });
    const harness = createHarness({ create });

    harness.connection.start();
    await flush();

    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'unavailable' });
    expect(create).toHaveBeenCalledTimes(1);
    expect(harness.sockets).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(create).toHaveBeenCalledTimes(1);
    expect(harness.sockets).toHaveLength(0);
  });

  it('verifies session access after 3 pre-open closes without killing a healthy pty on transient failures', async () => {
    const verifySession = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({ data: { code: 'NOT_FOUND' }, message: 'Session not found' });
    const harness = createHarness({ verifySession });
    const failHandshake = async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      await flush();
      harness.sockets.at(-1)?.end(1006, '');
    };

    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();
    harness.sockets.at(-1)?.end(1006, '');

    // Three transient pre-open closes trigger read-only verifySession; session still exists, so pty stays alive.
    await failHandshake();
    await failHandshake();
    await failHandshake();
    expect(harness.operations.close).not.toHaveBeenCalled();

    await failHandshake();
    expect(verifySession).toHaveBeenCalledTimes(1);
    expect(harness.operations.close).not.toHaveBeenCalled();
    expect(harness.operations.create).toHaveBeenCalledTimes(1);

    // Three more pre-open closes after the session is deleted: verifySession returns NOT_FOUND and stops cleanly.
    await failHandshake();
    await failHandshake();
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(verifySession).toHaveBeenCalledTimes(2);
    expect(harness.operations.close).toHaveBeenCalledWith({ ptyId: 'pty_1' });
    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'not-found' });
  });

  it('closes the pty when a ticket refresh fails with a final refusal', async () => {
    const refreshTicket = vi
      .fn<TerminalOperations['refreshTicket']>()
      .mockRejectedValueOnce({ data: { code: 'FORBIDDEN' }, message: 'Access denied' });
    const harness = createHarness({ refreshTicket });

    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();
    harness.sockets.at(-1)?.end(1006, '');

    await vi.advanceTimersByTimeAsync(10_000);
    await flush();

    expect(harness.operations.close).toHaveBeenCalledWith({ ptyId: 'pty_1' });
    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'forbidden' });
  });
});

describe('TerminalConnection restored PTY sessions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reopens a saved pty with a fresh ticket instead of creating a new shell', async () => {
    const refreshTicket = vi
      .fn<TerminalOperations['refreshTicket']>()
      .mockResolvedValueOnce({ wsUrl: '/terminal?ptyId=pty_saved&ticket=2' });
    const harness = createHarness({ restoredPtyId: 'pty_saved', refreshTicket });

    harness.connection.start();
    await flush();

    expect(harness.operations.create).not.toHaveBeenCalled();
    expect(refreshTicket).toHaveBeenCalledExactlyOnceWith({ ptyId: 'pty_saved' });
    expect(harness.sockets).toHaveLength(1);
    expect(harness.sockets[0]?.url).toBe('wss://worker.test/terminal?ptyId=pty_saved&ticket=2');

    harness.sockets[0]?.open();
    expect(harness.states.at(-1)).toEqual({ kind: 'connected' });
  });

  it('detaches on close without closing the retained pty and refreshes its ticket on reconnect', async () => {
    const refreshTicket = vi
      .fn<TerminalOperations['refreshTicket']>()
      .mockResolvedValueOnce({ wsUrl: '/terminal?ptyId=pty_saved&ticket=2' })
      .mockResolvedValueOnce({ wsUrl: '/terminal?ptyId=pty_saved&ticket=3' });
    const harness = createHarness({ restoredPtyId: 'pty_saved', refreshTicket });

    harness.connection.start();
    await flush();
    harness.sockets[0]?.open();
    harness.sockets[0]?.message(new Uint8Array([0x68]).buffer);
    harness.sockets[0]?.end(1006, '');
    expect(harness.states.at(-1)).toEqual({ kind: 'reconnecting', attempt: 1 });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(refreshTicket).toHaveBeenLastCalledWith({ ptyId: 'pty_saved' });
    expect(harness.sockets.at(-1)?.url).toBe('wss://worker.test/terminal?ptyId=pty_saved&ticket=3');
    expect(harness.operations.create).not.toHaveBeenCalled();

    harness.connection.stop();
    expect(harness.operations.close).not.toHaveBeenCalled();
    expect(harness.ptyChanges).toEqual([]);
  });

  it('creates one replacement when the saved pty is definitively gone', async () => {
    const refreshTicket = vi
      .fn<TerminalOperations['refreshTicket']>()
      .mockRejectedValueOnce({ data: { code: 'NOT_FOUND' }, message: 'No such terminal' });
    const harness = createHarness({ restoredPtyId: 'pty_saved', refreshTicket });

    harness.connection.start();
    await flush();

    expect(harness.operations.create).toHaveBeenCalledOnce();
    expect(harness.ptyChanges).toEqual([null, 'pty_1']);
    expect(harness.sockets).toHaveLength(1);
    expect(harness.sockets[0]?.url).toBe('wss://worker.test/terminal?ptyId=pty_1');
    expect(harness.states.at(-1)).toEqual({ kind: 'connecting' });
  });

  it('replaces an unreached saved pty that the server reports missing', async () => {
    const harness = createHarness({ restoredPtyId: 'pty_saved' });

    harness.connection.start();
    await flush();
    harness.sockets[0]?.open();
    harness.sockets[0]?.end(4004, 'No such terminal');
    await flush();

    expect(harness.operations.create).toHaveBeenCalledOnce();
    expect(harness.operations.close).not.toHaveBeenCalled();
    expect(harness.ptyChanges).toEqual([null, 'pty_1']);
    expect(harness.sockets).toHaveLength(2);
  });

  it('reports an authorization failure instead of creating a duplicate shell', async () => {
    const refreshTicket = vi
      .fn<TerminalOperations['refreshTicket']>()
      .mockRejectedValueOnce({ data: { code: 'FORBIDDEN' }, message: 'Access denied' });
    const harness = createHarness({ restoredPtyId: 'pty_saved', refreshTicket });

    harness.connection.start();
    await flush();

    expect(harness.operations.create).not.toHaveBeenCalled();
    expect(harness.operations.close).not.toHaveBeenCalled();
    expect(harness.ptyChanges).toEqual([]);
    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'forbidden' });
  });

  it('retires the saved identity on sleep and creates a new pty on retry', async () => {
    const refreshTicket = vi.fn<TerminalOperations['refreshTicket']>().mockRejectedValueOnce({
      data: { code: 'SERVICE_UNAVAILABLE', error: 'TERMINAL_SANDBOX_SLEEPING' },
      message: 'The sandbox is sleeping. Send a message to resume.',
    });
    const harness = createHarness({ restoredPtyId: 'pty_saved', refreshTicket });

    harness.connection.start();
    await flush();

    expect(harness.states.at(-1)).toEqual({ kind: 'stopped' });
    expect(harness.operations.close).not.toHaveBeenCalled();
    expect(harness.ptyChanges).toEqual([null]);

    harness.connection.retry();
    await flush();
    expect(harness.operations.create).toHaveBeenCalledOnce();
    expect(harness.ptyChanges).toEqual([null, 'pty_1']);
  });

  it('retires the saved identity on a definitive exit and closes the pty', async () => {
    const harness = createHarness({ restoredPtyId: 'pty_saved' });

    harness.connection.start();
    await flush();
    harness.sockets[0]?.open();
    harness.sockets[0]?.message(new Uint8Array([0x68]).buffer);
    harness.sockets[0]?.end(1000, 'PTY session ended');

    expect(harness.states.at(-1)).toEqual({ kind: 'exited' });
    expect(harness.operations.close).toHaveBeenCalledWith({ ptyId: 'pty_saved' });
    expect(harness.ptyChanges).toEqual([null]);
  });

  it('keeps the saved identity when another connection replaced the attachment', async () => {
    const harness = createHarness({ restoredPtyId: 'pty_saved' });

    harness.connection.start();
    await flush();
    harness.sockets[0]?.open();
    harness.sockets[0]?.message(new Uint8Array([0x68]).buffer);
    harness.sockets[0]?.end(4000, 'Terminal connection replaced');

    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'disconnected' });
    expect(harness.operations.close).not.toHaveBeenCalled();
    expect(harness.ptyChanges).toEqual([]);
  });

  it('bounds automatic retries for an unreached saved pty', async () => {
    const refreshTicket = vi.fn<TerminalOperations['refreshTicket']>().mockRejectedValue({
      data: { code: 'SERVICE_UNAVAILABLE', error: 'TERMINAL_WRAPPER_NOT_READY' },
      message: 'Wrapper disconnected',
    });
    const harness = createHarness({ restoredPtyId: 'pty_saved', refreshTicket });

    harness.connection.start();
    await flush();
    expect(harness.states.at(-1)).toEqual({ kind: 'reconnecting', attempt: 1 });

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(refreshTicket).toHaveBeenCalledTimes(2);
    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'disconnected' });
    expect(harness.operations.create).not.toHaveBeenCalled();
    expect(harness.ptyChanges).toEqual([]);
  });

  it('ignores a delayed restore ticket after the screen detaches', async () => {
    const ticket = Promise.withResolvers<{ wsUrl: string }>();
    const refreshTicket = vi.fn<TerminalOperations['refreshTicket']>(() => ticket.promise);
    const harness = createHarness({ restoredPtyId: 'pty_saved', refreshTicket });

    harness.connection.start();
    await flush();
    harness.connection.stop();
    ticket.resolve({ wsUrl: '/terminal?ptyId=pty_saved&ticket=2' });
    await flush();

    expect(harness.sockets).toHaveLength(0);
    expect(harness.operations.close).not.toHaveBeenCalled();
    expect(harness.ptyChanges).toEqual([]);
    expect(harness.states).toEqual([{ kind: 'connecting' }]);
  });

  it('closes an abandoned in-flight creation without overwriting a newer session', async () => {
    const firstCreate = Promise.withResolvers<{ ptyId: string; wsUrl: string }>();
    const create = vi
      .fn<TerminalOperations['create']>()
      .mockImplementationOnce(() => firstCreate.promise)
      .mockResolvedValueOnce({ ptyId: 'pty_new', wsUrl: '/terminal?ptyId=pty_new' });
    const harness = createHarness({ create });

    harness.connection.start();
    await flush();
    harness.connection.retry();
    await flush();
    expect(harness.sockets.at(-1)?.url).toBe('wss://worker.test/terminal?ptyId=pty_new');

    firstCreate.resolve({ ptyId: 'pty_old', wsUrl: '/terminal?ptyId=pty_old' });
    await flush();

    expect(harness.operations.close).toHaveBeenCalledExactlyOnceWith({ ptyId: 'pty_old' });
    expect(harness.ptyChanges).toEqual(['pty_new']);
    expect(harness.sockets).toHaveLength(1);
  });
});
