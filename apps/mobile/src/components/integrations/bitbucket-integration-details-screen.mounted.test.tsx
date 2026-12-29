/* eslint-disable max-lines -- one mounted suite covers every load, role and refresh state of the Bitbucket connection details screen */
import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type BitbucketIntegrationStatus } from '@/lib/code-reviewer-bitbucket';
import { parseTimestamp, timeAgo } from '@/lib/utils';

import { BitbucketIntegrationDetailsScreen } from './bitbucket-integration-details-screen';

const WORKSPACE_UUID = '00000000-0000-4000-8000-000000000001';
const REPOSITORY_ID = '00000000-0000-4000-8000-000000000002';
const INTEGRATION_ID = '00000000-0000-4000-8000-000000000004';
const VALIDATED_AT = '2026-01-01T12:00:00.000Z';
const SYNCED_AT = '2026-01-01T11:30:00.000Z';

const state = vi.hoisted(() => ({
  status: {
    data: undefined as BitbucketIntegrationStatus | undefined,
    isPending: false,
    isFetching: false,
    isRefetchError: false,
    error: undefined as unknown,
    refetch: vi.fn<() => void>(),
  },
  refreshResult: { status: 'available' as string },
  refreshError: undefined as unknown,
  disconnectPending: false,
  permissionDenied: false,
}));

const calls = vi.hoisted(() => ({
  push: vi.fn<(href: unknown) => void>(),
  refresh: vi.fn<(variables: { integrationId: string }) => void>(),
  confirm:
    vi.fn<
      (request: {
        title: string;
        message: string;
        confirmLabel: string;
        onConfirm: () => void;
      }) => void
    >(),
  disconnect: vi.fn<(variables: { provider: string; integrationId: string }) => void>(),
  toastSuccess: vi.fn<(message: string) => void>(),
  refetch: vi.fn<() => void>(),
}));

function status(overrides: Record<string, unknown> = {}): BitbucketIntegrationStatus {
  return {
    status: 'connected',
    recoveryAction: null,
    method: 'workspace_access_token',
    integrationId: INTEGRATION_ID,
    integrationStatus: 'active',
    workspace: {
      uuid: WORKSPACE_UUID,
      slug: 'acme',
      displayName: 'Acme Workspace',
    },
    invalidatedAt: null,
    invalidationReason: null,
    lastValidatedAt: VALIDATED_AT,
    unexpectedScopes: [],
    repositoryCache: {
      status: 'available',
      repositories: [
        {
          id: REPOSITORY_ID,
          workspaceUuid: WORKSPACE_UUID,
          name: 'api',
          fullName: 'acme/api',
          private: true,
          defaultBranch: 'main',
        },
      ],
      syncedAt: SYNCED_AT,
    },
    canManage: true,
    ...overrides,
  } as unknown as BitbucketIntegrationStatus;
}

