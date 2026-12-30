/* eslint-disable max-lines -- one mounted harness covers the setup states: mount mint failure, press-time re-mint, and reauthorization */
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { securityConfigFixture } from './security-config.test-fixture';
import { onlineManager, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createElement, useState } from 'react';
import { act, type TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { trpcClient, TRPCProvider } from '@/lib/trpc';
import { renderWithProviders } from '@/test/render-with-providers';
import { ScopeEntryScreen } from './scope-entry-screen';
import { SettingsOverviewScreen } from './settings-overview-screen';

const transport = vi.hoisted(() =>
  vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
);
let permissionData = {
  hasIntegration: true,
  hasPermissions: true,
  reauthorizeUrl: null as string | null,
};
let configData = structuredClone(securityConfigFixture);
let repositoriesData: { id: number }[] = [];
let roles: { organizationId: string; organizationName: string; role: string }[] = [];
let queryClient = new QueryClient();
let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
let previousOnline = true;
let configHold: Promise<boolean> | undefined = undefined;
let deniedProcedures = new Set<string>();
let sessionAuthRequired = false;
let failingProcedures = new Set<string>();
let unreachableProcedures = new Set<string>();
let heldProcedures = new Set<string>();
let connectivity: 'online' | 'offline' | 'unknown' = 'online';
let releaseHeld: (() => void) | undefined = undefined;
const DENIAL_MESSAGE = 'You do not have access to this organization';
const SERVER_ERROR_MESSAGE = 'Internal server error';
const RETRY_FAILED_COPY =
  'Still could not load Security Agent. Check your connection and try again.';
const CONNECTION_COPY = 'Check your connection and try again.';

vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/lib/trpc', async () => {
  const { createTRPCContext } = await import('@trpc/tanstack-react-query');
  const { createTRPCClient, httpLink } = await import('@trpc/client');
  return {
    ...createTRPCContext<MobileRouter>(),
    trpcClient: createTRPCClient<MobileRouter>({
      links: [httpLink({ url: 'https://settings.test/api/trpc', fetch: transport })],
    }),
  };
});
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://settings.test' }));
// The scope title reads the shared memberships hook, which reads the auth
// token; mock it so this suite does not load the real auth module.
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ hasSession: true, token: 'token' }),
}));
// The hand-off helper imports the browser launcher and toast, which reach native
// modules no test project loads; this suite reads the URL, not the launch.
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/lib/pr-review/connect-gate-platform', () => ({
  openAuthorizationAndWaitForReturn: vi.fn(),
  reportLateLaunchFailure: vi.fn(),
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  useColorScheme: () => 'light',
  View: 'View',
  Switch: 'Switch',
  Pressable: 'Pressable',
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  FadeIn: { duration: () => ({}) },
}));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useFocusEffect: () => undefined,
}));
vi.mock('@/components/ui/icons', () => ({
  Bell: 'Bell',
  Clock: 'Clock',
  Cpu: 'Cpu',
  FolderGit2: 'FolderGit2',
  ShieldCheck: 'ShieldCheck',
  Zap: 'Zap',
}));
vi.mock('@/lib/hooks/use-security-agent-mutations', () => ({
  useSetSecurityAgentEnabled: () => ({ mutate: vi.fn(), isPending: false }),
  useTrackSecurityAgentInteraction: () => ({ mutate: vi.fn() }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => connectivity,
}));
vi.mock('@/components/security-agent/audit-report-button', () => ({
  AuditReportButton: 'AuditReportButton',
}));
vi.mock('@/components/security-agent/dashboard-screen', () => ({
  DashboardScreen: 'DashboardScreen',
  DashboardLoadingView: 'DashboardLoadingView',
}));
vi.mock('@/components/security-agent/security-agent-setup', () => ({
  SecurityAgentSetup: 'SecurityAgentSetup',
}));
vi.mock('@/components/platform-error-screen', () => ({
  PlatformErrorScreen: 'PlatformErrorScreen',
}));
vi.mock('@/components/organization/scope-access-denied-screen', () => ({
  ScopeAccessDeniedScreen: 'ScopeAccessDeniedScreen',
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));

function host(root: TestRenderer.ReactTestInstance, type: string) {
  return root.findAll(node => node.type === type);
}
function procedureFor(input: RequestInfo | URL) {
  return new URL(input instanceof Request ? input.url : input).pathname.split('.').at(-1) ?? '';
}
function repositoryCountRequests() {
  return transport.mock.calls.filter(([input]) => procedureFor(input) === 'getRepositoryCount');
}
async function advanceBy() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
}
let changeScope: ((scope: string) => void) | undefined = undefined;
function currentRoot() {
  if (!renderer) {
    throw new Error('expected mounted renderer');
  }
  return renderer.root;
}
function SwitchableScopeEntry({ scope }: { scope: string }) {
  const [currentScope, setCurrentScope] = useState(scope);
  changeScope = setCurrentScope;
  return createElement(ScopeEntryScreen, { scope: currentScope });
}
async function mount(scope = 'personal', Screen = ScopeEntryScreen) {
  const mounted = await renderWithProviders(
    createElement(TRPCProvider, {
      trpcClient,
      queryClient,
      // eslint-disable-next-line react/no-children-prop -- tRPC requires this prop in createElement calls without JSX.
      children: createElement(Screen, { scope }),
    }),
    { queryClient }
  );
  renderer = mounted.renderer;
  await advanceBy();
  return renderer.root;
}
async function switchMountedScope(scope: string) {
  act(() => changeScope?.(scope));
  await advanceBy();
}
async function retry(root: TestRenderer.ReactTestInstance) {
  const onRetry = host(root, 'PlatformErrorScreen')[0]?.props.onRetry as () => void;
  act(onRetry);
  await advanceBy();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  permissionData = { hasIntegration: true, hasPermissions: true, reauthorizeUrl: null };
  configData = structuredClone(securityConfigFixture);
  configHold = undefined;
  deniedProcedures = new Set();
  sessionAuthRequired = false;
  failingProcedures = new Set();
  unreachableProcedures = new Set();
  heldProcedures = new Set();
  connectivity = 'online';
  releaseHeld = undefined;
  repositoriesData = [{ id: 1 }];
  roles = [{ organizationId: 'org_123', organizationName: 'Drain Labs', role: 'owner' }];
  transport.mockReset().mockImplementation(async input => {
    await Promise.resolve();
    if (configHold && procedureFor(input) === 'getConfig') {
      await configHold;
    }
    if (heldProcedures.has(procedureFor(input))) {
      await new Promise<void>(resolve => {
        releaseHeld = resolve;
      });
    }
    if (unreachableProcedures.has(procedureFor(input))) {
      // A request that never reaches the server: no tRPC code on the error.
      throw new TypeError('Network request failed');
    }
    if (failingProcedures.has(procedureFor(input))) {
      return Response.json(
        {
          error: {
            message: SERVER_ERROR_MESSAGE,
            code: -32_603,
            data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500, path: procedureFor(input) },
          },
        },
        { status: 500 }
      );
    }
    if (deniedProcedures.has(procedureFor(input))) {
      return Response.json(
        {
          error: {
            message: DENIAL_MESSAGE,
            code: -32_003,
            data: {
              code: 'UNAUTHORIZED',
              httpStatus: 401,
              authRequired: sessionAuthRequired,
              path: procedureFor(input),
            },
          },
        },
        { status: 401 }
      );
    }
    const data: Record<string, unknown> = {
      getPermissionStatus: permissionData,
      getConfig: configData,
      getRepositories: repositoriesData,
      getRepositoryCount: {
        count: repositoriesData.length,
        hasRepositories: repositoriesData.length > 0,
      },
      list: roles,
    };
    return Response.json({ result: { data: data[procedureFor(input)] } });
  });
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  changeScope = undefined;
  queryClient.clear();
  onlineManager.setOnline(previousOnline);
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe.each(['personal', 'org_123'])('ScopeEntryScreen %s routing', scope => {
  it.each([false, true])(
    'opens the shell start URL with hasIntegration=%s',
    async hasIntegration => {
      permissionData = { hasIntegration, hasPermissions: false, reauthorizeUrl: null };
      const root = await mount(scope);
      const setup = host(root, 'SecurityAgentSetup')[0];
      const url = new URL(setup?.props.url as string);
      expect(url.origin).toBe('https://settings.test');
      expect(url.pathname).toBe('/app-shell/handoff/start');
      // The screen hands off to the install page for its own owner and nobody else.
      expect(Object.fromEntries(url.searchParams)).toEqual(
        scope === 'personal'
          ? { page: 'github-app' }
          : { page: 'github-app', organizationId: scope }
      );
      expect(setup?.props.buttonLabel).toBe(
        hasIntegration ? 'Re-authorize GitHub App' : 'Install GitHub App'
      );
      expect(host(root, 'Switch')).toHaveLength(0);
      expect(host(root, 'DashboardScreen')).toHaveLength(0);
    }
  );

  it('uses the server reauthorization URL', async () => {
    permissionData = {
      hasIntegration: true,
      hasPermissions: false,
      reauthorizeUrl: 'https://github.com/apps/kilo/installations/123',
    };
    const root = await mount(scope);
    expect(host(root, 'SecurityAgentSetup')[0]?.props.url).toBe(permissionData.reauthorizeUrl);
    expect(host(root, 'Switch')).toHaveLength(0);
  });

  it.each([false, true])('opens the configured destination when enabled=%s', async isEnabled => {
    configData.isEnabled = isEnabled;
    const root = await mount(scope);
    expect(host(root, 'DashboardScreen')).toHaveLength(isEnabled ? 1 : 0);
    expect(host(root, 'Switch')).toHaveLength(isEnabled ? 0 : 1);
    expect(host(root, 'SecurityAgentSetup')).toHaveLength(0);
  });
});

describe('ScopeEntryScreen names the scope it acts on', () => {
  // An admin in several organizations reauthorizes one organization's GitHub
  // app: the header has to say whose agent the button acts on, the way the Code
  // Reviewer's scope screens already do.
  it('names the organization on the reauthorize view', async () => {
    permissionData = {
      hasIntegration: true,
      hasPermissions: false,
      reauthorizeUrl: 'https://github.test/install',
    };
    const root = await mount('org_123');
    const header = host(root, 'ScreenHeader')[0];
    expect(header?.props.title).toBe('Security Agent');
    expect(header?.props.subtitle).toBe('Drain Labs');
  });

  it('names the personal scope on the reauthorize view', async () => {
    permissionData = {
      hasIntegration: true,
      hasPermissions: false,
      reauthorizeUrl: 'https://github.test/install',
    };
    const root = await mount('personal');
    const header = host(root, 'ScreenHeader')[0];
    expect(header?.props.title).toBe('Security Agent');
    expect(header?.props.subtitle).toBe('Personal');
  });

  it('names the organization on the load-failure view', async () => {
    failingProcedures = new Set(['getConfig']);
    const root = await mount('org_123');
    const failure = host(root, 'PlatformErrorScreen')[0];
    expect(failure?.props.title).toBe('Security Agent');
    expect(failure?.props.subtitle).toBe('Drain Labs');
  });

  it('names the organization on the no-access view', async () => {
    deniedProcedures = new Set(['getPermissionStatus', 'getConfig', 'getRepositoryCount']);
    const root = await mount('org_123');
    const denied = host(root, 'ScopeAccessDeniedScreen')[0];
    expect(denied?.props.title).toBe('Security Agent');
    expect(denied?.props.subtitle).toBe('Drain Labs');
  });

  it('keeps the header line while the membership list is still loading', async () => {
    // The name arrives with the shared membership list. Until then the header
    // keeps a placeholder subtitle rather than an empty line, so the body does
    // not move when the real name lands.
    heldProcedures = new Set(['list']);
    permissionData = {
      hasIntegration: true,
      hasPermissions: false,
      reauthorizeUrl: 'https://github.test/install',
    };
    const root = await mount('org_123');
    const header = host(root, 'ScreenHeader')[0];
    expect(header?.props.title).toBe('Security Agent');
    expect(header?.props.subtitle).toBe('Organization');
    releaseHeld?.();
  });
});

describe('ScopeEntryScreen repository count scoping', () => {
  it.each([
    [
      'dashboard',
      () => {
        configData.isEnabled = true;
      },
    ],
    [
      'connect-github',
      () => {
        permissionData = { hasIntegration: false, hasPermissions: false, reauthorizeUrl: null };
      },
    ],
    [
      'reauthorize',
      () => {
        permissionData = {
          hasIntegration: true,
          hasPermissions: false,
          reauthorizeUrl: 'https://github.test/install',
        };
      },
    ],
  ] as const)(
    'does not request the repository count on personal %s entry',
    async (_view, arrange) => {
      arrange();
      await mount('personal');
      expect(repositoryCountRequests()).toHaveLength(0);
    }
  );

  it('keeps loading the repository count on personal disabled-settings entry', async () => {
    const root = await mount('personal');
    expect(host(root, 'TabScreenScrollView')).toHaveLength(1);
    expect(repositoryCountRequests()).toHaveLength(1);
  });

  it('still requests the repository count on organization scope entry', async () => {
    configData.isEnabled = true;
    await mount('org_123');
    expect(repositoryCountRequests()).toHaveLength(1);
  });

  it('does not request the repository count on personal loading entry', async () => {
    const held = Promise.withResolvers<boolean>();
    configHold = held.promise;
    const root = await mount('personal');
    expect(host(root, 'DashboardLoadingView')).toHaveLength(1);
    expect(repositoryCountRequests()).toHaveLength(0);
    held.resolve(false);
    await advanceBy();
  });

  it('does not request the repository count on personal error entry', async () => {
    deniedProcedures = new Set(['getPermissionStatus', 'getConfig']);
    const root = await mount('personal');
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(1);
    expect(repositoryCountRequests()).toHaveLength(0);
  });

  it('switches the count gate when a mounted screen moves between scopes', async () => {
    configData.isEnabled = true;
    const root = await mount('personal', SwitchableScopeEntry);
    expect(host(root, 'DashboardScreen')).toHaveLength(1);
    expect(repositoryCountRequests()).toHaveLength(0);

    await switchMountedScope('org_123');
    expect(repositoryCountRequests()).toHaveLength(1);

    await switchMountedScope('personal');
    expect(repositoryCountRequests()).toHaveLength(1);
  });

  it('does not show a stale repository count denial after switching to personal scope', async () => {
    configData.isEnabled = true;
    deniedProcedures = new Set(['getRepositoryCount']);
    const root = await mount('org_123', SwitchableScopeEntry);
    expect(host(root, 'ScopeAccessDeniedScreen')).toHaveLength(1);

    await switchMountedScope('personal');
    expect(host(currentRoot(), 'ScopeAccessDeniedScreen')).toHaveLength(0);
    expect(host(currentRoot(), 'DashboardScreen')).toHaveLength(1);
  });
});

describe('ScopeEntryScreen dashboard first mount', () => {
  it('paints the enabled dashboard on the first mount with no entering animation above it', async () => {
    configData.isEnabled = true;
    const root = await mount('personal');
    const dashboard = host(root, 'DashboardScreen')[0];
    expect(dashboard).toBeDefined();

    // A Reanimated entering animation carries `initialValues: { opacity: 0 }`.
    // On an ancestor of the dashboard it starts the header and the whole body
    // at opacity 0, so a first mount whose entrance is dropped leaves the
    // screen blank while only the tab bar outside the screen paints.
    const ancestorsWithEntering: string[] = [];
    for (let node = dashboard?.parent ?? null; node; node = node.parent) {
      if ('entering' in node.props) {
        ancestorsWithEntering.push(String(node.type));
      }
    }
    expect(ancestorsWithEntering).toEqual([]);
    expect(host(root, 'Animated.View')).toHaveLength(0);
  });

  it('paints the dashboard frame, then the dashboard, on the first mount', async () => {
    configData.isEnabled = true;
    const held = Promise.withResolvers<boolean>();
    configHold = held.promise;

    const root = await mount('personal');
    // A pending config keeps the screen on the dashboard's own frame — the
    // header, its actions, the filter row and the tile slots — never on an
    // empty body or a placeholder the destination then moves.
    expect(host(root, 'DashboardLoadingView')).toHaveLength(1);
    expect(host(root, 'DashboardScreen')).toHaveLength(0);

    act(() => {
      held.resolve(true);
    });
    await advanceBy();
    await advanceBy();
    await advanceBy();

    expect(host(root, 'DashboardScreen')).toHaveLength(1);
    expect(host(root, 'DashboardLoadingView')).toHaveLength(0);
  });
});

describe('ScopeEntryScreen cached destination', () => {
  it('renders the enabled destination while the organization role read fails', async () => {
    // The config already names the destination; a failed role read only affects
    // which controls the screens behind it offer.
    configData.isEnabled = true;
    failingProcedures = new Set(['list']);
    const root = await mount('org_123');
    // The role read really failed; the cached config still names the
    // destination, so the dashboard renders beside that failure.
    expect(
      queryClient
        .getQueryCache()
        .findAll()
        .some(query => query.state.status === 'error')
    ).toBe(true);
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
    expect(host(root, 'DashboardScreen')).toHaveLength(1);
  });

  it('keeps the cached destination while connectivity pauses its reads', async () => {
    // A save on a flaky connection can land here with the config and GitHub
    // status reads paused. The cached config still renders the dashboard, and
    // the role read settles into its own failure, so the screen must not
    // report a load failure the user would read as a lost save.
    configData.isEnabled = true;
    onlineManager.setOnline(false);
    const trpc = createTRPCOptionsProxy<MobileRouter>({ client: trpcClient, queryClient });
    queryClient.setQueryData(
      trpc.organizations.securityAgent.getConfig.queryKey({ organizationId: 'org_123' }),
      configData
    );
    const root = await mount('org_123');
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
    expect(host(root, 'DashboardScreen')).toHaveLength(1);
  });

  it('keeps the load-error screen when the paused reads cannot name a destination', async () => {
    // No cached config: the setup gates genuinely need the config and GitHub
    // status reads, which pause here.
    onlineManager.setOnline(false);
    const root = await mount('personal');
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(1);
    expect(host(root, 'DashboardScreen')).toHaveLength(0);
  });
});

describe('ScopeEntryScreen organization access', () => {
  it('shows the no-access state instead of the setup when the organization denies access', async () => {
    // The organization still appears in the cached membership list — the state
    // the old build rendered as the personal first-run setup.
    permissionData = { hasIntegration: false, hasPermissions: false, reauthorizeUrl: null };
    deniedProcedures = new Set(['getPermissionStatus', 'getConfig', 'getRepositoryCount']);
    const root = await mount('org_123');
    expect(host(root, 'ScopeAccessDeniedScreen')).toHaveLength(1);
    expect(host(root, 'ScopeAccessDeniedScreen')[0]?.props.kind).toBe('denied');
    expect(host(root, 'SecurityAgentSetup')).toHaveLength(0);
    expect(host(root, 'DashboardScreen')).toHaveLength(0);
  });

  it('keeps cached organization data out of view when one of its queries is denied', async () => {
    const trpc = createTRPCOptionsProxy<MobileRouter>({ client: trpcClient, queryClient });
    queryClient.setQueryData(
      trpc.organizations.securityAgent.getConfig.queryKey({ organizationId: 'org_123' }),
      configData
    );
    queryClient.setQueryData(
      trpc.organizations.securityAgent.getPermissionStatus.queryKey({ organizationId: 'org_123' }),
      {
        hasIntegration: true,
        hasPermissions: true,
        integrationId: 'int_1',
        reauthorizeUrl: null,
        authInvalidAt: null,
        authInvalidReason: null,
      }
    );
    // Only the config read is denied; its cached value alone would render the
    // dashboard, so the denial has to outrank cached data.
    deniedProcedures = new Set(['getConfig']);
    const root = await mount('org_123');
    expect(host(root, 'ScopeAccessDeniedScreen')).toHaveLength(1);
    expect(host(root, 'DashboardScreen')).toHaveLength(0);
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
  });

  it('ignores a repository count denial on personal scope entry', async () => {
    configData.isEnabled = true;
    deniedProcedures = new Set(['getRepositoryCount']);
    const root = await mount('personal');
    expect(host(root, 'ScopeAccessDeniedScreen')).toHaveLength(0);
    expect(host(root, 'DashboardScreen')).toHaveLength(1);
    expect(repositoryCountRequests()).toHaveLength(0);
  });

  it('shows the no-access state when only the repository count query is denied', async () => {
    configData.isEnabled = true;
    deniedProcedures = new Set(['getRepositoryCount']);
    const root = await mount('org_123');
    expect(host(root, 'ScopeAccessDeniedScreen')).toHaveLength(1);
    expect(host(root, 'ScopeAccessDeniedScreen')[0]?.props.kind).toBe('denied');
    expect(host(root, 'DashboardScreen')).toHaveLength(0);
    expect(host(root, 'SecurityAgentSetup')).toHaveLength(0);
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
  });

  it('shows the organization landing again when Retry finds access restored', async () => {
    permissionData = { hasIntegration: true, hasPermissions: true, reauthorizeUrl: null };
    configData.isEnabled = true;
    deniedProcedures = new Set(['getPermissionStatus', 'getConfig', 'getRepositoryCount']);
    const root = await mount('org_123');
    expect(host(root, 'ScopeAccessDeniedScreen')).toHaveLength(1);

    deniedProcedures = new Set();
    sessionAuthRequired = false;
    const onRetry = host(root, 'ScopeAccessDeniedScreen')[0]?.props.onRetry as () => void;
    act(onRetry);
    await advanceBy();
    await advanceBy();
    await advanceBy();

    expect(host(root, 'ScopeAccessDeniedScreen')).toHaveLength(0);
    expect(host(root, 'DashboardScreen')).toHaveLength(1);
  });

  it('keeps the organization landing when the membership list does not contain it', async () => {
    // Access is decided by the organization's own queries. A list without the
    // organization is not a denial: a Kilo admin, or a parent owner opening a
    // child organization, is absent from it and still reaches the landing.
    roles = [];
    configData.isEnabled = true;
    const root = await mount('org_123');
    await advanceBy();
    expect(host(root, 'ScopeAccessDeniedScreen')).toHaveLength(0);
    expect(host(root, 'DashboardScreen')).toHaveLength(1);
  });

  it('keeps the load-error screen for the personal scope when its procedures fail', async () => {
    deniedProcedures = new Set(['getPermissionStatus', 'getConfig', 'getRepositoryCount']);
    const root = await mount('personal');
    expect(host(root, 'ScopeAccessDeniedScreen')).toHaveLength(0);
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(1);
  });

  it('treats a session-level unauthorized response as a load failure, not as lost access', async () => {
    sessionAuthRequired = true;
    deniedProcedures = new Set(['getPermissionStatus', 'getConfig', 'getRepositoryCount']);
    const root = await mount('org_123');
    expect(host(root, 'ScopeAccessDeniedScreen')).toHaveLength(0);
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(1);
  });
});

describe.each([
  ['standalone', SettingsOverviewScreen],
  ['inline', ScopeEntryScreen],
] as const)('%s settings readiness and access', (presentation, Screen) => {
  // An empty repository set keeps the picker reachable: the disabled switch is
  // refused without an effective repository, and the GitHub App grant is widened
  // from the picker, so hiding the row there stranded the page.
  it.each([
    ['selected', [], { repos: [], disabled: true, cta: true }],
    ['selected', [], { repos: [{ id: 1 }], disabled: true, cta: true }],
    ['selected', [1], { repos: [], disabled: false, cta: false }],
    ['all', [], { repos: [{ id: 1 }], disabled: false, cta: false }],
    ['all', [], { repos: [], disabled: true, cta: true }],
  ] as const)(
    'preserves setup controls for %s, selection %j and repositories %j',
    async (mode, selected, expected) => {
      configData.repositorySelectionMode = mode;
      configData.selectedRepositoryIds = [...selected];
      repositoriesData = [...expected.repos];
      onlineManager.setOnline(false);
      const root = await mount('personal', Screen);
      await retry(root);
      if (presentation === 'inline') {
        // The offline entry retry excludes the disabled repository count; the
        // mounted settings screen owns that read and resumes it once online.
        onlineManager.setOnline(true);
        await advanceBy();
      }
      expect(host(root, 'CenteredState')).toHaveLength(0);
      expect(host(root, 'TabScreenScrollView')).toHaveLength(1);
      expect(host(root, 'Switch')[0]?.props.value).toBe(false);
      expect(host(root, 'Switch')[0]?.props.disabled).toBe(expected.disabled);
      expect(
        host(root, 'Text').some(
          node =>
            node.props.children === 'Select at least one repository before enabling Security Agent.'
        )
      ).toBe(expected.disabled);
      expect(
        host(root, 'ConfigureRow').some(node => node.props.title === 'Select repositories')
      ).toBe(expected.cta);
    }
  );

  it.each(['member', 'absent'])(
    'keeps the %s organization role restricted after Retry',
    async role => {
      roles =
        role === 'absent'
          ? []
          : [{ organizationId: 'org_123', organizationName: 'Drain Labs', role }];
      onlineManager.setOnline(false);
      const root = await mount('org_123', Screen);
      await retry(root);
      expect(host(root, 'Switch')).toHaveLength(0);
      expect(host(root, 'ConfigureRow')).toHaveLength(0);
      expect(host(root, 'ScreenHeader')[0]?.props.headerRight).toBeNull();
      expect(host(root, 'Text').map(node => node.props.children)).toContain(
        'Security Agent is disabled. Only organization owners, admins, and billing managers can turn it on.'
      );
      expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
    }
  );

  it('recovers a settled organization capability failure without changing other queries or future fetching', async () => {
    onlineManager.setOnline(false);
    // The capability read comes through the hook that owns the shared options,
    // so it settles offline instead of pausing: the request runs and fails
    // without reaching the server.
    unreachableProcedures = new Set(['list']);
    const trpc = createTRPCOptionsProxy<MobileRouter>({ client: trpcClient, queryClient });
    const configKey = trpc.organizations.securityAgent.getConfig.queryKey({
      organizationId: 'org_123',
    });
    const other = trpc.securityAgent.getConfig.queryOptions();
    void (async () => {
      try {
        await queryClient.query(other);
      } catch {
        // Offline: this read keeps the paused fetch the assertions pin below.
      }
    })();
    queryClient.setQueryData(configKey, configData);
    const root = await mount('org_123', Screen);
    // The role read fails without pausing: the shared options run it past the
    // offline manager, so it settles into an error the screen can name.
    expect(queryClient.getQueryState(trpc.organizations.list.queryKey())).toMatchObject({
      status: 'error',
      fetchStatus: 'idle',
    });
    const error = host(root, 'PlatformErrorScreen')[0];
    // The inline entry shows its own load-failure surface, and a failed read
    // that never reached the server is the connection: the description names
    // it on the first screen. The standalone settings screen names the read.
    expect(error?.props.errorTitle).toBe(
      presentation === 'inline' ? 'Could not load Security Agent' : undefined
    );
    expect(error?.props.message ?? error?.props.errorTitle).toBe(
      presentation === 'inline' ? CONNECTION_COPY : 'Could not load permissions'
    );
    // The retry forces every failed read past the offline manager, so the role
    // read answers on this attempt.
    unreachableProcedures = new Set();
    await retry(root);
    expect(host(root, 'Switch')[0]?.props.disabled).toBe(false);
    expect(queryClient.getQueryState(other.queryKey)?.fetchStatus).toBe('paused');
    expect(onlineManager.isOnline()).toBe(false);
    act(() => {
      void queryClient.refetchQueries({ queryKey: configKey, exact: true });
    });
    await advanceBy();
    expect(queryClient.getQueryState(configKey)?.fetchStatus).toBe('paused');
  });
});

describe('ScopeEntryScreen retry recovery', () => {
  it('does not refetch the disabled repository count after personal GitHub setup', async () => {
    configData.isEnabled = true;
    permissionData = { hasIntegration: false, hasPermissions: false, reauthorizeUrl: null };
    const root = await mount('personal');
    expect(host(root, 'SecurityAgentSetup')).toHaveLength(1);
    expect(repositoryCountRequests()).toHaveLength(0);
    const requestCount = (procedure: string) =>
      transport.mock.calls.filter(([input]) => procedureFor(input) === procedure).length;
    const permissionRequests = requestCount('getPermissionStatus');
    const configRequests = requestCount('getConfig');

    permissionData = { hasIntegration: true, hasPermissions: true, reauthorizeUrl: null };
    const onConnected = host(root, 'SecurityAgentSetup')[0]?.props
      .onConnected as () => Promise<void>;
    await act(onConnected);
    await advanceBy();

    expect(requestCount('getPermissionStatus')).toBeGreaterThan(permissionRequests);
    expect(requestCount('getConfig')).toBeGreaterThan(configRequests);
    expect(host(root, 'DashboardScreen')).toHaveLength(1);
    expect(repositoryCountRequests()).toHaveLength(0);
  });

  it('does not refetch the disabled repository count when retrying personal entry', async () => {
    configData.isEnabled = true;
    deniedProcedures = new Set(['getConfig']);
    const root = await mount('personal');
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(1);
    expect(repositoryCountRequests()).toHaveLength(0);

    deniedProcedures = new Set();
    await retry(root);
    await advanceBy();
    await advanceBy();

    expect(host(root, 'DashboardScreen')).toHaveLength(1);
    expect(repositoryCountRequests()).toHaveLength(0);
  });

  it('shows progress while a retry runs and a fresh message when it fails again', async () => {
    unreachableProcedures = new Set(['getConfig']);
    const root = await mount('personal');
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(1);
    expect(host(root, 'PlatformErrorScreen')[0]?.props.message).toBe(CONNECTION_COPY);

    // Hold one refetch open so the in-flight attempt is observable.
    heldProcedures = new Set(['getConfig']);
    await retry(root);
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
    // An unanswered config cannot name its destination yet, so the retry shows
    // the dashboard's own frame.
    expect(host(root, 'DashboardLoadingView')).toHaveLength(1);

    releaseHeld?.();
    await advanceBy();
    await advanceBy();
    await advanceBy();

    expect(host(root, 'DashboardLoadingView')).toHaveLength(0);
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(1);
    expect(host(root, 'PlatformErrorScreen')[0]?.props.message).toBe(RETRY_FAILED_COPY);
  });

  it('keeps the server wording when a retry of a server failure fails again', async () => {
    // "Check your connection" is the wrong thing to tell a reader whose 500
    // came from the server, also one retry later.
    failingProcedures = new Set(['getConfig']);
    const root = await mount('personal');
    expect(host(root, 'PlatformErrorScreen')[0]?.props.variant).toBe('server');
    expect(
      transport.mock.calls.filter(([input]) => procedureFor(input) === 'getConfig')
    ).toHaveLength(1);

    await retry(root);
    await advanceBy();
    await advanceBy();

    // The retried read really ran and rejected, so the frame below is the
    // failed-retry frame and not the one the tap started from.
    expect(
      transport.mock.calls.filter(([input]) => procedureFor(input) === 'getConfig')
    ).toHaveLength(2);
    const error = host(root, 'PlatformErrorScreen')[0];
    expect(error?.props.variant).toBe('server');
    expect(error?.props.message).toBeUndefined();
  });

  it('leaves the error screen for the resolved destination when the retry succeeds', async () => {
    configData.isEnabled = true;
    failingProcedures = new Set(['getConfig']);
    const root = await mount('personal');
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(1);

    failingProcedures = new Set();
    await retry(root);
    await advanceBy();
    await advanceBy();

    expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
    expect(host(root, 'DashboardScreen')).toHaveLength(1);
  });

  it('refetches the GitHub status read that the entry error came from', async () => {
    configData.isEnabled = false;
    failingProcedures = new Set(['getPermissionStatus']);
    const root = await mount('personal');
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(1);

    failingProcedures = new Set();
    await retry(root);
    await advanceBy();
    await advanceBy();

    expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
    expect(
      transport.mock.calls.filter(([input]) => procedureFor(input) === 'getPermissionStatus')
    ).toHaveLength(2);
  });

  it.each(['personal', 'org_123'])(
    'opens the enabled destination while the GitHub status read fails for %s',
    async scope => {
      configData.isEnabled = true;
      failingProcedures = new Set(['getPermissionStatus']);
      const root = await mount(scope);
      expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
      expect(host(root, 'ScopeAccessDeniedScreen')).toHaveLength(0);
      expect(host(root, 'DashboardScreen')).toHaveLength(1);
    }
  );

  it('keeps the load-error screen when the GitHub status read fails and the scope is disabled', async () => {
    configData.isEnabled = false;
    failingProcedures = new Set(['getPermissionStatus']);
    const root = await mount('personal');
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(1);
    expect(host(root, 'DashboardScreen')).toHaveLength(0);
  });

  it('keeps a denied scope denied while the GitHub status read fails', async () => {
    deniedProcedures = new Set(['getPermissionStatus']);
    const root = await mount('org_123');
    expect(host(root, 'ScopeAccessDeniedScreen')).toHaveLength(1);
    expect(host(root, 'DashboardScreen')).toHaveLength(0);
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
  });
});

describe('ScopeEntryScreen load failure cause', () => {
  it.each([
    ['personal', 'getConfig'],
    ['personal', 'getPermissionStatus'],
    ['org_123', 'getConfig'],
    ['org_123', 'list'],
  ] as const)('names the connection on the first failure of %s / %s', async (scope, procedure) => {
    configData.isEnabled = false;
    unreachableProcedures = new Set([procedure]);
    const root = await mount(scope);

    const error = host(root, 'PlatformErrorScreen')[0];
    expect(error?.props.variant).toBe('offline');
    expect(error?.props.message).toBe(CONNECTION_COPY);
  });

  it('keeps the server wording on the first failure of a coded 500', async () => {
    failingProcedures = new Set(['getConfig']);
    const root = await mount('personal');

    const error = host(root, 'PlatformErrorScreen')[0];
    expect(error?.props.variant).toBe('server');
    expect(error?.props.message).toBeUndefined();
  });

  it('names the connection for reads paused by a confirmed-offline device', async () => {
    connectivity = 'offline';
    onlineManager.setOnline(false);
    const root = await mount('personal');

    const error = host(root, 'PlatformErrorScreen')[0];
    expect(error?.props.variant).toBe('offline');
    expect(error?.props.message).toBe(CONNECTION_COPY);
  });
});
