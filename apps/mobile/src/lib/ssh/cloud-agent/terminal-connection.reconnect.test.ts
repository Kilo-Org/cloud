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

  it('re-authorizes via create after 3 consecutive pre-open handshake closes', async () => {
    const create = vi
      .fn<TerminalOperations['create']>()
      .mockResolvedValueOnce({ ptyId: 'pty_1', wsUrl: '/terminal?ptyId=pty_1' })
      .mockRejectedValueOnce({ data: { code: 'NOT_FOUND' }, message: 'Session not found' });
    const harness = createHarness({ create });
    const failHandshake = async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      await flush();
      harness.sockets.at(-1)?.end(1006, '');
    };

    harness.connection.start();
    await flush();
    harness.sockets.at(-1)?.open();
    harness.sockets.at(-1)?.end(1006, '');

    await failHandshake();
    await failHandshake();
    await failHandshake();

    expect(harness.operations.refreshTicket).toHaveBeenCalledTimes(3);
    expect(harness.operations.close).toHaveBeenCalledWith({ ptyId: 'pty_1' });

    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(create).toHaveBeenCalledTimes(2);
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
