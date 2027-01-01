/* eslint-disable max-lines -- one suite keeps the mocked list surface and its four states, controls and sheets together. */
import { createElement, type ElementType, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { buildSummaryLabel } from '@/lib/cloud-environments/environment-build-copy';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { EnvironmentsListScreen } from './environments-list-screen';

type MockHookState = {
  list: {
    data: unknown;
    isPending: boolean;
    isError: boolean;
    isFetching: boolean;
    refetch: () => void;
  };
  canManage: boolean;
  buildStatusFor: (environmentId: string) => unknown;
  buildStatusFailedFor: (environmentId: string) => boolean;
  retryBuildStatus: () => void;
  deleteEnvironment: { mutate: (input: unknown) => void };
};

type ConfirmRequest = {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
};

const WEB_ENVIRONMENT_ID = '00000000-0000-4000-8000-000000000001';
const WEB_ENVIRONMENT_NAME = 'Web workspace';

const mocks = vi.hoisted(() => {
  const current: MockHookState = {
    list: {
      data: undefined,
      isPending: true,
      isError: false,
      isFetching: false,
      refetch: () => undefined,
    },
    canManage: false,
    buildStatusFor: () => undefined,
    buildStatusFailedFor: () => false,
    retryBuildStatus: () => undefined,
    deleteEnvironment: { mutate: () => undefined },
  };
  return {
    confirm: vi.fn<(request: ConfirmRequest) => void>(),
    openExternalUrl: vi.fn(),
    deleteMutate: vi.fn<(input: unknown) => void>(),
    refetch: vi.fn<() => void>(),
    retryBuildStatus: vi.fn<() => void>(),
    current,
  };
});

const environments = [
  {
    id: WEB_ENVIRONMENT_ID,
    name: WEB_ENVIRONMENT_NAME,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    plainVarCount: 0,
    secretCount: 0,
    commandCount: 0,
    configurationRevision: 1,
    sandboxAllocation: null,
    platform: 'github' as const,
    repoFullName: 'acme/web',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    name: 'API workspace',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    plainVarCount: 0,
    secretCount: 0,
    commandCount: 0,
    configurationRevision: 1,
    sandboxAllocation: null,
    platform: 'gitlab' as const,
    repoFullName: 'acme/api',
    gitlabCloneUrl: 'https://gitlab.example.com/acme/api.git',
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
  },
];

const buildStatus = {
  environmentId: WEB_ENVIRONMENT_ID,
  supported: true,
  unsupportedReason: null,
  configurationRevision: 1,
  activeBuild: {
    buildId: '11111111-1111-4111-8111-111111111111',
    revision: 1,
    trigger: 'manual' as const,
    state: 'preparing' as const,
    outcome: null,
    step: 'setup' as const,
    failureReason: null,
    failureDetail: null,
    sourceCommit: null,
    sourceBranch: null,
    setupDurationMs: null,
    createdAt: 1,
    finishedAt: null,
    cleanup: 'not_started' as const,
    logTruncated: false,
  },
  latestBuild: null,
  published: null,
  automaticBackoff: null,
  sessionPreparationBudgetMs: 60_000,
};

function setHookState(overrides: Partial<typeof mocks.current> = {}) {
  mocks.current = {
    list: {
      data: environments,
      isPending: false,
      isError: false,
      isFetching: false,
      refetch: mocks.refetch,
    },
    canManage: true,
    buildStatusFor: environmentId =>
      environmentId === WEB_ENVIRONMENT_ID ? buildStatus : undefined,
    buildStatusFailedFor: () => false,
    retryBuildStatus: mocks.retryBuildStatus,
    deleteEnvironment: { mutate: mocks.deleteMutate },
    ...overrides,
  };
}

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
  Platform: { OS: 'android', select: (options: Record<string, unknown>) => options.android },
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock('@/lib/haptics', () => ({ selectionHaptic: vi.fn() }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => new Proxy({}, { get: () => '#000000' }),
}));
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({ useRouteForegroundRefresh: vi.fn() }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => ({
    organizationId: 'org-1',
    role: 'owner',
    org: { organizationId: 'org-1', role: 'owner' },
    isResolving: false,
  }),
}));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://app.kilo.ai' }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: mocks.openExternalUrl }));
vi.mock('@/lib/cloud-environments/use-environments-list', () => ({
  useEnvironmentsList: () => mocks.current,
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm, dialog: null }),
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', async () => {
  const React = await import('react');
  return {
    ScreenHeader: (props: Record<string, unknown>) =>
      React.createElement('ScreenHeader', props, props.headerRight as ReactNode),
  };
});
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/empty-state', async () => {
  const React = await import('react');
  return {
    EmptyState: (props: Record<string, unknown>) =>
      React.createElement('EmptyState', props, props.action as ReactNode),
    StateAction: 'StateAction',
  };
});
vi.mock('@/components/agents/environment-build-detail', () => ({
  EnvironmentBuildDetail: 'EnvironmentBuildDetail',
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/icons', () => ({
  FolderGit2: 'FolderGit2',
  Pencil: 'Pencil',
  Plus: 'Plus',
  Server: 'Server',
  Trash2: 'Trash2',
}));
vi.mock('@/components/ui/row-frame', async () => {
  const React = await import('react');
  return {
    RowFrame: (props: Record<string, unknown>) => {
      const trailing = props.trailing as { kind?: string; nodes?: ReactNode } | undefined;
      return React.createElement(
        'RowFrame',
        props,
        trailing?.kind === 'nodes' ? trailing.nodes : null
      );
    },
  };
});
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/row-trailing', () => ({
  RowIconAction: 'RowIconAction',
}));

