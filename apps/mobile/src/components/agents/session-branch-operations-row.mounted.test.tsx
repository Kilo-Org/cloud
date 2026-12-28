/* eslint-disable max-lines -- one mounted suite covers the row gating, the presentational states and the restack/conflict flow. */
import { type ComponentProps, createElement, type ReactNode } from 'react';
import type * as ReactI18next from 'react-i18next';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { codeFieldTextStyle } from '@/lib/rtl-text';

import {
  type BranchConflictResult,
  type BranchOperationsState,
  type BranchOperationsTarget,
  buildBranchConflictInstruction,
} from './branch-operations-state';
import {
  SessionBranchOperationsRow,
  SessionBranchOperationsSheetView,
} from './session-branch-operations-row';
import { SessionContextSheet } from './session-context-sheet';

const WORKSPACE_SESSION_ID = 'workspace_00000000-0000-4000-8000-000000000001' as const;
const WORKTREE_ID = 'worktree_00000000-0000-4000-8000-000000000001' as const;
const SHA = '0000000000000000000000000000000000000000';

const TARGET: BranchOperationsTarget = {
  cloudAgentSessionId: WORKSPACE_SESSION_ID,
  worktreeId: WORKTREE_ID,
  branch: 'kilo/feature',
  baseBranch: 'main',
  label: 'kilo/feature',
};

const CONFLICT: BranchConflictResult = {
  status: 'conflict',
  operation: 'restack',
  branch: TARGET.branch,
  baseBranch: TARGET.baseBranch,
  baseSha: SHA,
  previousRemoteSha: SHA,
  remoteSha: SHA,
  headSha: SHA,
  files: ['src/app.ts'],
  command: 'git rebase origin/main',
  instruction: 'SERVER INSTRUCTION',
};

const sessionQuery = vi.hoisted(() => ({
  data: undefined as unknown,
  isPending: false,
  isError: false,
  refetch: vi.fn(),
}));
const mutation = vi.hoisted(() => ({ restack: vi.fn() }));
const trpcMock = vi.hoisted(() => ({ getSession: vi.fn(), sendMessage: vi.fn() }));

