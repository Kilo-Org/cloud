/* eslint-disable max-lines -- cohesive mounted suite for the Bitbucket integration details states and controls */
/* eslint-disable typescript-eslint/no-deprecated -- DOM-free mounted React Native regression tests. */

import { type ComponentType, createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type BitbucketIntegrationStatus } from '@/lib/integrations/bitbucket-details';

import { BitbucketIntegrationScreen } from './bitbucket-integration-screen';

const state = vi.hoisted(() => ({
  query: {
    data: undefined as BitbucketIntegrationStatus | undefined,
    isPending: false,
    isError: false,
    isFetching: false,
    isRefetchError: false,
    error: undefined as unknown,
    refetch: vi.fn<() => void>(),
  },
  orgResolved: true,
  permissionDenied: false,
}));
const calls = vi.hoisted(() => ({
  push: vi.fn<(href: unknown) => void>(),
  refresh: vi.fn<(vars: { integrationId: string }) => Promise<{ status: string }>>(),
  disconnect: vi.fn<(vars: { provider: string; integrationId: string | null }) => void>(),
  confirm:
    vi.fn<
      (request: {
        title: string;
        message: string;
        confirmLabel: string;
        cancelLabel?: string;
        onConfirm: () => void;
      }) => void
    >(),
  external: vi.fn<(url: string, options: unknown) => void>(),
}));

const TOKEN_BASE = {
  method: 'workspace_access_token' as const,
  status: 'connected' as const,
  integrationId: 'bb-1',
  integrationStatus: 'active',
  recoveryAction: null,
  workspace: { uuid: 'ws-uuid', slug: 'acme', displayName: 'Acme' },
  invalidatedAt: null,
  invalidationReason: null,
  lastValidatedAt: '2026-01-01T00:00:00.000Z',
  unexpectedScopes: [] as string[],
  repositoryCache: {
    status: 'available' as const,
    repositories: [
      {
        id: 'repo-1',
        workspaceUuid: 'ws-uuid',
        name: 'app',
        fullName: 'acme/app',
        private: true,
      },
    ],
    syncedAt: '2026-01-01T00:00:00.000Z',
  },
  canManage: true,
};

function tokenStatus(overrides: Record<string, unknown> = {}): BitbucketIntegrationStatus {
  const status = { ...TOKEN_BASE, ...overrides };
  return status as BitbucketIntegrationStatus;
}

