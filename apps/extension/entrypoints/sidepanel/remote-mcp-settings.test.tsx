/* eslint-disable import/first, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, promise/avoid-new, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- test fixture constraints */
// @vitest-environment jsdom

import { createStore, Provider as JotaiProvider } from 'jotai';
import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#imports', () => ({ storage: {} }));

vi.mock('../../src/shared/remote-mcp-storage', () => ({
  loadRemoteMcpStore: vi.fn(),
  updateRemoteMcpStore: vi.fn(),
}));

vi.mock('./remote-mcp-client', () => ({
  connectAndPersistRemoteMcpServer: vi.fn(),
  invalidateRemoteMcpSession: vi.fn(),
}));

import type { RemoteMcpServer, RemoteMcpStore } from '../../src/shared/remote-mcp';
import { loadRemoteMcpStore } from '../../src/shared/remote-mcp-storage';
import {
  clearPerConversationAtoms,
  remoteMcpStoreAtom,
  setRemoteMcpStore,
} from './agent-chat-atoms';
import { RemoteMcpSettings } from './remote-mcp-settings';

const mockLoad = vi.mocked(loadRemoteMcpStore);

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
    clearPerConversationAtoms();
    mockLoad.mockReset();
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

  it('does not overwrite newer shared state with a stale hydration snapshot', async () => {
    let resolveLoad: ((store: RemoteMcpStore) => void) | undefined;
    mockLoad.mockReturnValue(
      new Promise<RemoteMcpStore>(resolve => {
        resolveLoad = resolve;
      })
    );
    const store = createStore();
    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
      expect(mockLoad).toHaveBeenCalledOnce();
    });
    const liveStore: RemoteMcpStore = {
      servers: [{ ...lateServer, displayName: 'Live server' }],
    };
    act(() => {
      setRemoteMcpStore(store, liveStore);
    });
    await act(async () => {
      resolveLoad?.({ servers: [lateServer] });
      await Promise.resolve();
    });
    expect(store.get(remoteMcpStoreAtom)).toStrictEqual(liveStore);
  });

  it('does not rehydrate an already-hydrated store on remount', async () => {
    const firstServer: RemoteMcpServer = { ...lateServer, displayName: 'First server' };
    mockLoad.mockResolvedValueOnce({ servers: [firstServer] });
    const store = createStore();
    const first = render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await waitFor(() => {
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [firstServer] });
    });
    first.unmount();
    mockLoad.mockResolvedValue({ servers: [lateServer] });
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
    expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [firstServer] });
  });

  it('hydrates each Jotai store independently', async () => {
    const firstServer: RemoteMcpServer = { ...lateServer, displayName: 'First server' };
    const secondServer: RemoteMcpServer = { ...lateServer, displayName: 'Second server' };
    mockLoad
      .mockResolvedValueOnce({ servers: [firstServer] })
      .mockResolvedValueOnce({ servers: [secondServer] });
    const firstStore = createStore();
    const secondStore = createStore();
    render(
      <>
        <JotaiProvider store={firstStore}>
          <RemoteMcpSettings />
        </JotaiProvider>
        <JotaiProvider store={secondStore}>
          <RemoteMcpSettings />
        </JotaiProvider>
      </>
    );
    await waitFor(() => {
      expect(firstStore.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [firstServer] });
      expect(secondStore.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [secondServer] });
    });
    expect(mockLoad).toHaveBeenCalledTimes(2);
  });

  it('rehydrates every Jotai store after an account reset', async () => {
    const firstAccountServer: RemoteMcpServer = { ...lateServer, displayName: 'Account A' };
    const secondAccountServer: RemoteMcpServer = { ...lateServer, displayName: 'Account B' };
    mockLoad.mockResolvedValue({ servers: [firstAccountServer] });
    const firstStore = createStore();
    const secondStore = createStore();
    const initial = render(
      <>
        <JotaiProvider store={firstStore}>
          <RemoteMcpSettings />
        </JotaiProvider>
        <JotaiProvider store={secondStore}>
          <RemoteMcpSettings />
        </JotaiProvider>
      </>
    );
    await waitFor(() => {
      expect(firstStore.get(remoteMcpStoreAtom)).toStrictEqual({
        servers: [firstAccountServer],
      });
      expect(secondStore.get(remoteMcpStoreAtom)).toStrictEqual({
        servers: [firstAccountServer],
      });
    });
    initial.unmount();
    act(() => {
      clearPerConversationAtoms();
    });
    mockLoad.mockResolvedValue({ servers: [secondAccountServer] });
    render(
      <>
        <JotaiProvider store={firstStore}>
          <RemoteMcpSettings />
        </JotaiProvider>
        <JotaiProvider store={secondStore}>
          <RemoteMcpSettings />
        </JotaiProvider>
      </>
    );
    await waitFor(() => {
      expect(firstStore.get(remoteMcpStoreAtom)).toStrictEqual({
        servers: [secondAccountServer],
      });
      expect(secondStore.get(remoteMcpStoreAtom)).toStrictEqual({
        servers: [secondAccountServer],
      });
    });
    expect(mockLoad).toHaveBeenCalledTimes(4);
  });

  it('does not publish a hydration snapshot after sign-out resets the store', async () => {
    let resolveLoad: ((store: RemoteMcpStore) => void) | undefined;
    mockLoad.mockReturnValue(
      new Promise<RemoteMcpStore>(resolve => {
        resolveLoad = resolve;
      })
    );
    const store = createStore();
    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
      expect(mockLoad).toHaveBeenCalledOnce();
    });
    act(() => {
      clearPerConversationAtoms();
    });
    await act(async () => {
      resolveLoad?.({ servers: [lateServer] });
      await Promise.resolve();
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
});
