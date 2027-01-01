/* eslint-disable capitalized-comments, id-length, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, jest/no-conditional-expect, jest/no-conditional-in-test, max-dependencies, max-lines, no-unused-expressions, sort-keys, vitest/prefer-import-in-mock, vitest/prefer-called-times -- test fixture constraints */
/* eslint-disable import/first */
// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { createElement } from 'react';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { conversationStoreAtom, runningConversationIdsAtom } from './agent-chat-atoms';
import { settingsDialogOpenAtom } from './settings-dialog-state';
import { WorkflowSettings } from './workflow-settings';
import { workflowRunRequestAtom } from './workflow-settings-state';
import type { UseAgentWorkflowsResult } from './use-agent-workflows';

vi.mock('./use-agent-workflows', () => ({
  useAgentWorkflows: vi.fn(),
}));

vi.mock('@/src/shared/agent-workflows-storage', () => ({
  AGENT_WORKFLOWS_STORAGE_KEY: 'local:kiloAgentWorkflows',
  deleteAgentWorkflow: vi.fn(),
  loadWorkflowSettings: vi.fn(),
  saveWorkflowSettings: vi.fn(),
}));

vi.mock('#imports', () => ({
  storage: {},
}));

import { useAgentWorkflows } from './use-agent-workflows';
import { DEFAULT_WORKFLOW_SETTINGS } from '@/src/shared/agent-workflows';
import {
  deleteAgentWorkflow,
  loadWorkflowSettings,
  saveWorkflowSettings,
} from '@/src/shared/agent-workflows-storage';

const mockUseAgentWorkflows = vi.mocked(useAgentWorkflows);
const mockLoadWorkflowSettings = vi.mocked(loadWorkflowSettings);
const mockSaveWorkflowSettings = vi.mocked(saveWorkflowSettings);
const mockDeleteAgentWorkflow = vi.mocked(deleteAgentWorkflow);

const emptyResult: UseAgentWorkflowsResult = {
  isLoaded: true,
  loadError: false,
  reload: vi.fn(),
  workflows: [],
};

const approvedWorkflow = {
  id: 'wf-1',
  name: 'Order pizza',
  description: 'Order a pizza',
  scopeOrigin: 'https://pizza.example.com',
  script: 'return 1;',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  approvedScriptHash: 'f58b7c3af621b52a2bb7dc67d4491f9ab6c6d16e3cfa1e46e670ff4f9a301fdc',
};

const createWrapper = (store: ReturnType<typeof createStore>) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return createElement(Provider, { store }, children);
  };

const setActiveConversation = (
  store: ReturnType<typeof createStore>,
  mode: 'safe' | 'dangerous',
  id = 'conversation-1'
): void => {
  store.set(conversationStoreAtom, {
    activeConversationId: id,
    conversations: [{ events: [], id, mode, title: 'Conversation 1', updatedAt: '' }],
    openConversationIds: [id],
  });
};

