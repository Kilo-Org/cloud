/* eslint-disable import/first, jest/no-conditional-expect, jest/no-hooks, jest/no-untyped-mock-factory, no-unsafe-type-assertion, promise/avoid-new, vitest/prefer-import-in-mock -- test fixture constraints */
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';
import type { AgentMemory } from '@/src/shared/agent-memories';
import type { PreparedMemorySettingsEntry } from './memory-settings-state';

vi.mock('#imports', () => ({ storage: {} }));

const memoryState = vi.hoisted(() => ({
  memories: [] as AgentMemory[],
  prepare: undefined as
    | ((memories: readonly AgentMemory[]) => readonly PreparedMemorySettingsEntry[])
    | undefined,
}));

vi.mock('./use-agent-memories', () => ({
  useAgentMemories: () => ({
    isLoaded: true,
    loadError: false,
    memories: memoryState.memories,
    pendingDraft: undefined,
    reload: vi.fn(),
  }),
}));

vi.mock('./memory-settings-state', async importOriginal => {
  const actual = (await importOriginal()) as {
    prepareMemorySettingsEntries: (
      memories: readonly AgentMemory[]
    ) => readonly PreparedMemorySettingsEntry[];
  };
  memoryState.prepare = actual.prepareMemorySettingsEntries;
  return {
    ...actual,
    prepareMemorySettingsEntries: vi.fn(
      (memories: Parameters<typeof actual.prepareMemorySettingsEntries>[0]) =>
        actual.prepareMemorySettingsEntries(memories)
    ),
  };
});

vi.mock('@/src/shared/agent-memory-settings', () => ({
  captureMemorySettingsWriteScope: vi.fn(),
  loadMemorySettings: vi.fn(),
  saveMemorySettings: vi.fn(),
}));

import {
  captureMemorySettingsWriteScope,
  loadMemorySettings,
  saveMemorySettings,
} from '@/src/shared/agent-memory-settings';
import { MemorySettings } from './memory-settings';
import { prepareMemorySettingsEntries } from './memory-settings-state';

const mockLoad = vi.mocked(loadMemorySettings);
const mockSave = vi.mocked(saveMemorySettings);
const mockCaptureScope = vi.mocked(captureMemorySettingsWriteScope);
const mockPrepare = vi.mocked(prepareMemorySettingsEntries);
const settingsScope = { generation: 1, key: 'local:kiloMemorySettings:user-1' } as const;

const memory = (index: number): AgentMemory => ({
  createdAt: index,
  id: `mem-${index}`,
  pageTitle: `Page ${index}`,
  pageUrl: `https://example.com/${index}`,
  text: `Stored text ${index}`,
});

const TOGGLE_LABEL = 'Auto-approve memory saves';

