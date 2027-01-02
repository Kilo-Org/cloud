/* eslint-disable import/first, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, promise/avoid-new, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- test fixture constraints */
// @vitest-environment jsdom

import { createStore, Provider as JotaiProvider } from 'jotai';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
import { loadRemoteMcpStore, updateRemoteMcpStore } from '../../src/shared/remote-mcp-storage';
import { remoteMcpStoreAtom } from './agent-chat-atoms';
import { connectAndPersistRemoteMcpServer, invalidateRemoteMcpSession } from './remote-mcp-client';
import { RemoteMcpSettings } from './remote-mcp-settings';

const mockLoad = vi.mocked(loadRemoteMcpStore);
const mockUpdate = vi.mocked(updateRemoteMcpStore);
const mockConnect = vi.mocked(connectAndPersistRemoteMcpServer);
const mockInvalidate = vi.mocked(invalidateRemoteMcpSession);

const captureUnhandledRejections = (): {
  readonly unhandled: unknown[];
  readonly stop: () => void;
} => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  return {
    stop: () => {
      process.off('unhandledRejection', onUnhandled);
    },
    unhandled,
  };
};

const flushUnhandledRejections = async (): Promise<void> => {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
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
});

describe('RemoteMcpSettings persistence failures', () => {
  beforeEach(() => {
    mockLoad.mockReset();
    mockUpdate.mockReset();
    mockConnect.mockReset();
    mockInvalidate.mockReset();
  });

  it('resets the saving state and shows an inline error when a save rejects', async () => {
    const tracker = captureUnhandledRejections();
    mockLoad.mockResolvedValue({ servers: [] });
    mockUpdate.mockRejectedValue(new Error('write failed'));
    const store = createStore();

    try {
      render(
        <JotaiProvider store={store}>
          <RemoteMcpSettings />
        </JotaiProvider>
      );
      fireEvent.click(screen.getByRole('button', { name: 'Add server' }));
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New server' } });
      fireEvent.change(screen.getByLabelText('URL'), {
        target: { value: 'https://new.example.com/mcp' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      const saveButton = await screen.findByRole<HTMLButtonElement>('button', { name: 'Save' });
      expect(saveButton.disabled).toBe(false);
      expect(screen.getByText("Couldn't save the server. Try again.")).toBeDefined();
      await flushUnhandledRejections();
      expect(tracker.unhandled).toStrictEqual([]);
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [] });
    } finally {
      tracker.stop();
    }
  });

  it('clears the connecting state and shows an error when connect persistence rejects', async () => {
    const tracker = captureUnhandledRejections();
    mockLoad.mockResolvedValue({ servers: [lateServer] });
    mockConnect.mockRejectedValue(new Error('write failed'));
    const store = createStore();

    try {
      render(
        <JotaiProvider store={store}>
          <RemoteMcpSettings />
        </JotaiProvider>
      );
      const connectButton = await screen.findByRole<HTMLButtonElement>('button', {
        name: 'Connect',
      });
      fireEvent.click(connectButton);

      await screen.findByText("Couldn't connect to the server. Try again.");
      const idleButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Connect' });
      expect(idleButton.disabled).toBe(false);
      await flushUnhandledRejections();
      expect(tracker.unhandled).toStrictEqual([]);
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [lateServer] });
    } finally {
      tracker.stop();
    }
  });

  it('keeps the server and shows an error when remove persistence rejects', async () => {
    const tracker = captureUnhandledRejections();
    mockLoad.mockResolvedValue({ servers: [lateServer] });
    mockUpdate.mockRejectedValue(new Error('write failed'));
    const store = createStore();

    try {
      render(
        <JotaiProvider store={store}>
          <RemoteMcpSettings />
        </JotaiProvider>
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Remove Late server' }));

      await screen.findByText("Couldn't remove the server. Try again.");
      expect(screen.getByRole('button', { name: 'Remove Late server' })).toBeDefined();
      await flushUnhandledRejections();
      expect(tracker.unhandled).toStrictEqual([]);
      expect(mockInvalidate).not.toHaveBeenCalled();
      expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [lateServer] });
    } finally {
      tracker.stop();
    }
  });
});
