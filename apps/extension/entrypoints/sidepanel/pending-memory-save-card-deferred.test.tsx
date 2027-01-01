/* eslint-disable capitalized-comments, id-length, jest/max-expects, jest/no-hooks, jest/no-untyped-mock-factory, max-dependencies, max-lines, sort-keys, init-declarations, vitest/prefer-called-once, vitest/prefer-import-in-mock, vitest/prefer-mock-promise-shorthand, vitest/require-top-level-describe -- integration fixtures for deferred memory subscriptions */
/* eslint-disable import/first */
// @vitest-environment jsdom

import { createElement } from 'react';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { MAX_MEMORY_COUNT } from '@/src/shared/agent-memories';
import type { AgentMemory, PendingAgentMemoryDraft } from '@/src/shared/agent-memories';

const storageMock = vi.hoisted(() => {
  const listeners = new Map<string, Set<() => void>>();
  const watch = vi.fn((key: string, listener: () => void) => {
    const keyListeners = listeners.get(key) ?? new Set<() => void>();
    keyListeners.add(listener);
    listeners.set(key, keyListeners);
    return () => {
      keyListeners.delete(listener);
      if (keyListeners.size === 0) {
        listeners.delete(key);
      }
    };
  });

  return {
    emit(key: string): void {
      for (const listener of listeners.get(key) ?? []) {
        listener();
      }
    },
    reset(): void {
      listeners.clear();
      watch.mockClear();
    },
    storage: {
      getItem: () => null,
      removeItem: () => {},
      setItem: () => {},
      watch,
    },
    watch,
    watchedKeys: (): string[] => [...listeners.keys()].toSorted(),
  };
});

vi.mock('#imports', () => ({
  storage: storageMock.storage,
}));

vi.mock('@/src/shared/agent-workflows-storage', () => ({
  addAgentWorkflow: vi.fn(),
  captureWorkflowWriteScope: () => ({
    generation: 0,
    indexKey: 'local:kiloAgentWorkflowsIndex',
    pendingDraftKey: 'local:kiloPendingWorkflowSave',
    revisionKey: 'local:kiloAgentWorkflowsIndexRevision',
    workflowsKey: 'local:kiloAgentWorkflows',
  }),
  clearPendingWorkflowDraft: vi.fn().mockResolvedValue(void 0),
  loadWorkflowSettings: vi.fn(),
  savePendingWorkflowDraft: vi.fn().mockResolvedValue(void 0),
  updateAgentWorkflow: vi.fn(),
}));

vi.mock('@/src/shared/agent-memories-storage', () => ({
  AGENT_MEMORIES_STORAGE_KEY: 'local:kiloAgentMemories',
  PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY: 'local:kiloPendingAgentMemoryDraft',
  addAgentMemory: vi.fn(),
  captureMemoryWriteScope: () => ({
    generation: 0,
    memoriesKey: 'local:kiloAgentMemories',
    pendingDraftKey: 'local:kiloPendingAgentMemoryDraft',
  }),
  clearPendingAgentMemoryDraft: vi.fn(),
  loadAgentMemories: vi.fn(),
  loadPendingAgentMemoryDraft: vi.fn(),
  savePendingAgentMemoryDraft: vi.fn().mockResolvedValue(void 0),
}));

import {
  addAgentMemory,
  clearPendingAgentMemoryDraft,
  loadAgentMemories,
  loadPendingAgentMemoryDraft,
} from '@/src/shared/agent-memories-storage';
import { pendingApprovalAtom } from './pending-approval';
import { PendingMemorySaveCard } from './pending-memory-save-card';
import { useAgentMemories } from './use-agent-memories';

const DRAFT_KEY = 'local:kiloPendingAgentMemoryDraft';
const MEMORIES_KEY = 'local:kiloAgentMemories';
const mockAddAgentMemory = vi.mocked(addAgentMemory);
const mockClearPendingAgentMemoryDraft = vi.mocked(clearPendingAgentMemoryDraft);
const mockLoadAgentMemories = vi.mocked(loadAgentMemories);
const mockLoadPendingAgentMemoryDraft = vi.mocked(loadPendingAgentMemoryDraft);

const memoryDraft = (
  overrides: Partial<PendingAgentMemoryDraft> = {}
): PendingAgentMemoryDraft => ({
  createdAt: 1_700_000_000_000,
  pageTitle: 'Example',
  pageUrl: 'https://example.com/page',
  text: 'Line one\nLine two\nLine three\nLine four\nLine five',
  ...overrides,
});

const savedMemory: AgentMemory = {
  createdAt: 1_700_000_000_000,
  id: 'memory-1',
  pageTitle: 'Example',
  pageUrl: 'https://example.com/page',
  text: 'Line one',
};

const createWrapper = (store: ReturnType<typeof createStore>) =>
  function Wrapper({ children }: { children: React.ReactNode }) {
    return createElement(Provider, { store }, children);
  };

let storedDraft: PendingAgentMemoryDraft | undefined;
let storedMemories: AgentMemory[] = [];

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  storageMock.reset();
  storedDraft = undefined;
  storedMemories = [];
  mockLoadPendingAgentMemoryDraft.mockImplementation(() => Promise.resolve(storedDraft));
  mockLoadAgentMemories.mockImplementation(() => Promise.resolve(storedMemories));
  mockClearPendingAgentMemoryDraft.mockResolvedValue(void 0);
  mockAddAgentMemory.mockResolvedValue(savedMemory);
});

afterEach(() => {
  cleanup();
});

