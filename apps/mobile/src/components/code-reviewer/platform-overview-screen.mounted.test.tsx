/* eslint-disable max-lines -- cohesive mounted suite for the code-reviewer overview states */
// actionRequired banner contract: a non-null `actionRequired` on the reviewer
// config renders a distinct banner (title + description + recovery label)
// above the enable switch. Null renders no banner — including the
// disabled-without-blocker state, which must show the normal disabled copy,
// not a banner. This is neither the empty state nor a success check.

import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CODE_REVIEW_ACTION_REQUIRED_REASONS } from '@kilocode/app-shared/code-review';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';

import { i18n } from '@/i18n';

import { ACTION_REQUIRED_KEYS } from './action-required-keys';
import { PlatformOverviewScreen } from './platform-overview-screen';
import { ProviderConnectState } from './provider-connect-state';
import { ReviewerPreferencesSection } from './reviewer-preferences-section';

const config = vi.hoisted(() => ({
  isLoading: false,
  isError: false,
  isFetching: false,
  fetchStatus: 'idle' as string,
  data: null as unknown,
  refetch: vi.fn(),
}));

const provider = vi.hoisted(() => ({ status: 'connected' }));
const statusHookCalls = vi.hoisted(() => ({
  github: [] as (readonly [string, { enabled?: boolean } | undefined])[],
  gitlab: [] as (readonly [string, { enabled?: boolean } | undefined])[],
}));
const integrationAccount = vi.hoisted(() => ({ login: 'alice' as string | undefined }));
const connectivity = vi.hoisted(() => ({ known: true }));
const platformError = vi.hoisted(() => ({
  variants: [] as string[],
  backFallbacks: [] as (string | undefined)[],
  retries: [] as (() => void)[],
  retrying: [] as boolean[],
}));
const skeletonRenders = vi.hoisted(() => ({ count: 0 }));
const centeredState = vi.hoisted(() => vi.fn());
const scrollView = vi.hoisted(() => vi.fn());

const permission = vi.hoisted(() => ({
  status: 'ready',
  canEdit: true,
  canManage: true,
}));

const webhookWarning = vi.hoisted(() => ({ shown: false }));
const skippedRepositories = vi.hoisted(() => ({
  list: [] as {
    projectId: number;
    repoFullName: string;
    reason: string;
    webhookCleanupFailed?: boolean;
  }[],
}));
const saveMutation = vi.hoisted(() => ({ isPending: false, mutate: vi.fn() }));
const computeSectionProps = vi.hoisted(
  () =>
    [] as {
      scope?: string;
      repositoryType?: string;
      savedAllocation?: string | null;
      canEdit?: boolean;
      isSaving?: boolean;
      onSelect?: (allocation: string | null) => void;
    }[]
);

const handoffUrl = vi.hoisted(() =>
  vi.fn((_target: unknown): Promise<string> =>
    Promise.resolve('https://app.kilo.ai/app-shell/handoff?token=handoff-token')
  )
);
type LaunchHandlers = {
  signal?: AbortSignal;
  onReturn: () => Promise<void>;
  onOpenFailure: () => void;
};
const launchBrowser = vi.hoisted(() =>
  vi.fn((_url: string, _handlers: LaunchHandlers): Promise<unknown> => Promise.resolve())
);
const toastError = vi.hoisted(() => vi.fn());
const announceForA11y = vi.hoisted(() => vi.fn());
const routerPush = vi.hoisted(() => vi.fn());
/** Every focus effect the screen registered, in call order; the test re-runs one. */
const focusEffects = vi.hoisted(() => [] as (() => undefined | (() => void))[]);
const openExternal = vi.hoisted(() => vi.fn());
const openPicker = vi.hoisted(() => vi.fn());

const councilEntry = vi.hoisted(() => ({ available: false }));
const computeNoticeCalls = vi.hoisted(
  () =>
    [] as {
      organizationId?: string;
      repositoryType?: string;
      allocation?: string | null;
      enabled?: boolean;
    }[]
);
const computeNotice = vi.hoisted(() => ({
  isLoading: false,
  state: null as null | { kind: 'paid'; hourlyUsd: number },
  onRetry: vi.fn(),
}));

/** Every row the screen handed the row primitive, in render order. */
const configureRows = vi.hoisted(
  () => [] as { title?: string; subtitle?: string; onPress?: () => void }[]
);

/** Every preference row the screen handed the switch primitive, in render order. */
const preferenceRows = vi.hoisted(
  () =>
    [] as {
      title?: string;
      value?: boolean;
      disabled?: boolean;
      onValueChange?: (next: boolean) => void;
    }[]
);

// The header's scope subtitle reads the membership list; this suite tests the
// overview body, so the subtitle is a fixed name for each kind of scope.
vi.mock('@/lib/hooks/use-reviewer-scope-title', () => ({
  useReviewerScopeTitle: (scope: string) => (scope === 'personal' ? 'Personal' : 'Drain Labs'),
}));

vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  useColorScheme: () => 'light',
  View: 'View',
  Switch: 'Switch',
  Pressable: 'Pressable',
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  FadeIn: { duration: (ms: number) => ({ fadeIn: ms }) },
  FadeOut: { duration: vi.fn() },
  LinearTransition: {},
}));
const motion = vi.hoisted(() => ({ reducedMotion: false }));
vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({
    reducedMotion: motion.reducedMotion,
    scrollAnimated: !motion.reducedMotion,
  }),
  selectReducedMotionEntrance: <T,>(reducedMotion: boolean, entrance: T) =>
    reducedMotion ? undefined : entrance,
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: routerPush }),
  // The real hook runs the effect while the screen is focused; recording it
  // also lets a test re-run the latest one as the screen regains focus.
  useFocusEffect: (effect: () => undefined | (() => void)) => {
    focusEffects.push(effect);
    effect();
  },
}));
vi.mock('expo-haptics', () => ({
  selectionAsync: vi.fn(),
}));
vi.mock('@/components/centered-state', () => ({
  CenteredState: (props: { children?: unknown }) => {
    centeredState(props);
    return props.children;
  },
}));
vi.mock('@/components/agents/model-selector', () => ({
  openModelPicker: openPicker,
}));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://app.kilo.ai' }));
vi.mock('@/lib/app-shell-handoff', () => ({ appShellHandoffUrl: handoffUrl }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: openExternal }));
vi.mock('@/lib/pr-review/connect-gate-platform', () => ({
  launchConnectGateBrowser: launchBrowser,
}));
vi.mock('sonner-native', () => ({ toast: { error: toastError } }));
vi.mock('@/lib/a11y/announce', () => ({ announceForA11y }));
vi.mock('@/components/code-reviewer/bitbucket-overview', () => ({
  BitbucketOverview: () => null,
}));
vi.mock('@/components/code-reviewer/code-review-compute-notice', () => ({
  useCodeReviewComputeNotice: (props: {
    organizationId?: string;
    repositoryType?: string;
    allocation?: string | null;
    enabled?: boolean;
  }) => {
    computeNoticeCalls.push(props);
    return computeNotice;
  },
  CodeReviewComputeNoticeCard: 'CodeReviewComputeNoticeCard',
}));
vi.mock('@/components/ui/configure-row', () => ({
  // The row primitive is a stub that records what it was handed: this suite
  // asks which rows the screen wires and what a press does, not how a row looks.
  ConfigureRow: (props: { title?: string; subtitle?: string; onPress?: () => void }) => {
    configureRows.push(props);
    return null;
  },
}));
vi.mock('@/components/icons/github-icon', () => ({ GitHubIcon: 'GitHubIcon' }));
vi.mock('@/components/platform-error-screen', () => ({
  PlatformErrorScreen: (props: {
    variant?: string;
    backFallback?: string;
    onRetry?: () => void;
    isRetrying?: boolean;
  }) => {
    platformError.variants.push(props.variant ?? 'server');
    platformError.backFallbacks.push(props.backFallback);
    platformError.retrying.push(props.isRetrying ?? false);
    if (props.onRetry) {
      platformError.retries.push(props.onRetry);
    }
    return null;
  },
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: () => null }));
vi.mock('@/components/ui/preference-row', () => ({
  PreferenceRow: (props: {
    title?: string;
    value?: boolean;
    disabled?: boolean;
    onValueChange?: (next: boolean) => void;
  }) => {
    preferenceRows.push(props);
    return null;
  },
}));
vi.mock('@/components/ui/icons', () => ({
  Bot: 'Bot',
  CheckCheck: 'CheckCheck',
  Brain: 'Brain',
  FileSliders: 'FileSliders',
  FolderGit2: 'FolderGit2',
  Gauge: 'Gauge',
  GitBranch: 'GitBranch',
  GitMerge: 'GitMerge',
  MessageSquareText: 'MessageSquareText',
  ScrollText: 'ScrollText',
  ShieldCheck: 'ShieldCheck',
  Users: 'Users',
}));
vi.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => {
    skeletonRenders.count += 1;
    return null;
  },
}));
vi.mock('@/components/ui/text', () => ({
  Text: 'Text',
  // The real Button wraps its label in this provider.
  TextClassContext: { Provider: (props: { children?: unknown }) => props.children },
}));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: unknown }) => {
    scrollView(props);
    return props.children;
  },
}));
vi.mock('@/lib/code-reviewer-config', () => ({
  isPersonal: (scope: string) => scope === 'personal',
  PLATFORM_CAPABILITIES: {
    github: { label: 'GitHub', reviewMd: true, council: true },
    gitlab: { label: 'GitLab', reviewMd: true, council: true },
    bitbucket: { label: 'Bitbucket', reviewMd: false, council: false },
  },
}));
vi.mock('@/components/code-reviewer/compute-allocation-section', () => ({
  ComputeAllocationSection: (props: {
    scope?: string;
    repositoryType?: string;
    savedAllocation?: string | null;
    canEdit?: boolean;
    isSaving?: boolean;
    onSelect?: (allocation: string | null) => void;
  }) => {
    computeSectionProps.push(props);
    return null;
  },
}));
vi.mock('@/lib/hooks/use-reviewer-models', () => ({
  useReviewerModels: () => ({ models: [], isLoading: false }),
}));
vi.mock('@/lib/hooks/use-reviewer-council', () => ({
  // The real hook answers the build gate and the org-only rule together; its
  // own suite covers that pair, so this one asks what the screen does with the
  // answer, keeping the personal refusal the hook really applies.
  useCouncilEntryAvailable: (scope: string) => councilEntry.available && scope !== 'personal',
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  classifyProviderState: () => provider,
  PERSONAL_SCOPE: 'personal',
  useGitHubStatus: (scope: string, options?: { enabled?: boolean }) => {
    statusHookCalls.github.push([scope, options]);
    return {
      isLoading: false,
      isError: false,
      isFetching: false,
      data: { connected: true, integration: { accountLogin: integrationAccount.login } },
      refetch: vi.fn(),
    };
  },
  useGitLabStatus: (scope: string, options?: { enabled?: boolean }) => {
    statusHookCalls.gitlab.push([scope, options]);
    return {
      isLoading: false,
      isError: false,
      isFetching: false,
      data: { connected: true, integration: { accountLogin: integrationAccount.login } },
      refetch: vi.fn(),
    };
  },
  useGitLabWebhookWarning: () => ({ hasWebhookSyncWarning: webhookWarning.shown }),
  reviewerOrganizationId: (scope: string) => (scope === 'personal' ? undefined : scope),
  useGitLabSkippedRepositories: () => ({ skippedRepositories: skippedRepositories.list }),
  useReviewConfig: () => config,
  useReviewerPermission: () => permission,
  useSaveReviewConfig: () => saveMutation,
  useToggleReviewer: () => ({ isPending: false, mutate: vi.fn() }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666' }),
  useMutedDisabledInk: () => '#999',
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => (connectivity.known ? 'offline' : 'unknown'),
}));

function makeActionRequired(reason: string) {
  return {
    reason,
    detectedAt: '2024-01-01T00:00:00.000Z',
    lastSeenAt: '2024-01-01T00:00:00.000Z',
    lastErrorMessage: 'boom',
  };
}

function makeConfig(over: Record<string, unknown> = {}) {
  return {
    isEnabled: true,
    reviewStyle: 'balanced',
    focusAreas: [],
    customInstructions: null,
    modelSlug: 'model',
    thinkingEffort: null,
    gateThreshold: 'off',
    repositorySelectionMode: 'all',
    selectedRepositoryIds: [],
    excludedBaseBranches: [],
    repositoryModelOverrides: [],
    disableReviewMd: false,
    skipBotPullRequests: false,
    autoResolveFixedThreads: false,
    actionRequired: null,
    ...over,
  };
}

function collectText(node: unknown): string[] {
  if (node == null) {
    return [];
  }
  if (typeof node === 'string') {
    return [node];
  }
  if (Array.isArray(node)) {
    return node.flatMap(item => collectText(item));
  }
  if (typeof node === 'object' && 'children' in node) {
    return collectText((node as { children?: unknown }).children);
  }
  return [];
}

/** The rendered Text node holding exactly `copy`, if it is mounted. */
function textNode(renderer: TestRenderer.ReactTestRenderer, copy: string) {
  return renderer.root
    .findAllByType('Text' as never)
    .find(node => node.children.length === 1 && node.children[0] === copy);
}

/** The heading the refused state carries for `platform`, from the catalog. */
function refusedTitle(platform: 'github' | 'gitlab'): string {
  return i18n.t('codeReviewer.providerConnect.notConnectedTitle', {
    platform: i18n.t(platform === 'github' ? 'common.github' : 'common.gitlab'),
  });
}

/** The sentence naming who may connect `platform`, from the catalog. */
function refusedDescription(platform: 'github' | 'gitlab'): string {
  return i18n.t(
    platform === 'github'
      ? 'codeReviewer.providerConnect.githubAdminOnlyDescription'
      : 'prReview.connect.adminOnlyConnectDescription'
  );
}

async function render(
  scope = 'personal',
  platform: 'github' | 'gitlab' | 'bitbucket' = 'github'
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(createElement(PlatformOverviewScreen, { scope, platform }));
    await Promise.resolve();
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

async function renderScreenHandle(platform: 'github' | 'gitlab' = 'github') {
  const renderer = await render('personal', platform);
  return {
    readTexts: () => collectText(renderer.toJSON()),
  };
}

async function renderScreen(platform: 'github' | 'gitlab' = 'github'): Promise<string[]> {
  const renderer = await render('personal', platform);
  return collectText(renderer.toJSON());
}

/** The recovery control for a banner label; empty when the label is plain text. */
function recoveryControls(
  renderer: TestRenderer.ReactTestRenderer,
  label: string
): TestRenderer.ReactTestInstance[] {
  return renderer.root
    .findAllByType('Pressable')
    .filter(node => node.props.accessibilityLabel === label);
}

async function press(control: TestRenderer.ReactTestInstance): Promise<void> {
  await act(async () => {
    await (control.props.onPress as () => Promise<void>)();
  });
}

beforeEach(() => {
  statusHookCalls.github.length = 0;
  statusHookCalls.gitlab.length = 0;
  config.isLoading = false;
  config.isError = false;
  config.isFetching = false;
  config.fetchStatus = 'idle';
  config.data = null;
  config.refetch.mockClear();
  permission.status = 'ready';
  permission.canEdit = true;
  permission.canManage = true;
  webhookWarning.shown = false;
  skippedRepositories.list = [];
  saveMutation.isPending = false;
  saveMutation.mutate.mockClear();
  computeSectionProps.length = 0;
  provider.status = 'connected';
  integrationAccount.login = 'alice';
  connectivity.known = true;
  platformError.variants = [];
  platformError.backFallbacks = [];
  platformError.retries = [];
  platformError.retrying = [];
  skeletonRenders.count = 0;
  motion.reducedMotion = false;
  centeredState.mockClear();
  scrollView.mockClear();
  handoffUrl.mockClear();
  launchBrowser.mockReset();
  launchBrowser.mockImplementation(async (_url, handlers) => {
    await handlers.onReturn();
  });
  toastError.mockReset();
  announceForA11y.mockReset();
  routerPush.mockClear();
  focusEffects.length = 0;
  openExternal.mockClear();
  openPicker.mockClear();
  councilEntry.available = false;
  configureRows.length = 0;
  preferenceRows.length = 0;
  computeNoticeCalls.length = 0;
  computeNotice.isLoading = false;
  computeNotice.state = null;
  computeNotice.onRetry.mockReset();
});

describe('PlatformOverviewScreen provider status gating', () => {
  it.each([
    ['github', true, false],
    ['gitlab', false, true],
    ['bitbucket', false, false],
  ] as const)(
    'enables only the status query matching the %s route',
    async (platform, githubEnabled, gitlabEnabled) => {
      const renderer = await render('personal', platform);

      expect(statusHookCalls.github.at(-1)?.[1]?.enabled).toBe(githubEnabled);
      expect(statusHookCalls.gitlab.at(-1)?.[1]?.enabled).toBe(gitlabEnabled);
      renderer.unmount();
    }
  );
});

describe('PlatformOverviewScreen disconnected setup', () => {
  it.each([
    ['an owner or admin', { canEdit: true, canManage: true }, false],
    ['a billing manager', { canEdit: true, canManage: false }, true],
    ['a member', { canEdit: false, canManage: false }, true],
  ] as const)(
    'offers the GitHub app install to %s only when that role may run it',
    async (_who, capabilities, refused) => {
      provider.status = 'disconnected';
      permission.canEdit = capabilities.canEdit;
      permission.canManage = capabilities.canManage;

      const renderer = await render('org-1', 'github');
      const texts = collectText(renderer.toJSON());

      expect(centeredState).toHaveBeenCalledOnce();
      expect(scrollView).not.toHaveBeenCalled();
      if (refused) {
        // The install rule refuses the role: the state names the platform
        // neutrally and says who may connect it, and offers no press the role
        // cannot finish.
        expect(texts).toContain(refusedTitle('github'));
        expect(texts).toContain(refusedDescription('github'));
        expect(texts).not.toContain('Connect GitHub');
        expect(textNode(renderer, i18n.t('common.connect'))).toBeUndefined();
      } else {
        expect(texts).toContain('Connect GitHub');
        expect(texts).not.toContain(refusedTitle('github'));
        expect(textNode(renderer, i18n.t('common.connect'))).toBeDefined();
      }
    }
  );

  it('keeps the GitLab account connect card for a billing manager', async () => {
    provider.status = 'disconnected';
    permission.canEdit = true;
    permission.canManage = false;

    const renderer = await render('org-1', 'gitlab');
    const texts = collectText(renderer.toJSON());

    expect(texts).toContain('Connect GitLab');
    expect(texts).not.toContain(refusedTitle('gitlab'));
    expect(textNode(renderer, i18n.t('common.connect'))).toBeDefined();
  });

  it.each(['github', 'gitlab'] as const)(
    'gives a read-only viewer the neutral %s heading and no connect action',
    async platform => {
      provider.status = 'disconnected';
      permission.canEdit = false;
      permission.canManage = false;

      const renderer = await render('org-1', platform);
      const texts = collectText(renderer.toJSON());

      expect(texts).toContain(refusedTitle(platform));
      expect(texts).toContain(refusedDescription(platform));
      expect(textNode(renderer, i18n.t('common.connect'))).toBeUndefined();
      expect(texts).not.toContain(platform === 'github' ? 'Connect GitHub' : 'Connect GitLab');
    }
  );
});

describe('PlatformOverviewScreen connected with unavailable config', () => {
  it('shows the offline error while the config query is paused with no cache', async () => {
    // The exact blank-body repro: provider status is cached as connected, the
    // config query is paused by NetInfo before its first success, and
    // `config.isLoading` (isPending && isFetching) is false while paused.
    config.fetchStatus = 'paused';
    config.data = null;

    await renderScreen();

    expect(platformError.variants).toEqual(['offline']);
    // The failed state offers Back, so a review screen reached without history
    // is not a dead end.
    expect(platformError.backFallbacks).toEqual(['/(app)/(tabs)/(0_home)']);
    expect(skeletonRenders.count).toBe(0);
  });

  it('keeps the skeleton while the query is paused and connectivity is unsettled', async () => {
    config.fetchStatus = 'paused';
    config.data = null;
    connectivity.known = false;

    const texts = await renderScreen();

    // Connectivity not yet settled: no confirmed-offline signal, so the
    // loading skeleton renders while the query waits instead of a blank body.
    expect(platformError.variants).toEqual([]);
    expect(skeletonRenders.count).toBeGreaterThan(0);
    expect(texts).not.toContain('Automatic reviews');
  });

  it('renders content from cache when the config query is paused with data', async () => {
    config.fetchStatus = 'paused';
    config.data = makeConfig();

    const texts = await renderScreen();

    expect(platformError.variants).toEqual([]);
    expect(skeletonRenders.count).toBe(0);
    expect(texts).toContain('Automatic reviews');
  });

  it('shows the server error when the config fetch fails with no cache', async () => {
    config.isError = true;
    config.data = null;

    await renderScreen();

    expect(platformError.variants).toEqual(['server']);
    expect(skeletonRenders.count).toBe(0);
  });
});

describe('PlatformOverviewScreen pending idle config read', () => {
  afterEach(() => {
    vi.useRealTimers();
    // A test's refetch implementation must not reach the next one or the
    // timers of a later test.
    config.refetch.mockReset();
  });

  it('shows the skeleton instead of a blank body while nothing is fetching', async () => {
    // Pending, idle, no data, no error: exactly the state a cancelled first
    // fetch reverts to. It matched none of the separate isLoading/isError/
    // paused tests, so the header painted over an empty scroll area with
    // nothing that would ever resolve it.
    config.fetchStatus = 'idle';

    const texts = await renderScreen();

    expect(skeletonRenders.count).toBeGreaterThan(0);
    expect(platformError.variants).toEqual([]);
    expect(texts).not.toContain('Automatic reviews');
  });

  it('restarts the idle read on its own and paints the rows once it lands', async () => {
    vi.useFakeTimers();
    config.fetchStatus = 'idle';
    config.refetch.mockImplementation(() => {
      config.fetchStatus = 'idle';
      config.data = makeConfig();
      return Promise.resolve();
    });

    const { readTexts } = await renderScreenHandle();
    expect(readTexts()).not.toContain('Automatic reviews');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });

    expect(config.refetch).toHaveBeenCalledTimes(1);
    expect(platformError.variants).toEqual([]);
    expect(readTexts()).toContain('Automatic reviews');
  });

  it('ends on the error with Retry when the idle read cannot restart', async () => {
    vi.useFakeTimers();
    config.fetchStatus = 'idle';
    // This read cannot be restarted: the attempt leaves it exactly as idle.
    config.refetch.mockImplementation(() => Promise.resolve());

    const { readTexts } = await renderScreenHandle();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });

    // The single automatic attempt did not get a fetch running, so the body
    // stops waiting behind a spinner and offers the action that can.
    expect(config.refetch).toHaveBeenCalledTimes(1);
    expect(platformError.variants).toEqual(['server']);
    expect(readTexts()).not.toContain('Automatic reviews');

    skeletonRenders.count = 0;
    await act(() => {
      platformError.retries.at(-1)?.();
    });

    // Retry restarts the read and returns the body to the loading state while
    // a fresh cycle (with its own single automatic attempt) runs.
    expect(config.refetch).toHaveBeenCalledTimes(2);
    expect(skeletonRenders.count).toBeGreaterThan(0);
    expect(platformError.variants).toEqual(['server']);
  });
});

