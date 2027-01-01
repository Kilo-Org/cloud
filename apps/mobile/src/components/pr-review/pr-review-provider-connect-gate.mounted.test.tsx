/* eslint-disable max-lines -- one harness mounts the provider gate for every role and connect state; the copy and action assertions share its mocks. */
import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, TestRenderer } from '@/test/renderer';
import { useResolvedGitLabInstanceUrl } from '@/lib/pr-review/provider-pr-ref';
import { PrReviewConnectGate } from './pr-review-connect-gate';
import { PrReviewOverviewSkeleton } from './pr-review-overview-skeleton';

// Mutable so each test publishes the provider scope the layout would carry.
const scopeState = vi.hoisted(() => ({
  value: null as { ref: unknown } | null,
}));
// Mutable so each test answers the provider status and the memberships list.
const queryState = vi.hoisted(
  (): {
    status: Record<string, unknown>;
    memberships?: { organizationId: string }[];
    membershipsError?: boolean;
  } => ({
    status: { connected: false, revoked: false },
    memberships: undefined,
    membershipsError: false,
  })
);
// Mutable so each test answers the caller's organization role. The default is
// a plain member: the tests that expect the Connect CTA raise it to a billing
// role explicitly.
type MockPermission =
  | { status: 'loading' }
  | { status: 'error'; refetch: () => void; isRetrying: boolean }
  | { status: 'ready'; canEdit: boolean; canManage: boolean };
