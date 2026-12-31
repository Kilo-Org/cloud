/* eslint-disable promise/prefer-await-to-callbacks, vitest/prefer-import-in-mock, vitest/no-conditional-in-test, jest/no-untyped-mock-factory -- Storage subscriptions use callback listeners and #imports is a virtual module. */
/* @vitest-environment jsdom */
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY } from '@/src/shared/agent-memories-storage';
import { useAgentMemories } from './use-agent-memories';

const storageState = vi.hoisted(() => {
  const getItemCalls: string[] = [];
  const values = new Map<string, unknown>();
  const watchers = new Map<string, Set<() => void>>();
  return {
    getItemCalls,
    values,
    watch: (key: string, callback: () => void) => {
      const callbacks = watchers.get(key) ?? new Set<() => void>();
      callbacks.add(callback);
      watchers.set(key, callbacks);
      return () => {
        callbacks.delete(callback);
      };
    },
    watchers,
  };
});

vi.mock('#imports', () => ({
  storage: {
    getItem: (key: string) => {
      storageState.getItemCalls.push(key);
      return storageState.values.get(key);
    },
    removeItem: (key: string) => {
      storageState.values.delete(key);
    },
    setItem: (key: string, value: unknown) => {
      storageState.values.set(key, value);
    },
    watch: (key: string, callback: () => void) => storageState.watch(key, callback),
  },
}));

describe('use-agent-memories hook', () => {
  it('reloads when only the index revision key changes', async () => {
    const { result, unmount } = renderHook(() => useAgentMemories());

    await waitFor(() => {
      expect(result.current.isLoaded).toBe(true);
    });
    storageState.getItemCalls.length = 0;

    act(() => {
      const callbacks = storageState.watchers.get(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY);
      for (const callback of callbacks ?? []) {
        callback();
      }
    });

    await waitFor(() => {
      expect(storageState.getItemCalls.length).toBeGreaterThan(0);
    });
    unmount();
  });
});