vi.mock('@/lib/auth/auth-context', () => ({ useAuth: () => ({ utsUserId: undefined }) }));
vi.mock('expo-router', () => ({ router: { push: vi.fn() } }));
vi.mock('@/lib/auth/auth-epoch', () => ({
  currentAuthEpoch: () => 0,
  isCurrentAuthEpoch: () => true,
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => sessionQuery,
  useQueryClient: () => ({
    invalidateQueries: () => Promise.resolve(),
    cancelQueries: () => Promise.resolve(),
    getQueryData: () => undefined,
    setQueryData: () => undefined,
  }),
  useMutation: (options?: { onError?: (error: Error) => void }) => ({
    mutate: (input: unknown) => {
      void (async () => {
        try {
          await mutation.restack(input);
        } catch (error) {
          options?.onError?.(error as Error);
        }
      })();
    },
    mutateAsync: async (input: unknown) => {
      try {
        return await mutation.restack(input);
      } catch (error) {
        options?.onError?.(error as Error);
        throw error;
      }
    },
    isPending: false,
  }),
}));
vi.mock('@/lib/trpc', () => {
  const sandboxOptions = { queryOptions: () => ({ sandbox: true }), queryKey: () => [] };
  const sessionOptions = { queryOptions: () => ({}), queryKey: () => ['session'] };
  const mutationOptions = (options: unknown) => options;
  const namespace = {
    getSandboxStatus: sandboxOptions,
    getWorkspaceSnapshotRecovery: sandboxOptions,
    getSession: sessionOptions,
    restackWorktreeBranch: { mutationOptions },
    listPreviewServices: sessionOptions,
    createPreview: { mutationOptions },
  };
  return {
    trpcClient: {
      cloudAgentNext: {
        getSession: { query: trpcMock.getSession },
        sendMessage: { mutate: trpcMock.sendMessage },
      },
      organizations: { cloudAgentNext: {} },
    },
    useTRPC: () => ({
      activeSessions: { listInstances: { queryOptions: () => ({}) } },
      cliSessionsV2: {
        get: { queryOptions: () => ({}), queryKey: () => ['get'] },
        share: { mutationOptions: () => ({}) },
        unshare: { mutationOptions: () => ({}) },
      },
      cloudAgentNext: namespace,
      organizations: { cloudAgentNext: namespace },
    }),
  };
});
vi.mock('sonner-native', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/hooks/use-session-compute', () => ({
  useSessionComputeCharges: () => ({ data: undefined, isError: false, refetch: vi.fn() }),
  useComputeRates: () => ({ data: [] }),
}));
vi.mock('./session-row-actions', () => ({
  copySessionId: () => Promise.resolve(true),
  copySessionLink: () => Promise.resolve(true),
}));
vi.mock('./session-preview-row', () => ({ SessionPreviewRow: () => null }));
vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => i18n.t(key) }),
  };
});
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 400, height: 700, fontScale: 1, scale: 1 }),
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Switch: 'Switch',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('react-native-reanimated', () => ({}));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#000000',
    hairSoft: '#eeeeee',
    mutedForeground: '#666666',
    warn: '#956011',
    destructive: '#b0483a',
  }),
}));
vi.mock('@/components/sheet-header', async () => {
  const React = await import('react');
  return {
    SheetHeader: (props: Record<string, unknown>) => React.createElement('SheetHeader', props),
  };
});
vi.mock('@/components/agents/session-page-sheet', async () => {
  const React = await import('react');
  return {
    SessionPageSheet: (props: { visible?: boolean; children?: ReactNode }) =>
      props.visible === false
        ? null
        : React.createElement('SessionPageSheet', null, props.children),
  };
});
vi.mock('@/components/agents/context-usage-ring', () => ({ ContextUsageRing: 'ContextUsageRing' }));
vi.mock('@/components/todos/session-todo-link', () => ({
  SessionTodoLinkRow: 'SessionTodoLinkRow',
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));
vi.mock('@/components/ui/button', async () => {
  const React = await import('react');
  return {
    Button: (props: Record<string, unknown> & { children?: ReactNode }) =>
      React.createElement('Button', props, props.children),
  };
});
vi.mock('@/components/ui/card', async () => {
  const React = await import('react');
  return {
    Card: (props: { testID?: string; children?: ReactNode }) =>
      React.createElement('Card', { testID: props.testID }, props.children),
  };
});
vi.mock('@/components/empty-state', async () => {
  const React = await import('react');
  return {
    EmptyState: (props: { title?: string; description?: string; action?: ReactNode }) =>
      React.createElement(
        'EmptyState',
        { title: props.title, description: props.description },
        props.action ?? null
      ),
    StateAction: (props: Record<string, unknown>) => React.createElement('StateAction', props),
  };
});
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return { Text: 'Text', TextClassContext: React.createContext<string | undefined>(undefined) };
});
vi.mock('@/components/ui/directional-icons', () => ({ DirectionalChevronRight: 'ChevronRight' }));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  AlertTriangle: 'AlertTriangle',
  Bot: 'Bot',
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
  Copy: 'Copy',
  FileDiff: 'FileDiff',
  GitBranch: 'GitBranch',
  GitMerge: 'GitMerge',
  History: 'History',
  RotateCcw: 'RotateCcw',
}));

type Rendered = TestRenderer.ReactTestRenderer;

function findTestID(renderer: Rendered, testID: string) {
  return renderer.root.findAll(node => node.props.testID === testID)[0];
}

