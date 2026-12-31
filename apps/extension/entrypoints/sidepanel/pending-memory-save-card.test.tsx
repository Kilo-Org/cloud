/* eslint-disable capitalized-comments, id-length, init-declarations, jest/max-expects, jest/no-hooks, jest/no-untyped-mock-factory, max-dependencies, max-lines, sort-keys, vitest/prefer-import-in-mock -- test fixture constraints */
/* eslint-disable import/first */
// @vitest-environment jsdom

import { createElement } from 'react';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { AgentMemory, PendingAgentMemoryDraft } from '@/src/shared/agent-memories';

vi.mock('#imports', () => ({
  storage: {},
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
  addAgentMemory: vi.fn(),
  captureMemoryWriteScope: () => ({
    generation: 0,
    memoriesKey: 'local:kiloAgentMemories',
    pendingDraftKey: 'local:kiloPendingAgentMemoryDraft',
  }),
  clearPendingAgentMemoryDraft: vi.fn().mockResolvedValue(void 0),
  loadPendingAgentMemoryDraft: vi.fn(),
  savePendingAgentMemoryDraft: vi.fn().mockResolvedValue(void 0),
  watchPendingAgentMemoryDraft: vi.fn().mockReturnValue(() => void 0),
}));

vi.mock('./use-agent-memories', () => ({
  useAgentMemories: vi.fn(),
}));

import {
  addAgentMemory,
  clearPendingAgentMemoryDraft,
  loadPendingAgentMemoryDraft,
  watchPendingAgentMemoryDraft,
} from '@/src/shared/agent-memories-storage';
import { useAgentMemories } from './use-agent-memories';
import { pendingApprovalAtom, pendingLifecycleAtom } from './pending-approval';
import { PendingMemorySaveCard } from './pending-memory-save-card';

const mockUseAgentMemories = vi.mocked(useAgentMemories);
const mockAddAgentMemory = vi.mocked(addAgentMemory);
const mockClearPendingAgentMemoryDraft = vi.mocked(clearPendingAgentMemoryDraft);
const mockLoadPendingAgentMemoryDraft = vi.mocked(loadPendingAgentMemoryDraft);
const mockWatchPendingAgentMemoryDraft = vi.mocked(watchPendingAgentMemoryDraft);

const memoryDraft = (
  overrides: Partial<PendingAgentMemoryDraft> = {}
): PendingAgentMemoryDraft => ({
  createdAt: 1_700_000_000_000,
  pageTitle: 'Example',
  pageUrl: 'https://example.com/page',
  text: 'Line one\nLine two\nLine three\nLine four\nLine five',
  ...overrides,
});

const emptyMemories: AgentMemory[] = [];

const createWrapper = (store: ReturnType<typeof createStore>) =>
  function Wrapper({ children }: { children: React.ReactNode }) {
    return createElement(Provider, { store }, children);
  };

