import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as SandboxStatusPush from './sandbox-status-push';
import type * as WebSocketManager from '@/lib/cloud-agent-next/websocket-manager';
import type {
  createDeferredTerminalOutput as CreateDeferredTerminalOutput,
  useCloudAgentTerminal as UseCloudAgentTerminal,
} from './useCloudAgentTerminal';
import {
  SANDBOX_STATUS_DETAIL_MESSAGES,
  type SandboxStatusSnapshot,
} from '@/routers/cloud-agent-next-schemas';

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/constants'),
  CLOUD_AGENT_NEXT_WS_URL: 'wss://worker.test',
}));
jest.mock('./sandbox-status-push', () => ({
  subscribeSandboxStatus: jest.fn(() => () => undefined),
}));
jest.mock('@/lib/cloud-agent-next/websocket-manager', () => ({
  createWebSocketManager: jest.fn(),
}));
jest.mock('@/lib/trpc/utils', () => {
  const mutationOptions = (key: string) => ({ meta: { key } });
  const cloudAgentNext = {
    createTerminal: { mutationOptions: () => mutationOptions('createTerminal') },
    refreshTerminalTicket: { mutationOptions: () => mutationOptions('refreshTerminalTicket') },
    resizeTerminal: { mutationOptions: () => mutationOptions('resizeTerminal') },
    closeTerminal: { mutationOptions: () => mutationOptions('closeTerminal') },
    reportTerminalClientFailure: {
      mutationOptions: () => mutationOptions('reportTerminalClientFailure'),
    },
  };
  return { useTRPC: () => ({ cloudAgentNext, organizations: { cloudAgentNext } }) };
});
jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@tanstack/react-query');
  const mutations = new Map<string, (input: unknown) => unknown>();
  const run = (key: string, input: unknown) => {
    const handler = mutations.get(key);
    if (!handler) throw new Error(`Unexpected mutation: ${key}`);
    return handler(input);
  };
  return {
    ...actual,
    __mutations: mutations,
    useMutation: (options: { meta?: { key?: string } }) => {
      const key = options.meta?.key ?? 'unknown';
      return {
        mutate: (input: unknown) => run(key, input),
        mutateAsync: (input: unknown) => Promise.resolve(run(key, input)),
      };
    },
  };
});
jest.mock('ghostty-web', () => {
  const terminals: Array<{
    options: { disableStdin: boolean };
    writes: Array<string | Uint8Array>;
    resizes: Array<[number, number]>;
    events: Array<Record<string, unknown>>;
    disposed: boolean;
    emitDataOnWrite: string | null;
  }> = [];
  class Terminal {
    options = { disableStdin: false };
    writes: Array<string | Uint8Array> = [];
    resizes: Array<[number, number]> = [];
    events: Array<Record<string, unknown>> = [];
    disposed = false;
    emitDataOnWrite: string | null = null;
    dataHandler: ((data: string) => void) | null = null;
    constructor() {
      terminals.push(this);
    }
    loadAddon() {}
    open() {}
    onResize() {}
    onData(handler: (data: string) => void) {
      this.dataHandler = handler;
    }
    write(data: string | Uint8Array) {
      this.writes.push(data);
      this.events.push({ type: 'write', data });
      if (this.emitDataOnWrite !== null) this.dataHandler?.(this.emitDataOnWrite);
    }
    resize(cols: number, rows: number) {
      this.resizes.push([cols, rows]);
      this.events.push({ type: 'resize', cols, rows });
    }
    dispose() {
      this.disposed = true;
    }
  }
  class FitAddon {
    fit() {}
    proposeDimensions() {
      return { cols: 80, rows: 24 };
    }
  }
  return { Ghostty: { mock: true }, Terminal, FitAddon, __terminals: terminals };
});
jest.mock('./ghostty-wasm', () => ({ loadGhostty: jest.fn(async () => ({})) }));

const { __mutations: mutations } = jest.requireMock<{
  __mutations: Map<string, (input: unknown) => unknown>;
}>('@tanstack/react-query');
const { subscribeSandboxStatus } =
  jest.requireMock<typeof SandboxStatusPush>('./sandbox-status-push');
const mockSubscribeSandboxStatus = jest.mocked(subscribeSandboxStatus);
const { createWebSocketManager } = jest.requireMock<typeof WebSocketManager>(
  '@/lib/cloud-agent-next/websocket-manager'
);
const { __terminals: terminalInstances } = jest.requireMock<{
  __terminals: Array<{
    writes: Array<string | Uint8Array>;
    resizes: Array<[number, number]>;
    events: Array<Record<string, unknown>>;
    disposed: boolean;
    emitDataOnWrite: string | null;
  }>;
}>('ghostty-web');

class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.OPEN;
  binaryType = '';
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: unknown[] = [];
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
  emitMessage(data: string | ArrayBuffer) {
    this.onmessage?.({ data });
  }
}

let useCloudAgentTerminal: typeof UseCloudAgentTerminal;
let createDeferredTerminalOutput: typeof CreateDeferredTerminalOutput;