function textValues(renderer: Rendered): string[] {
  return renderer.root
    .findAll(node => String(node.type) === 'Text')
    .flatMap(node => node.children)
    .filter((child): child is string => typeof child === 'string');
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

async function press(renderer: Rendered, testID: string): Promise<void> {
  const node = findTestID(renderer, testID);
  if (!node) {
    throw new Error(`missing testID ${testID}`);
  }
  await act(async () => {
    (node.props.onPress as () => void)();
    await Promise.resolve();
  });
}

function mountRow(): Rendered {
  const created: Rendered[] = [];
  act(() => {
    created.push(
      TestRenderer.create(
        createElement(SessionBranchOperationsRow, { cloudAgentSessionId: WORKSPACE_SESSION_ID })
      )
    );
  });
  const renderer = created[0];
  if (!renderer) {
    throw new Error('row did not render');
  }
  return renderer;
}

function mountView(
  state: BranchOperationsState,
  onRestack: () => void = vi.fn<() => void>()
): { renderer: Rendered; onRestack: () => void } {
  const created: Rendered[] = [];
  act(() => {
    created.push(
      TestRenderer.create(
        createElement(SessionBranchOperationsSheetView, {
          visible: true,
          state,
          onClose: vi.fn<() => void>(),
          onRestack,
          onRetryLoad: vi.fn<() => void>(),
          onSendConflict: vi.fn<() => void>(),
        })
      )
    );
  });
  const renderer = created[0];
  if (!renderer) {
    throw new Error('view did not render');
  }
  return { renderer, onRestack };
}

function sheetProps(
  overrides: Partial<ComponentProps<typeof SessionContextSheet>> = {}
): ComponentProps<typeof SessionContextSheet> {
  return {
    visible: true,
    info: undefined,
    sessionId: 'ses-123',
    cloudAgentSessionId: null,
    organizationId: undefined,
    anchorMessageId: null,
    sessionTitle: 'Greeting',
    activeSessionType: null,
    ownerConnectionId: null,
    cloudStatusType: null,
    isReadOnly: false,
    modelDisplay: 'Model X',
    providerDisplay: 'Kilo',
    totalCostMicrodollars: null,
    breakdownCostUsd: 0,
    messages: [],
    modelOptions: [],
    autoApproveState: 'unavailable' as const,
    onAutoApproveChange: vi.fn<(enabled: boolean) => void>(),
    onClose: vi.fn<() => void>(),
    connectionDisplay: 'connected' as const,
    onRetryConnection: vi.fn<() => void>(),
    ...overrides,
  };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  sessionQuery.data = undefined;
  sessionQuery.isPending = false;
  sessionQuery.isError = false;
  sessionQuery.refetch.mockReset();
  mutation.restack.mockReset();
  trpcMock.getSession.mockReset();
  trpcMock.sendMessage.mockReset();
});

describe('SessionBranchOperationsRow gating', () => {
  async function mountContextSheet(
    overrides: Partial<ComponentProps<typeof SessionContextSheet>>
  ): Promise<boolean> {
    sessionQuery.isPending = true;
    const created: Rendered[] = [];
    await act(async () => {
      created.push(TestRenderer.create(createElement(SessionContextSheet, sheetProps(overrides))));
      await Promise.resolve();
    });
    await flush();
    const renderer = created[0];
    const shown = renderer
      ? findTestID(renderer, 'session-context-sheet-branch-operations')
      : undefined;
    await act(async () => {
      await Promise.resolve();
      renderer?.unmount();
    });
    return shown !== undefined;
  }

  it('shows only for personal writable Cloud Agent sessions', async () => {
    expect(
      await mountContextSheet({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        organizationId: undefined,
        isReadOnly: false,
      })
    ).toBe(true);
    expect(
      await mountContextSheet({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        organizationId: '00000000-0000-4000-8000-000000000002',
      })
    ).toBe(false);
    expect(
      await mountContextSheet({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        isReadOnly: true,
      })
    ).toBe(false);
    expect(await mountContextSheet({ cloudAgentSessionId: 'agent_legacy' })).toBe(false);
  });
});

