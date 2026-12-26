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
    resize: vi.fn<TerminalOperations['resize']>(),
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
