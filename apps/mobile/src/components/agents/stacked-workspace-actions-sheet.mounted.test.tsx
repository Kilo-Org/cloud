import { createElement } from 'react';
import type * as ReactI18next from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { TestRenderer } from '@/test/renderer';

import { StackedWorkspaceActionsSheet } from './stacked-workspace-actions-sheet';
import {
  type StackedWorkspaceActionsState,
  type WorktreeBranchOperationResult,
  type WorktreeBranchOperationTarget,
} from './stacked-workspace-operations';

const operationsMock = vi.hoisted(() => ({
  isPending: false,
  restack: vi.fn(),
  sync: vi.fn(),
  restackStack: vi.fn(),
  dispatchInstruction: vi.fn(),
}));

vi.mock('./use-stacked-workspace-operations', () => ({
  useStackedWorkspaceOperations: () => operationsMock,
}));
vi.mock('./use-stacked-workspace-source', () => ({
  useStackedWorkspaceActionsData: () => ({
    state: { status: 'empty' },
    isRetrying: false,
    retry: vi.fn(),
  }),
}));
vi.mock('./new-session-prefill', () => ({
  buildStackedNewSessionHref: ({ worktreeId }: { worktreeId: string }) =>
    `/new-session?worktree=${worktreeId}`,
}));
vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => i18n.t(key) }),
  };
});
vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  useWindowDimensions: () => ({ width: 400, height: 700, fontScale: 1, scale: 1 }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ destructive: '#ff0000', mutedForeground: '#666666' }),
}));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/selectable-text', () => ({ SelectableText: 'SelectableText' }));
vi.mock('./sheet-focus-sink', () => ({ SheetFocusSink: 'SheetFocusSink' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/icons', () => ({
  AlertTriangle: 'AlertTriangle',
  Info: 'Info',
}));

function target(
  worktreeId: string,
  overrides: Partial<WorktreeBranchOperationTarget> = {}
): WorktreeBranchOperationTarget {
  return {
    worktreeId,
    cloudAgentSessionId: `workspace_${worktreeId}`,
    branch: 'feat/a',
    baseBranch: 'main',
    label: 'Root',
    prNumber: null,
    prState: null,
    prUrl: null,
    stackNumber: null,
    stackPosition: null,
    isRoot: false,
    ...overrides,
  };
}

const rootTarget = target('worktree_root', { isRoot: true, stackPosition: 0, label: 'Root' });
const childTarget = target('worktree_child', {
  branch: 'feat/b',
  baseBranch: 'feat/a',
  label: 'Child',
  stackPosition: 1,
});

const readyState: StackedWorkspaceActionsState = {
  status: 'ready',
  worktreeId: rootTarget.worktreeId,
  cloudAgentSessionId: rootTarget.cloudAgentSessionId,
  branch: rootTarget.branch,
  baseBranch: rootTarget.baseBranch,
  stack: [rootTarget, childTarget],
  currentWorktreeId: rootTarget.worktreeId,
};

function changedRestack(): WorktreeBranchOperationResult {
  return {
    status: 'changed',
    operation: 'restack',
    branch: 'feat/a',
    baseBranch: 'main',
    baseSha: null,
    previousRemoteSha: null,
    remoteSha: null,
    headSha: 'a'.repeat(40),
  };
}

type Renderer = TestRenderer.ReactTestRenderer;
let renderer: Renderer | undefined = undefined;

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
  operationsMock.isPending = false;
  operationsMock.restack.mockReset();
  operationsMock.sync.mockReset();
  operationsMock.restackStack.mockReset();
  operationsMock.dispatchInstruction.mockReset();
});

type SheetProps = Parameters<typeof StackedWorkspaceActionsSheet>[0];

function renderSheet(overrides: Partial<SheetProps> = {}): Renderer {
  if (renderer) {
    renderer.unmount();
  }
  TestRenderer.act(() => {
    renderer = TestRenderer.create(
      createElement(StackedWorkspaceActionsSheet, {
        visible: true,
        onClose: vi.fn<() => void>(),
        state: readyState,
        ...overrides,
      })
    );
  });
  if (!renderer) {
    throw new Error('Stacked workspace sheet did not mount');
  }
  return renderer;
}