beforeAll(async () => {
  const terminalModule = await import('./useCloudAgentTerminal');
  useCloudAgentTerminal = terminalModule.useCloudAgentTerminal;
  createDeferredTerminalOutput = terminalModule.createDeferredTerminalOutput;
});

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as {
    parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  const replacements = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    WebSocket: FakeWebSocket,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (callback: (time: number) => void) => {
      callback(0);
      return 0;
    },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(replacements)) {
    previous.set(name, globals[name]);
    globals[name] = value;
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

describe('useCloudAgentTerminal sandbox observation', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;
  let latest: ReturnType<typeof UseCloudAgentTerminal> | undefined;
  let currentActive = false;
  const onPtyIdChange = jest.fn<(ptyId: string | null) => void>();
  const connect = jest.fn();
  const disconnect = jest.fn();
  const createManager = jest.mocked(createWebSocketManager);

  function Harness() {
    latest = useCloudAgentTerminal({
      cloudAgentSessionId: 'workspace_test',
      enabled: true,
      active: currentActive,
      onPtyIdChange,
    });
    return createElement('div', { ref: latest.terminalRef });
  }

  function render() {
    act(() =>
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Harness))
      )
    );
  }

  async function settle() {
    for (let index = 0; index < 8; index++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  const awakeSnapshot: SandboxStatusSnapshot = {
    status: 'active',
    provider: 'Cloudflare',
    observedAt: 1,
    detailCode: 'sandbox_ready',
    inactivityTimeoutMs: 300_000,
    estimatedSleepAt: 300_001,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mutations.clear();
    mutations.set('createTerminal', jest.fn());
    mutations.set('refreshTerminalTicket', jest.fn());
    mutations.set('resizeTerminal', jest.fn());
    mutations.set('closeTerminal', jest.fn());
    mutations.set('reportTerminalClientFailure', jest.fn());
    mockSubscribeSandboxStatus.mockClear();
    createManager.mockReset();
    connect.mockReset();
    disconnect.mockReset();
    createManager.mockImplementation(() => {
      return {
        connect,
        disconnect,
        getState: () => ({ status: 'disconnected' }),
      };
    });
    terminalInstances.length = 0;
    FakeWebSocket.instances.length = 0;
    currentActive = false;
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    dom = installDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    dom.cleanup();
  });

  function statusListener() {
    const latestCall = mockSubscribeSandboxStatus.mock.calls.at(-1)?.[0];
    if (!latestCall) throw new Error('sandbox status subscription missing');
    return latestCall;
  }

  async function connectTerminal() {
    mutations.set(
      'createTerminal',
      jest.fn(async () => ({ ptyId: 'pty-1', wsUrl: 'wss://worker.test/terminal' }))
    );
    render();
    await settle();
    const term = terminalInstances.at(-1);
    const ws = FakeWebSocket.instances.at(-1);
    if (!term || !ws) throw new Error('terminal did not connect');
    return { term, ws };
  }

  function emit(ws: FakeWebSocket, data: string | ArrayBuffer) {
    act(() => ws.emitMessage(data));
  }

  function writeText(data: string | Uint8Array | undefined): string {
    if (typeof data === 'string') return data;
    return data ? new TextDecoder().decode(data) : '';
  }

  function checkpoint(text: string): Uint8Array {
    return Uint8Array.from(`\x1bc${text}`, char => char.charCodeAt(0));
  }

  it('defers hidden raw output and replays it in order before later writes', async () => {
    const { term, ws } = await connectTerminal();
    emit(ws, '\u0000');
    emit(ws, 'one');
    emit(ws, 'two');
    emit(ws, 'three');
    const binary = new ArrayBuffer(3);
    new Uint8Array(binary).set([98, 105, 110]);
    emit(ws, binary);

    expect(term.writes).toHaveLength(0);

    currentActive = true;
    render();

    expect(term.writes.map(writeText)).toEqual(['onetwothree', 'bin']);

    emit(ws, 'tail');
    expect(term.writes.map(writeText)).toEqual(['onetwothree', 'bin', 'tail']);
  });

  it('flushes hidden raw output on the chunk bound without dropping it', async () => {
    const { term, ws } = await connectTerminal();
    emit(ws, '\u0000');
    const chunks = Array.from({ length: 80 }, (_, index) => `<${index}>`);
    for (const chunk of chunks) emit(ws, chunk);

    expect(term.writes).toHaveLength(1);
    expect(writeText(term.writes[0])).toBe(chunks.slice(0, 64).join(''));

    currentActive = true;
    render();

    expect(term.writes).toHaveLength(2);
    expect(writeText(term.writes[1])).toBe(chunks.slice(64).join(''));
    expect(term.writes.map(writeText).join('')).toBe(chunks.join(''));
  });

  it('flushes on the byte bound and writes an oversized hidden frame immediately', async () => {
    const { term, ws } = await connectTerminal();
    emit(ws, '\u0000');
    const first = new Uint8Array(40 * 1024).fill(1);
    const second = new Uint8Array(40 * 1024).fill(2);
    emit(ws, first.buffer as ArrayBuffer);
    expect(term.writes).toHaveLength(0);

    emit(ws, second.buffer as ArrayBuffer);
    expect(term.writes).toHaveLength(1);
    expect(term.writes[0]).toBeInstanceOf(Uint8Array);
    expect(Array.from(term.writes[0] as Uint8Array).every(byte => byte === 1)).toBe(true);

    const oversized = new Uint8Array(65 * 1024).fill(3);
    emit(ws, oversized.buffer as ArrayBuffer);
    expect(term.writes).toHaveLength(3);
    expect(Array.from(term.writes[1] as Uint8Array).every(byte => byte === 2)).toBe(true);
    expect((term.writes[2] as Uint8Array).byteLength).toBe(oversized.byteLength);

    currentActive = true;
    render();
    expect(term.writes).toHaveLength(3);
  });

  it('preserves persistent protocol write, resize, and checkpoint order when hidden', async () => {
    const { term, ws } = await connectTerminal();
    emit(
      ws,
      JSON.stringify({
        type: 'snapshot',
        size: { cols: 80, rows: 24 },
        checkpoint: 'YWJj',
      })
    );
    emit(
      ws,
      JSON.stringify({
        type: 'attached',
        inputProtocol: 1,
        info: { size: { cols: 80, rows: 24 } },
        role: 'controller',
      })
    );
    emit(ws, JSON.stringify({ type: 'replay_complete' }));
    const binary = new ArrayBuffer(3);
    new Uint8Array(binary).set([1, 2, 3]);
    emit(ws, binary);
    emit(
      ws,
      JSON.stringify({
        type: 'resized',
        cols: 100,
        rows: 30,
        checkpoint: 'ZGVm',
      })
    );

    expect(term.writes).toHaveLength(0);
    expect(term.resizes).toHaveLength(0);

    currentActive = true;
    render();

    expect(term.events).toEqual([
      { type: 'resize', cols: 80, rows: 24 },
      { type: 'write', data: checkpoint('abc') },
      { type: 'resize', cols: 80, rows: 24 },
      { type: 'write', data: Uint8Array.from([1, 2, 3]) },
      { type: 'resize', cols: 100, rows: 30 },
      { type: 'write', data: checkpoint('def') },
    ]);
  });

  it('suppresses terminal responses for deferred persistent binary output', async () => {
    const { term, ws } = await connectTerminal();
    emit(
      ws,
      JSON.stringify({
        type: 'snapshot',
        size: { cols: 80, rows: 24 },
        checkpoint: 'YWJj',
      })
    );
    emit(
      ws,
      JSON.stringify({
        type: 'attached',
        inputProtocol: 1,
        info: { size: { cols: 80, rows: 24 } },
        role: 'controller',
      })
    );
    emit(ws, JSON.stringify({ type: 'replay_complete' }));
    const binary = new ArrayBuffer(3);
    new Uint8Array(binary).set([1, 2, 3]);
    emit(ws, binary);
    const sentBefore = ws.sent.length;
    term.emitDataOnWrite = 'R';

    currentActive = true;
    render();

    expect(term.writes).toHaveLength(2);
    expect(ws.sent).toHaveLength(sentBefore);
  });

  it('clears retained deferred output without writing it', () => {
    const written: Array<string | Uint8Array> = [];
    const queue = createDeferredTerminalOutput({
      maxBytes: 64 * 1024,
      maxChunks: 64,
      onWrite: data => written.push(data),
      onResize: () => undefined,
    });
    queue.write('hidden');
    queue.clear();
    queue.flush();
    expect(written).toEqual([]);
  });

  it('creates one terminal when an awake snapshot arrives during a manual reconnect', async () => {
    const createTerminal = jest.fn<() => Promise<{ ptyId: string; wsUrl: string }>>();
    const pendingCreate = Promise.withResolvers<{ ptyId: string; wsUrl: string }>();
    createTerminal
      .mockRejectedValueOnce(new Error(SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_stopped))
      .mockReturnValueOnce(pendingCreate.promise);
    mutations.set('createTerminal', createTerminal);

    render();
    await settle();
    expect(createTerminal).toHaveBeenCalledTimes(1);
    expect(mockSubscribeSandboxStatus).toHaveBeenCalled();

    act(() => latest?.reconnect());
    await settle();
    expect(createTerminal).toHaveBeenCalledTimes(2);

    await act(async () => {
      statusListener().onSnapshot(
        { ...awakeSnapshot },
        { receivedAt: Date.now(), replayed: false }
      );
    });
    await settle();

    expect(createTerminal).toHaveBeenCalledTimes(2);
  });

  it('clears the persisted terminal pty id after closing the server pty on unmount', async () => {
    const closeTerminal = jest.fn();
    mutations.set('closeTerminal', closeTerminal);
    await connectTerminal();
    expect(onPtyIdChange).toHaveBeenLastCalledWith('pty-1');

    onPtyIdChange.mockClear();
    act(() => root.unmount());
    root = createRoot(dom.container);

    expect(closeTerminal).toHaveBeenCalledWith({
      cloudAgentSessionId: 'workspace_test',
      ptyId: 'pty-1',
    });
    expect(onPtyIdChange).toHaveBeenCalledWith(null);
  });
});