const SHEET = 'Sheet' as ElementType;
const ROW_FRAME = 'RowFrame' as ElementType;
const ROW_ICON_ACTION = 'RowIconAction' as ElementType;
const ICON_BUTTON = 'IconButton' as ElementType;
const EMPTY_STATE = 'EmptyState' as ElementType;
const STATE_ACTION = 'StateAction' as ElementType;
const QUERY_ERROR = 'QueryError' as ElementType;
const ROW_SKELETON = 'RowSkeleton' as ElementType;
const SECTION = 'Section' as ElementType;
const ENVIRONMENT_BUILD_DETAIL = 'EnvironmentBuildDetail' as ElementType;
const BUTTON = 'Button' as ElementType;

let renderer: ReactTestRenderer | undefined = undefined;

async function mount() {
  const view = await renderWithProviders(
    createElement(EnvironmentsListScreen, { organizationId: 'org-1' })
  );
  renderer = view.renderer;
  return view.renderer.root;
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  mocks.confirm.mockClear();
  mocks.openExternalUrl.mockClear();
  mocks.deleteMutate.mockClear();
  mocks.refetch.mockClear();
  mocks.retryBuildStatus.mockClear();
});

describe('EnvironmentsListScreen states', () => {
  it('shows loading skeletons while the list is pending', async () => {
    setHookState({
      list: {
        data: undefined,
        isPending: true,
        isError: false,
        isFetching: false,
        refetch: mocks.refetch,
      },
    });
    const root = await mount();

    expect(root.findAllByType(ROW_SKELETON)).toHaveLength(2);
    expect(root.findAllByType(EMPTY_STATE)).toHaveLength(0);
  });

  it('shows the empty state with a create action only when the viewer can manage', async () => {
    setHookState({
      list: {
        data: [],
        isPending: false,
        isError: false,
        isFetching: false,
        refetch: mocks.refetch,
      },
      canManage: true,
    });
    const manageable = await mount();
    expect(manageable.findAllByType(EMPTY_STATE)).toHaveLength(1);
    expect(manageable.findAllByType(STATE_ACTION)).toHaveLength(1);
    act(() => renderer?.unmount());
    renderer = undefined;

    setHookState({
      list: {
        data: [],
        isPending: false,
        isError: false,
        isFetching: false,
        refetch: mocks.refetch,
      },
      canManage: false,
    });
    const readOnly = await mount();
    expect(readOnly.findAllByType(EMPTY_STATE)).toHaveLength(1);
    expect(readOnly.findAllByType(STATE_ACTION)).toHaveLength(0);
  });

  it('shows a retryable error state', async () => {
    setHookState({
      list: {
        data: undefined,
        isPending: false,
        isError: true,
        isFetching: false,
        refetch: mocks.refetch,
      },
    });
    const root = await mount();
    const [error] = root.findAllByType(QUERY_ERROR);
    if (!error) {
      throw new Error('missing retryable error state');
    }
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(mocks.refetch).toHaveBeenCalled();
  });
});

