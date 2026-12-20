/* eslint-disable max-lines -- the personal GitHub identity screen states, actions, and error mapping share one mounted harness. */
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, TestRenderer } from '@/test/renderer';

import { GitHubIdentityScreen } from './github-identity-screen';

import { type GitHubIdentityAuthorization } from '@/lib/integrations/github-identity';

type ConfirmRequest = {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
};

type LaunchHandlers = {
  onOpenFailure: () => void;
  onReturn: () => Promise<void>;
};

type Precondition = {
  authorizationId: string | null;
  credentialVersion: number | null;
};

const mocks = vi.hoisted(() => ({
  query: {
    data: undefined as GitHubIdentityAuthorization | undefined,
    isPending: false,
    isError: false,
    isFetching: false,
    error: undefined as unknown,
  },
  refetch: vi.fn<() => void>(),
  connectMutateAsync: vi.fn<() => Promise<{ authorizationUrl: string }>>(),
  disconnectMutate: vi.fn<(expected: Precondition) => void>(),
  provideToken: vi.fn<(token: string, expected: Precondition) => Promise<unknown>>(),
  refresh: vi.fn<() => Promise<void>>(),
  confirm: vi.fn<(request: ConfirmRequest) => void>(),
  launch: vi.fn<(url: string, handlers: LaunchHandlers) => Promise<void>>(),
  toastSuccess: vi.fn<(message: string) => void>(),
  toastError: vi.fn<(message: string) => void>(),
}));

vi.mock('@/lib/hooks/use-github-identity', () => ({
  useGitHubIdentity: () => ({
    query: {
      data: mocks.query.data,
      isPending: mocks.query.isPending,
      isError: mocks.query.isError,
      isFetching: mocks.query.isFetching,
      error: mocks.query.error,
      refetch: mocks.refetch,
    },
    connect: { mutateAsync: mocks.connectMutateAsync, isPending: false },
    disconnect: { mutate: mocks.disconnectMutate, isPending: false },
    provideToken: mocks.provideToken,
    refresh: mocks.refresh,
  }),
}));

vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: vi.fn(),
}));

vi.mock('@/lib/pr-review/connect-gate-platform', () => ({
  launchConnectGateBrowser: (url: string, handlers: LaunchHandlers) => mocks.launch(url, handlers),
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: {
    success: (message: string) => {
      mocks.toastSuccess(message);
    },
    error: (message: string) => {
      mocks.toastError(message);
    },
  },
}));

vi.mock('@/lib/format', () => ({
  formatDate: (date: Date) => date.toISOString(),
}));

vi.mock('@/lib/trpc-error', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, trpcErrorVariant: () => 'server' };
});

vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm, dialog: null }),
}));

vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({
  Clock: 'Clock',
  KeyRound: 'KeyRound',
  UserRound: 'UserRound',
}));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('Text', props, props.children),
}));
vi.mock('@/components/ui/form-field', () => ({
  FormField: (props: Record<string, unknown>) => {
    const { ref: _ref, ...rest } = props;
    void _ref;
    return createElement('FormField', rest);
  },
}));
vi.mock('react-native', () => ({
  View: 'View',
  useColorScheme: () => 'light',
}));

function identity(
  overrides: Partial<GitHubIdentityAuthorization> = {}
): GitHubIdentityAuthorization {
  return {
    authorizationId: 'auth-1',
    credentialVersion: 4,
    githubLogin: 'octocat',
    revokedAt: null,
    credentialSource: 'github_app',
    expiresAt: null,
    connected: true,
    revoked: false,
    grantBound: true,
    grantReconnectRequired: false,
    reconnectRequired: false,
    signingKeyVersion: 0,
    signingKeyEnabled: false,
    signingKeySource: null,
    signingKey: null,
    commitEmail: '42+octocat@users.noreply.github.com',
    ...overrides,
  };
}

const CONNECTED = identity();
const NOT_CONNECTED = identity({
  authorizationId: null,
  credentialVersion: null,
  githubLogin: null,
  credentialSource: null,
  connected: false,
});
const PROVIDED = identity({
  credentialSource: 'provided_token',
  expiresAt: '2026-06-15T12:00:00.000Z',
});
const REVOKED = identity({
  revokedAt: '2026-06-01T12:00:00.000Z',
  credentialSource: 'provided_token',
  expiresAt: '2026-06-15T12:00:00.000Z',
  connected: false,
  revoked: true,
  grantBound: false,
});

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;

function mount(initialTokenFormOpen = false): TestRenderer.ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(
      createElement(GitHubIdentityScreen, initialTokenFormOpen ? { initialTokenFormOpen } : {})
    );
  });
  if (!mounted) {
    throw new Error('GitHub identity screen did not render');
  }
  return mounted;
}

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
});

function isHostType(node: TestRenderer.ReactTestInstance, type: string): boolean {
  return typeof node.type === 'string' && node.type === type;
}

