/* eslint-disable max-lines, require-await, @typescript-eslint/require-await, no-await-in-loop -- the mounted terminal harness drives real connection, protocol and store lifecycles. */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { persistTerminalSessionPtyId, readTerminalSessionPtyId } from './terminal-session-store';
import { type TerminalOperations } from './terminal-connection';
import { type SandboxTerminal, useSandboxTerminal } from './use-sandbox-terminal';

type Listener<T> = (value: T) => void;

type FakeFeed = {
  sourceId: string;
  feed: (bytes: Uint8Array) => void;
  onInput: (listener: Listener<Uint8Array>) => () => void;
  onResize: (listener: Listener<{ cols: number; rows: number }>) => () => void;
  close: (exitStatus?: number | null, error?: string | null) => void;
  emitInput: (bytes: Uint8Array) => void;
  emitResize: (cols: number, rows: number) => void;
  fed: Uint8Array[];
  closed: { exitStatus?: number | null; error?: string | null }[];
};

const hoisted = vi.hoisted(() => {
  const kv = new Map<string, string>();
  const feeds: FakeFeed[] = [];
  return {
    kv,
    feeds,
    getItem: vi.fn<(scope: string, key: string) => Promise<string | null>>(
      async (scope, key) => kv.get(`${scope}\u0000${key}`) ?? null
    ),
    setItem: vi.fn(async (scope: string, key: string, value: string) => {
      kv.set(`${scope}\u0000${key}`, value);
    }),
    removeItem: vi.fn(async (scope: string, key: string) => {
      kv.delete(`${scope}\u0000${key}`);
    }),
  };
});

const authState = vi.hoisted(() => ({ userId: 'u1' as string | undefined, authEpoch: 0 }));
const opsState = vi.hoisted(() => ({ current: null as TerminalOperations | null }));

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ utsUserId: authState.userId, authEpoch: authState.authEpoch }),
}));
vi.mock('@/lib/config', () => ({ CLOUD_AGENT_WS_URL: 'https://worker.test' }));
vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: hoisted.getItem,
  setItem: hoisted.setItem,
  removeItem: hoisted.removeItem,
}));
vi.mock('../analytics', () => ({ trackSshSandboxTerminal: vi.fn() }));
vi.mock('./terminal-operations', () => ({
  terminalOperations: () => {
    if (opsState.current === null) {
      throw new Error('terminal operations were not configured');
    }
    return opsState.current;
  },
}));
vi.mock('../../../../modules/kilo-ssh/src', () => ({
  createFeedSource: () => {
    const inputListeners: Listener<Uint8Array>[] = [];
    const resizeListeners: Listener<{ cols: number; rows: number }>[] = [];
    const feed: FakeFeed = {
      sourceId: `source_${hoisted.feeds.length + 1}`,
      fed: [],
      closed: [],
      feed: bytes => {
        feed.fed.push(bytes);
      },
      onInput: listener => {
        inputListeners.push(listener);
        return () => {
          const index = inputListeners.indexOf(listener);
          if (index !== -1) {
            inputListeners.splice(index, 1);
          }
        };
      },
      onResize: listener => {
        resizeListeners.push(listener);
        return () => {
          const index = resizeListeners.indexOf(listener);
          if (index !== -1) {
            resizeListeners.splice(index, 1);
          }
        };
      },
      close: (exitStatus, error) => {
        feed.closed.push({ exitStatus, error });
      },
      emitInput: bytes => {
        for (const listener of inputListeners) {
          listener(bytes);
        }
      },
      emitResize: (cols, rows) => {
        for (const listener of resizeListeners) {
          listener({ cols, rows });
        }
      },
    };
    hoisted.feeds.push(feed);
    return feed;
  },
}));

type FakeWebSocketInstance = {
  url: string;
  binaryType: string;
  sent: Uint8Array[];
  closed: { code: number; reason: string }[];
  open: () => void;
  message: (data: string | ArrayBuffer) => void;
  end: (code: number, reason: string) => void;
};

