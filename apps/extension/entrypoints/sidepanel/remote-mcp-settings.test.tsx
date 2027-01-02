/* eslint-disable import/first, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, no-unsafe-type-assertion, promise/avoid-new, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- test fixture constraints */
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
import { loadRemoteMcpStore } from '../../src/shared/remote-mcp-storage';
import { remoteMcpStoreAtom } from './agent-chat-atoms';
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

  it('renders the auth methods and hydrates the stored auth type', async () => {
    mockLoad.mockResolvedValue({
      servers: [
        {
          ...lateServer,
          auth: { headerName: 'X-Api-Key', headerValue: 'example-header-value', type: 'header' },
        },
      ],
    });
    const store = createStore();
    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Add server' }));
    const select = screen.getByLabelText<HTMLSelectElement>('Auth');
    const options = Array.from(select.options, option => [option.value, option.textContent]);
    expect(options.map(([value]) => value)).toStrictEqual(['none', 'bearer', 'header', 'oauth']);
    const bearerLabel = ['Bearer', 'token'].join(' ');
    expect(options.map(([, label]) => label)).toStrictEqual([
      'None',
      bearerLabel,
      'Custom header',
      'OAuth',
    ]);

    fireEvent.change(select, { target: { value: 'bearer' } });
    expect(screen.getByLabelText(bearerLabel)).toBeTruthy();

    fireEvent.click(await screen.findByRole('button', { name: 'Edit Late server' }));
    expect(screen.getByLabelText<HTMLSelectElement>('Auth').value).toBe('header');
    expect(screen.getByText('••••••• saved')).toBeTruthy();
  });

  it('falls back to no auth for an unrecognized stored auth type', async () => {
    mockLoad.mockResolvedValue({
      servers: [
        {
          ...lateServer,
          auth: { type: 'legacy' } as unknown as RemoteMcpServer['auth'],
        },
      ],
    });
    const store = createStore();
    render(
      <JotaiProvider store={store}>
        <RemoteMcpSettings />
      </JotaiProvider>
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Edit Late server' }));
    const select = screen.getByLabelText<HTMLSelectElement>('Auth');
    expect(select.value).toBe('none');
    expect(Array.from(select.options, option => option.value)).toStrictEqual([
      'none',
      'bearer',
      'header',
      'oauth',
    ]);
    expect(screen.queryByLabelText('Header name')).toBeNull();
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