describe('PlatformOverviewScreen actionRequired banner', () => {
  it('renders no banner when actionRequired is null', async () => {
    config.data = makeConfig({ actionRequired: null });

    const texts = await renderScreen();

    expect(texts).not.toContain('Code Reviewer needs attention');
  });

  it('renders a banner with title, description, and recovery label when actionRequired is present', async () => {
    config.data = makeConfig({
      actionRequired: makeActionRequired('github_installation_required'),
    });

    const texts = await renderScreen();

    expect(texts).toContain('Code Reviewer needs attention');
    expect(texts).toContain(
      'Code Reviewer was disabled because Kilo cannot access this repository with an active GitHub App installation. Update the GitHub App installation, then enable Code Reviewer again.'
    );
    expect(texts).toContain('Update GitHub App');
  });

  it('renders no banner when the reviewer is disabled without a blocker', async () => {
    config.data = makeConfig({ isEnabled: false, actionRequired: null });

    const texts = await renderScreen();

    expect(texts).not.toContain('Code Reviewer needs attention');
    // The disabled copy (empty state) is still present, not a banner.
    expect(texts).toContain('Automatic reviews');
  });

  it('renders the banner for every action-required reason', async () => {
    for (const reason of CODE_REVIEW_ACTION_REQUIRED_REASONS) {
      config.data = makeConfig({ actionRequired: makeActionRequired(reason) });

      // eslint-disable-next-line no-await-in-loop -- each render must commit sequentially under act
      const texts = await renderScreen();

      expect(texts).toContain('Code Reviewer needs attention');
    }
  });

  it.each(['future_reason', 'constructor', '__proto__', ''])(
    'renders a safe attention fallback for unknown reason %s',
    async reason => {
      config.data = makeConfig({
        actionRequired: { ...makeActionRequired(reason), additiveServerField: true },
      });

      const renderer = await render();
      const texts = collectText(renderer.toJSON());

      expect(texts).toContain('Code Reviewer needs attention');
      expect(texts).toContain('Contact support');
      if (reason !== '') {
        expect(texts).not.toContain(reason);
      }
      for (const knownReason of CODE_REVIEW_ACTION_REQUIRED_REASONS) {
        expect(texts).not.toContain(i18n.t(ACTION_REQUIRED_KEYS[knownReason].description));
      }
      expect(recoveryControls(renderer, 'Contact support')).toHaveLength(1);
    }
  );
});