const socketState = vi.hoisted(() => ({ instances: [] as FakeWebSocketInstance[] }));

class FakeWebSocket implements FakeWebSocketInstance {
  static instances = socketState.instances;
  url: string;
  binaryType = '';
  sent: Uint8Array[] = [];
  closed: { code: number; reason: string }[] = [];
  private readonly openListeners: (() => void)[] = [];
  private readonly messageListeners: ((event: { data: string | ArrayBuffer }) => void)[] = [];
  private readonly closeListeners: ((event: { code: number; reason: string }) => void)[] = [];
  private readonly errorListeners: (() => void)[] = [];

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    if (type === 'open') {
      this.openListeners.push(listener as unknown as () => void);
    } else if (type === 'message') {
      this.messageListeners.push(
        listener as unknown as (event: { data: string | ArrayBuffer }) => void
      );
    } else if (type === 'close') {
      this.closeListeners.push(
        listener as unknown as (event: { code: number; reason: string }) => void
      );
    } else if (type === 'error') {
      this.errorListeners.push(listener as unknown as () => void);
    }
  }

  send(bytes: Uint8Array): void {
    this.sent.push(bytes);
  }

  close(code: number, reason: string): void {
    this.closed.push({ code, reason });
    for (const listener of this.closeListeners) {
      listener({ code, reason });
    }
  }

  open(): void {
    for (const listener of this.openListeners) {
      listener();
    }
  }

  message(data: string | ArrayBuffer): void {
    for (const listener of this.messageListeners) {
      listener({ data });
    }
  }

  fail(): void {
    for (const listener of this.errorListeners) {
      listener();
    }
  }

  end(code: number, reason: string): void {
    for (const listener of this.closeListeners) {
      listener({ code, reason });
    }
  }
}

function makeOperations(overrides: Partial<TerminalOperations> = {}): TerminalOperations {
  return {
    create: vi.fn<TerminalOperations['create']>(async () => ({
      ptyId: 'pty_new',
      wsUrl: '/terminal?ptyId=pty_new&ticket=created',
    })),
    refreshTicket: vi.fn<TerminalOperations['refreshTicket']>(async ({ ptyId }) => ({
      wsUrl: `/terminal?ptyId=${ptyId}&ticket=fresh`,
    })),
    resize: vi.fn<TerminalOperations['resize']>(),
    close: vi.fn<TerminalOperations['close']>(),
    ...overrides,
  };
}

let latest: SandboxTerminal | null = null;
type ProbeProps = { cloudAgentSessionId: string; organizationId?: string };

function Probe({ cloudAgentSessionId, organizationId }: ProbeProps): null {
  latest = useSandboxTerminal({ cloudAgentSessionId, organizationId });
  return null;
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 12; index += 1) {
      await Promise.resolve();
    }
  });
}

async function mount(props: ProbeProps): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { renderer: TestRenderer.ReactTestRenderer | null } = { renderer: null };
  await act(async () => {
    holder.renderer = TestRenderer.create(createElement(Probe, props));
    for (let index = 0; index < 12; index += 1) {
      await Promise.resolve();
    }
  });
  if (holder.renderer === null) {
    throw new Error('renderer was not created');
  }
  return holder.renderer;
}

async function unmount(renderer: TestRenderer.ReactTestRenderer): Promise<void> {
  await act(async () => {
    renderer.unmount();
    for (let index = 0; index < 12; index += 1) {
      await Promise.resolve();
    }
  });
  latest = null;
}

const SESSION = 'workspace_00000000-0000-4000-8000-000000000001';
const ORG = '00000000-0000-4000-8000-000000000002';

function owner(userId = 'u1') {
  return { userId, authEpoch: authState.authEpoch };
}

function snapshot(checkpoint = 'screen') {
  return JSON.stringify({
    type: 'snapshot',
    size: { cols: 80, rows: 24 },
    checkpoint: btoa(checkpoint),
  });
}