function texts(root: TestRenderer.ReactTestInstance): ReactNode[] {
  return root.findAll(node => isHostType(node, 'Text')).map(node => node.props.children);
}

function button(root: TestRenderer.ReactTestInstance, label: string) {
  const found = root.findAll(
    node =>
      isHostType(node, 'Button') &&
      node.findAll(child => isHostType(child, 'Text') && child.props.children === label).length > 0
  );
  const only = found[0];
  if (!only) {
    throw new Error(`missing ${label} button`);
  }
  return only;
}

async function press(node: TestRenderer.ReactTestInstance) {
  const onPress = node.props.onPress as (() => void | Promise<void>) | undefined;
  if (!onPress) {
    throw new Error('control has no press handler');
  }
  await act(async () => {
    await onPress();
  });
}

function kvRow(root: TestRenderer.ReactTestInstance, label: string) {
  return root.findAll(node => isHostType(node, 'KvRow') && node.props.label === label)[0];
}

beforeEach(() => {
  mocks.query.data = CONNECTED;
  mocks.query.isPending = false;
  mocks.query.isError = false;
  mocks.query.isFetching = false;
  mocks.query.error = undefined;
  mocks.refresh.mockResolvedValue(undefined);
  mocks.launch.mockImplementation(async (_url, handlers) => {
    await handlers.onReturn();
  });
  for (const spy of [
    mocks.refetch,
    mocks.connectMutateAsync,
    mocks.disconnectMutate,
    mocks.provideToken,
    mocks.confirm,
    mocks.launch,
    mocks.toastSuccess,
    mocks.toastError,
  ]) {
    spy.mockClear();
  }
  mocks.refresh.mockClear();
});