const permissionState = vi.hoisted((): { value: MockPermission } => ({
  value: { status: 'ready', canEdit: false, canManage: false },
}));
vi.mock('@/lib/hooks/use-reviewer-permission', () => ({
  useReviewerPermission: () => permissionState.value,
}));
// Mutable so each test answers the restored account selection. The layout and
// the gate read the same context, so they agree on when it has landed.
const organizationState = vi.hoisted(() => ({
  value: {
    organizationId: 'org-1' as string | null,
    isLoaded: true,
    error: null as 'restore' | 'save' | null,
  },
}));
// Records each queryOptions call's `enabled` flag, tagged by its procedure so
// tests can assert which status reads are active in each gate state.
const queryEnabledState = vi.hoisted(() => ({
  values: [] as { query: string; enabled: boolean }[],
}));
// Mutable so a test can present a form-sheet route and keep the review subtree
// mounted across a status change.
const segmentsState = vi.hoisted(() => ({
  value: ['(app)', 'pr-review', 'gitlab', 'group', 'repo', '3'] as string[],
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => organizationState.value,
}));
vi.mock('@/lib/pr-review/provider-pr-ref', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useProviderPrScopeOrNull: () => scopeState.value,
  };
});
vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => ({
    data: queryState.memberships,
    isError: queryState.membershipsError === true,
  }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options?: { __query?: string; enabled?: boolean }) => {
    if (options?.__query) {
      queryEnabledState.values.push({ query: options.__query, enabled: options.enabled === true });
    }
    return {
      data: queryState.status,
      isPending: false,
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    };
  },
  useMutation: () => ({ mutateAsync: vi.fn(), isError: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubApps: {
      getUserAuthorization: { queryOptions: () => ({}), queryKey: () => [] },
      connectUserAuthorization: { mutationOptions: () => ({}) },
    },
    organizations: {
      reviewAgent: {
        getGitLabStatus: { queryOptions: () => ({ __query: 'organizations.getGitLabStatus' }) },
        getBitbucketReadiness: {
          queryOptions: () => ({ __query: 'organizations.getBitbucketReadiness' }),
        },
      },
    },
    personalReviewAgent: {
      getGitLabStatus: {
        queryOptions: () => ({ __query: 'personalReviewAgent.getGitLabStatus' }),
      },
    },
  }),
}));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://web.example' }));
const router = vi.hoisted(() => ({ dismissTo: vi.fn() }));
vi.mock('expo-router', () => ({
  useSegments: () => segmentsState.value,
  usePathname: () => '/pr-review/gitlab/group/repo/3',
  useRouter: () => router,
  useFocusEffect: (effect: () => undefined | (() => void)) => {
    React.useEffect(effect, [effect]);
  },
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useMutedDisabledInk: () => '#FFFFFF',
  useThemeColors: () => ({ mutedForeground: '#6F6A61', primaryForeground: '#FFFFFF' }),
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('expo-web-browser', () => ({
  openAuthSessionAsync: vi.fn(),
  openBrowserAsync: vi.fn(),
  WebBrowserResultType: { OPENED: 'opened', DISMISS: 'dismiss', CANCEL: 'cancel' },
}));
vi.mock('@/components/ui/icons', () => ({
  GitMerge: 'GitMerge',
  PlugZap: 'PlugZap',
  RefreshCcw: 'RefreshCcw',
  ShieldAlert: 'ShieldAlert',
}));
vi.mock('@/components/icons/github-icon', () => ({ GitHubIcon: 'GitHubIcon' }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/empty-state', () => ({
  StateAction: ({
    label,
    icon: Icon,
    onPress,
    disabled,
    loading,
  }: {
    label: string;
    icon: React.ElementType;
    onPress: () => void;
    disabled?: boolean;
    loading?: boolean;
  }) =>
    React.createElement(
      'StateAction',
      { label, onPress, disabled, loading },
      loading === true ? React.createElement('ActivityIndicator') : React.createElement(Icon, {}),
      React.createElement('Text', null, label)
    ),
  EmptyState: (props: {
    title?: React.ReactNode;
    description?: React.ReactNode;
    action?: React.ReactNode;
  }) => React.createElement('EmptyState', props, props.title, props.description, props.action),
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/pr-review/pr-review-context-line', () => ({
  PrReviewContextLine: 'PrReviewContextLine',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
// The gate's pending body is the detail screen's frame: the real skeleton over a
// stubbed scroller keeps the assertion on the gate's own choice of body.
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('react-native', () => ({
  AppState: { addEventListener: vi.fn() },
  BackHandler: { addEventListener: () => ({ remove: vi.fn() }) },
  Platform: { OS: 'android' },
  useColorScheme: () => 'light',
  View: 'View',
}));

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;

function mount(platform: 'gitlab' | 'bitbucket', organizationId: string | null = null) {
  act(() => {
    mounted = TestRenderer.create(
      <PrReviewConnectGate platform={platform} organizationId={organizationId}>
        {React.createElement('ReviewContent')}
      </PrReviewConnectGate>
    );
  });
  if (!mounted) {
    throw new Error('gate did not mount');
  }
  return mounted;
}

/** Every string the gate rendered, so a test can assert on the visible copy. */
function renderedText(renderer: TestRenderer.ReactTestRenderer): string {
  return renderer.root
    .findAllByType('Text')
    .flatMap(node => node.children.filter(child => typeof child === 'string'))
    .join(' ');
}

/** The most recent `enabled` flag passed to one procedure's status query. */
function lastQueryEnabled(query: string): boolean {
  const calls = queryEnabledState.values.filter(call => call.query === query);
  const last = calls.at(-1);
  if (!last) {
    throw new Error(`no query recorded for ${query}`);
  }
  return last.enabled;
}

beforeEach(() => {
  vi.resetAllMocks();
  scopeState.value = null;
  queryState.status = { connected: false, revoked: false };
  queryState.memberships = undefined;
  queryState.membershipsError = false;
  permissionState.value = { status: 'ready', canEdit: false, canManage: false };
  organizationState.value = { organizationId: 'org-1', isLoaded: true, error: null };
  queryEnabledState.values = [];
  segmentsState.value = ['(app)', 'pr-review', 'gitlab', 'group', 'repo', '3'];
});

describe('provider gate instance hint', () => {
  it('passes a self-managed GitLab instance hint to the context line', () => {
    scopeState.value = {
      ref: {
        platform: 'gitlab',
        projectPath: 'group/repo',
        mrIid: 3,
        instanceHint: 'https://gitlab.example.com',
      },
    };
    const renderer = mount('gitlab');
    expect(renderer.root.findByType('PrReviewContextLine').props.instanceHint).toBe(
      'https://gitlab.example.com'
    );
  });

  it('passes no instance hint for gitlab.com or a missing hint', () => {
    scopeState.value = {
      ref: {
        platform: 'gitlab',
        projectPath: 'group/repo',
        mrIid: 3,
        instanceHint: 'https://gitlab.com',
      },
    };
    const hinted = mount('gitlab');
    expect(hinted.root.findByType('PrReviewContextLine').props.instanceHint).toBeUndefined();

    scopeState.value = { ref: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 3 } };
    const bare = mount('gitlab');
    expect(bare.root.findByType('PrReviewContextLine').props.instanceHint).toBeUndefined();
  });
});

describe('organization GitLab reconnect state', () => {
  it('offers re-authorization when the organization connection cannot be used', () => {
    permissionState.value = { status: 'ready', canEdit: true, canManage: true };
    queryState.status = { connected: false, reconnectRequired: true };
    const renderer = mount('gitlab', 'org-1');
    expect(renderer.root.findByType('EmptyState').props.title).toBe('GitLab connection expired');
    expect(renderedText(renderer)).toContain(
      "Re-check your connection — you'll be prompted to reconnect if needed."
    );
    // The title above already names the provider, so the description never
    // restates the expiry.
    expect(renderedText(renderer)).not.toContain('no longer valid');
    // The CTA is the integration-page action and names the reconnection: the
    // account already authorized this provider once, so the button does not
    // ask for a first-time connect.
    expect(renderedText(renderer)).toContain('Reconnect GitLab');
    expect(renderedText(renderer)).not.toContain('Connect GitLab');
  });

  it('names the roles that can reconnect instead of offering a refused action', () => {
    // A plain member cannot complete the organization page's re-authorization:
    // the server restricts replacing an existing integration to billing roles.
    queryState.status = { connected: false, reconnectRequired: true };
    const renderer = mount('gitlab', 'org-1');
    expect(renderer.root.findByType('EmptyState').props.title).toBe('GitLab connection expired');
    expect(renderedText(renderer)).toContain(
      'Ask an organization owner, admin, or billing manager to reconnect it.'
    );
    // The description below the expiry title names who can act and must not
    // restate the expiry or claim the provider was never connected.
    expect(renderedText(renderer)).not.toContain("GitLab isn't connected");
    expect(renderedText(renderer)).not.toContain('Connect GitLab');
    expect(renderer.root.findAllByType('StateAction')).toHaveLength(0);
  });

  it('keeps the first-time connect copy for an organization with no connection', () => {
    queryState.status = { connected: false, reconnectRequired: false };
    const renderer = mount('gitlab', 'org-1');
    expect(renderer.root.findByType('EmptyState').props.title).toBe('Connect GitLab');
    expect(renderedText(renderer)).not.toContain('GitLab connection expired');
  });

  it('names the roles that can connect instead of offering a member an action', () => {
    // Every organization GitLab connect requires a billing role, a first
    // connect included, so a member cannot complete the integration page's
    // action and the gate names who can instead of offering it.
    queryState.status = { connected: false, reconnectRequired: false };
    const renderer = mount('gitlab', 'org-1');
    expect(renderedText(renderer)).toContain(
      'Only organization owners, admins, and billing managers can connect it.'
    );
    // The title names the provider the state is about; the copy that explains
    // why there is nothing to press is the description above.
    expect(renderer.root.findByType('EmptyState').props.title).toBe('Connect GitLab');
    // The reader never had a connection, so no line claims an expired one, and
    // no control offers the action the role cannot complete.
    expect(renderedText(renderer)).not.toContain('GitLab connection expired');
    expect(renderer.root.findAllByType('StateAction')).toHaveLength(0);
  });

  it('waits for the restored selection instead of painting the personal scope', () => {
    // Before the stored selection lands the layout passes a null organization,
    // so the gate would show the personal Connect screen and then repaint the
    // organization's — a visible jump on the same route.
    organizationState.value = { organizationId: null, isLoaded: false, error: null };
    const renderer = mount('gitlab', null);
    expect(renderer.root.findAllByType(PrReviewOverviewSkeleton)).toHaveLength(1);
    expect(renderer.root.findAllByType('ActivityIndicator')).toHaveLength(0);
    expect(renderer.root.findAllByType('EmptyState')).toHaveLength(0);
  });

  it('settles when the selection restore failed, which never reports isLoaded', () => {
    // The provider publishes `error: 'restore'` and leaves `isLoaded` false, so
    // waiting on that flag alone would spin for good.
    organizationState.value = { organizationId: null, isLoaded: false, error: 'restore' };
    const renderer = mount('gitlab', null);
    expect(renderer.root.findByType('EmptyState')).toBeDefined();
    expect(renderer.root.findAllByType('ActivityIndicator')).toHaveLength(0);
  });

  it('keeps the personal GitLab status query disabled before settlement', () => {
    organizationState.value = { organizationId: null, isLoaded: false, error: null };
    mount('gitlab', null);
    expect(lastQueryEnabled('personalReviewAgent.getGitLabStatus')).toBe(false);
    expect(lastQueryEnabled('organizations.getGitLabStatus')).toBe(false);
  });

  it('enables the personal GitLab status query once the selection is loaded', () => {
    organizationState.value = { organizationId: null, isLoaded: true, error: null };
    mount('gitlab', null);
    expect(lastQueryEnabled('personalReviewAgent.getGitLabStatus')).toBe(true);
    expect(lastQueryEnabled('organizations.getGitLabStatus')).toBe(false);
  });

  it('enables the personal GitLab status query when the restore failed', () => {
    organizationState.value = { organizationId: null, isLoaded: false, error: 'restore' };
    mount('gitlab', null);
    expect(lastQueryEnabled('personalReviewAgent.getGitLabStatus')).toBe(true);
    expect(lastQueryEnabled('organizations.getGitLabStatus')).toBe(false);
  });

  it('keeps the personal GitLab status query disabled for Bitbucket', () => {
    organizationState.value = { organizationId: null, isLoaded: true, error: null };
    mount('bitbucket', null);
    expect(lastQueryEnabled('personalReviewAgent.getGitLabStatus')).toBe(false);
    expect(lastQueryEnabled('organizations.getBitbucketReadiness')).toBe(false);
  });

  it('treats a blank organization as the personal scope', () => {
    organizationState.value = { organizationId: null, isLoaded: true, error: null };
    mount('gitlab', '');
    expect(lastQueryEnabled('personalReviewAgent.getGitLabStatus')).toBe(true);
    expect(lastQueryEnabled('organizations.getGitLabStatus')).toBe(false);
  });

  it('keeps Bitbucket readiness disabled for a blank organization scope', () => {
    organizationState.value = { organizationId: null, isLoaded: true, error: null };
    mount('bitbucket', '');
    expect(lastQueryEnabled('organizations.getBitbucketReadiness')).toBe(false);
  });

  it('returns to loading while a new account selection is restored', () => {
    // An account switch clears the previous selection and reports the new one
    // as unrestored; the gate must wait for it instead of keeping the previous
    // account's resolved scope on screen.
    queryState.status = { connected: false, reconnectRequired: true };
    const renderer = mount('gitlab', 'org-1');
    expect(renderer.root.findByType('EmptyState').props.title).toBe('GitLab connection expired');

    organizationState.value = { organizationId: null, isLoaded: false, error: null };
    act(() => {
      renderer.update(
        <PrReviewConnectGate platform="gitlab" organizationId={null}>
          {React.createElement('ReviewContent')}
        </PrReviewConnectGate>
      );
    });
    expect(renderer.root.findAllByType(PrReviewOverviewSkeleton)).toHaveLength(1);
    expect(renderer.root.findAllByType('EmptyState')).toHaveLength(0);

    organizationState.value = { organizationId: 'org-2', isLoaded: true, error: null };
    act(() => {
      renderer.update(
        <PrReviewConnectGate platform="gitlab" organizationId="org-2">
          {React.createElement('ReviewContent')}
        </PrReviewConnectGate>
      );
    });
    expect(renderer.root.findByType('EmptyState').props.title).toBe('GitLab connection expired');
  });

  it.each<[string, MockPermission]>([
    ['loading', { status: 'loading' }],
    ['failed', { status: 'error', refetch: () => undefined, isRetrying: false }],
  ])('keeps the Connect action while the role read is %s', (_case, permission) => {
    // The provider procedures stay server-authorized, so an unsettled
    // membership read must not strand the reader without an action.
    permissionState.value = permission;
    queryState.status = { connected: false, reconnectRequired: true };
    const renderer = mount('gitlab', 'org-1');
    expect(renderer.root.findAllByType('StateAction')).toHaveLength(1);
  });
});

describe('resolved GitLab instance context', () => {
  it('publishes the connected GitLab instance URL to the review subtree', () => {
    scopeState.value = {
      ref: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 3 },
    };
    queryState.status = {
      connected: true,
      revoked: false,
      integration: { instanceUrl: 'https://gitlab.example.com' },
    };
    const seen: (string | null)[] = [];
    function Probe() {
      seen.push(useResolvedGitLabInstanceUrl());
      return React.createElement('Probe');
    }
    act(() => {
      mounted = TestRenderer.create(
        <PrReviewConnectGate platform="gitlab" organizationId="org-1">
          <Probe />
        </PrReviewConnectGate>
      );
    });
    expect(seen.at(-1)).toBe('https://gitlab.example.com');
  });

  it('publishes null while the selection is unrestored or the connection is gone', () => {
    segmentsState.value = ['(app)', 'pr-review', 'gitlab', 'group', 'repo', '3', 'review-submit'];
    scopeState.value = {
      ref: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 3 },
    };
    queryState.status = {
      connected: true,
      revoked: false,
      integration: { instanceUrl: 'https://gitlab.example.com' },
    };
    const seen: (string | null)[] = [];
    function Probe() {
      seen.push(useResolvedGitLabInstanceUrl());
      return React.createElement('Probe');
    }
    act(() => {
      mounted = TestRenderer.create(
        <PrReviewConnectGate platform="gitlab" organizationId="org-1">
          <Probe />
        </PrReviewConnectGate>
      );
    });
    expect(seen.at(-1)).toBe('https://gitlab.example.com');

    organizationState.value = { organizationId: null, isLoaded: false, error: null };
    act(() => {
      mounted?.update(
        <PrReviewConnectGate platform="gitlab" organizationId={null}>
          <Probe />
        </PrReviewConnectGate>
      );
    });
    expect(seen.at(-1)).toBeNull();

    organizationState.value = { organizationId: 'org-1', isLoaded: true, error: null };
    queryState.status = { connected: false, revoked: false };
    act(() => {
      mounted?.update(
        <PrReviewConnectGate platform="gitlab" organizationId="org-1">
          <Probe />
        </PrReviewConnectGate>
      );
    });
    expect(seen.at(-1)).toBeNull();
  });

  it('never publishes a GitLab instance URL for Bitbucket', () => {
    queryState.status = {
      connected: true,
      revoked: false,
      integration: { instanceUrl: 'https://gitlab.example.com' },
    };
    const seen: (string | null)[] = [];
    function Probe() {
      seen.push(useResolvedGitLabInstanceUrl());
      return React.createElement('Probe');
    }
    act(() => {
      mounted = TestRenderer.create(
        <PrReviewConnectGate platform="bitbucket" organizationId="org-1">
          <Probe />
        </PrReviewConnectGate>
      );
    });
    expect(seen.at(-1)).toBeNull();
  });
});

describe('organization Bitbucket connect state', () => {
  it('names the roles that can connect instead of offering a refused action', () => {
    // Every organization Bitbucket connect is a billing-role procedure.
    queryState.status = { connected: false };
    const renderer = mount('bitbucket', 'org-1');
    expect(renderer.root.findByType('EmptyState').props.title).toBe('Bitbucket not connected');
    // The line names the roles and the step left to them, so it reads from the
    // catalog rather than a literal the copy can drift away from.
    expect(renderedText(renderer)).toContain(
      i18n.t('prReview.connect.bitbucketAdminOnlyDescription')
    );
    // The title states the absence, so the line below names only the roles and
    // never repeats it.
    expect(renderedText(renderer)).not.toContain("Bitbucket isn't connected");
    expect(renderer.root.findAllByType('StateAction')).toHaveLength(0);
  });

  it('keeps the Connect action for a billing role', () => {
    permissionState.value = { status: 'ready', canEdit: true, canManage: true };
    queryState.status = { connected: false };
    const renderer = mount('bitbucket', 'org-1');
    expect(renderedText(renderer)).toContain('Connect Bitbucket');
    expect(renderer.root.findAllByType('StateAction')).toHaveLength(1);
  });
});

describe('Bitbucket org-only guidance', () => {
  const SWITCH_COPY = 'Switch the account above to an organization';
  const NO_ORGANIZATION_COPY = 'This account has no organizations yet';

  it('points at the account switch when the reader has an organization', () => {
    queryState.memberships = [{ organizationId: 'org-1' }];
    const renderer = mount('bitbucket');
    expect(renderedText(renderer)).toContain(SWITCH_COPY);
    expect(renderedText(renderer)).not.toContain(NO_ORGANIZATION_COPY);
  });

  it('says no organization is available when the reader has none', () => {
    queryState.memberships = [];
    const renderer = mount('bitbucket');
    expect(renderedText(renderer)).toContain(NO_ORGANIZATION_COPY);
    expect(renderedText(renderer)).not.toContain(SWITCH_COPY);
  });

  it('keeps the switch guidance while the memberships list is unresolved', () => {
    queryState.memberships = undefined;
    const renderer = mount('bitbucket');
    expect(renderedText(renderer)).toContain(SWITCH_COPY);
    expect(renderedText(renderer)).not.toContain(NO_ORGANIZATION_COPY);
  });

  it('adds no guidance of its own when the memberships read failed', () => {
    // The context line reports the failure and offers a retry; neither the
    // switch copy nor "no organizations" is true, so the gate says neither.
    queryState.memberships = undefined;
    queryState.membershipsError = true;
    const renderer = mount('bitbucket');
    expect(renderedText(renderer)).not.toContain(SWITCH_COPY);
    expect(renderedText(renderer)).not.toContain(NO_ORGANIZATION_COPY);
    expect(renderer.root.findByType('EmptyState').props.title).toBe(
      'Bitbucket is available for organizations only.'
    );
  });
});