function attached(fields: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: 'attached',
    attachmentID: 'att_1',
    inputProtocol: 1,
    info: { size: { cols: 80, rows: 24 } },
    role: 'controller',
    ...fields,
  });
}

const REPLAY_COMPLETE = JSON.stringify({ type: 'replay_complete' });
const originalWebSocket = globalThis.WebSocket;

beforeEach(() => {
  hoisted.kv.clear();
  hoisted.feeds.length = 0;
  socketState.instances.length = 0;
  hoisted.getItem.mockClear();
  hoisted.setItem.mockClear();
  hoisted.removeItem.mockClear();
  authState.userId = 'u1';
  authState.authEpoch = currentAuthEpoch();
  setSignOutActive(false);
  opsState.current = makeOperations();
  latest = null;
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
});

afterEach(() => {
  globalThis.WebSocket = originalWebSocket;
});

describe('useSandboxTerminal', () => {
  it('reopens the saved pty with a fresh ticket and detaches it without closing on unmount', async () => {
    const refreshTicket = vi
      .fn<TerminalOperations['refreshTicket']>()
      .mockImplementation(async ({ ptyId }) => ({
        wsUrl: `/terminal?ptyId=${ptyId}&ticket=${refreshTicket.mock.calls.length}`,
      }));
    const operations = makeOperations({ refreshTicket });
    opsState.current = operations;
    await persistTerminalSessionPtyId(owner(), { cloudAgentSessionId: SESSION }, 'pty_saved');

    const renderer = await mount({ cloudAgentSessionId: SESSION });
    await flush();

    expect(operations.create).not.toHaveBeenCalled();
    expect(refreshTicket).toHaveBeenCalledWith({ ptyId: 'pty_saved' });
    expect(socketState.instances[0]?.url).toBe(
      'wss://worker.test/terminal?ptyId=pty_saved&ticket=1'
    );

    socketState.instances[0]?.open();
    await flush();
    expect(latest?.state).toEqual({ kind: 'connected' });

    await unmount(renderer);
    expect(socketState.instances[0]?.closed).toEqual([{ code: 1000, reason: 'Terminal closed' }]);
    expect(operations.close).not.toHaveBeenCalled();
    await expect(readTerminalSessionPtyId(owner(), { cloudAgentSessionId: SESSION })).resolves.toBe(
      'pty_saved'
    );

    const reopened = await mount({ cloudAgentSessionId: SESSION });
    await flush();
    expect(operations.create).not.toHaveBeenCalled();
    expect(refreshTicket).toHaveBeenCalledTimes(2);
    expect(socketState.instances[1]?.url).toBe(
      'wss://worker.test/terminal?ptyId=pty_saved&ticket=2'
    );
    await unmount(reopened);
  });

  it('persists a created pty and retires its identity when the shell exits', async () => {
    const renderer = await mount({ cloudAgentSessionId: SESSION });
    await flush();
    expect(await readTerminalSessionPtyId(owner(), { cloudAgentSessionId: SESSION })).toBe(
      'pty_new'
    );

    socketState.instances[0]?.open();
    await flush();
    socketState.instances[0]?.message(new Uint8Array([0x68, 0x69]).buffer);
    expect(hoisted.feeds[0]?.fed).toEqual([new Uint8Array([0x68, 0x69])]);

    socketState.instances[0]?.end(1000, 'PTY session ended');
    await flush();

    expect(latest?.state).toEqual({ kind: 'exited' });
    expect(opsState.current?.close).toHaveBeenCalledWith({ ptyId: 'pty_new' });
    expect(await readTerminalSessionPtyId(owner(), { cloudAgentSessionId: SESSION })).toBeNull();
    await unmount(renderer);
  });

  it('creates a replacement when the saved pty is definitively gone', async () => {
    await persistTerminalSessionPtyId(owner(), { cloudAgentSessionId: SESSION }, 'pty_saved');
    const operations = makeOperations({
      refreshTicket: vi.fn<TerminalOperations['refreshTicket']>(async () => {
        throw Object.assign(new Error('No such terminal'), { data: { code: 'NOT_FOUND' } });
      }),
    });
    opsState.current = operations;

    const renderer = await mount({ cloudAgentSessionId: SESSION });
    await flush();

    expect(operations.create).toHaveBeenCalledOnce();
    expect(await readTerminalSessionPtyId(owner(), { cloudAgentSessionId: SESSION })).toBe(
      'pty_new'
    );
    await unmount(renderer);
  });

  it('isolates saved identities by account and organization', async () => {
    await persistTerminalSessionPtyId(owner(), { cloudAgentSessionId: SESSION }, 'pty_saved');

    const organizationOps = makeOperations();
    opsState.current = organizationOps;
    const organizationRenderer = await mount({
      cloudAgentSessionId: SESSION,
      organizationId: ORG,
    });
    await flush();
    expect(organizationOps.refreshTicket).not.toHaveBeenCalled();
    expect(organizationOps.create).toHaveBeenCalledOnce();
    expect(
      await readTerminalSessionPtyId(owner(), {
        cloudAgentSessionId: SESSION,
        organizationId: ORG,
      })
    ).toBe('pty_new');
    expect(await readTerminalSessionPtyId(owner(), { cloudAgentSessionId: SESSION })).toBe(
      'pty_saved'
    );
    await unmount(organizationRenderer);

    authState.userId = 'u2';
    const otherAccountOps = makeOperations();
    opsState.current = otherAccountOps;
    const accountRenderer = await mount({ cloudAgentSessionId: SESSION });
    await flush();
    expect(otherAccountOps.refreshTicket).not.toHaveBeenCalled();
    expect(otherAccountOps.create).toHaveBeenCalledOnce();
    await unmount(accountRenderer);
  });

  it('drops emulator replies emitted during checkpoint replay and frames user input', async () => {
    const renderer = await mount({ cloudAgentSessionId: SESSION });
    await flush();
    const socket = socketState.instances[0];
    const feed = hoisted.feeds[0];
    socket?.open();
    await flush();

    if (!feed) {
      throw new Error('feed was not created');
    }
    feed.emitResize(90, 20);
    await flush();
    const emulatorResponse = new TextEncoder().encode('\u001B[?1;2c');
    const originalFeed = feed.feed;
    feed.feed = bytes => {
      originalFeed(bytes);
      if (bytes[0] === 27) {
        feed.emitInput(emulatorResponse);
      }
    };

    socket?.message(snapshot());
    await flush();
    socket?.message(attached());
    await flush();
    feed.emitInput(new TextEncoder().encode('ls\r'));
    socket?.message(REPLAY_COMPLETE);
    await flush();

    const sentData = socket?.sent.map(bytes => new TextDecoder().decode(bytes.subarray(5)));
    expect(sentData).toEqual(['ls\r']);
    expect(socket?.sent.every(bytes => bytes[0] === 1)).toBe(true);
    await unmount(renderer);
  });

  it('closes an abandoned in-flight creation without saving it after unmount', async () => {
    const created = Promise.withResolvers<{ ptyId: string; wsUrl: string }>();
    const operations = makeOperations({ create: vi.fn(() => created.promise) });
    opsState.current = operations;

    const renderer = await mount({ cloudAgentSessionId: SESSION });
    await flush();
    await unmount(renderer);

    created.resolve({ ptyId: 'pty_late', wsUrl: '/terminal?ptyId=pty_late&ticket=late' });
    await flush();

    expect(operations.close).toHaveBeenCalledWith({ ptyId: 'pty_late' });
    expect(socketState.instances).toHaveLength(0);
    expect(await readTerminalSessionPtyId(owner(), { cloudAgentSessionId: SESSION })).toBeNull();
  });
});
