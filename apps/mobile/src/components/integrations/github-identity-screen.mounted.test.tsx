/* eslint-disable max-lines -- mounted suite covers the four screen states, both preconditions, the conflict paths, and the fixture states. */

import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import type * as ReactQuery from '@tanstack/react-query';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { MOBILE_UTS_PROCEDURE_SCOPES } from '@/lib/auth/uts-procedure-scopes';
import { GitHubIdentityFixture } from './github-identity-fixture';
import { GitHubIdentityScreen } from './github-identity-screen';

type Identity = inferRouterOutputs<MobileRouter>['githubApps']['getUserAuthorization'];
type MutationOptions = {
  kind?: 'connect' | 'disconnect';
  onError?: (error: unknown, input?: unknown) => unknown;
  onSuccess?: (result: unknown, input?: unknown) => unknown;
};

const AUTHORIZATION_ID = '00000000-0000-4000-8000-000000000001';
const FIXTURE_INPUT = 'fixture-input-value';
const FIXTURE_LINKS = ['connected', 'disconnected', 'token-form', 'error', 'loading'] as const;

const state = vi.hoisted(() => ({
  query: {
    data: undefined as Identity | undefined,
    isPending: false,
    isError: false,
    error: undefined as unknown,
    isFetching: false,
  },
  refetch: vi.fn(),
  invalidateQueries: vi.fn((): Promise<boolean> => Promise.resolve(true)),
  confirm: vi.fn(),
  launch: vi.fn((): Promise<void> => Promise.resolve()),
  connect: vi.fn((): Promise<unknown> =>
    Promise.resolve({
      authorizationUrl: 'https://github.com/login/oauth/authorize?fixture=1',
    })
  ),
  disconnect: vi.fn<(input?: unknown) => Promise<unknown>>(() =>
    Promise.resolve({ success: true })
  ),
  provideToken: vi.fn((): Promise<unknown> => Promise.resolve({ status: 'connected' })),
  mutations: [] as { kind: string | undefined; input: unknown }[],
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  View: 'View',
  useColorScheme: () => 'light',
}));
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQuery: () => ({ ...state.query, refetch: state.refetch }),
    useQueryClient: () => ({ invalidateQueries: state.invalidateQueries }),
    useMutation: (options: MutationOptions) => {
      const run = async (input: unknown) => {
        state.mutations.push({ kind: options.kind, input });
        try {
          const result =
            options.kind === 'connect' ? await state.connect() : await state.disconnect(input);
          await options.onSuccess?.(result, input);
          return result;
        } catch (error) {
          await options.onError?.(error, input);
          throw error;
        }
      };
      return {
        mutate: (input: unknown) => {
          void (async () => {
            try {
              await run(input);
            } catch {
              // Mounted tests await the rejection through mutateAsync.
            }
          })();
        },
        mutateAsync: run,
        isPending: false,
        variables: undefined,
      };
    },
  };
});
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubApps: {
      getUserAuthorization: {
        queryOptions: () => ({}),
        queryKey: () => ['githubApps', 'getUserAuthorization'],
      },
      connectUserAuthorization: {
        mutationOptions: (options: MutationOptions) => ({ ...options, kind: 'connect' }),
      },
      disconnectUserAuthorization: {
        mutationOptions: (options: MutationOptions) => ({ ...options, kind: 'disconnect' }),
      },
    },
  }),
  trpcClient: { githubApps: { provideUserToken: { mutate: state.provideToken } } },
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: state.toast }));
vi.mock('@/lib/pr-review/connect-gate-platform', () => ({
  launchConnectGateBrowser: state.launch,
}));
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: () => undefined,
}));
vi.mock('@/lib/format', () => ({
  formatDate: (date: Date) => date.toISOString().slice(0, 10),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: state.confirm, dialog: null }),
}));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: { title?: string }) => createElement('ScreenHeader', props),
}));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/query-error', () => ({
  QueryError: (props: { title?: string; message?: string; onRetry?: () => void }) =>
    createElement('QueryError', props),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { title?: string; action?: ReactNode }) =>
    createElement('EmptyState', { title: props.title }, props.action ?? null),
  StateAction: (props: { label?: string; onPress?: () => void }) =>
    createElement('StateAction', props),
}));
vi.mock('@/components/ui/section', () => ({
  Section: (props: { children?: ReactNode }) => createElement('Section', null, props.children),
}));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/configure-row', () => ({
  ConfigureRow: (props: { title?: string; subtitle?: string }) =>
    createElement('ConfigureRow', props),
}));
vi.mock('@/components/ui/button', () => ({
  Button: (props: { children?: ReactNode; onPress?: () => void }) => {
    const { children, ...rest } = props;
    return createElement('Button', rest, children);
  },
}));
vi.mock('@/components/ui/form-field', () => ({
  FormField: (props: { onChangeText?: (value: string) => void }) =>
    createElement('FormField', props),
}));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: (props: { message: string | null }) => createElement('AccessibleStatus', props),
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ GitBranch: 'GitBranch', UserRound: 'UserRound' }));

function connectedIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    authorizationId: AUTHORIZATION_ID,
    credentialVersion: 3,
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
    commitEmail: null,
    ...overrides,
  };
}

function disconnectedIdentity(): Identity {
  return connectedIdentity({
    authorizationId: null,
    credentialVersion: null,
    githubLogin: null,
    credentialSource: null,
    connected: false,
    grantBound: false,
  });
}

let renderer: ReactTestRenderer | undefined = undefined;

async function mount(element: ReactElement = createElement(GitHubIdentityScreen)) {
  const view = await renderWithProviders(element);
  renderer = view.renderer;
  return view.renderer.root;
}

function nodesOfType(root: ReactTestRenderer['root'], type: string) {
  return root.findAll(node => node.type === type);
}

function button(root: ReactTestRenderer['root'], label: string) {
  const found = nodesOfType(root, 'Button').filter(node => node.props.accessibilityLabel === label);
  const [match] = found;
  if (!match || found.length !== 1) {
    throw new Error(`expected one button named ${label}, got ${found.length}`);
  }
  return match;
}

function unmountRenderer() {
  act(() => renderer?.unmount());
  renderer = undefined;
}

function statusMessages(root: ReactTestRenderer['root']): string[] {
  return nodesOfType(root, 'AccessibleStatus')
    .map(node => node.props.message as string | null)
    .filter((message): message is string => message !== null);
}

function confirmRequest() {
  const request = state.confirm.mock.calls[0]?.[0] as
    | { title: string; onConfirm: () => void }
    | undefined;
  if (!request) {
    throw new Error('missing confirm request');
  }
  return request;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.query = {
    data: connectedIdentity(),
    isPending: false,
    isError: false,
    error: undefined,
    isFetching: false,
  };
  state.refetch.mockClear();
  state.invalidateQueries.mockClear();
  state.confirm.mockClear();
  state.launch.mockClear();
  state.connect.mockClear();
  state.disconnect.mockClear();
  state.provideToken.mockClear();
  state.toast.success.mockClear();
  state.toast.error.mockClear();
  state.mutations = [];
});

afterEach(() => {
  unmountRenderer();
});

