import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { LoginMethodsScreen } from './login-methods-screen';
import type * as ReactQuery from '@tanstack/react-query';

const state = vi.hoisted(() => ({
  providers: [] as { provider: string; email: string }[],
  error: false,
  userId: 'user-1' as string | undefined,
  connectedAppsIssuer: 'https://issuer.example.test' as string | undefined,
  unlinkMutationOptions: vi.fn(),
  openAppShellHandoff: vi.fn(),
  openExternalUrl: vi.fn(),
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  View: 'View',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 2, fontScale: 1 }),
}));
vi.mock('@tanstack/react-query', async importOriginal => {
  // The provider and client stay real so renderWithProviders works; only the
  // query hook the screen calls is replaced.
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQuery: () => ({
      data: { providers: state.providers },
      isPending: false,
      isError: state.error,
      isFetching: false,
      refetch: vi.fn(),
    }),
  };
});
vi.mock('@/lib/app-shell-handoff', () => ({
  openAppShellHandoff: state.openAppShellHandoff,
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ utsUserId: state.userId }),
}));
vi.mock('@/lib/auth/uts-config', () => ({
  mobileUtsConfig: () => {
    if (!state.connectedAppsIssuer) {
      throw new Error('Mobile sign-in is unavailable for this API environment or scope set');
    }
    return { issuer: state.connectedAppsIssuer };
  },
}));
vi.mock('@/lib/external-link', () => ({
  openExternalUrl: state.openExternalUrl,
}));
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({ useRouteForegroundRefresh: vi.fn() }));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://app.example.test' }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    user: {
      getAuthProviders: {
        queryOptions: () => ({}),
        queryKey: () => ['user', 'getAuthProviders'],
      },
      unlinkAuthProvider: { mutationOptions: state.unlinkMutationOptions },
    },
  }),
}));
vi.mock('@/components/ui/icons', () => ({
  Globe: 'Globe',
  KeyRound: 'KeyRound',
  Plus: 'Plus',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/directional-icons', () => ({ DirectionalChevronRight: 'ChevronRight' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));

let renderer: ReactTestRenderer | undefined = undefined;

async function mount() {
  const view = await renderWithProviders(createElement(LoginMethodsScreen));
  renderer = view.renderer;
  return view.renderer.root;
}

function unlinkButtons(root: ReactTestRenderer['root']) {
  return root.findAll(
    node =>
      (typeof node.type === 'string' &&
        node.props.accessibilityRole === 'button' &&
        typeof node.props.accessibilityLabel === 'string' &&
        node.props.accessibilityLabel.startsWith('Unlink')) ||
      (typeof node.type === 'string' &&
        typeof node.props.children === 'string' &&
        node.props.children === 'Unlink')
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.providers = [
    { provider: 'github', email: 'ada@example.test' },
    { provider: 'google', email: 'ada@example.test' },
  ];
  state.error = false;
  state.userId = 'user-1';
  state.connectedAppsIssuer = 'https://issuer.example.test';
  state.unlinkMutationOptions.mockClear();
  state.openAppShellHandoff.mockClear();
  state.openExternalUrl.mockClear();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('LoginMethodsScreen', () => {
  it('lists every linked method with its provider name', async () => {
    const root = await mount();

    expect(
      root.findAll(node => Object.is(node.type, 'Text')).map(node => node.props.children)
    ).toEqual(expect.arrayContaining(['GitHub', 'Google', 'ada@example.test']));
  });

  it('renders linked methods read-only without an unlink action or mutation', async () => {
    const root = await mount();

    expect(unlinkButtons(root)).toHaveLength(0);
    expect(state.unlinkMutationOptions).not.toHaveBeenCalled();
  });

  it('renders a single linked method read-only without an unlink action', async () => {
    state.providers = [{ provider: 'github', email: 'ada@example.test' }];
    const root = await mount();

    expect(unlinkButtons(root)).toHaveLength(0);
    expect(state.unlinkMutationOptions).not.toHaveBeenCalled();
  });

  it('opens the connected accounts page to link another provider', async () => {
    const root = await mount();
    const linkRow = root.findAll(
      node =>
        Object.is(node.type, 'Pressable') &&
        node.findAll(child => child.props.children === 'Link another provider').length > 0
    );

    const [firstRow] = linkRow;
    if (!firstRow) {
      throw new Error('missing link-another-provider row');
    }
    act(() => {
      (firstRow.props.onPress as () => void)();
    });

    expect(state.openAppShellHandoff).toHaveBeenCalledWith(
      { page: 'connected-accounts' },
      expect.objectContaining({ retryOnError: true })
    );
  });

  it('opens the account-bound connected apps page', async () => {
    const root = await mount();
    const manageRow = root.findAll(
      node =>
        Object.is(node.type, 'Pressable') &&
        node.findAll(child => child.props.children === 'Manage connected apps').length > 0
    );

    const [firstRow] = manageRow;
    if (!firstRow) {
      throw new Error('missing manage-connected-apps row');
    }
    act(() => {
      (firstRow.props.onPress as () => void)();
    });

    expect(state.openExternalUrl).toHaveBeenCalledWith(
      'https://issuer.example.test/signin/apps?account=user-1',
      expect.objectContaining({ retryOnError: true })
    );
  });

  it('omits the connected apps row when no UTS issuer is available', async () => {
    state.connectedAppsIssuer = undefined;
    const root = await mount();

    expect(
      root.findAll(
        node => Object.is(node.type, 'Text') && node.props.children === 'Manage connected apps'
      )
    ).toHaveLength(0);
    expect(state.openExternalUrl).not.toHaveBeenCalled();
  });

  it('shows the empty state when no method is linked', async () => {
    state.providers = [];
    const root = await mount();

    const empty = root.findAll(node => Object.is(node.type, 'EmptyState'));
    expect(empty.map(node => node.props.title)).toEqual(['No sign-in methods']);
  });

  it('keeps a retry when the methods cannot be read', async () => {
    state.error = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(1);
  });
});