describe('EnvironmentsListScreen happy path', () => {
  it('groups environments by repository and shows each build summary', async () => {
    setHookState();
    const root = await mount();
    const sections = root.findAllByType(SECTION);
    expect(sections.map(section => section.props.label)).toEqual(['acme/api', 'acme/web']);
    const rows = root.findAllByType(ROW_FRAME);
    expect(rows.map(row => row.props.title)).toEqual(['API workspace', 'Web workspace']);
    expect(rows[1]?.props.subtitle).toEqual({
      text: buildSummaryLabel(buildStatus, i18n.t),
    });
    expect(rows[0]?.props.subtitle).toEqual({
      text: buildSummaryLabel(undefined, i18n.t),
    });
  });

  it('hides create, edit and delete controls when the viewer cannot manage', async () => {
    setHookState({ canManage: false });
    const root = await mount();
    expect(root.findAllByType(ICON_BUTTON)).toHaveLength(0);
    expect(root.findAllByType(ROW_ICON_ACTION)).toHaveLength(0);
  });

  it('opens build detail from a row press', async () => {
    setHookState();
    const root = await mount();
    const webRow = root
      .findAllByType(ROW_FRAME)
      .find(row => row.props.title === WEB_ENVIRONMENT_NAME);
    if (!webRow) {
      throw new Error('missing Web workspace row');
    }
    act(() => {
      (webRow.props.onPress as () => void)();
    });
    const visibleSheets = root.findAllByType(SHEET).filter(sheet => sheet.props.visible === true);
    expect(visibleSheets).toHaveLength(1);
    const details = root.findAllByType(ENVIRONMENT_BUILD_DETAIL);
    const detail = details[0]?.props as
      | { environment: { name: string }; status: unknown; organizationId?: string }
      | undefined;
    expect(detail?.environment.name).toBe('Web workspace');
    expect(detail?.status).toBe(buildStatus);
    expect(detail?.organizationId).toBe('org-1');
  });

  it('opens the companion editor sheet from create and edit and hands off to the web settings', async () => {
    setHookState();
    const root = await mount();
    const [plus] = root.findAllByType(ICON_BUTTON);
    if (!plus) {
      throw new Error('missing create control');
    }
    act(() => {
      (plus.props.onPress as () => void)();
    });
    const editorSheet = root.findAllByType(SHEET).find(sheet => sheet.props.visible === true);
    expect(editorSheet).toBeDefined();
    const [openWeb] = root.findAllByType(BUTTON);
    if (!openWeb) {
      throw new Error('missing web handoff button');
    }
    act(() => {
      (openWeb.props.onPress as () => void)();
    });
    expect(mocks.openExternalUrl).toHaveBeenCalledWith(
      'https://app.kilo.ai/organizations/org-1/cloud?settings=environments',
      { label: i18n.t('common.manageOnWeb') }
    );
  });

  it('confirms deletion through the shared dialog and mutates the scoped environment', async () => {
    setHookState();
    const root = await mount();
    const deleteControl = root
      .findAllByType(ROW_ICON_ACTION)
      .find(
        control =>
          control.props.label ===
          i18n.t('cloudAgent.environments.deleteA11y', { name: WEB_ENVIRONMENT_NAME })
      );
    if (!deleteControl) {
      throw new Error('missing delete control');
    }
    act(() => {
      (deleteControl.props.onPress as () => void)();
    });
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    const request = mocks.confirm.mock.calls[0]?.[0];
    if (!request) {
      throw new Error('missing delete confirmation');
    }
    expect(request.title).toContain(WEB_ENVIRONMENT_NAME);
    expect(request.confirmLabel).toBe(i18n.t('common.delete'));
    act(() => {
      request.onConfirm();
    });
    expect(mocks.deleteMutate).toHaveBeenCalledWith({
      environmentId: WEB_ENVIRONMENT_ID,
      organizationId: 'org-1',
    });
  });
});
