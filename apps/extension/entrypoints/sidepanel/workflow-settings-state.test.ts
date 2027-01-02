/* eslint-disable sort-keys */
import { describe, expect, it, vi } from 'vitest';
import { hashWorkflowScript } from '@/src/shared/agent-workflows';
import type { AgentWorkflow } from '@/src/shared/agent-workflows';
import {
  deriveWorkflowRunDisabledReason,
  deriveWorkflowSettingsView,
  toWorkflowSettingsListItem,
} from './workflow-settings-state';
import { formatLocalListDate } from './format-local-date';

const workflow = (overrides: Partial<AgentWorkflow> = {}): AgentWorkflow => ({
  id: 'wf-1',
  name: 'Test Workflow',
  description: 'A test workflow',
  scopeOrigin: 'https://example.com',
  script: 'return 1;',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  ...overrides,
});

describe('workflow settings list item mapping', () => {
  it('builds scope and delete label from workflow fields', () => {
    const item = toWorkflowSettingsListItem(
      workflow({
        name: 'My Script',
        scopeOrigin: 'https://shop.example.com',
        pathPrefix: '/admin',
      }),
      false
    );
    expect(item.name).toBe('My Script');
    expect(item.scope).toBe('https://shop.example.com/admin');
    expect(item.deleteAriaLabel).toBe('Delete workflow "My Script"');
    expect(item.isApproved).toBe(false);
  });

  it('carries the approval status into the list item', () => {
    const item = toWorkflowSettingsListItem(workflow(), true);
    expect(item.isApproved).toBe(true);
  });

  it('omits prefix when pathPrefix is absent', () => {
    const item = toWorkflowSettingsListItem(
      workflow({ scopeOrigin: 'https://example.com' }),
      false
    );
    expect(item.scope).toBe('https://example.com');
  });
});

describe('workflow settings view selection', () => {
  it('shows loading while not loaded', async () => {
    await expect(
      deriveWorkflowSettingsView({
        isLoaded: false,
        loadError: false,
        workflows: [workflow()],
      })
    ).resolves.toStrictEqual({ kind: 'loading' });
  });

  it('shows load error after load fails', async () => {
    await expect(
      deriveWorkflowSettingsView({
        isLoaded: true,
        loadError: true,
        workflows: [],
      })
    ).resolves.toStrictEqual({ kind: 'loadError' });
  });

  it('shows empty when loaded with zero workflows', async () => {
    await expect(
      deriveWorkflowSettingsView({
        isLoaded: true,
        loadError: false,
        workflows: [],
      })
    ).resolves.toStrictEqual({ kind: 'empty' });
  });

  it('does not flash empty during loadError when prior workflows exist', async () => {
    await expect(
      deriveWorkflowSettingsView({
        isLoaded: true,
        loadError: true,
        workflows: [workflow()],
      })
    ).resolves.toStrictEqual({ kind: 'loadError' });
  });

  it('does not approve workflows without a stored hash', async () => {
    await expect(
      deriveWorkflowSettingsView({
        isLoaded: true,
        loadError: false,
        workflows: [workflow()],
      })
    ).resolves.toMatchObject({ items: [{ isApproved: false }], kind: 'list' });
  });

  it('does not approve workflows whose stored hash does not match the script', async () => {
    await expect(
      deriveWorkflowSettingsView({
        isLoaded: true,
        loadError: false,
        workflows: [
          workflow({
            approvedScriptHash: await hashWorkflowScript('return 2;'),
          }),
        ],
      })
    ).resolves.toMatchObject({ items: [{ isApproved: false }], kind: 'list' });
  });

  it('falls back to unapproved when approval hashing fails', async () => {
    const approvedScriptHash = await hashWorkflowScript('return 1;');
    const digestSpy = vi
      .spyOn(globalThis.crypto.subtle, 'digest')
      .mockRejectedValueOnce(new Error('hashing unavailable'));
    try {
      await expect(
        deriveWorkflowSettingsView({
          isLoaded: true,
          loadError: false,
          workflows: [workflow({ approvedScriptHash })],
        })
      ).resolves.toMatchObject({ items: [{ isApproved: false }], kind: 'list' });
    } finally {
      digestSpy.mockRestore();
    }
  });

  it('approves workflows whose stored hash matches the script', async () => {
    await expect(
      deriveWorkflowSettingsView({
        isLoaded: true,
        loadError: false,
        workflows: [
          workflow({
            approvedScriptHash: await hashWorkflowScript('return 1;'),
          }),
        ],
      })
    ).resolves.toMatchObject({ items: [{ isApproved: true }], kind: 'list' });
  });

  it('lists workflows newest-first', async () => {
    const older = workflow({ id: 'older', name: 'Older', updatedAt: 100 });
    const newer = workflow({ id: 'newer', name: 'Newer', updatedAt: 200 });
    const view = await deriveWorkflowSettingsView({
      isLoaded: true,
      loadError: false,
      workflows: [older, newer],
    });

    expect(view).toStrictEqual({
      kind: 'list',
      items: [
        {
          dateLabel: formatLocalListDate(200),
          deleteAriaLabel: 'Delete workflow "Newer"',
          description: 'A test workflow',
          id: 'newer',
          isApproved: false,
          name: 'Newer',
          params: [],
          scope: 'https://example.com',
        },
        {
          dateLabel: formatLocalListDate(100),
          deleteAriaLabel: 'Delete workflow "Older"',
          description: 'A test workflow',
          id: 'older',
          isApproved: false,
          name: 'Older',
          params: [],
          scope: 'https://example.com',
        },
      ],
    });
  });
});

