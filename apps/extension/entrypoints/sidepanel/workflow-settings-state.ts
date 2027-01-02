import { atom } from 'jotai';
import { formatWorkflowScope, isWorkflowApproved } from '@/src/shared/agent-workflows';
import type { AgentWorkflow, AgentWorkflowParam } from '@/src/shared/agent-workflows';
import { formatLocalListDate } from './format-local-date';

export type WorkflowSettingsView =
  | { kind: 'loading' }
  | { kind: 'loadError' }
  | { kind: 'empty' }
  | { kind: 'list'; items: readonly WorkflowSettingsListItem[] };

export interface WorkflowSettingsListItem {
  id: string;
  name: string;
  description: string;
  scope: string;
  dateLabel: string;
  isApproved: boolean;
  deleteAriaLabel: string;
  params: readonly AgentWorkflowParam[];
}

export interface WorkflowRunDisabledReason {
  reason: 'notApproved' | 'safeModeDisabled' | 'conversationRunning';
  label: string;
  hint: string;
}

export interface WorkflowRunRequest {
  workflowId: string;
  input?: Record<string, string> | undefined;
  /** Conversation that was active when Run was clicked, so a deferred run stays bound to it. */
  conversationId?: string | undefined;
}

export const workflowRunRequestAtom = atom<WorkflowRunRequest | undefined>();

const sortByUpdatedAtDesc = <TItem extends { updatedAt: number }>(
  items: readonly TItem[]
): TItem[] => [...items].toSorted((left, right) => right.updatedAt - left.updatedAt);

export const toWorkflowSettingsListItem = (
  workflow: AgentWorkflow,
  isApproved: boolean
): WorkflowSettingsListItem => ({
  dateLabel: formatLocalListDate(workflow.updatedAt),
  deleteAriaLabel: `Delete workflow "${workflow.name}"`,
  description: workflow.description,
  id: workflow.id,
  isApproved,
  name: workflow.name,
  params: workflow.params ?? [],
  scope: formatWorkflowScope(workflow),
});

interface WorkflowSettingsViewInput {
  isLoaded: boolean;
  loadError: boolean;
  workflows: readonly AgentWorkflow[];
}

const deriveWorkflowSettingsViewWith = (
  { isLoaded, loadError, workflows }: WorkflowSettingsViewInput,
  sortedItems: readonly WorkflowSettingsListItem[]
): WorkflowSettingsView => {
  if (!isLoaded) {
    return { kind: 'loading' };
  }

  if (loadError) {
    return { kind: 'loadError' };
  }

  if (workflows.length === 0) {
    return { kind: 'empty' };
  }

  return { items: sortedItems, kind: 'list' };
};

export const derivePendingWorkflowSettingsView = (
  input: WorkflowSettingsViewInput
): WorkflowSettingsView => {
  const { isLoaded, loadError, workflows } = input;
  if (!isLoaded || loadError || workflows.length === 0) {
    return deriveWorkflowSettingsViewWith(input, []);
  }
  return deriveWorkflowSettingsViewWith(
    input,
    sortByUpdatedAtDesc(workflows).map(entry => toWorkflowSettingsListItem(entry, false))
  );
};

export const deriveWorkflowSettingsView = async (
  input: WorkflowSettingsViewInput
): Promise<WorkflowSettingsView> => {
  const { isLoaded, loadError, workflows } = input;
  if (!isLoaded || loadError || workflows.length === 0) {
    return deriveWorkflowSettingsViewWith(input, []);
  }
  const sorted = sortByUpdatedAtDesc(workflows);
  const approvals = await Promise.all(sorted.map(workflow => isWorkflowApproved(workflow)));
  return deriveWorkflowSettingsViewWith(
    input,
    sorted.map((entry, index) => toWorkflowSettingsListItem(entry, approvals[index] ?? false))
  );
};

export const deriveWorkflowRunDisabledReason = ({
  activeConversationRunning,
  allowWorkflowsInSafeMode,
  isApproved,
  isDangerousMode,
}: {
  /** True when the active conversation is running. Only the active conversation blocks Run. */
  activeConversationRunning: boolean;
  allowWorkflowsInSafeMode: boolean;
  isApproved: boolean;
  /** True when the active conversation is in dangerous mode. Safe toggle only disables Run in safe mode. */
  isDangerousMode: boolean;
}): WorkflowRunDisabledReason | undefined => {
  if (!isApproved) {
    return {
      hint: 'This version is not approved yet. Ask Kilo to save the workflow again to approve it.',
      label: 'Needs approval',
      reason: 'notApproved',
    };
  }

  if (!isDangerousMode && !allowWorkflowsInSafeMode) {
    return {
      hint: "Workflows can't run in safe mode until you allow them.",
      label: 'Safe mode workflows disabled',
      reason: 'safeModeDisabled',
    };
  }

  if (activeConversationRunning) {
    return {
      hint: 'Wait for the conversation to finish, then run it.',
      label: 'Conversation is running',
      reason: 'conversationRunning',
    };
  }

  return undefined;
};