describe('memory settings auto-approve toggle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCaptureScope.mockReturnValue(settingsScope);
    memoryState.memories = [];
    if (memoryState.prepare !== undefined) {
      mockPrepare.mockImplementation(memoryState.prepare as typeof prepareMemorySettingsEntries);
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows the stored value and persists a toggle', async () => {
    mockLoad.mockResolvedValue({ autoApproveMemorySaves: false });
    mockSave.mockResolvedValue();

    const { getByLabelText } = render(<MemorySettings />);
    const toggle = getByLabelText(TOGGLE_LABEL) as HTMLButtonElement;

    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(mockSave).toHaveBeenCalledWith(
        expect.anything(),
        { autoApproveMemorySaves: true },
        settingsScope
      );
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('keeps the toggle disabled when the setting cannot be read', async () => {
    mockLoad.mockRejectedValue(new Error('read failed'));

    const { getByLabelText } = render(<MemorySettings />);
    const toggle = getByLabelText(TOGGLE_LABEL) as HTMLButtonElement;

    await waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
      expect(mockLoad).toHaveBeenCalledOnce();
    });
    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('stores the last toggle when saves overlap', async () => {
    mockLoad.mockResolvedValue({ autoApproveMemorySaves: false });
    /* The first write resolves only after the second one is requested, so an
       unordered implementation would store `true` while the toggle reads off. */
    const settleFirstSave: (() => void)[] = [];
    const firstSave = new Promise<void>(resolve => {
      settleFirstSave.push(resolve);
    });
    mockSave.mockReturnValueOnce(firstSave);
    mockSave.mockResolvedValueOnce();

    const { getByLabelText } = render(<MemorySettings />);
    const toggle = getByLabelText(TOGGLE_LABEL) as HTMLButtonElement;

    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });

    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    // Only the first save has started; the second waits its turn.
    await waitFor(() => {
      expect(settleFirstSave).toHaveLength(1);
    });
    // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
    expect(mockSave).toHaveBeenCalledOnce();

    settleFirstSave[0]?.();

    await waitFor(() => {
      expect(mockSave).toHaveBeenCalledTimes(2);
    });
    expect(mockSave).toHaveBeenLastCalledWith(
      expect.anything(),
      { autoApproveMemorySaves: false },
      settingsScope
    );
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('captures the write scope for each toggle before its queued save runs', async () => {
    const firstScope = { generation: 1, key: 'local:kiloMemorySettings:account-a' } as const;
    const secondScope = { generation: 2, key: 'local:kiloMemorySettings:account-b' } as const;
    mockLoad.mockResolvedValue({ autoApproveMemorySaves: false });
    const settleFirstSave: (() => void)[] = [];
    const firstSave = new Promise<void>(resolve => {
      settleFirstSave.push(resolve);
    });
    mockSave.mockReturnValueOnce(firstSave);
    mockSave.mockResolvedValueOnce();
    mockCaptureScope.mockReturnValueOnce(firstScope).mockReturnValueOnce(secondScope);

    const { getByLabelText } = render(<MemorySettings />);
    const toggle = getByLabelText(TOGGLE_LABEL) as HTMLButtonElement;
    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });

    fireEvent.click(toggle);
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(settleFirstSave).toHaveLength(1);
    });
    // Both scopes must be captured by their clicks, while the first save is still running.
    expect(mockCaptureScope).toHaveBeenCalledTimes(2);
    // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
    expect(mockSave).toHaveBeenCalledOnce();
    expect(mockSave.mock.calls[0]?.[2]).toBe(firstScope);

    settleFirstSave[0]?.();
    await waitFor(() => {
      expect(mockSave).toHaveBeenCalledTimes(2);
    });

    expect(mockSave.mock.calls[1]?.[2]).toBe(secondScope);
  });

  it('rolls back and reports a failed save', async () => {
    mockLoad.mockResolvedValue({ autoApproveMemorySaves: false });
    mockSave.mockRejectedValue(new Error('write failed'));

    const { getByLabelText, findByText } = render(<MemorySettings />);
    const toggle = getByLabelText(TOGGLE_LABEL) as HTMLButtonElement;

    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });
    fireEvent.click(toggle);

    await findByText("Couldn't save the setting. Try again.");
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('shows each stored memory page title for auditing', async () => {
    memoryState.memories = [
      { ...memory(1), pageTitle: '  Audited\u202E\u0007\nTitle  ' },
      { ...memory(2), pageTitle: '  \u202E  ' },
    ];
    mockLoad.mockResolvedValue({ autoApproveMemorySaves: false });

    const { findByText, container } = render(<MemorySettings />);

    const title = await findByText('Audited Title');
    expect(title).toBeDefined();
    expect(container.textContent).not.toContain('\u202E');
  });

  it('reuses prepared entries across filter keystrokes and unrelated state updates', async () => {
    memoryState.memories = [memory(1), memory(2), memory(3)];
    mockLoad.mockResolvedValue({ autoApproveMemorySaves: false });
    mockSave.mockResolvedValue();

    const { getByLabelText, rerender } = render(<MemorySettings />);
    const toggle = getByLabelText(TOGGLE_LABEL) as HTMLButtonElement;
    const filter = getByLabelText('Filter memories') as HTMLInputElement;

    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });
    // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
    expect(mockPrepare).toHaveBeenCalledOnce();

    fireEvent.change(filter, { target: { value: 's' } });
    fireEvent.change(filter, { target: { value: 'st' } });
    fireEvent.change(filter, { target: { value: 'zzzz' } });
    fireEvent.click(toggle);

    await waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
      expect(mockSave).toHaveBeenCalledOnce();
    });
    // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
    expect(mockPrepare).toHaveBeenCalledOnce();

    memoryState.memories = [...memoryState.memories, memory(4)];
    rerender(<MemorySettings />);
    expect(mockPrepare).toHaveBeenCalledTimes(2);
  });
});