describe('workflow run disabled reason', () => {
  it('returns undefined when everything is allowed (dangerous mode)', () => {
    expect(
      deriveWorkflowRunDisabledReason({
        activeConversationRunning: false,
        allowWorkflowsInSafeMode: false,
        isApproved: true,
        isDangerousMode: true,
      })
    ).toBeUndefined();
  });

  it('returns undefined when everything is allowed (safe mode with toggle on)', () => {
    expect(
      deriveWorkflowRunDisabledReason({
        activeConversationRunning: false,
        allowWorkflowsInSafeMode: true,
        isApproved: true,
        isDangerousMode: false,
      })
    ).toBeUndefined();
  });

  it('disables for unapproved workflows', () => {
    const reason = deriveWorkflowRunDisabledReason({
      activeConversationRunning: false,
      allowWorkflowsInSafeMode: true,
      isApproved: false,
      isDangerousMode: true,
    });
    expect(reason).toStrictEqual({
      hint: 'This version is not approved yet. Ask Kilo to save the workflow again to approve it.',
      label: 'Needs approval',
      reason: 'notApproved',
    });
  });

  it('disables when safe mode toggle is off in safe mode', () => {
    const reason = deriveWorkflowRunDisabledReason({
      activeConversationRunning: false,
      allowWorkflowsInSafeMode: false,
      isApproved: true,
      isDangerousMode: false,
    });
    expect(reason).toStrictEqual({
      hint: "Workflows can't run in safe mode until you allow them.",
      label: 'Safe mode workflows disabled',
      reason: 'safeModeDisabled',
    });
  });

  it('allows Run in dangerous mode with safe toggle off', () => {
    expect(
      deriveWorkflowRunDisabledReason({
        activeConversationRunning: false,
        allowWorkflowsInSafeMode: false,
        isApproved: true,
        isDangerousMode: true,
      })
    ).toBeUndefined();
  });

  it('disables when the active conversation is running', () => {
    const reason = deriveWorkflowRunDisabledReason({
      activeConversationRunning: true,
      allowWorkflowsInSafeMode: true,
      isApproved: true,
      isDangerousMode: true,
    });
    expect(reason).toStrictEqual({
      hint: 'Wait for the conversation to finish, then run it.',
      label: 'Conversation is running',
      reason: 'conversationRunning',
    });
  });

  it('returns notApproved first regardless of other conditions', () => {
    const reason = deriveWorkflowRunDisabledReason({
      activeConversationRunning: true,
      allowWorkflowsInSafeMode: false,
      isApproved: false,
      isDangerousMode: false,
    });
    expect(reason?.reason).toBe('notApproved');
  });

  it('returns safeModeDisabled before conversationRunning in safe mode', () => {
    const reason = deriveWorkflowRunDisabledReason({
      activeConversationRunning: true,
      allowWorkflowsInSafeMode: false,
      isApproved: true,
      isDangerousMode: false,
    });
    expect(reason?.reason).toBe('safeModeDisabled');
  });

  it('does not apply safeModeDisabled in dangerous mode with other conditions', () => {
    const reason = deriveWorkflowRunDisabledReason({
      activeConversationRunning: true,
      allowWorkflowsInSafeMode: false,
      isApproved: true,
      isDangerousMode: true,
    });
    expect(reason?.reason).toBe('conversationRunning');
  });
});