function hostNodes(instance: TestRenderer.ReactTestInstance, type: string) {
  return instance.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

function buttonByLabel(instance: TestRenderer.ReactTestInstance, label: string) {
  return hostNodes(instance, 'Button').find(node => node.props.children === label);
}

describe('StackedWorkspaceActionsSheet states', () => {
  it('shows row skeletons while loading', () => {
    const view = renderSheet({ state: { status: 'loading' } });
    expect(hostNodes(view.root, 'RowSkeleton').length).toBeGreaterThan(0);
    expect(hostNodes(view.root, 'EmptyState')).toHaveLength(0);
  });

  it('shows the empty state when there is no workspace', () => {
    const view = renderSheet({ state: { status: 'empty' } });
    expect(hostNodes(view.root, 'EmptyState')).toHaveLength(1);
    expect(hostNodes(view.root, 'RowSkeleton')).toHaveLength(0);
  });

  it('shows a retryable error state with the server message', () => {
    const onRetryData = vi.fn<() => void>();
    const view = renderSheet({
      state: { status: 'error', message: 'Server unavailable' },
      onRetryData,
    });
    const queryErrors = hostNodes(view.root, 'QueryError');
    expect(queryErrors).toHaveLength(1);
    expect(queryErrors[0]?.props.message).toBe('Server unavailable');
    expect(queryErrors[0]?.props.onRetry).toBe(onRetryData);
  });

  it('shows branch metadata, stack layers and the operation controls', () => {
    const view = renderSheet();
    expect(hostNodes(view.root, 'KvRow').length).toBeGreaterThanOrEqual(3);
    expect(buttonByLabel(view.root, i18n.t('agentChat.stackedWorkspace.restack'))).toBeDefined();
    expect(buttonByLabel(view.root, i18n.t('agentChat.stackedWorkspace.sync'))).toBeDefined();
    expect(
      buttonByLabel(view.root, i18n.t('agentChat.stackedWorkspace.restackStack'))
    ).toBeDefined();
    expect(
      buttonByLabel(view.root, i18n.t('agentChat.stackedWorkspace.stackNewSession'))
    ).toBeDefined();
  });

  it('runs Restack through the operations hook', async () => {
    operationsMock.restack.mockResolvedValue(changedRestack());
    const view = renderSheet();
    const button = buttonByLabel(view.root, i18n.t('agentChat.stackedWorkspace.restack'));
    if (!button) {
      throw new Error('Restack button missing');
    }
    await TestRenderer.act(async () => {
      (button.props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(operationsMock.restack).toHaveBeenCalledWith(rootTarget);
    expect(
      hostNodes(view.root, 'Text').some(
        node => node.props.children === i18n.t('agentChat.stackedWorkspace.resultRestacked')
      )
    ).toBe(true);
  });

  it('renders conflict guidance and sends the instruction to the agent', async () => {
    operationsMock.dispatchInstruction.mockResolvedValue('sent');
    const view = renderSheet({
      initialConflict: {
        target: rootTarget,
        instruction: 'Resolve conflicts in src/a.ts',
        files: ['src/a.ts'],
      },
    });
    expect(
      hostNodes(view.root, 'Card').some(node => node.props.testID === 'stacked-workspace-conflict')
    ).toBe(true);
    expect(hostNodes(view.root, 'SheetFocusSink')).toHaveLength(1);
    expect(
      hostNodes(view.root, 'SelectableText').some(
        node => node.props.children === 'Resolve conflicts in src/a.ts'
      )
    ).toBe(true);

    const send = buttonByLabel(view.root, i18n.t('agentChat.stackedWorkspace.sendToAgent'));
    if (!send) {
      throw new Error('Send to agent button missing');
    }
    await TestRenderer.act(async () => {
      (send.props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(operationsMock.dispatchInstruction).toHaveBeenCalledWith(
      rootTarget,
      'Resolve conflicts in src/a.ts'
    );
    expect(
      hostNodes(view.root, 'Text').some(
        node => node.props.children === i18n.t('agentChat.stackedWorkspace.conflictSent')
      )
    ).toBe(true);
  });
});
