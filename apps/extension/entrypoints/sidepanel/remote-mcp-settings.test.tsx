/* eslint-disable import/first, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, promise/avoid-new, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- test fixture constraints */
// @vitest-environment jsdom

import { createStore, Provider as JotaiProvider } from 'jotai';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#imports', () => ({ storage: {} }));

vi.mock('../../src/shared/remote-mcp-storage', () => ({
  loadRemoteMcpStore: vi.fn(),
  updateRemoteMcpStore: vi.fn(),
}));

vi.mock('./remote-mcp-client', () => ({
  connectAndPersistRemoteMcpServer: vi.fn(),
  invalidateRemoteMcpSession: vi.fn(),
}));

import { setAccountScope } from '../../src/shared/account-scope';
import type { RemoteMcpServer, RemoteMcpStore } from '../../src/shared/remote-mcp';
import { loadRemoteMcpStore } from '../../src/shared/remote-mcp-storage';
import { remoteMcpHydratedAtom, remoteMcpStoreAtom } from './agent-chat-atoms';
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
    mockLoad.mockReset();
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
    const store = createStore();
    const first = render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );

    await waitFor(() => {
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [lateServer] });
    });
    expect(store.get(remoteMcpHydratedAtom)).toBe(true);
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
    expect(store.get(remoteMcpHydratedAtom)).toBe(true);
  });

  it('skips loading when the shared remote MCP state is already hydrated', async () => {
    const store = createStore();
    store.set(remoteMcpStoreAtom, { servers: [lateServer] });
    store.set(remoteMcpHydratedAtom, true);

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
    expect(store.get(remoteMcpHydratedAtom)).toBe(false);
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
    expect(store.get(remoteMcpHydratedAtom)).toBe(true);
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
    expect(store.get(remoteMcpHydratedAtom)).toBe(false);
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
});
