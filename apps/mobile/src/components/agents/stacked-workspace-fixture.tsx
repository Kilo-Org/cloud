import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { NewSessionStackedWorkspaceSection } from '@/components/agents/new-session-stacked-workspace-section';
import { StackedWorkspaceActionsSheet } from '@/components/agents/stacked-workspace-actions-sheet';
import { type StackedWorkspacePreflight } from '@/components/agents/stacked-workspace-preflight';
import {
  type StackedWorkspaceActionsState,
  type WorktreeBranchOperationTarget,
} from '@/components/agents/stacked-workspace-operations';
import { WorkspacePickerSheet } from '@/components/agents/workspace-picker-sheet';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { type StackedWorkspaceTarget } from '@/lib/picker-bridge';

const noop = (): void => undefined;

const ROOT_TARGET: WorktreeBranchOperationTarget = {
  worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
  cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
  branch: 'feature/checkout-flow',
  baseBranch: 'main',
  label: 'Checkout flow',
  prNumber: 12,
  prState: 'open',
  prUrl: null,
  stackNumber: null,
  stackPosition: 0,
  isRoot: true,
};

const CHILD_TARGET: WorktreeBranchOperationTarget = {
  worktreeId: 'worktree_22222222-2222-4222-8222-222222222222',
  cloudAgentSessionId: 'workspace_22222222-2222-4222-8222-222222222222',
  branch: 'feature/payment-retry',
  baseBranch: 'feature/checkout-flow',
  label: 'Payment retry',
  prNumber: 13,
  prState: 'open',
  prUrl: null,
  stackNumber: null,
  stackPosition: 1,
  isRoot: false,
};

const READY_STATE: StackedWorkspaceActionsState = {
  status: 'ready',
  worktreeId: ROOT_TARGET.worktreeId,
  cloudAgentSessionId: ROOT_TARGET.cloudAgentSessionId,
  branch: ROOT_TARGET.branch,
  baseBranch: ROOT_TARGET.baseBranch,
  stack: [ROOT_TARGET, CHILD_TARGET],
  currentWorktreeId: ROOT_TARGET.worktreeId,
};

const SELECTED_TARGET: StackedWorkspaceTarget = {
  worktreeId: ROOT_TARGET.worktreeId,
  name: ROOT_TARGET.label,
  branch: ROOT_TARGET.branch,
};

const UNPUSHED_PREFLIGHT: StackedWorkspacePreflight = {
  status: 'unpushed',
  worktreeId: ROOT_TARGET.worktreeId,
  source: {
    worktreeId: ROOT_TARGET.worktreeId,
    repository: 'acme/checkout',
    gitUrl: 'https://github.com/acme/checkout.git',
    platform: 'github',
    branch: 'feature/checkout-flow',
    prNumber: 12,
    basePushed: false,
    githubIntegrationId: null,
    providerInput: { githubRepo: 'acme/checkout' },
  },
};

const PICKER_ROWS = [
  {
    worktreeId: ROOT_TARGET.worktreeId,
    name: 'Checkout flow',
    branch: 'feature/checkout-flow',
    gitUrl: 'https://github.com/acme/checkout.git',
    stackDepth: 0,
  },
  {
    worktreeId: CHILD_TARGET.worktreeId,
    name: 'Payment retry',
    branch: 'feature/payment-retry',
    gitUrl: 'https://github.com/acme/checkout.git',
    stackDepth: 1,
  },
] as const;

/**
 * Development-only design-gate fixture for the stacked-workspace slice.
 * `state` selects the branch-actions sheet (happy or conflict), the workspace
 * picker's happy list, or the new-session stacked workspace block in its
 * unpushed-preflight state.
 */
export function StackedWorkspaceFixture({ state }: Readonly<{ state: string }>) {
  const { t } = useTranslation();

  if (state === 'actions-conflict') {
    return (
      <StackedWorkspaceActionsSheet
        visible
        onClose={noop}
        state={READY_STATE}
        initialConflict={{
          instruction:
            'Restack `feature/checkout-flow` in Checkout flow with `git rebase main`. Resolve the conflict in src/checkout.ts and push the branch.',
          files: ['src/checkout.ts'],
        }}
      />
    );
  }

  if (state === 'picker-happy') {
    return (
      <WorkspacePickerSheet
        workspaces={PICKER_ROWS}
        currentWorktreeId={ROOT_TARGET.worktreeId}
        search=""
        onSearchChange={noop}
        isLoading={false}
        isError={false}
        errorMessage={null}
        isRetrying={false}
        onRetry={noop}
        onSelect={noop}
        onClose={noop}
      />
    );
  }

  if (state === 'preflight-unpushed') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t('agentChat.stackedWorkspace.sectionTitle')} />
        <ScrollView contentContainerClassName={SCREEN_BODY_CLASS}>
          <NewSessionStackedWorkspaceSection
            target={SELECTED_TARGET}
            preflight={UNPUSHED_PREFLIGHT}
            isRetrying={false}
            onOpenPicker={noop}
            onClear={noop}
            onRetry={noop}
          />
        </ScrollView>
      </View>
    );
  }

  return <StackedWorkspaceActionsSheet visible onClose={noop} state={READY_STATE} />;
}
