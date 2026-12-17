/* eslint-disable capitalized-comments, id-length, jest/max-expects, jest/no-hooks, jest/no-untyped-mock-factory, max-dependencies, max-lines, sort-keys, vitest/prefer-import-in-mock -- test fixture constraints */
/* eslint-disable import/first */
// @vitest-environment jsdom

import { createElement } from 'react';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { AgentMemory, PendingAgentMemoryDraft } from '@/src/shared/agent-memories';

vi.mock('#imports', () => ({
  storage: {},
}));

vi.mock('@/src/shared/agent-workflows-storage', () => ({
  addAgentWorkflow: vi.fn(),
  clearPendingWorkflowDraft: vi.fn().mockResolvedValue(void 0),
  loadWorkflowSettings: vi.fn(),
  savePendingWorkflowDraft: vi.fn().mockResolvedValue(void 0),
  updateAgentWorkflow: vi.fn(),
}));

vi.mock('@/src/shared/agent-memories-storage', () => ({
  addAgentMemory: vi.fn(),
  clearPendingAgentMemoryDraft: vi.fn().mockResolvedValue(void 0),
  savePendingAgentMemoryDraft: vi.fn().mockResolvedValue(void 0),
}));

vi.mock('./use-agent-memories', () => ({
  useAgentMemories: vi.fn(),
}));

import { addAgentMemory } from '@/src/shared/agent-memories-storage';
import { useAgentMemories } from './use-agent-memories';
import { pendingApprovalAtom } from './pending-approval';
import { PendingMemorySaveCard } from './pending-memory-save-card';

const mockUseAgentMemories = vi.mocked(useAgentMemories);
const mockAddAgentMemory = vi.mocked(addAgentMemory);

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

describe('memory save card selection preview', () => {
  let store = createStore();
  let currentDraft: PendingAgentMemoryDraft | undefined;

  const setDraft = (draft: PendingAgentMemoryDraft | undefined): void => {
    currentDraft = draft;
    mockUseAgentMemories.mockReturnValue({
      isLoaded: true,
      loadError: false,
      memories: emptyMemories,
      pendingDraft: currentDraft,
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
      '2 more lines (19 characters) hidden. Show full selection to review all saved text.';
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