describe('SessionBranchOperationsSheetView states', () => {
  it('renders loading, empty and error states with their actions', () => {
    const loading = mountView({ kind: 'loading' });
    expect(findTestID(loading.renderer, 'branch-operations-loading')).toBeDefined();
    loading.renderer.unmount();

    const empty = mountView({ kind: 'empty' });
    const emptyState = empty.renderer.root.findAll(node => String(node.type) === 'EmptyState')[0];
    expect(emptyState?.props.title).toBe(i18n.t('cloudAgent.branchOperations.emptyTitle'));
    empty.renderer.unmount();

    const onRestack = vi.fn<() => void>();
    const failed = mountView({ kind: 'error', target: TARGET, message: null }, onRestack);
    const failedState = failed.renderer.root.findAll(node => String(node.type) === 'EmptyState')[0];
    expect(failedState?.props.title).toBe(i18n.t('cloudAgent.branchOperations.failedTitle'));
    const retry = findTestID(failed.renderer, 'branch-operations-retry');
    if (!retry) {
      throw new Error('missing retry');
    }
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(onRestack).toHaveBeenCalledTimes(1);
    failed.renderer.unmount();

    const onRetryLoad = vi.fn<() => void>();
    const createdLoadError: Rendered[] = [];
    act(() => {
      createdLoadError.push(
        TestRenderer.create(
          createElement(SessionBranchOperationsSheetView, {
            visible: true,
            state: { kind: 'error', target: null, message: null },
            onClose: vi.fn<() => void>(),
            onRestack: vi.fn<() => void>(),
            onRetryLoad,
            onSendConflict: vi.fn<() => void>(),
          })
        )
      );
    });
    const loadError = createdLoadError[0];
    const loadRetry = loadError ? findTestID(loadError, 'branch-operations-retry') : undefined;
    if (!loadRetry) {
      throw new Error('missing load retry');
    }
    act(() => {
      (loadRetry.props.onPress as () => void)();
    });
    expect(onRetryLoad).toHaveBeenCalledTimes(1);
    loadError?.unmount();
  });

  it('renders the branch, base branch, restack action and conflict review', () => {
    const ready = mountView({ kind: 'ready', target: TARGET });
    const rows = ready.renderer.root.findAll(node => String(node.type) === 'KvRow');
    expect(rows.map(row => row.props.value)).toEqual(['kilo/feature', 'main']);
    expect(findTestID(ready.renderer, 'branch-operations-restack')).toBeDefined();
    ready.renderer.unmount();

    const instruction = buildBranchConflictInstruction(TARGET, CONFLICT);
    const conflict = mountView({
      kind: 'conflict',
      target: TARGET,
      result: CONFLICT,
      instruction,
      messageId: 'msg_fixture_000001',
      review: { status: 'review' },
    });
    expect(findTestID(conflict.renderer, 'branch-operations-conflict')).toBeDefined();
    expect(findTestID(conflict.renderer, 'branch-operations-send')).toBeDefined();
    const commandNode = findTestID(conflict.renderer, 'branch-operations-conflict-command');
    expect(commandNode?.props.children).toBe(CONFLICT.command);
    expect(commandNode?.props.style).toEqual(codeFieldTextStyle());
    const values = textValues(conflict.renderer);
    expect(values).toContain(CONFLICT.command);
    expect(values).toContain('src/app.ts');
    expect(values).not.toContain(CONFLICT.instruction);
    expect(values.some(value => value.includes('```'))).toBe(false);
    expect(values.some(value => value.includes('The JSON below'))).toBe(false);
    conflict.renderer.unmount();
  });

  it('renders conflict details natively with LTR code fields and caps long file lists', () => {
    const files = Array.from({ length: 12 }, (_, index) => `src/file-${index}.ts`);
    const command = 'git rebase \u202Eorigin/main';
    const result: BranchConflictResult = { ...CONFLICT, command, files };
    const conflict = mountView({
      kind: 'conflict',
      target: TARGET,
      result,
      instruction: buildBranchConflictInstruction(TARGET, result),
      messageId: 'msg_fixture_000001',
      review: { status: 'review' },
    });
    const values = textValues(conflict.renderer);
    expect(values).toContain('git rebase <U+202E>origin/main');
    expect(values).not.toContain(command);
    expect(values).toContain('src/file-0.ts');
    expect(values).toContain('src/file-9.ts');
    expect(values).not.toContain('src/file-10.ts');
    expect(values).toContain(i18n.t('common.contentTruncated'));
    const commandNode = findTestID(conflict.renderer, 'branch-operations-conflict-command');
    expect(commandNode?.props.style).toEqual(codeFieldTextStyle());
    const fileNode = conflict.renderer.root.findAll(
      node => String(node.type) === 'Text' && node.children.includes('src/file-0.ts')
    )[0];
    expect(fileNode?.props.style).toEqual(codeFieldTextStyle());
    conflict.renderer.unmount();
  });
});