vi.mock('react-native', () => ({
  View: 'View',
}));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScrollView' }));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: { title?: string; backFallback?: unknown }) =>
    createElement('ScreenHeaderMock', props),
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: (props: { description?: string; showBack?: boolean }) =>
    createElement('PermissionDeniedMock', props),
}));
vi.mock('@/components/query-error', () => ({
  QueryError: (props: {
    title?: string;
    variant?: string;
    isRetrying?: boolean;
    onRetry?: () => void;
  }) => createElement('QueryErrorMock', props),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { title?: string; description?: ReactNode; action?: ReactNode }) =>
    createElement(
      'EmptyStateMock',
      { title: props.title },
      props.description ?? null,
      props.action ?? null
    ),
  StateAction: (props: { label?: string; onPress?: () => void }) =>
    createElement('StateActionMock', props, props.label),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: calls.confirm, dialog: null }),
}));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRowMock' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrameMock' }));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: (props: { children?: ReactNode }) =>
    createElement('RowGroupMock', null, props.children),
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({
  Section: (props: { label?: string; children?: ReactNode }) =>
    createElement('SectionMock', { label: props.label }, props.children),
}));
vi.mock('@/components/ui/section-header-skeleton', () => ({
  SectionHeaderSkeleton: 'SectionHeaderSkeleton',
}));
vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('TextMock', null, props.children),
}));
vi.mock('@/components/ui/icons', () => {
  const icons: Record<string, string> = {};
  return new Proxy(icons, {
    get: (_target, name) => (typeof name === 'string' ? name : undefined),
    has: () => true,
  });
});
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: calls.toastSuccess, error: vi.fn(), warning: vi.fn() },
}));
vi.mock('@/lib/hooks/use-bitbucket', () => ({
  useBitbucketIntegrationStatus: () => ({
    ...state.status,
    refetch: state.status.refetch,
  }),
  useRefreshBitbucketRepositories: () => ({
    mutateAsync: (variables: { integrationId: string }) => {
      calls.refresh(variables);
      if (state.refreshError !== undefined) {
        return Promise.reject(
          state.refreshError instanceof Error
            ? state.refreshError
            : new Error('Fixture refresh rejected')
        );
      }
      return Promise.resolve(state.refreshResult);
    },
    isPending: false,
  }),
}));
vi.mock('@/lib/hooks/use-integrations', () => ({
  useDisconnectIntegration: () => ({
    mutate: calls.disconnect,
    isPending: state.disconnectPending,
    variables: state.disconnectPending
      ? { provider: 'bitbucket', integrationId: INTEGRATION_ID }
      : undefined,
  }),
}));
vi.mock('@/lib/hooks/use-single-push-route', () => ({
  useSinglePushRoute: () => calls.push,
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#111111',
    mutedForeground: '#555555',
    destructive: '#aa0000',
    warn: '#996600',
    good: '#007700',
  }),
}));
vi.mock('@/lib/trpc-error', () => ({
  isPermissionDeniedError: () => state.permissionDenied,
  readTrpcErrorField: (error: unknown, field: string) =>
    field === 'message' && error instanceof Error ? error.message : undefined,
  trpcErrorVariant: () => 'server',
}));

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;

function mount(): TestRenderer.ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(
      createElement(BitbucketIntegrationDetailsScreen, { organizationId: 'org-1' })
    );
  });
  if (!mounted) {
    throw new Error('the Bitbucket details screen did not render');
  }
  return mounted;
}

function buttons(root: TestRenderer.ReactTestInstance) {
  return root.findAllByType('Button');
}

function buttonLabels(root: TestRenderer.ReactTestInstance): string[] {
  return buttons(root).flatMap(button =>
    button
      .findAllByType('TextMock')
      .flatMap(node => (typeof node.props.children === 'string' ? [node.props.children] : []))
  );
}

function texts(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAllByType('TextMock')
    .flatMap(node => (typeof node.props.children === 'string' ? [node.props.children] : []));
}

function kvRows(root: TestRenderer.ReactTestInstance) {
  return root.findAllByType('KvRowMock').map(node => ({
    label: node.props.label as string,
    value: node.props.value as string,
  }));
}

function press(node: TestRenderer.ReactTestInstance | undefined) {
  const onPress = node?.props.onPress as (() => void) | undefined;
  if (!onPress) {
    throw new Error('the control has no press handler');
  }
  act(() => {
    onPress();
  });
}

