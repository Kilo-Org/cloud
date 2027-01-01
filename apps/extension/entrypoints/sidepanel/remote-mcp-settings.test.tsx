/* eslint-disable import/first, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, promise/avoid-new, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- test fixture constraints */
// @vitest-environment jsdom

import { createStore, Provider as JotaiProvider } from 'jotai';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#imports', () => ({ storage: {} }));

vi.mock('../../src/shared/remote-mcp', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    REMOTE_MCP_AUTH_TYPES: ['oauth', 'header', 'bearer', 'none'],
  };
});

vi.mock('../../src/shared/remote-mcp-storage', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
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
import { loadRemoteMcpStore, updateRemoteMcpStore } from '../../src/shared/remote-mcp-storage';
import { remoteMcpStoreAtom } from './agent-chat-atoms';
import { RemoteMcpSettings } from './remote-mcp-settings';

const mockLoad = vi.mocked(loadRemoteMcpStore);
const mockUpdate = vi.mocked(updateRemoteMcpStore);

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
    mockUpdate.mockReset();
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

  it('renders auth options in the shared contract order with their labels', async () => {
    mockLoad.mockResolvedValue({ servers: [] });
    render(
      <JotaiProvider store={createStore()}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );

    await waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
      expect(mockLoad).toHaveBeenCalledOnce();
    });
    fireEvent.click(screen.getByRole('button', { name: /add server/i }));

    const options = screen.getAllByRole('option');
    expect(options.map(option => option.getAttribute('value'))).toStrictEqual([
      'oauth',
      'header',
      'bearer',
      'none',
    ]);
    expect(options.map(option => option.textContent)).toStrictEqual([
      'OAuth',
      'Custom header',
      'Bearer token',
      'None',
    ]);
  });

  it('normalizes an unrecognized auth type to none when saving', async () => {
    const serverWithUnknownAuth = {
      ...lateServer,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- simulates persisted auth from a newer client
      auth: { type: 'future-variant' } as unknown as RemoteMcpServer['auth'],
      displayName: 'Unknown auth server',
    };
    let savedServer: RemoteMcpServer | undefined;
    mockLoad.mockResolvedValue({ servers: [serverWithUnknownAuth] });
    mockUpdate.mockImplementation((_storageArea, update) => {
      const nextStore: RemoteMcpStore = { servers: [serverWithUnknownAuth] };
      const { result, store } = update(nextStore);
      const [firstServer] = store.servers;
      savedServer = firstServer;
      return Promise.resolve({ result, status: 'applied' as const });
    });
    render(
      <JotaiProvider store={createStore()}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Edit Unknown auth server' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Edit Unknown auth server' }));

    const select = screen.getByRole('combobox', { name: 'Auth' }) as HTMLSelectElement;
    expect(select.value).toBe('none');

    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Renamed server' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(savedServer?.displayName).toBe('Renamed server');
    });
    expect(savedServer?.auth).toStrictEqual({ type: 'none' });
  });
});
