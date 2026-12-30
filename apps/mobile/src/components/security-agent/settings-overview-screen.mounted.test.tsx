/* eslint-disable max-lines -- the mounted settings states share one native test fixture. */
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { onlineManager, QueryClient } from '@tanstack/react-query';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { trpcClient, TRPCProvider } from '@/lib/trpc';
import { renderWithProviders } from '@/test/render-with-providers';
import { ScopeEntryScreen } from './scope-entry-screen';
import { SettingsOverviewScreen } from './settings-overview-screen';
import { securityConfigFixture } from './security-config.test-fixture';

const committedConnectivity = vi.hoisted(() => ({
  status: 'online' as 'online' | 'offline' | 'unknown',
}));
const transport = vi.hoisted(() =>
  vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
);
const failures = new Set<string>();
const gates = new Map<string, Promise<undefined>>();
let configData: Record<string, unknown> = {};
let repositoriesData: { id: number }[] = [];
let roles: { organizationId: string; role: string }[] = [];
let queryClient = new QueryClient();
let renderer: ReactTestRenderer | undefined = undefined;
let previousOnline = true;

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
// The hand-off helper imports the browser launcher and toast, which reach
// native modules this project cannot load; these states never open it.
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/lib/pr-review/connect-gate-platform', () => ({
  openAuthorizationAndWaitForReturn: vi.fn(),
  reportLateLaunchFailure: vi.fn(),
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  FadeIn: { duration: () => ({}) },
}));
vi.mock('@/components/security-agent/dashboard-screen', () => ({
  DashboardScreen: 'DashboardScreen',
  DashboardLoadingView: 'DashboardLoadingView',
}));
vi.mock('@/components/security-agent/security-agent-setup', () => ({
  SecurityAgentSetup: 'SecurityAgentSetup',
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('react-native', () => ({
  View: 'View',
  Switch: 'Switch',
  Text: 'Text',
  Pressable: 'Pressable',
  ActivityIndicator: 'ActivityIndicator',
  Platform: { OS: 'android' },
  I18nManager: { isRTL: false },
  useColorScheme: () => 'light',
}));
vi.mock('@rn-primitives/slot', () => ({ Text: 'Slot.Text' }));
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
  useCommittedConnectivityStatus: () => committedConnectivity.status,
}));
vi.mock('@/components/security-agent/audit-report-button', () => ({
  AuditReportButton: 'AuditReportButton',
}));
vi.mock('@/components/platform-error-screen', () => ({
  PlatformErrorScreen: 'PlatformErrorScreen',
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));

function host(root: ReactTestInstance, type: string) {
  return root.findAll(node => node.type === type);
}
function texts(root: ReactTestInstance) {
  return host(root, 'Text').map(node => node.props.children);
}
function procedureFor(input: RequestInfo | URL) {
  return new URL(input instanceof Request ? input.url : input).pathname.split('.').at(-1) ?? '';
}
async function advanceBy(ms = 10) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
async function retry(root: ReactTestInstance) {
  const onRetry = (host(root, 'PlatformErrorScreen')[0]?.props.onRetry ??
    host(root, 'Pressable').find(node => node.props.accessibilityLabel === 'Retry')?.props
      .onPress) as (() => void) | undefined;
  if (!onRetry) {
    throw new Error('Retry was not rendered');
  }
  act(onRetry);
  await advanceBy();
}
const denialCopy =
  'Security Agent is disabled. Only organization owners, admins, and billing managers can turn it on.';
const emptyCopy = 'Select at least one repository before enabling Security Agent.';
const failureCases = [
  ['personal', 'getConfig', 'Could not load Security Agent settings'],
  ['org_123', 'getConfig', 'Could not load Security Agent settings'],
  ['org_123', 'list', 'Could not load permissions'],
  ['personal', 'getRepositoryCount', 'Could not load repositories'],
  ['org_123', 'getRepositoryCount', 'Could not load repositories'],
  ['personal', 'getPermissionStatus', 'Could not load permissions'],
  ['org_123', 'getPermissionStatus', 'Could not load permissions'],
] as const;
const connectivityStates = ['online', 'offline'] as const;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: 3, gcTime: Infinity } } });
  committedConnectivity.status = 'online';
  configData = structuredClone(securityConfigFixture);
  repositoriesData = [{ id: 1 }];
  roles = [{ organizationId: 'org_123', role: 'owner' }];
  failures.clear();
  gates.clear();
  transport.mockReset().mockImplementation(async input => {
    const procedure = procedureFor(input);
    await gates.get(procedure);
    if (failures.has(procedure)) {
      throw new Error('Network request failed');
    }
    const data: Record<string, unknown> = {
      getPermissionStatus: { hasIntegration: true, hasPermissions: true },
      getConfig: configData,
      getRepositories: repositoriesData,
      getRepositoryCount: {
        count: repositoriesData.length,
        hasRepositories: repositoriesData.length > 0,
      },
      list: roles,
      mintHandoff: { path: '/app-shell/handoff?token=handoff-token' },
    };
    return Response.json({ result: { data: data[procedure] } });
  });
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  queryClient.clear();
  onlineManager.setOnline(previousOnline);
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe.each([
  ['standalone', SettingsOverviewScreen],
  ['inline', ScopeEntryScreen],
] as const)('%s settings real queries', (presentation, Screen) => {
  async function mount(scope = 'personal') {
    ({ renderer } = await renderWithProviders(
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <Screen scope={scope} />
      </TRPCProvider>,
      { queryClient }
    ));
    await advanceBy();
    return renderer.root;
  }

  it.each([
    ['personal', 'getRepositoryCount', 'Select repositories'],
    ['org_123', 'list', undefined],
  ] as const)(
    'keeps unresolved %s %s distinct from empty or denied',
    async (scope, procedure, cta) => {
      gates.set(procedure, Promise.withResolvers<undefined>().promise);
      const root = await mount(scope);
      expect(host(root, 'Skeleton').length).toBeGreaterThan(0);
      expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
      expect(texts(root)).not.toContain(emptyCopy);
      expect(texts(root)).not.toContain(denialCopy);
      expect(host(root, 'ConfigureRow')[0]?.props.title).toBe(cta);
    }
  );

  const cases = failureCases.filter(
    ([, procedure]) => presentation === 'inline' || procedure !== 'getPermissionStatus'
  );
  const enabledStates = presentation === 'inline' ? [false] : [false, true];
  it.each(cases.flatMap(testCase => enabledStates.map(enabled => [testCase, enabled] as const)))(
    'settles a failed %j attempt with enabled=%s and permits Retry',
    async ([scope, procedure, message], isEnabled) => {
      configData.repositorySelectionMode = 'selected';
      configData.isEnabled = isEnabled;
      configData.selectedRepositoryIds = [1];
      onlineManager.setOnline(false);
      failures.add(procedure);
      const response = Promise.withResolvers<undefined>();
      gates.set(procedure, response.promise);
      const root = await mount(scope);
      const personalInlineCount =
        presentation === 'inline' && scope === 'personal' && procedure === 'getRepositoryCount';
      await retry(root);
      if (personalInlineCount) {
        // Personal scope entry recovers the config first; the mounted settings
        // screen owns the count read and its retry.
        await retry(root);
      }
      if (procedure === 'getRepositoryCount') {
        const progress =
          presentation === 'inline' && !personalInlineCount ? 'Skeleton' : 'ActivityIndicator';
        expect(host(root, progress).length).toBeGreaterThan(0);
      } else if (presentation === 'inline') {
        // The entry screen replaces its failure page with a pending frame while
        // the retry runs, so the attempt is visible without a spinner. A retry
        // of the config read still leaves the destination unknown, so it paints
        // the dashboard's own frame; retrying a gate read already knows the
        // destination and keeps the neutral frame.
        const pending = procedure === 'getConfig' ? 'DashboardLoadingView' : 'Skeleton';
        expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
        expect(host(root, pending).length).toBeGreaterThan(0);
      } else {
        expect(host(root, 'PlatformErrorScreen')[0]?.props.isRetrying).toBe(true);
      }
      response.resolve(undefined);
      await advanceBy();
      const error = host(root, 'PlatformErrorScreen')[0];
      expect([error?.props.message, error?.props.errorTitle, ...texts(root)]).toContain(
        presentation === 'inline' && procedure !== 'getRepositoryCount'
          ? 'Could not load Security Agent'
          : message
      );
      const active = queryClient.getQueryCache().findAll({ type: 'active' });
      const requests = transport.mock.calls.length;
      await advanceBy(60_000);
      expect(transport.mock.calls).toHaveLength(requests);
      // A new child can pause background refetches of already cached data.
      expect(active.filter(query => query.state.status === 'error')).toMatchObject([
        { state: { fetchStatus: 'idle' } },
      ]);
      failures.clear();
      await retry(root);
      expect(host(root, 'Switch')[0]?.props.disabled).toBe(false);
      expect(host(root, 'CenteredState')).toHaveLength(0);
      expect(host(root, 'TabScreenScrollView')).toHaveLength(1);
      expect(active.every(query => query.state.status === 'success')).toBe(true);
      expect(onlineManager.isOnline()).toBe(false);
    }
  );

  it('queries the stored repository count without requesting the repository list', async () => {
    if (presentation !== 'standalone') {
      return;
    }
    await mount('personal');
    const procedures = transport.mock.calls.map(call => procedureFor(call[0]));
    expect(procedures).toContain('getRepositoryCount');
    expect(procedures).not.toContain('getRepositories');
  });

  const cachedCases = [
    ...cases,
    ['personal', 'all', 'Could not load Security Agent settings'],
    ['org_123', 'all', 'Could not load Security Agent settings'],
  ] as const;
  it.each(
    cachedCases.flatMap(([scope, procedure, message]) =>
      connectivityStates.map(connectivity => ({ scope, procedure, message, connectivity }))
    )
  )(
    'preserves cached $scope controls and Retry after failed $procedure recovery while confirmed $connectivity',
    async ({ scope, procedure, message, connectivity }) => {
      committedConnectivity.status = connectivity;
      const root = await mount(scope);
      failures.add('getRepositoryCount');
      act(() => {
        void queryClient.refetchQueries({ type: 'active' });
      });
      await advanceBy(10_000);
      expect(host(root, 'Switch')[0]?.props.disabled).toBe(false);
      const retryButton = root.findByProps({ role: 'button', accessibilityLabel: 'Retry' });
      expect(retryButton.props).toMatchObject({ role: 'button', accessibilityLabel: 'Retry' });
      expect(retryButton.props.className).toContain('min-h-[44px]');
      expect(retryButton.props.className).toContain('min-w-11');
      onlineManager.setOnline(false);
      failures.clear();
      const response = Promise.withResolvers<undefined>();
      const failedProcedures =
        procedure === 'all'
          ? ['getConfig', 'getPermissionStatus', 'getRepositoryCount', 'list']
          : [procedure];
      for (const failed of failedProcedures) {
        failures.add(failed);
        gates.set(failed, response.promise);
      }
      await retry(root);
      expect(host(root, 'Switch')[0]?.props.disabled).toBe(false);
      expect(root.findByProps({ role: 'button', accessibilityLabel: 'Retry' })).toBe(retryButton);
      expect(retryButton.props.disabled).toBe(true);
      expect(retryButton.props.accessibilityState).toEqual({ disabled: true, busy: true });
      expect(host(root, 'ActivityIndicator')).toHaveLength(1);
      response.resolve(undefined);
      await advanceBy();
      expect(host(root, 'Switch')[0]?.props.disabled).toBe(false);
      expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
      expect(root.findByProps({ role: 'button', accessibilityLabel: 'Retry' })).toBe(retryButton);
      expect(retryButton.props.disabled).toBe(false);
      expect(retryButton.props.accessibilityState).toEqual({ disabled: false, busy: false });
      const status = host(root, 'Text').find(node => node.props.children === message);
      expect(status?.props.accessibilityLiveRegion).toBe('polite');
      const active = queryClient.getQueryCache().findAll({ type: 'active' });
      expect(active.every(query => query.state.fetchStatus === 'idle')).toBe(true);
      failures.clear();
      await retry(root);
      expect(host(root, 'Switch')[0]?.props.disabled).toBe(false);
      expect(texts(root)).not.toContain(message);
      expect(
        host(root, 'Pressable').filter(node => node.props.accessibilityLabel === 'Retry')
      ).toHaveLength(0);
      expect(active.every(query => query.state.status === 'success')).toBe(true);
      expect(onlineManager.isOnline()).toBe(false);
    }
  );

  it.each(['personal', 'org_123'])('keeps an uncached %s unknown boot silent', async scope => {
    onlineManager.setOnline(false);
    committedConnectivity.status = 'unknown';
    const root = await mount(scope);
    const pending = presentation === 'inline' ? 'DashboardLoadingView' : 'Skeleton';
    expect(host(root, pending).length).toBeGreaterThan(0);
    expect(host(root, 'PlatformErrorScreen')).toHaveLength(0);
    expect(host(root, 'SecurityAgentSetup')).toHaveLength(0);
    expect(host(root, 'Switch')).toHaveLength(0);
    expect(texts(root)).not.toContain(denialCopy);
  });

  // The settings card is a control surface, not an empty state: it must scroll
  // from the top like the Account settings list, not float in the middle of the
  // screen (explorer security-agent-settings, 2026-09-20). CenteredState is the
  // component that vertically centres a fitting body, so its absence is the
  // proof the void above the card is gone.
  it.each(['personal', 'org_123'])(
    'top-aligns the disabled settings body instead of centring it (%s)',
    async scope => {
      configData.isEnabled = false;
      configData.repositorySelectionMode = 'selected';
      configData.selectedRepositoryIds = [];
      const root = await mount(scope);
      expect(host(root, 'TabScreenScrollView')).toHaveLength(1);
      expect(host(root, 'CenteredState')).toHaveLength(0);
      expect(host(root, 'Switch')[0]?.props.value).toBe(false);
      expect(
        host(root, 'ConfigureRow').some(node => node.props.title === 'Select repositories')
      ).toBe(true);
    }
  );

  // A disabled agent whose GitHub App grant holds nothing accessible has no
  // repository to select, and the enable rule (an effective repository) leaves
  // the switch disabled. The picker stays the only route to widening the grant,
  // so the CTA must survive the settled-empty repository list — hiding it there
  // stranded the page with nothing to press and no way back on.
  it.each(['all', 'selected'] as const)(
    'offers the repository picker with an empty grant in %s mode',
    async mode => {
      configData.isEnabled = false;
      configData.repositorySelectionMode = mode;
      configData.selectedRepositoryIds = [];
      repositoriesData = [];
      const root = await mount('personal');
      expect(host(root, 'Switch')[0]?.props.value).toBe(false);
      expect(host(root, 'Switch')[0]?.props.disabled).toBe(true);
      expect(texts(root)).toContain(emptyCopy);
      const cta = host(root, 'ConfigureRow').find(
        node => node.props.title === 'Select repositories'
      );
      // The empty list makes "choose which repositories to monitor" untrue, so
      // the row names the step that actually unblocks it.
      expect(cta?.props.subtitle).toBe('Grant the Kilo GitHub App access to repositories.');
    }
  );

  // The row only carries a subtitle for the settled empty grant, where it names
  // the step that unblocks the switch. With a repository accessible the row
  // stays the action alone: a saved count would always read zero, and the
  // status line above already states the state.
  it('keeps the row subtitle off once a repository is accessible', async () => {
    configData.isEnabled = false;
    configData.repositorySelectionMode = 'selected';
    configData.selectedRepositoryIds = [];
    const root = await mount('personal');
    const cta = host(root, 'ConfigureRow').find(node => node.props.title === 'Select repositories');
    expect(cta?.props.subtitle).toBeUndefined();
  });

  it('hides the picker CTA from a reader who cannot manage the agent', async () => {
    roles = [{ organizationId: 'org_123', role: 'member' }];
    configData.isEnabled = false;
    repositoriesData = [];
    const root = await mount('org_123');
    expect(texts(root)).toContain(denialCopy);
    expect(
      host(root, 'ConfigureRow').some(node => node.props.title === 'Select repositories')
    ).toBe(false);
  });

  it('hides the picker CTA once the agent is enabled', async () => {
    configData.isEnabled = true;
    const root = await mount('personal');
    expect(
      host(root, 'ConfigureRow').some(node => node.props.title === 'Select repositories')
    ).toBe(false);
    if (presentation === 'standalone') {
      // The enabled settings page lists the repositories row instead; the
      // inline presentation hands the enabled scope to the dashboard.
      expect(host(root, 'ConfigureRow').some(node => node.props.title === 'Repositories')).toBe(
        true
      );
    }
  });

  // The Repositories row's subtitle is a claim about the GitHub App grant, so a
  // settled empty grant must not make it: the repositories screen one tap away
  // answers this state with its own no-repositories empty state, and the two
  // readings must not disagree.
  it('names an empty repository grant in the Repositories row', async () => {
    if (presentation !== 'standalone') {
      return;
    }
    configData.isEnabled = true;
    configData.repositorySelectionMode = 'all';
    repositoriesData = [];
    const root = await mount('personal');
    const row = host(root, 'ConfigureRow').find(node => node.props.title === 'Repositories');
    expect(row?.props.subtitle).toBe('No repositories');
  });

  // An older build can receive a newer analysis mode than its label table
  // knows; the row must fall back to the raw server value rather than an
  // undefined translation key.
  it('renders an unknown analysis mode verbatim', async () => {
    if (presentation !== 'standalone') {
      return;
    }
    configData.isEnabled = true;
    configData.analysisMode = 'future-mode';
    const root = await mount('personal');
    const row = host(root, 'ConfigureRow').find(node => node.props.title === 'Models & analysis');
    expect(row?.props.subtitle).toBe('future-mode analysis');
  });

  it('localizes a known analysis mode', async () => {
    if (presentation !== 'standalone') {
      return;
    }
    configData.isEnabled = true;
    configData.analysisMode = 'deep';
    const root = await mount('personal');
    const row = host(root, 'ConfigureRow').find(node => node.props.title === 'Models & analysis');
    expect(row?.props.subtitle).toBe('Deep analysis');
  });

  it('keeps the all-repositories subtitle for a grant that holds repositories', async () => {
    if (presentation !== 'standalone') {
      return;
    }
    configData.isEnabled = true;
    configData.repositorySelectionMode = 'all';
    const root = await mount('personal');
    const row = host(root, 'ConfigureRow').find(node => node.props.title === 'Repositories');
    expect(row?.props.subtitle).toBe('All repositories');
  });

  // A read in flight is not a proven empty grant: an empty label there would
  // replace the truthful one on every first paint.
  it('keeps the all-repositories subtitle while the count is still loading', async () => {
    if (presentation !== 'standalone') {
      return;
    }
    configData.isEnabled = true;
    configData.repositorySelectionMode = 'all';
    gates.set('getRepositoryCount', Promise.withResolvers<undefined>().promise);
    const root = await mount('personal');
    const row = host(root, 'ConfigureRow').find(node => node.props.title === 'Repositories');
    expect(row?.props.subtitle).toBe('All repositories');
  });

  // The same holds for a failed read: a stale or absent count proves nothing.
  it('keeps the all-repositories subtitle after the count read fails', async () => {
    if (presentation !== 'standalone') {
      return;
    }
    configData.isEnabled = true;
    configData.repositorySelectionMode = 'all';
    failures.add('getRepositoryCount');
    const root = await mount('personal');
    await advanceBy(60_000);
    expect(texts(root)).toContain('Could not load repositories');
    const row = host(root, 'ConfigureRow').find(node => node.props.title === 'Repositories');
    expect(row?.props.subtitle).toBe('All repositories');
  });

  // The header is not part of the body's loading state: a ⋯ that appeared only
  // once the queries answered changed the header between the two states.
  it('keeps the header action while the settings load', async () => {
    gates.set('getConfig', Promise.withResolvers<undefined>().promise);
    const root = await mount('personal');
    if (presentation !== 'standalone') {
      return;
    }
    expect(host(root, 'Skeleton').length).toBeGreaterThan(0);
    expect(host(root, 'Switch')).toHaveLength(0);
    const header = host(root, 'ScreenHeader');
    expect(header).toHaveLength(1);
    expect((header[0]?.props.headerRight as { type?: unknown } | undefined)?.type).toBe(
      'AuditReportButton'
    );
  });
});