describe('PlatformOverviewScreen actionRequired recovery', () => {
  async function pressRecovery(
    label: string,
    scope = 'personal',
    platform: 'github' | 'gitlab' = 'github'
  ): Promise<TestRenderer.ReactTestRenderer> {
    const renderer = await render(scope, platform);
    const controls = recoveryControls(renderer, label);
    expect(controls).toHaveLength(1);
    await press(controls[0] as TestRenderer.ReactTestInstance);
    return renderer;
  }

  it('opens the GitHub App installation and re-reads the config on return', async () => {
    config.data = makeConfig({
      actionRequired: makeActionRequired('github_installation_required'),
    });

    await pressRecovery('Update GitHub App');

    expect(handoffUrl).toHaveBeenCalledWith({ page: 'github-app' });
    expect(launchBrowser).toHaveBeenCalledWith(
      expect.stringContaining('/app-shell/handoff'),
      expect.objectContaining({
        onReturn: expect.any(Function),
        onOpenFailure: expect.any(Function),
      })
    );
    // Returning from the browser re-reads the config, so a fixed reviewer clears the banner.
    expect(config.refetch).toHaveBeenCalledTimes(1);
  });

  it('scopes the GitHub App installation to the organization', async () => {
    config.data = makeConfig({
      actionRequired: makeActionRequired('github_installation_required'),
    });

    await pressRecovery('Update GitHub App', 'org-1');

    expect(handoffUrl).toHaveBeenCalledWith({ page: 'github-app', organizationId: 'org-1' });
    expect(launchBrowser).toHaveBeenCalledWith(
      expect.stringContaining('/app-shell/handoff'),
      expect.objectContaining({
        onReturn: expect.any(Function),
        onOpenFailure: expect.any(Function),
      })
    );
  });

  it('opens the GitLab integration shell page for a project-access block', async () => {
    config.data = makeConfig({
      actionRequired: makeActionRequired('gitlab_project_access_required'),
    });

    await pressRecovery('Update GitLab integration', 'org-1', 'gitlab');

    expect(handoffUrl).toHaveBeenCalledWith({
      page: 'integration',
      platform: 'gitlab',
      organizationId: 'org-1',
    });
    expect(launchBrowser).toHaveBeenCalledWith(
      expect.stringContaining('/app-shell/handoff'),
      expect.objectContaining({
        onReturn: expect.any(Function),
        onOpenFailure: expect.any(Function),
      })
    );
    expect(config.refetch).toHaveBeenCalledTimes(1);
  });

  it('aborts the browser recovery wait and ignores late callbacks on unmount', async () => {
    config.data = makeConfig({
      actionRequired: makeActionRequired('github_installation_required'),
    });
    let resolveLaunch: (() => void) | undefined = undefined;
    launchBrowser.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveLaunch = resolve;
        })
    );

    const renderer = await render();
    const controls = recoveryControls(renderer, 'Update GitHub App');
    expect(controls).toHaveLength(1);
    const control = controls[0];
    if (!control) {
      throw new Error('missing recovery control');
    }
    await act(async () => {
      void (control.props.onPress as () => Promise<void>)();
      await flushPromises();
    });

    const handlers = launchBrowser.mock.calls[0]?.[1];
    if (!handlers) {
      throw new Error('missing launch handlers');
    }
    const signal = handlers.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);

    await act(() => {
      renderer.unmount();
    });
    expect(signal?.aborted).toBe(true);

    await act(async () => {
      resolveLaunch?.();
      await flushPromises();
    });
    await act(async () => {
      await handlers.onReturn();
      handlers.onOpenFailure();
      await flushPromises();
    });

    expect(config.refetch).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('re-reads the config when the browser reports completion late', async () => {
    config.data = makeConfig({
      actionRequired: makeActionRequired('github_installation_required'),
    });
    let handlers: { onReturn: () => Promise<void> } | undefined = undefined;
    launchBrowser.mockImplementationOnce(async (_url, given) => {
      handlers = given;
      await given.onReturn();
    });

    await pressRecovery('Update GitHub App');
    expect(config.refetch).toHaveBeenCalledTimes(1);

    await act(async () => {
      await handlers?.onReturn();
    });
    expect(config.refetch).toHaveBeenCalledTimes(2);
  });

  it('opens the app provider-keys screen for an invalid key, without a browser', async () => {
    config.data = makeConfig({ actionRequired: makeActionRequired('byok_invalid_key') });

    await pressRecovery('Update BYOK settings');

    expect(routerPush).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/provider-keys');
    expect(launchBrowser).not.toHaveBeenCalled();
  });

  it('scopes the provider-keys screen to the organization', async () => {
    config.data = makeConfig({ actionRequired: makeActionRequired('byok_invalid_key') });

    await pressRecovery('Update BYOK settings', 'org-1');

    expect(routerPush).toHaveBeenCalledWith({
      pathname: '/(app)/(tabs)/(3_profile)/provider-keys',
      params: { org: 'org-1' },
    });
    expect(launchBrowser).not.toHaveBeenCalled();
  });

  it('re-reads the config when the key screen hands the reviewer back', async () => {
    config.data = makeConfig({ actionRequired: makeActionRequired('byok_invalid_key') });

    await pressRecovery('Update BYOK settings');
    // Nothing to re-read yet: the fix happens on the screen just pushed.
    expect(config.refetch).not.toHaveBeenCalled();

    // Coming back to the reviewer focuses this screen again.
    const refocus = focusEffects.at(-1);
    if (refocus === undefined) {
      throw new Error('the banner registered no focus effect');
    }
    act(() => {
      refocus();
    });

    expect(config.refetch).toHaveBeenCalledTimes(1);
  });

  it('opens the reviewer model picker for an unavailable model', async () => {
    config.data = makeConfig({
      actionRequired: makeActionRequired('selected_model_unavailable'),
    });

    await pressRecovery('Update Code Reviewer settings');

    expect(openPicker).toHaveBeenCalledTimes(1);
    expect(launchBrowser).not.toHaveBeenCalled();
  });

  it.each(['github_ip_allow_list', 'repeated_repository_clone_timeout'] as const)(
    'emails support for %s',
    async reason => {
      config.data = makeConfig({ actionRequired: makeActionRequired(reason) });

      await pressRecovery('Contact support');

      expect(openExternal).toHaveBeenCalledWith(`mailto:${SUPPORT_EMAIL}`, {
        label: SUPPORT_EMAIL,
      });
      expect(launchBrowser).not.toHaveBeenCalled();
    }
  );

  it('opens support recovery without a browser for an unknown reason', async () => {
    config.data = makeConfig({ actionRequired: makeActionRequired('future_reason') });

    await pressRecovery('Contact support');

    expect(openExternal).toHaveBeenCalledWith(`mailto:${SUPPORT_EMAIL}`, {
      label: SUPPORT_EMAIL,
    });
    expect(launchBrowser).not.toHaveBeenCalled();
    expect(handoffUrl).not.toHaveBeenCalled();
  });

  it('keeps the unknown-reason fallback as plain text for a member who cannot edit', async () => {
    permission.canEdit = false;
    config.data = makeConfig({ actionRequired: makeActionRequired('future_reason') });

    const renderer = await render();
    const texts = collectText(renderer.toJSON());

    expect(texts).toContain('Code Reviewer needs attention');
    expect(texts).toContain('Contact support');
    expect(recoveryControls(renderer, 'Contact support')).toHaveLength(0);
  });

  it('keeps the label as plain text for a member who cannot edit the config', async () => {
    permission.canEdit = false;
    config.data = makeConfig({
      actionRequired: makeActionRequired('github_installation_required'),
    });

    const renderer = await render();
    const texts = collectText(renderer.toJSON());

    expect(texts).toContain('Update GitHub App');
    expect(recoveryControls(renderer, 'Update GitHub App')).toHaveLength(0);
    // The who-can-fix note is the member's explanation, not a control.
    expect(texts).toContain(
      'Only organization owners, admins, and billing managers can change these settings.'
    );
  });
});