function oauthStatus(overrides: Record<string, unknown> = {}): BitbucketIntegrationStatus {
  const status = {
    method: 'oauth',
    status: 'connected',
    integrationId: 'oauth-1',
    integrationStatus: 'active',
    recoveryAction: null,
    workspace: { uuid: 'ws-uuid', slug: 'acme', displayName: 'Acme' },
    authorizingNickname: 'acme-authorizer',
    invalidatedAt: null,
    invalidationReason: null,
    expiresAt: null,
    lastValidatedAt: null,
    repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
    canManage: true,
    ...overrides,
  };
  return status as BitbucketIntegrationStatus;
}

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  View: 'View',
  useColorScheme: () => 'light',
}));
vi.mock('@/components/ui/icons', () => ({ GitCommit: 'GitCommit' }));
vi.mock('@/components/ui/card', () => ({
  Card: (props: { children?: ReactNode }) => createElement('Card', null, props.children),
}));
vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('TextMock', null, props.children),
}));
vi.mock('@/components/ui/button', () => ({
  Button: (props: { onPress?: () => void; disabled?: boolean; children?: ReactNode }) =>
    createElement('Button', props, props.children),
}));
vi.mock('@/components/ui/kv-row', () => ({
  KvRow: (props: { label: string; value: string }) =>
    createElement(
      'KvRow',
      null,
      createElement('TextMock', { key: 'label' }, props.label),
      createElement('TextMock', { key: 'value' }, props.value)
    ),
}));
vi.mock('@/components/ui/row-frame', () => ({
  RowFrame: (props: { children?: ReactNode; trailing?: { label?: string } }) =>
    createElement(
      'RowFrame',
      null,
      props.children,
      props.trailing?.label === undefined
        ? null
        : createElement('TextMock', { key: 'badge' }, props.trailing.label)
    ),
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: (props: { children?: ReactNode }) => createElement('RowGroup', null, props.children),
}));
vi.mock('@/components/ui/section', () => ({
  Section: (props: { label?: string; children?: ReactNode }) =>
    createElement(
      'Section',
      null,
      props.label === undefined ? null : createElement('TextMock', { key: 'label' }, props.label),
      props.children
    ),
}));
vi.mock('@/components/ui/section-header-skeleton', () => ({
  SectionHeaderSkeleton: 'SectionHeaderSkeleton',
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: { title?: string; subtitle?: string }) =>
    createElement('ScreenHeaderMock', props),
}));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: ReactNode }) =>
    createElement('TabScreenScrollView', null, props.children),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { title: string; description?: string; action?: ReactNode }) =>
    createElement('EmptyStateMock', props, props.action ?? null),
  StateAction: (props: { label: string; onPress: () => void }) =>
    createElement('StateAction', props),
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: (props: { title?: string }) => createElement('OrganizationBoundary', props),
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: (props: { description: string }) => createElement('PermissionDenied', props),
}));
vi.mock('@/components/query-error', () => ({
  QueryError: (props: { title?: string; onRetry?: () => void; isRetrying?: boolean }) =>
    createElement('QueryErrorMock', props),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: calls.confirm, dialog: null }),
}));
vi.mock('@/lib/external-link', () => ({
  openExternalUrl: (url: string, options: unknown) => {
    calls.external(url, options);
  },
}));
vi.mock('@/lib/code-reviewer-bitbucket', () => ({
  bitbucketConnectionFailure: () => ({ kind: 'retryable', message: 'Refresh failed' }),
}));
vi.mock('@/lib/hooks/use-bitbucket', () => ({
  useBitbucketIntegrationStatus: () => state.query,
  useRefreshBitbucketRepositories: () => ({ mutateAsync: calls.refresh }),
}));
vi.mock('@/lib/hooks/use-integrations', () => ({
  useDisconnectIntegration: () => ({ mutate: calls.disconnect }),
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => ({
    org: state.orgResolved ? { organizationName: 'Acme Robotics' } : undefined,
    isResolving: false,
  }),
}));
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: () => undefined,
}));
vi.mock('@/lib/hooks/use-single-push-route', () => ({
  useSinglePushRoute: () => calls.push,
}));
vi.mock('@/lib/hooks/use-now-ticker', () => ({
  useNowTicker: () => Date.parse('2026-01-01T12:00:05.000Z'),
}));
vi.mock('@/lib/trpc-error', () => ({
  isPermissionDeniedError: () => state.permissionDenied,
  trpcErrorVariant: () => 'server',
}));

const Screen = BitbucketIntegrationScreen as ComponentType<{ organizationId?: string }>;
let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;

function mount(): TestRenderer.ReactTestInstance {
  act(() => {
    mounted = TestRenderer.create(createElement(Screen, { organizationId: 'org-1' }));
  });
  if (!mounted) {
    throw new Error('screen did not render');
  }
  return mounted.root;
}

function texts(root: TestRenderer.ReactTestInstance): ReactNode[] {
  return root.findAll(node => String(node.type) === 'TextMock').map(node => node.props.children);
}

function buttons(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => String(node.type) === 'Button');
}

function buttonWithText(
  root: TestRenderer.ReactTestInstance,
  label: string
): TestRenderer.ReactTestInstance | undefined {
  return buttons(root).find(
    button => button.findAll(node => node.props.children === label).length > 0
  );
}

function press(node: TestRenderer.ReactTestInstance | undefined) {
  const onPress = node?.props.onPress as (() => void) | undefined;
  if (!onPress) {
    throw new Error('control has no press handler');
  }
  act(() => {
    onPress();
  });
}