describe('GitHubIdentityScreen', () => {
  it('reserves the loaded geometry with a loading skeleton', () => {
    mocks.query.isPending = true;
    mocks.query.data = undefined;
    const root = mount().root;

    expect(root.findAll(node => isHostType(node, 'Skeleton')).length).toBeGreaterThan(0);
    expect(root.findAll(node => isHostType(node, 'RowSkeleton')).length).toBeGreaterThan(0);
    expect(root.findAll(node => isHostType(node, 'QueryError'))).toHaveLength(0);
  });

  it('renders a retryable load error on an initial read failure', () => {
    mocks.query.isError = true;
    mocks.query.data = undefined;
    mocks.query.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const root = mount().root;
    const error = root.findAll(node => isHostType(node, 'QueryError'))[0];

    expect(error?.props.title).toBe(i18n.t('integrations.githubIdentity.couldNotLoad'));
    act(() => {
      (error?.props.onRetry as (() => void) | undefined)?.();
    });
    expect(mocks.refetch).toHaveBeenCalled();
  });

  it('shows the disconnected state and starts GitHub OAuth from Connect', async () => {
    mocks.query.data = NOT_CONNECTED;
    mocks.connectMutateAsync.mockResolvedValue({
      authorizationUrl: 'https://github.com/login/oauth/authorize',
    });
    const root = mount().root;

    expect(texts(root)).toContain(i18n.t('integrations.githubIdentity.notConnectedTitle'));
    await press(button(root, i18n.t('integrations.githubIdentity.connectGithub')));

    expect(mocks.connectMutateAsync).toHaveBeenCalled();
    expect(mocks.launch).toHaveBeenCalledWith(
      'https://github.com/login/oauth/authorize',
      expect.objectContaining({
        onOpenFailure: expect.any(Function),
        onReturn: expect.any(Function),
      })
    );
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it('reports a browser launch failure without leaving the action inert', async () => {
    mocks.query.data = NOT_CONNECTED;
    mocks.connectMutateAsync.mockResolvedValue({
      authorizationUrl: 'https://github.com/login/oauth/authorize',
    });
    mocks.launch.mockImplementation((_url, handlers) => {
      handlers.onOpenFailure();
      return Promise.resolve();
    });
    const root = mount().root;

    await press(button(root, i18n.t('integrations.githubIdentity.connectGithub')));
    expect(mocks.toastError).toHaveBeenCalledWith(i18n.t('authErrors.couldNotOpenBrowser'));
  });

  it('shows connected GitHub App details and disconnects with the optimistic precondition', async () => {
    const root = mount().root;

    expect(kvRow(root, i18n.t('preferences.account'))?.props.value).toBe('@octocat');
    expect(kvRow(root, i18n.t('integrations.githubIdentity.credentialLabel'))?.props.value).toBe(
      i18n.t('codeReviewer.providerConnect.githubApp')
    );
    expect(
      root.findAll(
        node =>
          isHostType(node, 'Button') &&
          texts(node).includes(i18n.t('integrations.githubIdentity.connectGithub'))
      )
    ).toHaveLength(0);

    await press(button(root, i18n.t('integrations.disconnect')));
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: i18n.t('integrations.githubIdentity.disconnectTitle'),
        message: i18n.t('integrations.githubIdentity.disconnectGithubAppMessage'),
        confirmLabel: i18n.t('integrations.disconnect'),
      })
    );
    const request = mocks.confirm.mock.calls.at(-1)?.[0];
    act(() => {
      request?.onConfirm();
    });
    expect(mocks.disconnectMutate).toHaveBeenCalledWith({
      authorizationId: CONNECTED.authorizationId,
      credentialVersion: CONNECTED.credentialVersion,
    });
  });

  it('shows a provided token expiry parsed by the app timestamp parser and its disconnect copy', async () => {
    mocks.query.data = PROVIDED;
    const root = mount().root;

    expect(kvRow(root, i18n.t('integrations.githubIdentity.credentialLabel'))?.props.value).toBe(
      i18n.t('integrations.githubIdentity.providedToken')
    );
    expect(kvRow(root, i18n.t('integrations.githubIdentity.expiresLabel'))?.props.value).toBe(
      '2026-06-15T12:00:00.000Z'
    );
    expect(texts(root)).toContain(i18n.t('integrations.githubIdentity.providedTokenNote'));
    expect(button(root, i18n.t('integrations.githubIdentity.replaceToken'))).toBeDefined();

    await press(button(root, i18n.t('integrations.disconnect')));
    expect(mocks.confirm.mock.calls.at(-1)?.[0]?.message).toBe(
      i18n.t('integrations.githubIdentity.disconnectProvidedMessage')
    );
  });

  it('shows the revoked credential warning with reconnect controls', () => {
    mocks.query.data = REVOKED;
    const root = mount().root;

    expect(texts(root)).toContain(i18n.t('integrations.githubIdentity.revokedTitle'));
    expect(texts(root)).toContain(i18n.t('integrations.githubIdentity.revokedDescription'));
    expect(button(root, i18n.t('integrations.githubIdentity.connectGithub'))).toBeDefined();
  });

  it('submits an uncontrolled secure token field and closes it after success', async () => {
    mocks.provideToken.mockResolvedValue({ status: 'connected' });
    const root = mount().root;

    await press(button(root, i18n.t('integrations.githubIdentity.provideToken')));
    const field = root.findAll(node => isHostType(node, 'FormField'))[0];
    expect(field?.props).toMatchObject({
      label: i18n.t('integrations.githubIdentity.tokenLabel'),
      secureTextEntry: true,
      autoCapitalize: 'none',
      autoCorrect: false,
      maxLength: 10_000,
      required: true,
    });

    act(() => {
      (field?.props.onChangeText as ((value: string) => void) | undefined)?.('sample');
    });
    await press(button(root, i18n.t('integrations.githubIdentity.connectToken')));

    expect(mocks.provideToken).toHaveBeenCalledWith('sample', {
      authorizationId: CONNECTED.authorizationId,
      credentialVersion: CONNECTED.credentialVersion,
    });
    expect(mocks.refresh).toHaveBeenCalled();
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      i18n.t('integrations.githubIdentity.tokenConnected')
    );
    expect(root.findAll(node => isHostType(node, 'FormField'))).toHaveLength(0);
  });

  it('maps rejected token codes to fixed localized failure copy', async () => {
    mocks.query.data = CONNECTED;
    const root = mount(true).root;
    const field = root.findAll(node => isHostType(node, 'FormField'))[0];
    act(() => {
      (field?.props.onChangeText as ((value: string) => void) | undefined)?.('invalid');
    });

    mocks.provideToken.mockRejectedValueOnce(
      Object.assign(new Error('invalid_token'), {
        data: { code: 'BAD_REQUEST', message: 'invalid_token' },
      })
    );
    await press(button(root, i18n.t('integrations.githubIdentity.connectToken')));
    expect(root.findAll(node => isHostType(node, 'AccessibleStatus'))[0]?.props.message).toBe(
      i18n.t('integrations.githubIdentity.errors.invalidToken')
    );

    mocks.provideToken.mockRejectedValueOnce(
      Object.assign(new Error('connection_conflict'), {
        data: { code: 'CONFLICT', message: 'connection_conflict' },
      })
    );
    await press(button(root, i18n.t('integrations.githubIdentity.connectToken')));
    expect(root.findAll(node => isHostType(node, 'AccessibleStatus'))[0]?.props.message).toBe(
      i18n.t('integrations.githubIdentity.errors.connectionConflict')
    );
  });

  it('cancels the token form without submitting anything', async () => {
    const root = mount().root;

    await press(button(root, i18n.t('integrations.githubIdentity.provideToken')));
    const field = root.findAll(node => isHostType(node, 'FormField'))[0];
    act(() => {
      (field?.props.onChangeText as ((value: string) => void) | undefined)?.('sample');
    });
    await press(button(root, i18n.t('common.cancel')));

    expect(mocks.provideToken).not.toHaveBeenCalled();
    expect(root.findAll(node => isHostType(node, 'FormField'))).toHaveLength(0);
  });
});
