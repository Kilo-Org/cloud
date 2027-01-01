/* eslint-disable import/first, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, promise/avoid-new, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- test fixture constraints */
// @vitest-environment jsdom

import { createStore, Provider as JotaiProvider } from 'jotai';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#imports', () => ({ storage: {} }));

vi.mock('../../src/shared/remote-mcp-storage', async importOriginal => {
  const actual = await importOriginal<typeof RemoteMcpStorage>();
  return {
    ...actual,
    loadRemoteMcpStore: vi.fn(),
    updateRemoteMcpStore: vi.fn(),
  };
});

vi.mock('./remote-mcp-client', () => ({
  connectAndPersistRemoteMcpServer: vi.fn(),
  invalidateRemoteMcpSession: vi.fn(),
}));

import type { RemoteMcpServer, RemoteMcpStore } from '../../src/shared/remote-mcp';
import type * as RemoteMcpStorage from '../../src/shared/remote-mcp-storage';
import { loadRemoteMcpStore, updateRemoteMcpStore } from '../../src/shared/remote-mcp-storage';
import { remoteMcpStoreAtom } from './agent-chat-atoms';
import { connectAndPersistRemoteMcpServer, invalidateRemoteMcpSession } from './remote-mcp-client';
import { RemoteMcpSettings } from './remote-mcp-settings';

const mockLoad = vi.mocked(loadRemoteMcpStore);
const mockUpdate = vi.mocked(updateRemoteMcpStore);
const mockConnect = vi.mocked(connectAndPersistRemoteMcpServer);
const mockInvalidate = vi.mocked(invalidateRemoteMcpSession);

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

  it('invalidates and skips connecting when saving a disabled server', async () => {
    mockLoad.mockResolvedValue({ servers: [] });
    const stored: { store: RemoteMcpStore } = { store: { servers: [] } };
    mockUpdate.mockImplementation(
      <Result,>(
        _area: unknown,
        update: (store: RemoteMcpStore) => {
          readonly result: Result;
          readonly store: RemoteMcpStore;
        }
      ): Promise<{ readonly result: Result; readonly status: 'applied' }> => {
        const next = update(stored.store);
        stored.store = next.store;
        return Promise.resolve({ result: next.result, status: 'applied' });
      }
    );
    mockInvalidate.mockClear();
    mockConnect.mockClear();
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
    fireEvent.click(await screen.findByRole('button', { name: 'Add server' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Disabled server' } });
    fireEvent.change(screen.getByLabelText('URL'), {
      target: { value: 'https://disabled.example.com/mcp' },
    });
    fireEvent.click(screen.getByLabelText('Enabled'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(mockInvalidate).toHaveBeenCalledWith(expect.any(String));
    });
    const savedServer = store.get(remoteMcpStoreAtom).servers[0];
    expect(savedServer?.enabled).toBe(false);
    expect(savedServer?.displayName).toBe('Disabled server');
    expect(mockInvalidate).toHaveBeenCalledWith(savedServer?.id);
    expect(mockConnect).not.toHaveBeenCalled();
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
