import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { type TerminalFrame } from './terminal-protocol';
import { useSandboxTerminal } from './use-sandbox-terminal';

type FakeFeed = {
  readonly sourceId: string;
  feed: (bytes: Uint8Array) => void;
  onInput: (listener: (bytes: Uint8Array) => void) => () => void;
  onResize: (listener: (size: { cols: number; rows: number }) => void) => () => void;
  close: (exitStatus?: number | null, error?: string | null) => void;
};

type FakeSocket = {
  readonly url: string;
  readonly sent: Uint8Array[];
  readonly closed: { code: number; reason: string }[];
  handlers: {
    open?: () => void;
    message?: (frame: TerminalFrame) => void;
    error?: () => void;
    close?: (event: { code: number; reason: string }) => void;
  };
  send: (bytes: Uint8Array) => void;
  close: (code: number, reason: string) => void;
  onOpen: (listener: () => void) => void;
  onMessage: (listener: (frame: TerminalFrame) => void) => void;
  onError: (listener: () => void) => void;
  onClose: (listener: (event: { code: number; reason: string }) => void) => void;
};

const state = vi.hoisted(() => ({
  events: [] as string[],
  feedCalls: [] as Uint8Array[],
  closeCalls: [] as {
    exitStatus: number | null | undefined;
    error: string | null | undefined;
  }[],
  resizeCalls: [] as { cols: number; rows: number }[],
  sockets: [] as FakeSocket[],
  inputs: [] as ((bytes: Uint8Array) => void)[],
  resizes: [] as ((size: { cols: number; rows: number }) => void)[],
}));

vi.mock('@/lib/config', () => ({ CLOUD_AGENT_WS_URL: 'https://worker.test' }));

vi.mock('../analytics', () => ({ trackSshSandboxTerminal: vi.fn() }));

vi.mock('../../../../modules/kilo-ssh/src', () => ({
  createFeedSource: (): FakeFeed => {
    const feed: FakeFeed = {
      sourceId: 'feed-1',
      feed: bytes => {
        state.feedCalls.push(bytes);
        state.events.push(`feed:${new TextDecoder().decode(bytes)}`);
      },
      onInput: listener => {
        state.inputs.push(listener);
        return () => undefined;
      },
      onResize: listener => {
        state.resizes.push(listener);
        return () => undefined;
      },
      close: (exitStatus, error) => {
        state.closeCalls.push({ exitStatus, error });
        state.events.push('close');
      },
    };
    return feed;
  },
}));

vi.mock('./terminal-operations', () => ({
  terminalOperations: ({ cloudAgentSessionId }: { cloudAgentSessionId: string }) => ({
    create: () =>
      Promise.resolve({
        ptyId: `${cloudAgentSessionId}-pty`,
        wsUrl: `/terminal?session=${cloudAgentSessionId}`,
      }),
    refreshTicket: ({ ptyId }: { ptyId: string }) =>
      Promise.resolve({
        wsUrl: `/terminal?ptyId=${ptyId}`,
      }),
    resize: ({ cols, rows }: { cols: number; rows: number }) => {
      state.resizeCalls.push({ cols, rows });
    },
    close: () => undefined,
  }),
}));

vi.mock('./terminal-socket', () => ({
  openTerminalSocket: (url: string): FakeSocket => {
    const socket: FakeSocket = {
      url,
      sent: [],
      closed: [],
      handlers: {},
      send: bytes => {
        socket.sent.push(bytes);
      },
      close: (code, reason) => {
        socket.closed.push({ code, reason });
      },
      onOpen: listener => {
        socket.handlers.open = listener;
      },
      onMessage: listener => {
        socket.handlers.message = listener;
      },
      onError: listener => {
        socket.handlers.error = listener;
      },
      onClose: listener => {
        socket.handlers.close = listener;
      },
    };
    state.sockets.push(socket);
    return socket;
  },
}));

let renderer: ReactTestRenderer | undefined = undefined;

function mount(sessionId: string): ReactTestRenderer {
  act(() => {
    renderer = TestRenderer.create(createElement(Harness, { sessionId }));
  });
  if (!renderer) {
    throw new Error('harness did not render');
  }
  return renderer;
}

function Harness({ sessionId }: { sessionId: string }) {
  useSandboxTerminal({ cloudAgentSessionId: sessionId });
  return null;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function openSocket(index: number): void {
  act(() => {
    state.sockets[index]?.handlers.open?.();
  });
}

function messageSocket(index: number, frame: TerminalFrame): void {
  act(() => {
    state.sockets[index]?.handlers.message?.(frame);
  });
}

function text(value: string): TerminalFrame {
  return { kind: 'text', text: value };
}

function binary(...bytes: number[]): TerminalFrame {
  return { kind: 'binary', data: new Uint8Array(bytes).buffer };
}

async function advanceOutputWindow(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(16);
  });
}

beforeEach(() => {
  state.events = [];
  state.feedCalls = [];
  state.closeCalls = [];
  state.resizeCalls = [];
  state.sockets = [];
  state.inputs = [];
  state.resizes = [];
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => {
    renderer?.unmount();
  });
  renderer = undefined;
  vi.useRealTimers();
});

describe('useSandboxTerminal', () => {
  it('flushes the active connection before closing the native feed source on unmount', async () => {
    const mounted = mount('session-a');
    await flushMicrotasks();
    expect(state.sockets).toHaveLength(1);
    openSocket(0);

    messageSocket(0, text('hello'));
    messageSocket(0, binary(0x21));
    expect(state.feedCalls).toEqual([]);

    act(() => {
      mounted.unmount();
    });
    renderer = undefined;

    expect(state.feedCalls).toEqual([new TextEncoder().encode('hello!')]);
    expect(state.closeCalls).toEqual([{ exitStatus: null, error: null }]);
    expect(state.events).toEqual(['feed:hello!', 'close']);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(16);
    expect(state.feedCalls).toHaveLength(1);
  });

  it('flushes the old connection before replacing it without mixing later session bytes', async () => {
    const mounted = mount('session-a');
    await flushMicrotasks();
    expect(state.sockets).toHaveLength(1);
    openSocket(0);

    messageSocket(0, text('old-'));
    expect(state.feedCalls).toEqual([]);

    await act(async () => {
      mounted.update(createElement(Harness, { sessionId: 'session-b' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.feedCalls).toEqual([new TextEncoder().encode('old-')]);
    expect(state.closeCalls).toEqual([]);
    expect(state.sockets).toHaveLength(2);

    messageSocket(0, text('stale'));
    openSocket(1);
    messageSocket(1, text('new'));
    await advanceOutputWindow();

    expect(state.feedCalls).toEqual([
      new TextEncoder().encode('old-'),
      new TextEncoder().encode('new'),
    ]);
    expect(state.closeCalls).toEqual([]);
  });

  it('forwards terminal input and resizes through the active connection', async () => {
    mount('session-a');
    await flushMicrotasks();
    openSocket(0);

    act(() => {
      for (const listener of state.inputs) {
        listener(new TextEncoder().encode('ls\n'));
      }
      for (const listener of state.resizes) {
        listener({ cols: 100, rows: 30 });
      }
    });

    expect(state.sockets[0]?.sent).toEqual([new TextEncoder().encode('ls\n')]);
    expect(state.resizeCalls).toEqual([{ cols: 100, rows: 30 }]);
  });
});