beforeEach(() => {
  state.status = {
    data: undefined,
    isPending: false,
    isFetching: false,
    isRefetchError: false,
    error: undefined,
    refetch: calls.refetch,
  };
  state.refreshResult = { status: 'available' };
  state.refreshError = undefined;
  state.disconnectPending = false;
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

describe('BitbucketIntegrationDetailsScreen', () => {
  it('shows the loading skeleton while the connection status is pending', () => {
    state.status.isPending = true;
    const root = mount().root;

    expect(root.findAllByType('ScreenHeaderMock')[0]?.props.title).toBe(
      i18n.t('integrations.bitbucketDetails.title')
    );
    expect(root.findAllByType('SectionHeaderSkeleton')).toHaveLength(2);
    expect(root.findAllByType('RowSkeleton').length).toBeGreaterThan(0);
    expect(buttons(root)).toHaveLength(0);
  });

  it('retries a failed status read from the query error state', () => {
    state.status.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const root = mount().root;

    const error = root.findAllByType('QueryErrorMock')[0];
    expect(error?.props.title).toBe(i18n.t('integrations.couldNotLoad'));
    expect(error?.props.variant).toBe('server');
    (error?.props.onRetry as (() => void) | undefined)?.();
    expect(calls.refetch).toHaveBeenCalledOnce();
  });

  it('reserves permission failures for a viewer who lost organization access', () => {
    state.permissionDenied = true;
    state.status.error = { data: { code: 'FORBIDDEN' } };
    const root = mount().root;

    const denied = root.findAllByType('PermissionDeniedMock')[0];
    expect(denied?.props.description).toBe(i18n.t('integrations.permissionDenied'));
    expect(denied?.props.showBack).toBe(false);
  });

  it('offers a manager the connect action when no workspace is connected', () => {
    state.status.data = status({
      status: 'not_connected',
      integrationId: null,
      integrationStatus: null,
      workspace: null,
      lastValidatedAt: null,
      repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
    });
    const root = mount().root;

    expect(root.findAllByType('EmptyStateMock')[0]?.props.title).toBe(
      i18n.t('prReview.connect.bitbucketNotConnectedTitle')
    );
    const action = root.findAllByType('StateActionMock')[0];
    expect(action?.props.label).toBe(i18n.t('common.connectBitbucket'));
    press(action);
    expect(calls.push).toHaveBeenCalledWith({
      pathname: '/(app)/bitbucket-connect',
      params: { scope: 'org-1' },
    });
  });

  it('shows a read-only member the not-connected state without a connect action', () => {
    state.status.data = status({
      status: 'not_connected',
      integrationId: null,
      integrationStatus: null,
      workspace: null,
      lastValidatedAt: null,
      repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
      canManage: false,
    });
    const root = mount().root;

    expect(root.findAllByType('EmptyStateMock')).toHaveLength(1);
    expect(root.findAllByType('StateActionMock')).toHaveLength(0);
  });

  it('shows workspace details, timestamps, cached repositories and manager controls', async () => {
    state.status.data = status();
    const root = mount().root;

    const rows = kvRows(root);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          label: i18n.t('integrations.bitbucketDetails.methodLabel'),
          value: i18n.t('codeReviewer.bitbucketConnect.tokenPlaceholder'),
        },
        {
          label: i18n.t('integrations.bitbucketDetails.displayName'),
          value: 'Acme Workspace',
        },
        { label: i18n.t('integrations.bitbucketDetails.canonicalSlug'), value: 'acme' },
        { label: i18n.t('integrations.bitbucketDetails.workspaceUuid'), value: WORKSPACE_UUID },
        {
          label: i18n.t('integrations.bitbucketDetails.lastValidation'),
          value: timeAgo(parseTimestamp(VALIDATED_AT)),
        },
      ])
    );
    const repository = root.findAllByType('RowFrameMock')[0];
    expect(repository?.props.title).toBe('acme/api');
    expect(repository?.props.trailing).toEqual({
      kind: 'badge',
      label: i18n.t('integrations.bitbucketDetails.private'),
    });
    expect(texts(root)).toContain(
      i18n.t('integrations.bitbucketDetails.lastSync', {
        time: timeAgo(parseTimestamp(SYNCED_AT)),
      })
    );
    expect(texts(root)).not.toContain(VALIDATED_AT);
    expect(texts(root)).not.toContain(SYNCED_AT);

    const labels = buttonLabels(root);
    expect(labels).toContain(i18n.t('agentChat.newSession.refreshRepositories'));
    expect(labels).toContain(i18n.t('integrations.bitbucketDetails.replaceToken'));
    expect(labels).toContain(i18n.t('integrations.disconnect'));
    expect(root.findAllByType('SectionMock').map(section => section.props.label)).toContain(
      i18n.t('integrations.bitbucketDetails.controlsTitle')
    );
    expect(texts(root)).not.toContain(i18n.t('integrations.bitbucketDetails.readOnlyTitle'));

    const replaceToken = buttons(root).find(button =>
      button
        .findAllByType('TextMock')
        .some(node => node.props.children === i18n.t('integrations.bitbucketDetails.replaceToken'))
    );
    press(replaceToken);
    expect(calls.push).toHaveBeenCalledWith({
      pathname: '/(app)/bitbucket-connect',
      params: { scope: 'org-1' },
    });

    const refreshButton = buttons(root).find(button =>
      button
        .findAllByType('TextMock')
        .some(node => node.props.children === i18n.t('agentChat.newSession.refreshRepositories'))
    );
    await act(async () => {
      (refreshButton?.props.onPress as (() => void) | undefined)?.();
      await Promise.resolve();
    });
    expect(calls.refresh).toHaveBeenCalledWith({ integrationId: INTEGRATION_ID });
    expect(calls.toastSuccess).toHaveBeenCalledWith(
      i18n.t('integrations.bitbucketDetails.repositoriesRefreshed')
    );

    const disconnectButton = buttons(root).find(button =>
      button
        .findAllByType('TextMock')
        .some(node => node.props.children === i18n.t('integrations.disconnect'))
    );
    press(disconnectButton);
    const confirmation = calls.confirm.mock.calls[0]?.[0];
    expect(confirmation?.title).toBe('Disconnect Bitbucket?');
    expect(confirmation?.message).toBe(
      i18n.t('integrations.bitbucketDetails.disconnectMessageToken')
    );
    act(() => {
      confirmation?.onConfirm();
    });
    expect(calls.disconnect).toHaveBeenCalledWith({
      provider: 'bitbucket',
      integrationId: INTEGRATION_ID,
    });
  });

  it('renders the refresh result banner when a refresh leaves the cache unchanged', async () => {
    state.status.data = status();
    state.refreshResult = { status: 'temporarily_unavailable' };
    const root = mount().root;

    const refreshButton = buttons(root).find(button =>
      button
        .findAllByType('TextMock')
        .some(node => node.props.children === i18n.t('agentChat.newSession.refreshRepositories'))
    );
    await act(async () => {
      (refreshButton?.props.onPress as (() => void) | undefined)?.();
      await Promise.resolve();
    });

    expect(texts(root)).toContain(
      i18n.t('integrations.bitbucketDetails.refresh.temporarilyUnavailableTitle')
    );
    expect(texts(root)).toContain(
      i18n.t('integrations.bitbucketDetails.refresh.temporarilyUnavailableDescription')
    );
  });

  it('renders the refresh failure banner when the request rejects', async () => {
    state.status.data = status();
    state.refreshError = new Error('Fixture refresh refused');
    const root = mount().root;

    const refreshButton = buttons(root).find(button =>
      button
        .findAllByType('TextMock')
        .some(node => node.props.children === i18n.t('agentChat.newSession.refreshRepositories'))
    );
    await act(async () => {
      (refreshButton?.props.onPress as (() => void) | undefined)?.();
      await Promise.resolve();
    });

    expect(texts(root)).toContain(i18n.t('integrations.bitbucketDetails.refresh.failedTitle'));
    expect(texts(root)).toContain('Fixture refresh refused');
  });

  it('shows unexpected scope warnings, reconnect guidance and stale-refetch copy', () => {
    state.status.data = status({
      status: 'reconnect_required',
      recoveryAction: 'replace_token',
      invalidationReason: 'provider_rejected',
      invalidatedAt: '2026-01-01T10:00:00.000Z',
      unexpectedScopes: ['repository:admin'],
    });
    state.status.isRefetchError = true;
    const root = mount().root;

    expect(texts(root)).toContain(i18n.t('integrations.bitbucketDetails.refetchFailedTitle'));
    expect(texts(root)).toContain(i18n.t('integrations.bitbucketDetails.unexpectedScopesTitle'));
    expect(texts(root)).toContain(
      i18n.t('integrations.bitbucketDetails.unexpectedScopesDescription', {
        scopes: 'repository:admin',
      })
    );
    expect(texts(root)).toContain(i18n.t('integrations.bitbucketDetails.reconnectTitle'));
    expect(texts(root)).toContain(
      i18n.t('integrations.bitbucketDetails.guidance.withNextStep', {
        problem: i18n.t('integrations.bitbucketDetails.guidance.providerRejected'),
        nextStep: i18n.t('integrations.bitbucketDetails.guidance.replaceTokenManageStep'),
      })
    );
    expect(texts(root)).toContain(i18n.t('integrations.bitbucketDetails.statusActionRequired'));
  });

  it('keeps every management control hidden from a read-only member', () => {
    state.status.data = status({
      status: 'reconnect_required',
      recoveryAction: 'replace_token',
      invalidationReason: 'provider_rejected',
      invalidatedAt: '2026-01-01T10:00:00.000Z',
      unexpectedScopes: ['repository:admin'],
      canManage: false,
    });
    const root = mount().root;

    const rows = kvRows(root);
    expect(rows).toEqual(
      expect.arrayContaining([
        { label: i18n.t('integrations.bitbucketDetails.displayName'), value: 'Acme Workspace' },
        { label: i18n.t('integrations.bitbucketDetails.canonicalSlug'), value: 'acme' },
        { label: i18n.t('integrations.bitbucketDetails.workspaceUuid'), value: WORKSPACE_UUID },
      ])
    );
    expect(root.findAllByType('RowFrameMock').map(row => row.props.title)).toContain('acme/api');
    expect(texts(root)).toContain(i18n.t('integrations.bitbucketDetails.unexpectedScopesTitle'));
    expect(texts(root)).toContain(
      i18n.t('integrations.bitbucketDetails.guidance.withNextStep', {
        problem: i18n.t('integrations.bitbucketDetails.guidance.providerRejected'),
        nextStep: i18n.t('integrations.bitbucketDetails.guidance.replaceTokenReadOnlyStep'),
      })
    );
    expect(texts(root)).toContain(i18n.t('integrations.bitbucketDetails.readOnlyTitle'));
    expect(texts(root)).toContain(i18n.t('integrations.bitbucketDetails.readOnlyReplaceToken'));
    expect(buttons(root)).toHaveLength(0);
    expect(buttonLabels(root)).not.toContain(i18n.t('agentChat.newSession.refreshRepositories'));
    expect(buttonLabels(root)).not.toContain(i18n.t('integrations.bitbucketDetails.replaceToken'));
    expect(buttonLabels(root)).not.toContain(i18n.t('integrations.disconnect'));
    expect(root.findAllByType('SectionMock').map(section => section.props.label)).not.toContain(
      i18n.t('integrations.bitbucketDetails.controlsTitle')
    );
  });

  it('shows a read-only workspace-selection notice for OAuth without workspace data', () => {
    state.status.data = status({
      method: 'oauth',
      status: 'workspace_selection_required',
      recoveryAction: null,
      workspace: null,
      integrationStatus: 'pending',
      lastValidatedAt: null,
      authorizingNickname: null,
      availableWorkspaces: [],
      canSelectWorkspace: false,
      unexpectedScopes: [],
      repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
      canManage: false,
    });
    const root = mount().root;

    expect(texts(root)).toContain(i18n.t('integrations.bitbucketDetails.workspaceSelectionTitle'));
    expect(texts(root)).toContain(
      i18n.t('integrations.bitbucketDetails.workspaceSelectionDescription')
    );
    expect(texts(root)).toContain(
      i18n.t('integrations.bitbucketDetails.readOnlyOAuthWorkspaceSelection')
    );
    expect(kvRows(root)).toHaveLength(0);
    expect(root.findAllByType('RowFrameMock')).toHaveLength(0);
    expect(buttons(root)).toHaveLength(0);
  });

  it('shows the disconnect confirmation copy for a workspace access token', () => {
    state.status.data = status();
    const root = mount().root;
    const disconnectButton = buttons(root).find(button =>
      button
        .findAllByType('TextMock')
        .some(node => node.props.children === i18n.t('integrations.disconnect'))
    );
    press(disconnectButton);
    expect(calls.confirm.mock.calls[0]?.[0].message).toBe(
      i18n.t('integrations.bitbucketDetails.disconnectMessageToken')
    );
  });
});