describe('workflow settings', () => {
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    store = createStore();
    store.set(runningConversationIdsAtom, []);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('renders all three settings switches and the saved workflows label', async () => {
    mockUseAgentWorkflows.mockReturnValue(emptyResult);
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });

    const { getByText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      expect(getByText('Allow workflows in safe mode')).toBeDefined();
    });
    expect(getByText('Auto-approve workflow changes')).toBeDefined();
    expect(getByText('Auto-approve workflow runs')).toBeDefined();
    expect(getByText('Saved workflows')).toBeDefined();
  });

  it('renders the explanatory description under each new workflow setting', async () => {
    mockUseAgentWorkflows.mockReturnValue(emptyResult);
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });

    const { getByText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      expect(
        getByText(
          'Save workflow changes without the approval card, and delete without the confirm click.'
        )
      ).toBeDefined();
    });
    expect(getByText('Let Kilo start a workflow run without asking first.')).toBeDefined();
  });

  it('shows empty state when no workflows', async () => {
    mockUseAgentWorkflows.mockReturnValue(emptyResult);
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });

    const { getByText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      expect(getByText(/No workflows yet. Ask Kilo to save one/u)).toBeDefined();
    });
  });

  it('shows loading message when not loaded', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      isLoaded: false,
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });

    const { findByText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await expect(findByText('Loading…')).resolves.toBeDefined();
  });

  it('shows load error with retry button', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      loadError: true,
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });

    const { findByText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await expect(findByText("Couldn't load workflows. Try again.")).resolves.toBeDefined();
    await expect(findByText('Retry')).resolves.toBeDefined();
  });

  it('calls reload when retry button is clicked', async () => {
    const reload = vi.fn();
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      loadError: true,
      reload,
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });

    const { findByText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    const retryButton = await findByText('Retry');
    if (retryButton instanceof HTMLButtonElement) {
      retryButton.click();
    }

    expect(reload).toHaveBeenCalledOnce();
  });

  it('shows load error instead of loading forever when approval hashing rejects', async () => {
    const digestSpy = vi
      .spyOn(crypto.subtle, 'digest')
      .mockRejectedValueOnce(new Error('hash failed'));
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [approvedWorkflow],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });

    try {
      const { findByText } = render(createElement(WorkflowSettings), {
        wrapper: createWrapper(store),
      });

      await expect(findByText("Couldn't load workflows. Try again.")).resolves.toBeDefined();
      await expect(findByText('Retry')).resolves.toBeDefined();
    } finally {
      digestSpy.mockRestore();
    }
  });

  it('renders workflow list items', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [approvedWorkflow],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });

    const { getByText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      expect(getByText('Order pizza')).toBeDefined();
    });
  });

  it('sets run request atom and closes settings on Run click', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [approvedWorkflow],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: true,
    });
    store.set(runningConversationIdsAtom, []);
    store.set(settingsDialogOpenAtom, true);

    const { getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      const button = getByLabelText('Run workflow "Order pizza"');
      if (button instanceof HTMLButtonElement) {
        expect(button.disabled).toBe(false);
      }
    });

    const runButton = getByLabelText('Run workflow "Order pizza"');
    if (runButton instanceof HTMLButtonElement) {
      runButton.click();
    }

    expect(store.get(workflowRunRequestAtom)).toStrictEqual({ workflowId: 'wf-1' });
    expect(store.get(settingsDialogOpenAtom)).toBe(false);
  });

  it('binds the run request to the active conversation', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [approvedWorkflow],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: true,
    });
    setActiveConversation(store, 'safe', 'conversation-9');
    store.set(runningConversationIdsAtom, []);
    store.set(settingsDialogOpenAtom, true);

    const { getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      const button = getByLabelText('Run workflow "Order pizza"');
      if (button instanceof HTMLButtonElement) {
        expect(button.disabled).toBe(false);
      }
    });

    const runButton = getByLabelText('Run workflow "Order pizza"');
    if (runButton instanceof HTMLButtonElement) {
      runButton.click();
    }

    expect(store.get(workflowRunRequestAtom)).toStrictEqual({
      conversationId: 'conversation-9',
      workflowId: 'wf-1',
    });
  });

  it('sets the toggle on click and persists the change', async () => {
    mockUseAgentWorkflows.mockReturnValue(emptyResult);
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });
    mockSaveWorkflowSettings.mockResolvedValue();

    const { getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    const toggle = getByLabelText('Allow workflows in safe mode');
    await waitFor(() => {
      if (toggle instanceof HTMLButtonElement) {
        expect(toggle.disabled).toBe(false);
      }
    });

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(mockSaveWorkflowSettings).toHaveBeenCalledWith(expect.anything(), {
        ...DEFAULT_WORKFLOW_SETTINGS,
        allowWorkflowsInSafeMode: true,
      });
      if (toggle instanceof HTMLButtonElement) {
        expect(toggle.getAttribute('aria-checked')).toBe('true');
      }
    });
  });

  it('persists only the toggled setting key', async () => {
    mockUseAgentWorkflows.mockReturnValue(emptyResult);
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: true,
    });
    mockSaveWorkflowSettings.mockResolvedValue();

    const { getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    const toggle = getByLabelText('Auto-approve workflow runs');
    await waitFor(() => {
      if (toggle instanceof HTMLButtonElement) {
        expect(toggle.disabled).toBe(false);
      }
    });

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(mockSaveWorkflowSettings).toHaveBeenCalledWith(expect.anything(), {
        ...DEFAULT_WORKFLOW_SETTINGS,
        allowWorkflowsInSafeMode: true,
        autoApproveWorkflowRuns: true,
      });
    });
  });

  it('persists only the auto-approve changes key when toggled', async () => {
    mockUseAgentWorkflows.mockReturnValue(emptyResult);
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });
    mockSaveWorkflowSettings.mockResolvedValue();

    const { getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    const changesToggle = getByLabelText('Auto-approve workflow changes');
    await waitFor(() => {
      if (changesToggle instanceof HTMLButtonElement) {
        expect(changesToggle.disabled).toBe(false);
      }
    });

    fireEvent.click(changesToggle);

    await waitFor(() => {
      expect(mockSaveWorkflowSettings).toHaveBeenCalledWith(expect.anything(), {
        ...DEFAULT_WORKFLOW_SETTINGS,
        autoApproveWorkflowChanges: true,
      });
      expect(getByLabelText('Auto-approve workflow changes').getAttribute('aria-checked')).toBe(
        'true'
      );
      expect(getByLabelText('Allow workflows in safe mode').getAttribute('aria-checked')).toBe(
        'false'
      );
      expect(getByLabelText('Auto-approve workflow runs').getAttribute('aria-checked')).toBe(
        'false'
      );
    });
  });

  it('rolls back toggle state when save fails', async () => {
    mockUseAgentWorkflows.mockReturnValue(emptyResult);
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });
    mockSaveWorkflowSettings.mockRejectedValue(new Error('Storage write failed'));

    const { getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    const toggle = getByLabelText('Allow workflows in safe mode');
    await waitFor(() => {
      if (toggle instanceof HTMLButtonElement) {
        expect(toggle.disabled).toBe(false);
      }
    });

    fireEvent.click(toggle);

    await waitFor(() => {
      if (toggle instanceof HTMLButtonElement) {
        expect(toggle.getAttribute('aria-checked')).toBe('false');
      }
    });
  });

  it('keeps toggles disabled and shows a settings error after settings-load failure', async () => {
    mockUseAgentWorkflows.mockReturnValue(emptyResult);
    mockLoadWorkflowSettings.mockRejectedValue(new Error('Storage read failed'));

    const { getByLabelText, getByText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      expect(getByText("Couldn't load settings. Try again.")).toBeDefined();
    });

    const toggle = getByLabelText('Allow workflows in safe mode');
    if (toggle instanceof HTMLButtonElement) {
      expect(toggle.disabled).toBe(true);
    }
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(getByText('Retry')).toBeDefined();
  });

  it('retries the settings load and clears the error after success', async () => {
    mockUseAgentWorkflows.mockReturnValue(emptyResult);
    mockLoadWorkflowSettings
      .mockRejectedValueOnce(new Error('Storage read failed'))
      .mockResolvedValueOnce({
        ...DEFAULT_WORKFLOW_SETTINGS,
        allowWorkflowsInSafeMode: true,
      });

    const { getByLabelText, queryByText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      expect(getByLabelText('Retry loading workflow settings')).toBeDefined();
    });

    const retryButton = getByLabelText('Retry loading workflow settings');
    if (retryButton instanceof HTMLButtonElement) {
      retryButton.click();
    }

    await waitFor(() => {
      expect(queryByText("Couldn't load settings. Try again.")).toBeNull();
    });
    const toggle = getByLabelText('Allow workflows in safe mode');
    await waitFor(() => {
      if (toggle instanceof HTMLButtonElement) {
        expect(toggle.disabled).toBe(false);
      }
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('shows a settings save error and keeps the prior value on write failure', async () => {
    mockUseAgentWorkflows.mockReturnValue(emptyResult);
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });
    mockSaveWorkflowSettings.mockRejectedValue(new Error('Storage write failed'));

    const { getByLabelText, getByText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    const toggle = getByLabelText('Allow workflows in safe mode');
    await waitFor(() => {
      if (toggle instanceof HTMLButtonElement) {
        expect(toggle.disabled).toBe(false);
      }
    });

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(getByText("Couldn't save settings. Try again.")).toBeDefined();
    });
    expect(getByText('Retry')).toBeDefined();
    // The prior value stays visible; the toggle did not silently stay flipped.
    if (toggle instanceof HTMLButtonElement) {
      expect(toggle.getAttribute('aria-checked')).toBe('false');
    }
  });

  it('retries the failed settings save and clears the error after success', async () => {
    mockUseAgentWorkflows.mockReturnValue(emptyResult);
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });
    mockSaveWorkflowSettings
      .mockRejectedValueOnce(new Error('Storage write failed'))
      .mockResolvedValueOnce();

    const { getByLabelText, queryByText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    const toggle = getByLabelText('Allow workflows in safe mode');
    await waitFor(() => {
      if (toggle instanceof HTMLButtonElement) {
        expect(toggle.disabled).toBe(false);
      }
    });

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(getByLabelText('Retry saving workflow settings')).toBeDefined();
    });
    expect(mockSaveWorkflowSettings).toHaveBeenCalledOnce();

    const retryButton = getByLabelText('Retry saving workflow settings');
    if (retryButton instanceof HTMLButtonElement) {
      retryButton.click();
    }

    await waitFor(() => {
      expect(mockSaveWorkflowSettings).toHaveBeenCalledTimes(2);
      expect(mockSaveWorkflowSettings).toHaveBeenLastCalledWith(expect.anything(), {
        ...DEFAULT_WORKFLOW_SETTINGS,
        allowWorkflowsInSafeMode: true,
      });
    });
    await waitFor(() => {
      expect(queryByText("Couldn't save settings. Try again.")).toBeNull();
    });
    if (toggle instanceof HTMLButtonElement) {
      expect(toggle.getAttribute('aria-checked')).toBe('true');
    }
  });

  it('renders three switches off on a fresh store after merge', async () => {
    mockUseAgentWorkflows.mockReturnValue(emptyResult);
    mockLoadWorkflowSettings.mockResolvedValue({ ...DEFAULT_WORKFLOW_SETTINGS });

    const { getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      const toggle = getByLabelText('Allow workflows in safe mode');
      if (toggle instanceof HTMLButtonElement) {
        expect(toggle.disabled).toBe(false);
      }
    });

    for (const label of [
      'Allow workflows in safe mode',
      'Auto-approve workflow changes',
      'Auto-approve workflow runs',
    ]) {
      expect(getByLabelText(label).getAttribute('aria-checked')).toBe('false');
    }
  });

  it('calls deleteAgentWorkflow on delete click', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [approvedWorkflow],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });
    mockDeleteAgentWorkflow.mockResolvedValue(approvedWorkflow);

    const { getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      expect(getByLabelText('Delete workflow "Order pizza"')).toBeDefined();
    });

    const deleteButton = getByLabelText('Delete workflow "Order pizza"');
    if (deleteButton instanceof HTMLButtonElement) {
      deleteButton.click();
    }

    // First click only arms the confirmation.
    expect(mockDeleteAgentWorkflow).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(getByLabelText('Confirm delete "Order pizza"')).toBeDefined();
    });
    const confirmButton = getByLabelText('Confirm delete "Order pizza"');
    if (confirmButton instanceof HTMLButtonElement) {
      confirmButton.click();
    }

    expect(mockDeleteAgentWorkflow).toHaveBeenCalledWith(expect.anything(), 'wf-1');
  });

  it('deletes on first click when auto-approve changes is on', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [approvedWorkflow],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      autoApproveWorkflowChanges: true,
    });
    mockDeleteAgentWorkflow.mockResolvedValue(approvedWorkflow);

    const { getByLabelText, queryByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      const changesToggle = getByLabelText('Auto-approve workflow changes');
      if (changesToggle instanceof HTMLButtonElement) {
        expect(changesToggle.disabled).toBe(false);
        expect(changesToggle.getAttribute('aria-checked')).toBe('true');
      }
    });

    const deleteButton = getByLabelText('Delete workflow "Order pizza"');
    if (deleteButton instanceof HTMLButtonElement) {
      deleteButton.click();
    }

    expect(mockDeleteAgentWorkflow).toHaveBeenCalledWith(expect.anything(), 'wf-1');
    expect(queryByLabelText('Confirm delete "Order pizza"')).toBeNull();
  });

  it('shows a delete error and keeps the row when delete fails', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [approvedWorkflow],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });
    mockDeleteAgentWorkflow.mockRejectedValue(new Error('Storage write failed'));

    const { getByLabelText, getByText, queryByText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      expect(getByLabelText('Delete workflow "Order pizza"')).toBeDefined();
    });

    const deleteButton = getByLabelText('Delete workflow "Order pizza"');
    if (deleteButton instanceof HTMLButtonElement) {
      deleteButton.click();
    }

    await waitFor(() => {
      expect(getByLabelText('Confirm delete "Order pizza"')).toBeDefined();
    });
    const confirmButton = getByLabelText('Confirm delete "Order pizza"');
    if (confirmButton instanceof HTMLButtonElement) {
      confirmButton.click();
    }

    await waitFor(() => {
      expect(getByText("Couldn't delete the workflow. Try again.")).toBeDefined();
    });
    expect(getByText('Order pizza')).toBeDefined();

    // The row stays armed, so a later confirm retries and clears the error.
    mockDeleteAgentWorkflow.mockResolvedValue(approvedWorkflow);
    const retryButton = getByLabelText('Confirm delete "Order pizza"');
    if (retryButton instanceof HTMLButtonElement) {
      retryButton.click();
    }

    await waitFor(() => {
      expect(queryByText("Couldn't delete the workflow. Try again.")).toBeNull();
    });
  });

  it('disables Run button for unapproved workflow', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [
        {
          ...approvedWorkflow,
          approvedScriptHash: undefined,
        },
      ],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: true,
    });

    const { getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      const button = getByLabelText('Run workflow "Order pizza"');
      if (button instanceof HTMLButtonElement) {
        expect(button.disabled).toBe(true);
      }
    });
  });

  it('shows needs approval and disables Run for a stale approvedScriptHash', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [
        {
          ...approvedWorkflow,
          approvedScriptHash: 'stale-hash',
        },
      ],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: true,
    });
    setActiveConversation(store, 'dangerous');
    store.set(settingsDialogOpenAtom, true);

    const { findByText, getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await findByText('needs approval');
    const button = getByLabelText('Run workflow "Order pizza"');
    if (button instanceof HTMLButtonElement) {
      expect(button.disabled).toBe(true);
      expect(button.title).toBe('Needs approval');
      button.click();
    }
    expect(store.get(workflowRunRequestAtom)).toBeUndefined();
  });

  it('disables Run button when safe toggle is off in safe mode', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [approvedWorkflow],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });
    setActiveConversation(store, 'safe');

    const { getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      const button = getByLabelText('Run workflow "Order pizza"');
      if (button instanceof HTMLButtonElement) {
        expect(button.disabled).toBe(true);
        expect(button.title).toBe('Safe mode workflows disabled');
      }
    });
  });

  it('explains safe mode blocking inline and enables it from the row', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [approvedWorkflow],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });
    setActiveConversation(store, 'safe');

    const { findByText, getByLabelText, getByRole } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await findByText("Workflows can't run in safe mode until you allow them.");
    const runButton = getByLabelText('Run workflow "Order pizza"');
    expect(runButton.getAttribute('aria-describedby')).toBe('workflow-run-reason-wf-1');

    fireEvent.click(getByRole('button', { name: 'Allow in safe mode' }));

    await waitFor(() => {
      expect(mockSaveWorkflowSettings).toHaveBeenLastCalledWith(expect.anything(), {
        ...DEFAULT_WORKFLOW_SETTINGS,
        allowWorkflowsInSafeMode: true,
      });
    });
  });

  it('enables Run in dangerous mode with safe toggle off', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [approvedWorkflow],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: false,
    });
    setActiveConversation(store, 'dangerous');
    store.set(runningConversationIdsAtom, []);

    const { getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      const button = getByLabelText('Run workflow "Order pizza"');
      if (button instanceof HTMLButtonElement) {
        expect(button.disabled).toBe(false);
      }
    });
  });

  it('disables Run when the active conversation is running', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [approvedWorkflow],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: true,
    });
    setActiveConversation(store, 'safe');
    store.set(runningConversationIdsAtom, ['conversation-1']);

    const { getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      const button = getByLabelText('Run workflow "Order pizza"');
      if (button instanceof HTMLButtonElement) {
        expect(button.disabled).toBe(true);
        expect(button.title).toBe('Conversation is running');
      }
    });
  });

  it('enables Run when a non-active conversation is running (with atoms wired)', async () => {
    mockUseAgentWorkflows.mockReturnValue({
      ...emptyResult,
      workflows: [approvedWorkflow],
    });
    mockLoadWorkflowSettings.mockResolvedValue({
      ...DEFAULT_WORKFLOW_SETTINGS,
      allowWorkflowsInSafeMode: true,
    });
    setActiveConversation(store, 'safe');
    store.set(runningConversationIdsAtom, ['conversation-2']);

    const { getByLabelText } = render(createElement(WorkflowSettings), {
      wrapper: createWrapper(store),
    });

    await waitFor(() => {
      const button = getByLabelText('Run workflow "Order pizza"');
      if (button instanceof HTMLButtonElement) {
        expect(button.disabled).toBe(false);
      }
    });
  });
});