describe('PlatformOverviewScreen Automatic reviews account line', () => {
  /**
   * The optional account line in the Automatic reviews card. Scoped to the
   * label's own sibling stack so the Follow REVIEW.md subtitle, which is also a
   * muted line, cannot be mistaken for the account.
   */
  function accountLines(renderer: TestRenderer.ReactTestRenderer): unknown[] {
    const label = renderer.root
      .findAllByType('Text')
      .find(node => node.props.children === 'Automatic reviews');
    const stack = label?.parent?.children ?? [];
    return stack
      .filter((child): child is TestRenderer.ReactTestInstance => typeof child !== 'string')
      .filter(child => child.props.variant === 'muted')
      .map(child => child.props.children);
  }

  it('paints the connected account under the label', async () => {
    config.data = makeConfig();

    const renderer = await render('personal', 'gitlab');

    expect(accountLines(renderer)).toEqual(['alice']);
  });

  it('paints the label alone so the row keeps one line without a login', async () => {
    // An empty line here made the card taller than the sibling Follow REVIEW.md
    // row and lifted the label above the switch's centre.
    integrationAccount.login = undefined;
    config.data = makeConfig();

    const renderer = await render('personal', 'gitlab');

    expect(accountLines(renderer)).toEqual([]);
  });
});

describe('PlatformOverviewScreen GitLab webhook warning', () => {
  const SELECTION = [7, 11];

  /** Rendered copy of an element subtree, before it becomes host nodes. */
  function elementCopy(node: unknown): string[] {
    if (node == null) {
      return [];
    }
    if (typeof node === 'string') {
      return [node];
    }
    if (Array.isArray(node)) {
      return node.flatMap(item => elementCopy(item));
    }
    if (typeof node !== 'object') {
      return [];
    }
    if ('children' in node) {
      return elementCopy(node.children);
    }
    if ('props' in node && node.props != null && typeof node.props === 'object') {
      return 'children' in node.props ? elementCopy(node.props.children) : [];
    }
    return [];
  }

  /** Controls whose own rendered copy includes `label`. */
  function controlsLabelled(
    renderer: TestRenderer.ReactTestRenderer,
    label: string
  ): TestRenderer.ReactTestInstance[] {
    return renderer.root
      .findAllByType('Pressable')
      .filter(node => elementCopy(node.props.children).includes(label));
  }

  function renderWarning(scope = 'org-1'): Promise<TestRenderer.ReactTestRenderer> {
    webhookWarning.shown = true;
    config.data = makeConfig({
      repositorySelectionMode: 'selected',
      selectedRepositoryIds: SELECTION,
    });
    return render(scope, 'gitlab');
  }

  it('re-runs the sync with the current selection for an editor', async () => {
    const renderer = await renderWarning();
    const [retry] = controlsLabelled(renderer, 'Retry');

    expect(retry?.props.disabled).toBe(false);
    await press(retry as TestRenderer.ReactTestInstance);
    // The PATCH routers sync project hooks only for a patch that carries the
    // selection, so the retry re-sends the current one.
    expect(saveMutation.mutate).toHaveBeenCalledWith({ selectedRepositoryIds: SELECTION });
  });

  it('keeps the retry disabled for a member who cannot edit', async () => {
    permission.canEdit = false;
    const renderer = await renderWarning();
    const [retry] = controlsLabelled(renderer, 'Retry');

    expect(collectText(renderer.toJSON())).toContain('Webhook setup incomplete');
    expect(retry?.props.disabled).toBe(true);
  });
});

