/* eslint-disable consistent-type-imports, import/first, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, promise/avoid-new, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- test fixture constraints */
// @vitest-environment jsdom

import { createStore, Provider as JotaiProvider } from 'jotai';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#imports', () => ({ storage: {} }));

vi.mock('../../src/shared/remote-mcp-storage', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/shared/remote-mcp-storage')>();
  return {
    ...actual,
    loadRemoteMcpServerMetadata: vi.fn(),
    loadRemoteMcpStore: vi.fn(),
    updateRemoteMcpStore: vi.fn(),
  };
});

vi.mock('./remote-mcp-client', () => ({
  connectAndPersistRemoteMcpServer: vi.fn(),
  invalidateRemoteMcpSession: vi.fn(),
}));

import { accountScopeGeneration, setAccountScope } from '../../src/shared/account-scope';
import type { RemoteMcpServer, RemoteMcpStore } from '../../src/shared/remote-mcp';
import {
  loadRemoteMcpServerMetadata,
  loadRemoteMcpStore,
} from '../../src/shared/remote-mcp-storage';
import { remoteMcpHydratedAtom, remoteMcpStoreAtom } from './agent-chat-atoms';
import { RemoteMcpSettings } from './remote-mcp-settings';

const mockLoad = vi.mocked(loadRemoteMcpStore);
const mockMetadata = vi.mocked(loadRemoteMcpServerMetadata);

const metadataOf = (server: RemoteMcpServer) => {
  const { cachedTools: _cachedTools, ...record } = server;
  return record;
};

const lateServer: RemoteMcpServer = {
  allowInSafeMode: true,
  auth: { type: 'none' },
  cachedTools: [],
  displayName: 'Late server',
  enabled: true,
  id: 'late-server',
  slug: 'late-server',
  status: 'untested',
  url: 'https://mcp.example.com',
};

describe('RemoteMcpSettings hydration lifecycle', () => {
  beforeEach(() => {
    mockLoad.mockReset();
    mockMetadata.mockReset();
    mockMetadata.mockResolvedValue([]);
  });

  afterEach(() => {
    setAccountScope(null);
  });

  it('does not overwrite the shared store when hydration resolves after unmount', async () => {
    let resolveLoad: ((store: RemoteMcpStore) => void) | undefined;
    mockLoad.mockReturnValue(
      new Promise<RemoteMcpStore>(resolve => {
        resolveLoad = resolve;
      })
    );
    const store = createStore();
    const { unmount } = render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );

    unmount();
    await act(async () => {
      resolveLoad?.({ servers: [lateServer] });
      await Promise.resolve();
    });

    await waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
      expect(mockLoad).toHaveBeenCalledOnce();
    });
    expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [] });
  });

  it('keeps the shared store intact when hydration rejects', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    mockLoad.mockRejectedValue(new Error('read failed'));
    const store = createStore();

    try {
      render(
        <JotaiProvider store={store}>
          <RemoteMcpSettings />
        </JotaiProvider>
      );
      await act(async () => {
        await new Promise(resolve => {
          setTimeout(resolve, 0);
        });
      });
      expect(unhandled).toStrictEqual([]);
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [] });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('loads remote MCP storage once across repeated settings opens', async () => {
    mockLoad.mockResolvedValue({ servers: [lateServer] });
    mockMetadata.mockResolvedValue([metadataOf(lateServer)]);
    const store = createStore();
    const first = render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );

    await waitFor(() => {
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [lateServer] });
    });
    expect(store.get(remoteMcpHydratedAtom)).toBe(accountScopeGeneration());
    first.unmount();

    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await act(async () => {
      await Promise.resolve();
    });
    // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
    expect(mockLoad).toHaveBeenCalledOnce();
    // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
    expect(mockMetadata).toHaveBeenCalledOnce();
    expect(store.get(remoteMcpHydratedAtom)).toBe(accountScopeGeneration());
  });

  it('skips loading when the shared remote MCP state is already hydrated', async () => {
    const store = createStore();
    store.set(remoteMcpStoreAtom, { servers: [lateServer] });
    store.set(remoteMcpHydratedAtom, accountScopeGeneration());
    mockMetadata.mockResolvedValue([metadataOf(lateServer)]);

    const { container } = render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockLoad).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Late server');
  });

  it('retries hydration after a rejected load', async () => {
    mockLoad.mockRejectedValueOnce(new Error('read failed'));
    const store = createStore();
    const first = render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await act(async () => {
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });
    expect(store.get(remoteMcpHydratedAtom)).toBeNull();
    first.unmount();

    mockLoad.mockResolvedValueOnce({ servers: [lateServer] });
    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await waitFor(() => {
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [lateServer] });
    });
    expect(mockLoad).toHaveBeenCalledTimes(2);
    expect(store.get(remoteMcpHydratedAtom)).toBe(accountScopeGeneration());
  });

  it('does not mark a new account hydrated from a stale load', async () => {
    let resolveLoad: ((store: RemoteMcpStore) => void) | undefined;
    mockLoad.mockReturnValueOnce(
      new Promise<RemoteMcpStore>(resolve => {
        resolveLoad = resolve;
      })
    );
    const store = createStore();
    const view = render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );

    setAccountScope('account-next');
    await act(async () => {
      resolveLoad?.({ servers: [lateServer] });
      await Promise.resolve();
    });

    expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [] });
    expect(store.get(remoteMcpHydratedAtom)).toBeNull();
    view.unmount();

    mockLoad.mockResolvedValueOnce({ servers: [lateServer] });
    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await waitFor(() => {
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [lateServer] });
    });
    expect(mockLoad).toHaveBeenCalledTimes(2);
  });

  it('reloads when hydration belongs to a previous account scope generation', async () => {
    const store = createStore();
    store.set(remoteMcpStoreAtom, { servers: [lateServer] });
    store.set(remoteMcpHydratedAtom, accountScopeGeneration());
    setAccountScope('account-next');
    const nextServer: RemoteMcpServer = {
      ...lateServer,
      displayName: 'Next account server',
      id: 'next-server',
      slug: 'next-account-server',
      url: 'https://next.example.com/mcp',
    };
    mockLoad.mockResolvedValue({ servers: [nextServer] });

    const { container } = render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );

    await waitFor(() => {
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [nextServer] });
    });
    // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
    expect(mockLoad).toHaveBeenCalledOnce();
    expect(mockMetadata).not.toHaveBeenCalled();
    expect(store.get(remoteMcpHydratedAtom)).toBe(accountScopeGeneration());
    expect(container.textContent).toContain('Next account server');
    expect(container.textContent).not.toContain('Late server');
  });

  it('reloads when persisted server metadata changed outside the shared store', async () => {
    const store = createStore();
    const connectedServer: RemoteMcpServer = { ...lateServer, status: 'connected' };
    const needsAuthServer: RemoteMcpServer = {
      ...connectedServer,
      lastError: 'This server needs credentials.',
      status: 'needs_auth',
    };
    store.set(remoteMcpStoreAtom, { servers: [connectedServer] });
    store.set(remoteMcpHydratedAtom, accountScopeGeneration());
    mockMetadata.mockResolvedValue([metadataOf(needsAuthServer)]);
    mockLoad.mockResolvedValue({ servers: [needsAuthServer] });

    const { container } = render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );

    await waitFor(() => {
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [needsAuthServer] });
    });
    // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
    expect(mockMetadata).toHaveBeenCalledOnce();
    // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
    expect(mockLoad).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('This server needs credentials.');
  });
});