describe('GitHubIdentityScreen', () => {
  it('routes every personal GitHub identity procedure to its receiver scope', () => {
    expect(MOBILE_UTS_PROCEDURE_SCOPES['githubApps.getUserAuthorization']).toBe(
      KILO_API_UTS_SCOPES.organizationsRead
    );
    expect(MOBILE_UTS_PROCEDURE_SCOPES['githubApps.connectUserAuthorization']).toBe(
      KILO_API_UTS_SCOPES.organizationsIntegrationsWrite
    );
    expect(MOBILE_UTS_PROCEDURE_SCOPES['githubApps.disconnectUserAuthorization']).toBe(
      KILO_API_UTS_SCOPES.organizationsIntegrationsWrite
    );
    expect(MOBILE_UTS_PROCEDURE_SCOPES['githubApps.provideUserToken']).toBe(
      KILO_API_UTS_SCOPES.organizationsIntegrationsWrite
    );
  });

  it('renders the loading, error, disconnected and connected states', async () => {
    state.query = { ...state.query, data: undefined, isPending: true };
    let root = await mount();
    expect(nodesOfType(root, 'RowSkeleton')).toHaveLength(1);
    expect(nodesOfType(root, 'EmptyState')).toHaveLength(0);
    unmountRenderer();

    state.query = {
      ...state.query,
      data: undefined,
      isPending: false,
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    };
    root = await mount();
    const error = root.findByType('QueryError');
    expect(error.props.title).toBe(i18n.t('prReview.connect.checkFailedTitle'));
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(state.refetch).toHaveBeenCalledOnce();
    unmountRenderer();

    state.query = { ...state.query, data: disconnectedIdentity(), isError: false };
    root = await mount();
    expect(root.findByType('EmptyState').props.title).toBe(i18n.t('common.notConnected'));
    expect(root.findByType('StateAction').props.label).toBe(i18n.t('common.connectGithub'));
    unmountRenderer();

    state.query = { ...state.query, data: connectedIdentity() };
    root = await mount();
    expect(root.findByType('ConfigureRow').props.title).toBe('@octocat');
    expect(root.findByType('ConfigureRow').props.subtitle).toBe(
      i18n.t('codeReviewer.providerConnect.githubApp')
    );
  });

  it('starts GitHub OAuth authorization from the disconnected state', async () => {
    state.query = { ...state.query, data: disconnectedIdentity() };
    const root = await mount();

    await act(async () => {
      (root.findByType('StateAction').props.onPress as () => void)();
      await Promise.resolve();
    });
    await waitFor(() => state.launch.mock.calls.length > 0);

    expect(state.connect).toHaveBeenCalledOnce();
    expect(state.launch).toHaveBeenCalledWith(
      'https://github.com/login/oauth/authorize?fixture=1',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it('disconnects with the loaded preconditions and reloads status on connection_conflict', async () => {
    state.query = { ...state.query, data: connectedIdentity({ credentialVersion: 7 }) };
    state.disconnect.mockRejectedValueOnce(new Error('connection_conflict'));
    const root = await mount();

    act(() => {
      (button(root, i18n.t('integrations.disconnect')).props.onPress as () => void)();
    });
    expect(confirmRequest().title).toBe(i18n.t('githubIdentity.disconnectConfirmTitle'));
    await act(async () => {
      confirmRequest().onConfirm();
      await Promise.resolve();
    });
    await waitFor(() => statusMessages(root).length > 0);

    expect(state.disconnect).toHaveBeenCalledWith({
      authorizationId: AUTHORIZATION_ID,
      credentialVersion: 7,
    });
    expect(state.invalidateQueries).toHaveBeenCalled();
    const message = i18n.t('githubIdentity.connectionConflict');
    expect(statusMessages(root)).toEqual([message]);
    expect(state.toast.error).toHaveBeenCalledWith(message);
  });

  it('sends the token with the loaded preconditions and never retains it in React Query', async () => {
    state.query = { ...state.query, data: connectedIdentity({ credentialVersion: 5 }) };
    state.provideToken.mockRejectedValueOnce(new Error('connection_conflict'));
    const root = await mount();

    act(() => {
      (button(root, i18n.t('githubIdentity.provideToken')).props.onPress as () => void)();
    });
    const field = root.findByType('FormField');
    act(() => {
      (field.props.onChangeText as (value: string) => void)(FIXTURE_INPUT);
    });
    await act(async () => {
      (button(root, i18n.t('githubIdentity.connectToken')).props.onPress as () => void)();
      await Promise.resolve();
    });
    await waitFor(() => statusMessages(root).length > 0);

    expect(state.provideToken).toHaveBeenCalledWith(
      {
        token: FIXTURE_INPUT,
        expected: { authorizationId: AUTHORIZATION_ID, credentialVersion: 5 },
      },
      { context: { skipBatch: true } }
    );
    expect(state.invalidateQueries).toHaveBeenCalled();
    expect(
      state.mutations.some(call => JSON.stringify(call.input ?? '').includes(FIXTURE_INPUT))
    ).toBe(false);
    const message = i18n.t('githubIdentity.connectionConflict');
    expect(statusMessages(root)).toEqual([message]);
    expect(state.toast.error).toHaveBeenCalledWith(message);
  });

  it('renders every design-gate fixture state', async () => {
    for (const stateName of FIXTURE_LINKS) {
      // Each state reuses the single renderer slot, so mounting stays sequential.
      // eslint-disable-next-line no-await-in-loop -- sequential mounts share one renderer slot
      const root = await mount(createElement(GitHubIdentityFixture, { state: stateName }));
      if (stateName === 'loading') {
        expect(nodesOfType(root, 'RowSkeleton')).toHaveLength(1);
      } else if (stateName === 'error') {
        expect(nodesOfType(root, 'QueryError')).toHaveLength(1);
      } else if (stateName === 'disconnected') {
        expect(nodesOfType(root, 'EmptyState')).toHaveLength(1);
      } else if (stateName === 'token-form') {
        expect(nodesOfType(root, 'FormField')).toHaveLength(1);
      } else {
        expect(root.findByType('ConfigureRow').props.title).toBe('@octocat');
      }
      unmountRenderer();
    }
  });
});
