/* eslint-disable import/first, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, promise/avoid-new, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- test fixture constraints */
// @vitest-environment jsdom

import { createStore, Provider as JotaiProvider } from 'jotai';
import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#imports', () => ({ storage: {} }));

vi.mock('../../src/shared/remote-mcp-storage', () => ({
  loadRemoteMcpStore: vi.fn(),
  remoteMcpStoreMutationVersion: vi.fn(),
  updateRemoteMcpStore: vi.fn(),
}));

vi.mock('./remote-mcp-client', () => ({
  connectAndPersistRemoteMcpServer: vi.fn(),
  invalidateRemoteMcpSession: vi.fn(),
}));

import type { RemoteMcpServer, RemoteMcpStore } from '../../src/shared/remote-mcp';
import {
  loadRemoteMcpStore,
  remoteMcpStoreMutationVersion,
} from '../../src/shared/remote-mcp-storage';
import { remoteMcpStoreAtom } from './agent-chat-atoms';
import { RemoteMcpSettings } from './remote-mcp-settings';

const mockLoad = vi.mocked(loadRemoteMcpStore);
const mockMutationVersion = vi.mocked(remoteMcpStoreMutationVersion);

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
    mockMutationVersion.mockReset();
    mockMutationVersion.mockReturnValue(0);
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

  it('does not publish hydration when a newer persisted mutation exists', async () => {
    const pending = Promise.withResolvers<RemoteMcpStore>();
    mockLoad.mockReturnValueOnce(pending.promise);
    mockMutationVersion.mockReturnValueOnce(4).mockReturnValueOnce(5);
    const store = createStore();

    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await act(async () => {
      pending.resolve({ servers: [lateServer] });
      await Promise.resolve();
    });

    expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [] });
  });

  it('does not publish stale hydration over a store populated in flight', async () => {
    const pending = Promise.withResolvers<RemoteMcpStore>();
    mockLoad.mockReturnValueOnce(pending.promise);
    const store = createStore();

    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    const live = { servers: [{ ...lateServer, id: 'live-server', slug: 'live-server' }] };
    store.set(remoteMcpStoreAtom, live);
    await act(async () => {
      pending.resolve({ servers: [lateServer] });
      await Promise.resolve();
    });

    expect(store.get(remoteMcpStoreAtom)).toBe(live);
  });

  it('does not overwrite a store that was already populated before hydration', async () => {
    mockLoad.mockResolvedValueOnce({ servers: [lateServer] });
    const store = createStore();
    const live = { servers: [{ ...lateServer, id: 'live-server', slug: 'live-server' }] };
    store.set(remoteMcpStoreAtom, live);

    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await waitFor(() => {
      expect(mockLoad).toHaveBeenCalledOnce();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(store.get(remoteMcpStoreAtom)).toBe(live);
  });
});