describe('memory save card subscription gating', () => {
  let store = createStore();

  beforeEach(() => {
    cleanup();
    store = createStore();
    vi.clearAllMocks();
    mockLoadPendingAgentMemoryDraft.mockResolvedValue(void 0);
  });

  afterEach(() => {
    cleanup();
  });

  it('stays hidden and leaves the memory subscription disabled when no approval or stored draft exists', async () => {
    mockUseAgentMemories.mockReturnValue({
      isLoaded: false,
      loadError: false,
      memories: emptyMemories,
      pendingDraft: undefined,
      reload: vi.fn(),
    });

    const { container } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-once, vitest/prefer-called-times -- conflicting rules
      expect(mockLoadPendingAgentMemoryDraft).toHaveBeenCalledTimes(1);
    });
    expect(mockUseAgentMemories).toHaveBeenCalledWith({ enabled: false });
    expect(container.querySelector('[aria-label="Add to memory"]')).toBeNull();
  });

  it('enables the memory subscription when a memory approval is active', () => {
    mockUseAgentMemories.mockReturnValue({
      isLoaded: true,
      loadError: false,
      memories: emptyMemories,
      pendingDraft: memoryDraft(),
      reload: vi.fn(),
    });
    store.set(pendingApprovalAtom, {
      draft: memoryDraft(),
      kind: 'memory',
      settle: vi.fn(),
    });

    const { getByText } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    expect(mockUseAgentMemories).toHaveBeenCalledWith({ enabled: true });
    expect(getByText('Save memory')).toBeDefined();
  });

  it('recovers a persisted draft on reload and enables the subscription', async () => {
    mockLoadPendingAgentMemoryDraft.mockResolvedValue(memoryDraft());
    mockUseAgentMemories.mockImplementation(({ enabled } = {}) => ({
      isLoaded: enabled === true,
      loadError: false,
      memories: emptyMemories,
      // eslint-disable-next-line no-conditional-in-test -- mock mirrors the hook's enabled contract
      pendingDraft: enabled === true ? memoryDraft() : undefined,
      reload: vi.fn(),
    }));

    const { getByText } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      expect(getByText('Save memory')).toBeDefined();
    });
    expect(mockUseAgentMemories).toHaveBeenCalledWith({ enabled: true });
    // eslint-disable-next-line vitest/prefer-called-once, vitest/prefer-called-times -- conflicting rules
    expect(mockLoadPendingAgentMemoryDraft).toHaveBeenCalledTimes(1);
  });

  it('recovers a draft written after mount while the subscription is disabled', async () => {
    let onDraftChange: (() => void) | undefined;
    mockWatchPendingAgentMemoryDraft.mockImplementationOnce((_storageArea, onChange) => {
      onDraftChange = onChange;
      return () => void 0;
    });
    mockUseAgentMemories.mockImplementation(({ enabled } = {}) => ({
      isLoaded: enabled === true,
      loadError: false,
      memories: emptyMemories,
      // eslint-disable-next-line no-conditional-in-test -- mock mirrors the hook's enabled contract
      pendingDraft: enabled === true ? memoryDraft() : undefined,
      reload: vi.fn(),
    }));

    const { getByText } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-once, vitest/prefer-called-times -- conflicting rules
      expect(mockLoadPendingAgentMemoryDraft).toHaveBeenCalledTimes(1);
    });
    expect(mockUseAgentMemories).toHaveBeenCalledWith({ enabled: false });
    expect(onDraftChange).toBeDefined();

    mockLoadPendingAgentMemoryDraft.mockResolvedValue(memoryDraft());
    await act(async () => {
      onDraftChange?.();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(getByText('Save memory')).toBeDefined();
    });
    expect(mockUseAgentMemories).toHaveBeenCalledWith({ enabled: true });
  });

  it('stays hidden without throwing when the persisted-draft check fails', async () => {
    mockLoadPendingAgentMemoryDraft.mockRejectedValue(new Error('storage broke'));
    mockUseAgentMemories.mockReturnValue({
      isLoaded: false,
      loadError: false,
      memories: emptyMemories,
      pendingDraft: undefined,
      reload: vi.fn(),
    });

    const { container } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-once, vitest/prefer-called-times -- conflicting rules
      expect(mockLoadPendingAgentMemoryDraft).toHaveBeenCalledTimes(1);
    });
    expect(mockUseAgentMemories).toHaveBeenCalledWith({ enabled: false });
    expect(mockUseAgentMemories).not.toHaveBeenCalledWith({ enabled: true });
    expect(container.querySelector('[aria-label="Add to memory"]')).toBeNull();
  });
});