describe('pending memory save card deferred memory subscription', () => {
  it('skips full memory loads and watches until a persisted draft exists', async () => {
    const store = createStore();
    const { queryByRole, queryByText } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      expect(mockLoadPendingAgentMemoryDraft).toHaveBeenCalledTimes(1);
      expect(storageMock.watchedKeys()).toStrictEqual([DRAFT_KEY]);
    });
    expect(mockLoadAgentMemories).not.toHaveBeenCalled();
    expect(storageMock.watch).toHaveBeenCalledTimes(1);
    expect(storageMock.watch).toHaveBeenCalledWith(DRAFT_KEY, expect.any(Function));
    expect(queryByRole('dialog')).toBeNull();

    storedDraft = memoryDraft();
    await act(async () => {
      storageMock.emit(DRAFT_KEY);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(queryByText('Selection')).not.toBeNull();
    });
    expect(mockLoadAgentMemories).toHaveBeenCalledTimes(1);
    expect(storageMock.watchedKeys()).toStrictEqual([MEMORIES_KEY, DRAFT_KEY]);
    expect(store.get(pendingApprovalAtom)).toBeUndefined();
  });

  it('shows the full-state card when a persisted draft loads with full memories', async () => {
    storedDraft = memoryDraft();
    storedMemories = Array.from({ length: MAX_MEMORY_COUNT }, (_, index) => ({
      ...savedMemory,
      id: `memory-${String(index)}`,
    }));
    const store = createStore();
    const { queryByText } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      expect(queryByText('Memory is full. Delete memories to save new ones.')).not.toBeNull();
    });
  });

  it('unsubscribes memory watching and hides the card after rejecting a draft', async () => {
    storedDraft = memoryDraft();
    mockClearPendingAgentMemoryDraft.mockImplementation(() => {
      storedDraft = undefined;
      storageMock.emit(DRAFT_KEY);
      return Promise.resolve();
    });
    const store = createStore();
    const { getByText, queryByRole, queryByText } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      expect(getByText('Selection')).toBeDefined();
      expect(mockLoadAgentMemories).toHaveBeenCalledTimes(1);
      expect(storageMock.watchedKeys()).toStrictEqual([MEMORIES_KEY, DRAFT_KEY]);
    });

    fireEvent.click(getByText('Cancel'));

    await waitFor(() => {
      expect(queryByRole('dialog')).toBeNull();
      expect(storageMock.watchedKeys()).toStrictEqual([DRAFT_KEY]);
    });
    expect(queryByText('Selection')).toBeNull();
  });

  it('unsubscribes memory watching and hides the card after approving a draft', async () => {
    storedDraft = memoryDraft();
    mockClearPendingAgentMemoryDraft.mockImplementation(() => {
      storedDraft = undefined;
      storageMock.emit(DRAFT_KEY);
      return Promise.resolve();
    });
    const store = createStore();
    const { getByText, queryByRole } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      expect(getByText('Selection')).toBeDefined();
      expect(storageMock.watchedKeys()).toStrictEqual([MEMORIES_KEY, DRAFT_KEY]);
    });

    fireEvent.click(getByText('Save memory'));

    await waitFor(() => {
      expect(mockAddAgentMemory).toHaveBeenCalledTimes(1);
      expect(queryByRole('dialog')).toBeNull();
      expect(storageMock.watchedKeys()).toStrictEqual([DRAFT_KEY]);
    });
  });
});

describe('useAgentMemories default compatibility', () => {
  it('loads and watches both stores and settles only after both resolve', async () => {
    const draftGate = Promise.withResolvers<PendingAgentMemoryDraft | undefined>();
    const memoriesGate = Promise.withResolvers<AgentMemory[]>();
    mockLoadPendingAgentMemoryDraft.mockReturnValueOnce(draftGate.promise);
    mockLoadAgentMemories.mockReturnValueOnce(memoriesGate.promise);

    const { result, unmount } = renderHook(() => useAgentMemories());

    await waitFor(() => {
      expect(mockLoadPendingAgentMemoryDraft).toHaveBeenCalledTimes(1);
      expect(mockLoadAgentMemories).toHaveBeenCalledTimes(1);
      expect(storageMock.watchedKeys()).toStrictEqual([MEMORIES_KEY, DRAFT_KEY]);
    });
    expect(result.current.isLoaded).toBe(false);
    expect(result.current.loadError).toBe(false);

    await act(async () => {
      draftGate.resolve(memoryDraft());
      await Promise.resolve();
    });
    expect(result.current.isLoaded).toBe(false);
    expect(result.current.pendingDraft).toBeUndefined();

    await act(async () => {
      memoriesGate.resolve([savedMemory]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.isLoaded).toBe(true);
    });
    expect(result.current.loadError).toBe(false);
    expect(result.current.pendingDraft).toStrictEqual(memoryDraft());
    expect(result.current.memories).toStrictEqual([savedMemory]);
    unmount();
  });

  it('preserves loaded values while disabled and unsubscribes both stores', async () => {
    storedDraft = memoryDraft();
    storedMemories = [savedMemory];
    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { readonly enabled: boolean }) => useAgentMemories({ enabled }),
      { initialProps: { enabled: true } }
    );

    await waitFor(() => {
      expect(result.current.isLoaded).toBe(true);
      expect(storageMock.watchedKeys()).toStrictEqual([MEMORIES_KEY, DRAFT_KEY]);
    });

    rerender({ enabled: false });

    await waitFor(() => {
      expect(storageMock.watchedKeys()).toStrictEqual([]);
    });
    expect(result.current.isLoaded).toBe(true);
    expect(result.current.pendingDraft).toStrictEqual(memoryDraft());
    expect(result.current.memories).toStrictEqual([savedMemory]);
    unmount();
  });
});
