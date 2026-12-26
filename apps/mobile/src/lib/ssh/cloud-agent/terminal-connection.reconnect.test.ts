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

  it('does not open a refreshed socket after the terminal is replaced', async () => {
    const ticket = Promise.withResolvers<{ wsUrl: string }>();
    const refreshTicket = vi.fn<TerminalOperations['refreshTicket']>(() => ticket.promise);
    const harness = createHarness({ refreshTicket });

    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();
    harness.connection.retry();
    expect(refreshTicket).toHaveBeenCalledOnce();

    socket?.end(4000, 'Terminal connection replaced');
    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'disconnected' });

    ticket.resolve({ wsUrl: '/terminal?ptyId=pty_1&refreshed=late' });
    await flush();

    expect(harness.sockets).toHaveLength(1);
    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'disconnected' });
    expect(harness.operations.close).not.toHaveBeenCalled();
  });

  it('ignores a ticket refresh failure after the terminal is replaced', async () => {
    const ticket = Promise.withResolvers<{ wsUrl: string }>();
    const refreshTicket = vi.fn<TerminalOperations['refreshTicket']>(() => ticket.promise);
    const harness = createHarness({ refreshTicket });

    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();
    harness.connection.retry();

    socket?.end(4000, 'Terminal connection replaced');
    ticket.reject(new Error('Network request failed'));
    await flush();

    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'disconnected' });

    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(harness.operations.create).toHaveBeenCalledTimes(1);
    expect(harness.sockets).toHaveLength(1);
  });

  it('cancels a pending reconnect when the terminal is replaced', async () => {
    const refreshTicket = vi
      .fn<TerminalOperations['refreshTicket']>()
      .mockRejectedValueOnce(new Error('Network request failed'));
    const harness = createHarness({ refreshTicket });

    harness.connection.start();
    await flush();
    const socket = harness.sockets.at(-1);
    socket?.open();
    harness.connection.retry();
    await flush();
    expect(refreshTicket).toHaveBeenCalledOnce();
    expect(harness.states.at(-1)).toEqual({ kind: 'reconnecting', attempt: 1 });

    socket?.end(4000, 'Terminal connection replaced');
    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'disconnected' });

    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(harness.operations.create).toHaveBeenCalledTimes(1);
    expect(harness.sockets).toHaveLength(1);
    expect(harness.states.at(-1)).toEqual({ kind: 'failed', reason: 'disconnected' });
    expect(harness.operations.close).not.toHaveBeenCalled();
  });
});