describe('SessionBranchOperationsRow flow', () => {
  const session = {
    worktreeId: WORKTREE_ID,
    branchName: TARGET.branch,
    upstreamBranch: TARGET.baseBranch,
  };

  beforeEach(() => {
    sessionQuery.data = session;
    sessionQuery.isPending = false;
    sessionQuery.isError = false;
  });

  it('restacks once while running and renders the completed outcome', async () => {
    const pending = Promise.withResolvers<unknown>();
    mutation.restack.mockReturnValue(pending.promise);
    const renderer = mountRow();
    await press(renderer, 'session-context-sheet-branch-operations');
    await flush();

    await press(renderer, 'branch-operations-restack');
    await press(renderer, 'branch-operations-restack');
    expect(mutation.restack).toHaveBeenCalledTimes(1);
    expect(mutation.restack).toHaveBeenCalledWith({ cloudAgentSessionId: WORKSPACE_SESSION_ID });

    await act(async () => {
      pending.resolve({ ...CONFLICT, status: 'changed' });
      await Promise.resolve();
    });
    await flush();
    expect(textValues(renderer)).toContain(i18n.t('cloudAgent.branchOperations.restacked'));
    renderer.unmount();
  });

  it('reviews conflicts before sending and reuses the message id on retry', async () => {
    mutation.restack.mockResolvedValue(CONFLICT);
    trpcMock.getSession.mockResolvedValue({
      userId: 'user-1',
      model: 'anthropic/claude-sonnet-4',
      mode: 'build',
      worktreeId: WORKTREE_ID,
    });
    trpcMock.sendMessage
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ cloudAgentSessionId: WORKSPACE_SESSION_ID });
    const renderer = mountRow();
    await press(renderer, 'session-context-sheet-branch-operations');
    await flush();

    await press(renderer, 'branch-operations-restack');
    await flush();
    expect(findTestID(renderer, 'branch-operations-conflict')).toBeDefined();
    expect(trpcMock.getSession).not.toHaveBeenCalled();
    expect(trpcMock.sendMessage).not.toHaveBeenCalled();

    await press(renderer, 'branch-operations-send');
    await flush();
    expect(trpcMock.getSession).toHaveBeenCalledWith({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
    });
    expect(trpcMock.sendMessage).toHaveBeenCalledTimes(1);
    const first = trpcMock.sendMessage.mock.calls[0]?.[0] as {
      expectedWorktreeId: string;
      messageId: string;
      payload: { mode: string; model: string; prompt: string; type: string };
    };
    expect(first.expectedWorktreeId).toBe(WORKTREE_ID);
    expect(first.payload).toEqual({
      type: 'prompt',
      prompt: buildBranchConflictInstruction(TARGET, CONFLICT),
      mode: 'build',
      model: 'anthropic/claude-sonnet-4',
    });
    expect(textValues(renderer)).toContain(
      i18n.t('cloudAgent.branchOperations.conflictSendFailed')
    );

    await press(renderer, 'branch-operations-send');
    await flush();
    expect(trpcMock.sendMessage).toHaveBeenCalledTimes(2);
    const second = trpcMock.sendMessage.mock.calls[1]?.[0] as { messageId: string };
    expect(second.messageId).toBe(first.messageId);
    expect(findTestID(renderer, 'branch-operations-conflict')).toBeUndefined();
    expect(textValues(renderer)).toContain(i18n.t('cloudAgent.branchOperations.conflictSent'));
    renderer.unmount();
  });
});