describe('PlatformOverviewScreen GitLab skipped repositories', () => {
  const SKIPPED = [
    {
      projectId: 7,
      repoFullName: 'acme/payments',
      reason: 'Project access token could not be created.',
      webhookCleanupFailed: true,
    },
    {
      projectId: 11,
      repoFullName: 'acme/web',
      reason: 'Repository is archived.',
    },
  ];

  it('lists each skipped repository with its reason and webhook cleanup note', async () => {
    skippedRepositories.list = SKIPPED;
    config.data = makeConfig();

    const texts = await renderScreen('gitlab');

    expect(texts).toContain(
      i18n.t('codeReviewer.gitlabPartialEnable.title', { count: SKIPPED.length })
    );
    expect(texts).toContain(
      i18n.t('codeReviewer.gitlabPartialEnable.description', { count: SKIPPED.length })
    );
    expect(texts).toContain('acme/payments');
    expect(texts).toContain('acme/web');
    expect(texts).toContain('Project access token could not be created.');
    expect(texts).toContain('Repository is archived.');
    expect(texts).toContain(i18n.t('codeReviewer.gitlabPartialEnable.webhookCleanupFailed'));
    expect(texts).toContain(i18n.t('codeReviewer.gitlabPartialEnable.followUp'));
  });

  it('does not show the banner when no repositories were skipped', async () => {
    config.data = makeConfig();

    const texts = await renderScreen('gitlab');

    expect(texts).not.toContain(i18n.t('codeReviewer.gitlabPartialEnable.title', { count: 0 }));
    expect(texts).not.toContain('acme/payments');
  });

  it('only shows the banner on GitLab', async () => {
    skippedRepositories.list = SKIPPED;
    config.data = makeConfig();

    const texts = await renderScreen('github');

    expect(texts).not.toContain('acme/payments');
    expect(texts).not.toContain(
      i18n.t('codeReviewer.gitlabPartialEnable.title', { count: SKIPPED.length })
    );
  });
});

describe('PlatformOverviewScreen rows entrance', () => {
  /** The animated container that holds every configuration row. */
  function rowsContainer(renderer: TestRenderer.ReactTestRenderer) {
    return renderer.root
      .findAllByType('Animated.View')
      .find(node => node.props.className === 'gap-6');
  }

  it('paints the rows without an entrance animation under reduced motion', async () => {
    // An entrance that never runs leaves the container at its initial opacity,
    // so the rows exist but paint nothing and the body stays empty until the
    // screen remounts.
    motion.reducedMotion = true;
    config.data = makeConfig();

    const renderer = await render();

    expect(rowsContainer(renderer)?.props.entering).toBeUndefined();
  });

  it('keeps the crossfade entrance while motion is allowed', async () => {
    motion.reducedMotion = false;
    config.data = makeConfig();

    const renderer = await render();

    expect(rowsContainer(renderer)?.props.entering).toBeDefined();
  });
});

