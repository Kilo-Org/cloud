/* eslint-disable import/first, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, no-useless-undefined, promise/avoid-new, vitest/no-hooks, vitest/prefer-called-times, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- test fixture constraints */
// @vitest-environment jsdom

import { createStore, Provider as JotaiProvider } from 'jotai';
import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#imports', () => ({ storage: {} }));

vi.mock('../../src/shared/remote-mcp-storage', () => {
  const loadRemoteMcpStoreSnapshot = vi.fn<(storage: unknown) => Promise<RemoteMcpStoreSnapshot>>();
  return {
    loadRemoteMcpSnapshotWithRetry: (
      storage: unknown,
      signal: AbortSignal
    ): Promise<RemoteMcpStoreSnapshot | null> =>
      signal.aborted ? Promise.resolve(null) : loadRemoteMcpStoreSnapshot(storage),
    loadRemoteMcpStoreRevision: vi.fn(),
    loadRemoteMcpStoreSnapshot,
    updateRemoteMcpStore: vi.fn(),
  };
});

vi.mock('./remote-mcp-client', () => ({
  connectAndPersistRemoteMcpServer: vi.fn(),
  invalidateRemoteMcpSession: vi.fn(),
}));

import type { RemoteMcpServer } from '../../src/shared/remote-mcp';
import type { RemoteMcpStoreSnapshot } from '../../src/shared/remote-mcp-storage';
import {
  loadRemoteMcpStoreRevision,
  loadRemoteMcpStoreSnapshot,
} from '../../src/shared/remote-mcp-storage';
import {
  remoteMcpHydratedAtom,
  remoteMcpStoreAtom,
  remoteMcpStoreRevisionAtom,
} from './agent-chat-atoms';
import { RemoteMcpSettings } from './remote-mcp-settings';

const mockLoadSnapshot = vi.mocked(loadRemoteMcpStoreSnapshot);
const mockLoadRevision = vi.mocked(loadRemoteMcpStoreRevision);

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

const otherServer: RemoteMcpServer = {
  ...lateServer,
  displayName: 'Other server',
  id: 'other-server',
  slug: 'other-server',
};

const snapshot = (revision: string | undefined, servers: RemoteMcpServer[]) => ({
  revision,
  store: { servers },
});

describe('RemoteMcpSettings hydration lifecycle', () => {
  beforeEach(() => {
    mockLoadSnapshot.mockReset();
    mockLoadRevision.mockReset();
    mockLoadRevision.mockResolvedValue(undefined);
  });

  it('does not overwrite the shared store when hydration resolves after unmount', async () => {
    let resolveLoad: ((value: RemoteMcpStoreSnapshot) => void) | undefined;
    mockLoadSnapshot.mockReturnValue(
      new Promise<RemoteMcpStoreSnapshot>(resolve => {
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
      resolveLoad?.(snapshot('rev-late', [lateServer]));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(mockLoadSnapshot).toHaveBeenCalledOnce();
    });
    expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [] });
    expect(store.get(remoteMcpHydratedAtom)).toBe(false);
  });

  it('keeps the shared store intact when hydration rejects', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    mockLoadSnapshot.mockRejectedValue(new Error('read failed'));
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
      expect(store.get(remoteMcpHydratedAtom)).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('reuses the hydrated store when settings reopen without re-reading unchanged storage', async () => {
    mockLoadSnapshot.mockResolvedValue(snapshot('rev-1', [lateServer]));
    mockLoadRevision.mockResolvedValue('rev-1');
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
    expect(store.get(remoteMcpStoreRevisionAtom)).toBe('rev-1');
    expect(mockLoadRevision).not.toHaveBeenCalled();
    first.unmount();

    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await waitFor(() => {
      expect(mockLoadRevision).toHaveBeenCalledOnce();
    });
    expect(mockLoadSnapshot).toHaveBeenCalledOnce();
    expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [lateServer] });
  });

  it('reconciles the hydrated store when storage changed outside settings', async () => {
    mockLoadSnapshot
      .mockResolvedValueOnce(snapshot('rev-1', [lateServer]))
      .mockResolvedValueOnce(snapshot('rev-2', [otherServer]));
    mockLoadRevision.mockResolvedValue('rev-2');
    const store = createStore();
    const first = render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await waitFor(() => {
      expect(store.get(remoteMcpStoreRevisionAtom)).toBe('rev-1');
    });
    expect(mockLoadRevision).not.toHaveBeenCalled();
    first.unmount();

    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await waitFor(() => {
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [otherServer] });
    });
    expect(mockLoadRevision).toHaveBeenCalledOnce();
    expect(store.get(remoteMcpStoreRevisionAtom)).toBe('rev-2');
    expect(mockLoadSnapshot).toHaveBeenCalledTimes(2);
  });

  it('retries hydration after a rejected load because the flag stays unset', async () => {
    mockLoadSnapshot.mockRejectedValueOnce(new Error('read failed'));
    mockLoadSnapshot.mockResolvedValue(snapshot(undefined, [lateServer]));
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
    expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [] });
    first.unmount();

    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await waitFor(() => {
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [lateServer] });
    });
    expect(mockLoadSnapshot).toHaveBeenCalledTimes(2);
    expect(store.get(remoteMcpHydratedAtom)).toBe(true);
  });

  it('skips storage hydration when the panel hydrated the same persisted revision', async () => {
    const store = createStore();
    store.set(remoteMcpStoreAtom, { servers: [lateServer] });
    store.set(remoteMcpHydratedAtom, true);
    store.set(remoteMcpStoreRevisionAtom, 'rev-panel');
    mockLoadRevision.mockResolvedValue('rev-panel');
    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await waitFor(() => {
      expect(mockLoadRevision).toHaveBeenCalledOnce();
    });
    expect(mockLoadSnapshot).not.toHaveBeenCalled();
    expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [lateServer] });
  });

  it('revalidates storage when both the stored and hydrated revisions are unset', async () => {
    mockLoadSnapshot.mockResolvedValue(snapshot(undefined, [otherServer]));
    mockLoadRevision.mockResolvedValue(undefined);
    const store = createStore();
    store.set(remoteMcpStoreAtom, { servers: [lateServer] });
    store.set(remoteMcpHydratedAtom, true);
    store.set(remoteMcpStoreRevisionAtom, undefined);
    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );
    await waitFor(() => {
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [otherServer] });
    });
    expect(mockLoadRevision).toHaveBeenCalledOnce();
    expect(mockLoadSnapshot).toHaveBeenCalledOnce();
  });
});
