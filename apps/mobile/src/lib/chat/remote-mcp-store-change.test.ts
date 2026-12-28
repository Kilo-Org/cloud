import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type RemoteMcpClientDeps,
  type RemoteMcpOfferedTool,
  type RemoteMcpServer,
} from '@kilocode/harness-sdk/plugins/remote-mcp';

import { tool } from './remote-mcp.test-helpers';

/**
 * The stored list and the discovery together, with the real store and the real
 * secure-store preference underneath. The native stores are replaced so two
 * changes can be made in one turn, before either write lands.
 */

const world = vi.hoisted(() => ({
  disk: new Map<string, string>(),
  failWrites: false,
  calls: [] as {
    readonly server: RemoteMcpServer;
    readonly deps: RemoteMcpClientDeps;
  }[],
}));

vi.mock('expo-secure-store', () => ({
  getItemAsync: (key: string) => Promise.resolve(world.disk.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    if (world.failWrites) {
      return Promise.reject(new Error('disk refused'));
    }
    world.disk.set(key, value);
    return Promise.resolve();
  },
  deleteItemAsync: (key: string) => {
    world.disk.delete(key);
    return Promise.resolve();
  },
}));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: vi.fn() } }));
vi.mock('@/lib/auth/auth-epoch', () => ({
  currentAuthEpoch: () => 0,
  isCurrentAuthEpoch: (epoch: number) => epoch === 0,
}));
vi.mock('@/lib/auth/sign-out-state', () => ({ isSignOutActive: () => false }));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  getCommittedConnectivityStatus: () => 'online',
  connectionRefusesWrites: () => false,
}));
vi.mock('@kilocode/harness-sdk/plugins/remote-mcp', () => ({
  RemoteMcpError: class FakeRemoteMcpError extends Error {
    readonly kind: string;
    constructor(fields: {
      readonly serverId: string;
      readonly kind: string;
      readonly cause: unknown;
    }) {
      super(`${fields.serverId}: ${fields.kind}`);
      this.name = 'RemoteMcpError';
      this.kind = fields.kind;
    }
  },
  clearRemoteMcpSessions: vi.fn(),
  invalidateRemoteMcpSessions: vi.fn(),
  remoteMcpTools: (server: RemoteMcpServer, deps: RemoteMcpClientDeps) => {
    world.calls.push({ server, deps });
    return Effect.succeed<readonly RemoteMcpOfferedTool[]>([tool(`mcp_${server.id}_read`)]);
  },
}));

const {
  addRemoteMcpServer,
  clearRemoteMcpServers,
  deleteRemoteMcpServer,
  setRemoteMcpServerEnabled,
} = await import('./remote-mcp-store');
const { ensureRemoteMcp, forgetRemoteMcp, remoteMcpState, remoteServerToolNames } =
  await import('./remote-mcp');

const place = { chatScope: 'user-1:personal', org: { kind: 'personal' } } as const;

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  world.disk.clear();
  world.failWrites = false;
  world.calls.length = 0;
  forgetRemoteMcp();
  clearRemoteMcpServers();
});

describe('two stored-list changes before a write lands', () => {
  it('fences old deps and drops answers when a server is disabled and enabled again', async () => {
    const alpha = addRemoteMcpServer({
      name: 'Alpha',
      url: 'https://alpha.example/mcp',
      auth: { type: 'bearer', token: 'secret' },
      enabled: true,
    });
    await ensureRemoteMcp(place);
    expect(remoteServerToolNames()).toEqual(['mcp_alpha_read']);
    const deps = world.calls.at(-1)?.deps;
    if (deps?.token === undefined) {
      throw new Error('the discovery was handed no accessor');
    }

    setRemoteMcpServerEnabled(alpha.id, false);
    setRemoteMcpServerEnabled(alpha.id, true);

    expect(remoteServerToolNames()).toEqual([]);
    await expect(deps.fetch(alpha.url, { method: 'POST' })).rejects.toMatchObject({
      kind: 'unauthorized',
    });
    const tokenError = await Effect.runPromise(Effect.flip(deps.token()));
    expect(tokenError.kind).toBe('unauthorized');

    await ensureRemoteMcp(place, { retry: true });
    expect(remoteServerToolNames()).toEqual(['mcp_alpha_read']);
  });

  it('fences old deps and drops answers when a server is deleted and added again', async () => {
    const alpha = addRemoteMcpServer({
      id: 'alpha',
      name: 'Alpha',
      url: 'https://alpha.example/mcp',
      auth: { type: 'none' },
      enabled: true,
    });
    await ensureRemoteMcp(place);
    expect(remoteServerToolNames()).toEqual(['mcp_alpha_read']);
    const deps = world.calls.at(-1)?.deps;
    if (deps === undefined) {
      throw new Error('the discovery was handed no deps');
    }

    deleteRemoteMcpServer(alpha.id);
    addRemoteMcpServer({
      id: alpha.id,
      name: alpha.name,
      url: alpha.url,
      auth: alpha.auth,
      enabled: true,
    });

    expect(remoteServerToolNames()).toEqual([]);
    await expect(deps.fetch(alpha.url, { method: 'POST' })).rejects.toMatchObject({
      kind: 'unauthorized',
    });

    await ensureRemoteMcp(place, { retry: true });
    expect(remoteServerToolNames()).toEqual(['mcp_alpha_read']);
  });

  it('follows the durable list when a write fails and the change reverts', async () => {
    const alpha = addRemoteMcpServer({
      name: 'Alpha',
      url: 'https://alpha.example/mcp',
      auth: { type: 'none' },
      enabled: true,
    });
    await ensureRemoteMcp(place);
    await vi.waitFor(() => {
      expect(world.disk.size).toBeGreaterThan(0);
    });
    expect(remoteServerToolNames()).toEqual(['mcp_alpha_read']);

    world.failWrites = true;
    setRemoteMcpServerEnabled(alpha.id, false);
    expect(remoteMcpState()).toEqual([
      {
        id: alpha.id,
        name: alpha.name,
        url: alpha.url,
        enabled: false,
        status: 'idle',
        toolCount: 0,
        retryable: false,
      },
    ]);

    await vi.waitFor(() => {
      expect(remoteMcpState()).toEqual([
        {
          id: alpha.id,
          name: alpha.name,
          url: alpha.url,
          enabled: true,
          status: 'idle',
          toolCount: 0,
          retryable: false,
        },
      ]);
    });
  });
});