describe('memory save card selection preview', () => {
  let store = createStore();

  const setDraft = (draft: PendingAgentMemoryDraft | undefined): void => {
    mockUseAgentMemories.mockReturnValue({
      isLoaded: true,
      loadError: false,
      memories: emptyMemories,
      pendingDraft: draft,
      reload: vi.fn(),
    });
  };

  beforeEach(() => {
    cleanup();
    store = createStore();
    vi.clearAllMocks();
    mockAddAgentMemory.mockReset();
    setDraft(memoryDraft());
    store.set(pendingApprovalAtom, {
      draft: memoryDraft(),
      kind: 'memory',
      settle: vi.fn(),
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('shows the full sanitized page title before approval and hides empty titles', () => {
    const rawTitle = `  Evil\u202E\u0007\nPage Title  ${'x'.repeat(250)}`;
    const expectedTitle = `Evil Page Title ${'x'.repeat(200 - 'Evil Page Title '.length)}`;
    setDraft(memoryDraft({ pageTitle: rawTitle }));

    const { container, getByText, queryByText, rerender } = render(
      createElement(PendingMemorySaveCard),
      { wrapper: createWrapper(store) }
    );

    expect(getByText('Page title')).toBeDefined();
    expect(container.textContent).toContain(expectedTitle);
    expect(container.textContent).not.toContain('\u202E');

    setDraft(memoryDraft({ pageTitle: '  \u202E  ' }));
    rerender(createElement(PendingMemorySaveCard));
    expect(queryByText('Page title')).toBeNull();
  });

  it('renders short drafts without a truncation notice or toggle', () => {
    setDraft(memoryDraft({ text: 'Line one\nLine two\nLine three' }));

    const { container, queryByText, queryByRole } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    expect(container.textContent).toContain('Line one\nLine two\nLine three');
    expect(queryByText(/hidden\. Show full selection/)).toBeNull();
    expect(queryByRole('button', { name: 'Show full selection' })).toBeNull();
  });

  it('discloses hidden lines and expands to the full selection', () => {
    const hiddenNotice =
      '2 more lines (20 characters) hidden. Show full selection to review all saved text.';
    const { container, getByRole, getByText, queryByText } = render(
      createElement(PendingMemorySaveCard),
      {
        wrapper: createWrapper(store),
      }
    );

    expect(container.textContent).toContain('Line one\nLine two\nLine three');
    expect(container.textContent).not.toContain('Line four');
    expect(getByText(hiddenNotice)).toBeDefined();

    const toggle = getByRole('button', { name: 'Show full selection' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(toggle);

    expect(getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Line one\nLine two\nLine three\nLine four\nLine five');
    expect(queryByText(hiddenNotice)).toBeNull();

    fireEvent.click(getByRole('button', { name: 'Show less' }));

    expect(getByRole('button', { name: 'Show full selection' }).getAttribute('aria-expanded')).toBe(
      'false'
    );
    expect(container.textContent).not.toContain('Line four');
    expect(getByText(hiddenNotice)).toBeDefined();
  });

  it('reveals the full 8,000-character selection when expanded', () => {
    const fullText = ['a'.repeat(100), 'b'.repeat(100), 'c'.repeat(100), 'd'.repeat(7697)].join(
      '\n'
    );
    setDraft(memoryDraft({ text: fullText, truncated: true }));

    const { container, getByRole, getByText } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    expect(getByText('Selection truncated to 8,000 characters')).toBeDefined();

    fireEvent.click(getByRole('button', { name: 'Show full selection' }));

    expect(container.textContent).toContain(fullText);
    expect(getByText('Selection truncated to 8,000 characters')).toBeDefined();
  });

  it('collapses when the pending draft changes', async () => {
    const { container, getByRole, rerender } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    fireEvent.click(getByRole('button', { name: 'Show full selection' }));
    expect(getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded')).toBe('true');

    setDraft(
      memoryDraft({
        createdAt: 1_700_000_000_001,
        text: 'New one\nNew two\nNew three\nNew four',
      })
    );
    rerender(createElement(PendingMemorySaveCard));

    await waitFor(() => {
      expect(
        getByRole('button', { name: 'Show full selection' }).getAttribute('aria-expanded')
      ).toBe('false');
    });
    expect(container.textContent).not.toContain('New four');
  });

  it('collapses when canceled', () => {
    const { getByRole, getByText } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    fireEvent.click(getByRole('button', { name: 'Show full selection' }));
    expect(getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(getByText('Cancel'));

    expect(getByRole('button', { name: 'Show full selection' }).getAttribute('aria-expanded')).toBe(
      'false'
    );
  });

  it('collapses when saving fails and the card stays open', async () => {
    mockAddAgentMemory.mockRejectedValue(new Error('quota exceeded'));
    const { getByRole, getByText } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    fireEvent.click(getByRole('button', { name: 'Show full selection' }));
    expect(getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(getByText('Save memory'));

    await waitFor(() => {
      expect(getByText("Couldn't save memory. Try again.")).toBeDefined();
    });
    expect(getByRole('button', { name: 'Show full selection' }).getAttribute('aria-expanded')).toBe(
      'false'
    );
  });
});

describe('memory save card settlement races', () => {
  let store = createStore();
  const reload = vi.fn();

  beforeEach(() => {
    cleanup();
    store = createStore();
    vi.clearAllMocks();
    mockClearPendingAgentMemoryDraft.mockResolvedValue(void 0);
    reload.mockReset();
    mockUseAgentMemories.mockReturnValue({
      isLoaded: true,
      loadError: false,
      memories: emptyMemories,
      pendingDraft: memoryDraft(),
      reload,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('awaits reject draft cleanup before reloading storage', async () => {
    const gate = Promise.withResolvers<void>();
    mockClearPendingAgentMemoryDraft.mockImplementationOnce(async () => {
      await gate.promise;
    });
    store.set(pendingApprovalAtom, {
      draft: memoryDraft(),
      kind: 'memory',
      settle: vi.fn(),
    });

    const { getByText } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    fireEvent.click(getByText('Cancel'));
    await Promise.resolve();
    expect(reload).not.toHaveBeenCalled();

    gate.resolve();
    await waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-once, vitest/prefer-called-times -- conflicting rules
      expect(reload).toHaveBeenCalledTimes(1);
    });
  });

  it('treats an aborted save outcome as clean dismissal without a save error', async () => {
    const entry = { draft: memoryDraft(), kind: 'memory' as const, settle: vi.fn() };
    store.set(pendingLifecycleAtom, { entry, phase: 'settling' });

    const { getByRole, getByText, queryByText } = render(createElement(PendingMemorySaveCard), {
      wrapper: createWrapper(store),
    });

    fireEvent.click(getByText('Save memory'));

    await waitFor(() => {
      expect(getByRole('button', { name: 'Save memory' }).getAttribute('disabled')).toBeNull();
    });
    expect(mockAddAgentMemory).not.toHaveBeenCalled();
    expect(queryByText("Couldn't save memory. Try again.")).toBeNull();
  });
});
