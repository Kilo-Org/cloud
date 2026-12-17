/* eslint-disable jest/no-untyped-mock-factory, vitest/prefer-import-in-mock, promise/avoid-new, no-non-null-assertion -- test fixture constraints */
// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const storageMocks = vi.hoisted(() => ({
  getItem: vi.fn(),
  removeItem: vi.fn(),
  setItem: vi.fn(),
}));

vi.mock('#imports', () => ({ storage: storageMocks }));

import { useStoredAgentConversations } from './agent-conversation-storage';

const mockGetItem = storageMocks.getItem;
const mockRemoveItem = storageMocks.removeItem;
const mockSetItem = storageMocks.setItem;

const conversationKey = 'local:kiloAgentConversations';
const legacyKey = 'local:kiloAgentConversation';

let hook: ReturnType<typeof useStoredAgentConversations> | undefined;

const Harness = (): null => {
  hook = useStoredAgentConversations(() => []);
  return null;
};

const renderHook = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: 0, retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>
  );
};

describe('useStoredAgentConversations persistence', () => {
  beforeEach(() => {
    hook = undefined;
    mockGetItem.mockReset();
    mockRemoveItem.mockReset();
    mockSetItem.mockReset();
  });

  it('catches storage write rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    mockGetItem.mockResolvedValue(undefined);
    mockSetItem.mockRejectedValue(new Error('write failed'));
    mockRemoveItem.mockResolvedValue(undefined);

    try {
      renderHook();
      await waitFor(() => {
        expect(mockSetItem).toHaveBeenCalled();
      });
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
      expect(unhandled).toStrictEqual([]);
      expect(mockRemoveItem).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('catches storage remove rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    mockGetItem.mockImplementation(key =>
      Promise.resolve(
        key === legacyKey
          ? [{ id: 'legacy', role: 'user', text: 'hi', type: 'message' }]
          : undefined
      )
    );
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockRejectedValue(new Error('remove failed'));

    try {
      renderHook();
      await waitFor(() => {
        expect(mockRemoveItem).toHaveBeenCalledWith(legacyKey);
      });
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
      expect(unhandled).toStrictEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('removes the legacy key once after a migrated store persists', async () => {
    mockGetItem.mockImplementation((key: string) =>
      Promise.resolve(key === legacyKey ? [] : undefined)
    );
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockResolvedValue(undefined);

    renderHook();
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledWith(conversationKey, expect.anything());
    });
    await waitFor(() => {
      expect(mockRemoveItem).toHaveBeenCalledWith(legacyKey);
    });
    expect(mockRemoveItem).toHaveBeenCalledTimes(1);

    await act(async () => {
      hook![1](previous => ({ ...previous }));
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(2);
    });
    expect(mockRemoveItem).toHaveBeenCalledTimes(1);
  });

  it('never removes a legacy key that did not exist', async () => {
    mockGetItem.mockResolvedValue(undefined);
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockResolvedValue(undefined);

    renderHook();
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalled();
    });
    await act(async () => {
      hook![1](previous => ({ ...previous }));
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(2);
    });
    expect(mockRemoveItem).not.toHaveBeenCalled();
  });
});