beforeEach(() => {
  state.query = {
    data: undefined,
    isPending: false,
    isError: false,
    isFetching: false,
    isRefetchError: false,
    error: undefined,
    refetch: vi.fn<() => void>(),
  };
  state.orgResolved = true;
  state.permissionDenied = false;
  for (const spy of Object.values(calls)) {
    spy.mockClear();
  }
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
});

describe('BitbucketIntegrationScreen', () => {
  it('shows the loading skeleton while the status read is pending', () => {
    state.query.isPending = true;
    const root = mount();
    expect(root.findAll(node => String(node.type) === 'SectionHeaderSkeleton')).toHaveLength(1);
    expect(root.findAll(node => String(node.type) === 'RowSkeleton')).toHaveLength(2);
  });

  it('renders the header when the organization boundary is unresolved', () => {
    state.orgResolved = false;
    const root = mount();
    expect(root.findAll(node => String(node.type) === 'OrganizationBoundary')).toHaveLength(1);
  });

  it('retries a failed status read and reserves permission denials', () => {
    state.query.isError = true;
    state.query.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const root = mount();
    const error = root.findAll(node => String(node.type) === 'QueryErrorMock')[0];
    expect(error?.props.title).toBe(i18n.t('integrations.bitbucket.loadFailed'));
    act(() => {
      const onRetry = error?.props.onRetry as (() => void) | undefined;
      onRetry?.();
    });
    expect(state.query.refetch).toHaveBeenCalledOnce();

    act(() => {
      mounted?.unmount();
    });
    mounted = undefined;
    state.permissionDenied = true;
    const denied = mount();
    expect(denied.findAll(node => String(node.type) === 'PermissionDenied')).toHaveLength(1);
  });

  it('shows an empty state and connects through the existing sheet', () => {
    state.query.data = tokenStatus({
      status: 'not_connected',
      integrationId: null,
      workspace: null,
    });
    const root = mount();
    expect(root.findAll(node => String(node.type) === 'EmptyStateMock')[0]?.props.title).toBe(
      i18n.t('integrations.bitbucket.notConnectedTitle')
    );
    const action = root.findAll(node => String(node.type) === 'StateAction')[0];
    press(action);
    expect(calls.push).toHaveBeenCalledWith({
      pathname: '/(app)/bitbucket-connect',
      params: { scope: 'org-1' },
    });
  });

  it('renders workspaces, warnings, cache repositories and management controls', async () => {
    state.query.data = tokenStatus({
      unexpectedScopes: ['repository:admin', 'account'],
      canManage: true,
    });
    const root = mount();
    expect(texts(root)).toContain(i18n.t('integrations.bitbucket.title'));
    expect(texts(root)).toContain(i18n.t('common.connected'));
    expect(texts(root)).toContain(i18n.t('integrations.bitbucket.methodToken'));
    expect(texts(root)).toContain('Acme');
    expect(texts(root)).toContain('acme');
    expect(texts(root)).toContain('ws-uuid');
    expect(texts(root)).toContain(i18n.t('integrations.bitbucket.additionalPermissionsTitle'));
    expect(texts(root)).toContain('acme/app');
    expect(texts(root)).toContain(i18n.t('integrations.bitbucket.private'));

    press(buttonWithText(root, i18n.t('integrations.bitbucket.replaceToken')));
    expect(calls.push).toHaveBeenCalledWith({
      pathname: '/(app)/bitbucket-connect',
      params: { scope: 'org-1' },
    });

    calls.refresh.mockResolvedValueOnce({ status: 'insufficient_permissions' });
    const refreshButton = buttonWithText(root, i18n.t('agentChat.newSession.refreshRepositories'));
    await act(async () => {
      const onPress = refreshButton?.props.onPress as (() => void) | undefined;
      onPress?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls.refresh).toHaveBeenCalledWith({ integrationId: 'bb-1' });
    expect(texts(root)).toContain(
      i18n.t('integrations.bitbucket.refresh.insufficientPermissionsTitle')
    );

    press(buttonWithText(root, i18n.t('integrations.bitbucket.disconnect')));
    const request = calls.confirm.mock.calls[0]?.[0];
    expect(request?.title).toBe(i18n.t('integrations.bitbucket.disconnectTitle'));
    expect(request?.message).toBe(i18n.t('integrations.bitbucket.disconnectMessageToken'));
    expect(request?.message).toContain('does not revoke the Workspace Access Token in Bitbucket');
    expect(request?.confirmLabel).toBe(i18n.t('integrations.bitbucket.disconnect'));
    expect(request?.cancelLabel).toBe(i18n.t('integrations.bitbucket.keepConnected'));
    act(() => {
      request?.onConfirm();
    });
    expect(calls.disconnect).toHaveBeenCalledWith({
      provider: 'bitbucket',
      integrationId: 'bb-1',
    });

    press(buttonWithText(root, i18n.t('integrations.bitbucket.revokeToken')));
    expect(calls.external).toHaveBeenCalledWith(
      'https://support.atlassian.com/bitbucket-cloud/docs/revoke-a-workspace-access-token/',
      { label: i18n.t('integrations.bitbucket.revokeToken') }
    );
  });

  it('shows OAuth details with authorized account and no replace-token control', () => {
    state.query.data = oauthStatus();
    const root = mount();
    expect(texts(root)).toContain(i18n.t('integrations.bitbucket.methodOAuth'));
    expect(texts(root)).toContain('acme-authorizer');
    expect(buttonWithText(root, i18n.t('integrations.bitbucket.replaceToken'))).toBeUndefined();
    expect(buttonWithText(root, i18n.t('agentChat.newSession.refreshRepositories'))).toBeDefined();

    press(buttonWithText(root, i18n.t('integrations.bitbucket.disconnect')));
    expect(calls.confirm.mock.calls[0]?.[0].message).toBe(
      i18n.t('integrations.bitbucket.disconnectMessageOAuth')
    );
  });

  it('renders read-only details with the notice and zero management controls', () => {
    state.query.data = tokenStatus({ canManage: false });
    const root = mount();
    expect(texts(root)).toContain(i18n.t('integrations.bitbucket.readOnlyTitle'));
    expect(texts(root)).toContain(i18n.t('integrations.bitbucket.readOnlyTokenReplace'));
    expect(buttons(root)).toHaveLength(0);
  });

  it('shows reconnect guidance and a recovery replacement with refresh disabled', () => {
    state.query.data = tokenStatus({
      status: 'reconnect_required',
      recoveryAction: 'replace_token',
      invalidationReason: 'expired',
      invalidatedAt: '2026-01-02T00:00:00.000Z',
    });
    const root = mount();
    expect(texts(root)).toContain(i18n.t('integrations.bitbucket.actionRequired'));
    expect(texts(root)).toContain(
      `${i18n.t('integrations.bitbucket.recovery.tokenExpiredProblem')} ${i18n.t(
        'integrations.bitbucket.recovery.tokenManagerReplaceAction'
      )}`
    );
    expect(buttonWithText(root, i18n.t('integrations.bitbucket.replaceToken'))).toBeDefined();
    expect(
      buttonWithText(root, i18n.t('agentChat.newSession.refreshRepositories'))?.props.disabled
    ).toBe(true);
  });

  it('explains workspace selection without offering an unadmitted selection action', () => {
    state.query.data = oauthStatus({
      status: 'workspace_selection_required',
      workspace: null,
      authorizingNickname: null,
      availableWorkspaces: [],
      canSelectWorkspace: false,
      canManage: false,
    });
    const root = mount();
    expect(texts(root)).toContain(
      i18n.t('integrations.bitbucket.workspaceSelection.requiredTitle')
    );
    expect(texts(root)).toContain(
      i18n.t('integrations.bitbucket.workspaceSelection.requiredMemberDescription')
    );
    expect(texts(root)).not.toContain(i18n.t('integrations.bitbucket.workspaceStatus'));
    expect(buttons(root)).toHaveLength(0);
  });

  it('warns that a background status refetch failed', () => {
    state.query.data = tokenStatus();
    state.query.isRefetchError = true;
    const root = mount();
    expect(texts(root)).toContain(i18n.t('integrations.bitbucket.statusRefetchFailedTitle'));
  });
});