async function renderProviderConnect(onConnected: () => Promise<void>) {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(
      createElement(ProviderConnectState, {
        scope: 'personal',
        platform: 'github',
        onConnected,
      })
    );
    await Promise.resolve();
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function connectButtonPress(renderer: TestRenderer.ReactTestRenderer): () => void {
  const control = renderer.root
    .findAllByType('Pressable')
    .find(node => node.props.accessibilityLabel === i18n.t('common.connect'));
  if (!control) {
    throw new Error('the connect action was not rendered');
  }
  return control.props.onPress as () => void;
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('ProviderConnectState lifecycle', () => {
  it('aborts the connect wait and ignores its result after unmount', async () => {
    let resolveLaunch: (() => void) | undefined = undefined;
    launchBrowser.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveLaunch = resolve;
        })
    );
    const onConnected = vi.fn(() => Promise.resolve());
    const renderer = await renderProviderConnect(onConnected);
    const triggerConnect = connectButtonPress(renderer);

    await act(async () => {
      triggerConnect();
      await flushPromises();
    });

    const handlers = launchBrowser.mock.calls[0]?.[1];
    const signal = handlers?.signal;
    expect(launchBrowser).toHaveBeenCalledWith(
      expect.stringContaining('/app-shell/handoff'),
      expect.objectContaining({
        signal,
        onReturn: expect.any(Function),
        onOpenFailure: expect.any(Function),
      })
    );
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);

    renderer.unmount();
    expect(signal?.aborted).toBe(true);

    await act(async () => {
      resolveLaunch?.();
      await flushPromises();
    });

    expect(onConnected).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    expect(announceForA11y).not.toHaveBeenCalled();
  });

  it('aborts the prior attempt when a retry starts a new wait', async () => {
    const pending: {
      signal: AbortSignal | undefined;
      resolve: (value: undefined) => void;
    }[] = [];
    launchBrowser.mockImplementation(
      (_url, handlers) =>
        new Promise(resolve => {
          pending.push({ signal: handlers.signal, resolve });
        })
    );
    const onConnected = vi.fn(() => Promise.resolve());
    const renderer = await renderProviderConnect(onConnected);
    const triggerConnect = connectButtonPress(renderer);

    await act(async () => {
      triggerConnect();
      await flushPromises();
    });
    expect(pending).toHaveLength(1);
    const firstSignal = pending[0]?.signal;
    expect(firstSignal?.aborted).toBe(false);

    await act(async () => {
      triggerConnect();
      await flushPromises();
    });

    expect(pending).toHaveLength(2);
    const secondSignal = pending[1]?.signal;
    expect(firstSignal?.aborted).toBe(true);
    expect(secondSignal?.aborted).toBe(false);

    await act(async () => {
      pending[0]?.resolve(undefined);
      await flushPromises();
    });

    expect(onConnected).not.toHaveBeenCalled();

    renderer.unmount();
    expect(secondSignal?.aborted).toBe(true);
  });

  it('refreshes the connection again when the browser reports completion late', async () => {
    let handlers: { onReturn: () => Promise<void> } | undefined = undefined;
    launchBrowser.mockImplementationOnce(async (_url, given) => {
      handlers = given;
      await given.onReturn();
    });
    const onConnected = vi.fn(() => Promise.resolve());
    const renderer = await renderProviderConnect(onConnected);
    const triggerConnect = connectButtonPress(renderer);

    await act(async () => {
      triggerConnect();
      await flushPromises();
    });

    expect(onConnected).toHaveBeenCalledTimes(1);

    await act(async () => {
      await handlers?.onReturn();
      await flushPromises();
    });

    expect(onConnected).toHaveBeenCalledTimes(2);
    renderer.unmount();
  });

  it('shows and announces the translated error when the connect wait rejects', async () => {
    launchBrowser.mockRejectedValueOnce(new Error('launch failed'));
    const onConnected = vi.fn(() => Promise.resolve());
    const renderer = await renderProviderConnect(onConnected);
    const triggerConnect = connectButtonPress(renderer);

    await act(async () => {
      triggerConnect();
      await flushPromises();
    });

    const message = i18n.t('codeReviewer.providerConnect.githubError');
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0]?.[0]).toBe(message);
    expect(announceForA11y).toHaveBeenCalledTimes(1);
    expect(announceForA11y).toHaveBeenCalledWith(message);
    expect(onConnected).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('shows and announces the translated error when the browser fails to open', async () => {
    const handlers: { current?: { onOpenFailure: () => void } } = {};
    launchBrowser.mockImplementationOnce(async (_url, given) => {
      handlers.current = given;
      await given.onReturn();
    });
    const onConnected = vi.fn(() => Promise.resolve());
    const renderer = await renderProviderConnect(onConnected);
    const triggerConnect = connectButtonPress(renderer);

    await act(async () => {
      triggerConnect();
      await flushPromises();
    });

    expect(onConnected).toHaveBeenCalledTimes(1);
    handlers.current?.onOpenFailure();

    const message = i18n.t('codeReviewer.providerConnect.githubError');
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0]?.[0]).toBe(message);
    expect(announceForA11y).toHaveBeenCalledTimes(1);
    expect(announceForA11y).toHaveBeenCalledWith(message);
    renderer.unmount();
  });
});

describe('PlatformOverviewScreen auto-resolve fixed review threads preference', () => {
  function autoResolveRow() {
    return preferenceRows.find(
      row => row.title === i18n.t('codeReviewer.autoResolveFixedThreads.title')
    );
  }

  it('shows and saves the GitHub preference with the GitHub caption', async () => {
    config.data = makeConfig({ autoResolveFixedThreads: true });

    const renderer = await render('personal', 'github');
    const row = autoResolveRow();
    const texts = collectText(renderer.toJSON());

    expect(row).toBeDefined();
    expect(row?.value).toBe(true);
    expect(row?.disabled).toBe(false);
    expect(texts).toContain(i18n.t('codeReviewer.autoResolveFixedThreads.githubSubtitle'));
    expect(texts).not.toContain(i18n.t('codeReviewer.autoResolveFixedThreads.gitlabSubtitle'));

    act(() => {
      row?.onValueChange?.(false);
    });
    expect(saveMutation.mutate).toHaveBeenCalledWith({ autoResolveFixedThreads: false });

    renderer.unmount();
  });

  it('shows and saves the GitLab preference with the GitLab caption', async () => {
    config.data = makeConfig({ autoResolveFixedThreads: false });

    const renderer = await render('personal', 'gitlab');
    const row = autoResolveRow();
    const texts = collectText(renderer.toJSON());

    expect(row).toBeDefined();
    expect(row?.value).toBe(false);
    expect(texts).toContain(i18n.t('codeReviewer.autoResolveFixedThreads.gitlabSubtitle'));
    expect(texts).not.toContain(i18n.t('codeReviewer.autoResolveFixedThreads.githubSubtitle'));

    act(() => {
      row?.onValueChange?.(true);
    });
    expect(saveMutation.mutate).toHaveBeenCalledWith({ autoResolveFixedThreads: true });

    renderer.unmount();
  });

  it('disables the switch when the member cannot edit', async () => {
    permission.canEdit = false;
    config.data = makeConfig();

    const renderer = await render('org-1', 'github');

    expect(autoResolveRow()?.disabled).toBe(true);
    renderer.unmount();
  });

  it('disables the switch while a save is pending', async () => {
    saveMutation.isPending = true;
    config.data = makeConfig();

    const renderer = await render('personal', 'github');

    expect(autoResolveRow()?.disabled).toBe(true);
    renderer.unmount();
  });

  it('omits the preference and caption for a platform without thread resolution', async () => {
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    await act(async () => {
      ref.current = TestRenderer.create(
        createElement(ReviewerPreferencesSection, {
          platform: 'bitbucket',
          data: {
            disableReviewMd: false,
            skipBotPullRequests: false,
            autoResolveFixedThreads: false,
          },
          canEdit: true,
          isSaving: false,
          onSave: () => undefined,
        })
      );
      await Promise.resolve();
    });

    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }

    expect(autoResolveRow()).toBeUndefined();
    expect(preferenceRows.map(row => row.title)).toEqual([i18n.t('codeReviewer.followReviewMd')]);
    expect(collectText(renderer.toJSON())).not.toContain(
      i18n.t('codeReviewer.autoResolveFixedThreads.githubSubtitle')
    );
    expect(collectText(renderer.toJSON())).not.toContain(
      i18n.t('codeReviewer.autoResolveFixedThreads.gitlabSubtitle')
    );
    renderer.unmount();
  });
});

describe('PlatformOverviewScreen compute notice', () => {
  it('passes the organization, platform and saved allocation to the notice', async () => {
    config.data = makeConfig({ sandboxAllocation: 'aws-ec2-8g' });

    const renderer = await render('org-1', 'gitlab');

    expect(computeNoticeCalls.at(-1)).toEqual({
      organizationId: 'org-1',
      repositoryType: 'gitlab',
      allocation: 'aws-ec2-8g',
      enabled: true,
    });
    renderer.unmount();
  });

  it('passes no organization on the personal scope and defaults a missing allocation to null', async () => {
    config.data = makeConfig();

    const renderer = await render('personal', 'github');

    expect(computeNoticeCalls.at(-1)).toEqual({
      organizationId: undefined,
      repositoryType: 'github',
      allocation: null,
      enabled: true,
    });
    renderer.unmount();
  });

  it('keeps the overview on its skeleton until the compute notice query settles', async () => {
    config.data = makeConfig({ sandboxAllocation: 'aws-ec2-8g' });
    computeNotice.isLoading = true;

    const loading = await render('org-1', 'gitlab');

    expect(skeletonRenders.count).toBeGreaterThan(0);
    expect(configureRows).toHaveLength(0);
    loading.unmount();

    skeletonRenders.count = 0;
    computeNotice.isLoading = false;
    const ready = await render('org-1', 'gitlab');

    expect(skeletonRenders.count).toBe(0);
    expect(configureRows.length).toBeGreaterThan(0);
    ready.unmount();
  });
});

describe('PlatformOverviewScreen organization compute allocation', () => {
  it('wires the organization Compute section and saves the selected allocation', async () => {
    config.data = makeConfig({ sandboxAllocation: 'aws-ec2-8g' });

    const renderer = await render('org-1', 'github');
    const section = computeSectionProps.at(-1);

    expect(section).toMatchObject({
      scope: 'org-1',
      repositoryType: 'github',
      savedAllocation: 'aws-ec2-8g',
      canEdit: true,
      isSaving: false,
    });

    act(() => {
      section?.onSelect?.('aws-ec2-4g');
    });
    expect(saveMutation.mutate).toHaveBeenCalledWith({ sandboxAllocation: 'aws-ec2-4g' });

    renderer.unmount();
  });

  it('wires the GitLab organization section with the GitLab repository type', async () => {
    config.data = makeConfig({ sandboxAllocation: 'aws-ec2-4g' });

    const renderer = await render('org-1', 'gitlab');

    expect(computeSectionProps.at(-1)).toMatchObject({
      scope: 'org-1',
      repositoryType: 'gitlab',
      savedAllocation: 'aws-ec2-4g',
    });
    renderer.unmount();
  });

  it('omits the Compute section for a personal scope', async () => {
    config.data = makeConfig({ sandboxAllocation: null });

    const renderer = await render('personal', 'github');

    expect(computeSectionProps).toEqual([]);
    renderer.unmount();
  });
});

describe('PlatformOverviewScreen council entry', () => {
  /** The council row the screen wired, if it wired one at all. */
  function councilRow() {
    return configureRows.find(row => row.title === i18n.t('codeReviewer.council.title'));
  }

  it('offers the council row on an organization that the build can serve', async () => {
    councilEntry.available = true;
    config.data = makeConfig();

    const renderer = await render('org-1', 'github');
    const row = councilRow();

    expect(row).toBeDefined();
    // No council is stored on this config, so the row reuses the overview's own
    // not-set subtitle rather than inventing council-specific copy.
    expect(row?.subtitle).toBe(i18n.t('codeReviewer.overview.notSet'));

    act(() => {
      row?.onPress?.();
    });

    expect(routerPush).toHaveBeenCalledWith('/(app)/code-reviewer/org-1/github/council');
    renderer.unmount();
  });

  it('omits the council row when the build cannot offer it', async () => {
    // A build that predates the rollout flag: the row would open a route whose
    // only surface is an app-update refusal, so the entry stays away.
    councilEntry.available = false;
    config.data = makeConfig();

    const renderer = await render('org-1', 'github');

    expect(councilRow()).toBeUndefined();
    renderer.unmount();
  });

  it('omits the council row on the personal scope', async () => {
    // Council is an organization entitlement, so the hook refuses a personal
    // scope even where the flag is on; the row must not reach it.
    councilEntry.available = true;
    config.data = makeConfig();

    const renderer = await render('personal', 'github');

    expect(councilRow()).toBeUndefined();
    renderer.unmount();
  });
});
