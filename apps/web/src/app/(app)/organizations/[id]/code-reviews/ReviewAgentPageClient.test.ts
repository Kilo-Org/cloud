import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReviewAgentPageClient as ReviewAgentPageClientComponent } from './ReviewAgentPageClient';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockPush = jest.fn<(href: string) => void>();
const mockQueryData: Record<string, unknown> = {};
const mockQueryOptions: Array<{ key: string; enabled: unknown }> = [];

type TestControls = {
  window: {
    history: { pushState?: (data: unknown, title: string, url?: string | URL | null) => void };
    Event: typeof Event;
    dispatchEvent: (event: Event) => boolean;
  };
  setLocation: (path: string) => void;
  location: { search: string; href: string };
};

let testControls: TestControls | undefined;

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('sonner', () => ({ toast: { error: jest.fn(), success: jest.fn() } }));
jest.mock('posthog-js/react', () => ({ useFeatureFlagEnabled: () => false }));
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options?: { queryKey?: unknown[]; enabled?: boolean }) => {
    mockQueryOptions.push({ key: String(options?.queryKey?.[0]), enabled: options?.enabled });
    return {
      data: options?.enabled === false ? undefined : mockQueryData[String(options?.queryKey?.[0])],
      isLoading: false,
      error: null,
    };
  },
}));
jest.mock('@/lib/trpc/utils', () => {
  const queryOptions = (key: string) => ({
    queryOptions: (_input: unknown, options?: { enabled?: boolean }) => ({
      queryKey: [key],
      ...options,
    }),
  });
  return {
    useTRPC: () => ({
      organizations: {
        reviewAgent: {
          getCouncilEntitlement: queryOptions('getCouncilEntitlement'),
          getGitHubStatus: queryOptions('getGitHubStatus'),
          getGitLabStatus: queryOptions('getGitLabStatus'),
          getBitbucketReadiness: queryOptions('getBitbucketReadiness'),
          getReviewConfig: queryOptions('getReviewConfig'),
        },
      },
    }),
  };
});
jest.mock('@/components/SetPageTitle', () => ({
  SetPageTitle: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children: React.ReactNode }) => createElement('span', null, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: { children: React.ReactNode }) => createElement('span', null, children),
}));
jest.mock('@/components/ui/alert', () => ({
  Alert: ({ children }: { children: React.ReactNode }) => createElement('div', null, children),
  AlertTitle: ({ children }: { children: React.ReactNode }) =>
    createElement('strong', null, children),
  AlertDescription: ({ children }: { children: React.ReactNode }) =>
    createElement('div', null, children),
}));
jest.mock('@/components/auth/GitHubLogo', () => ({ GitHubLogo: () => null }));
jest.mock('@/components/auth/GitLabLogo', () => ({ GitLabLogo: () => null }));
jest.mock('@/components/auth/BitbucketLogo', () => ({ BitbucketLogo: () => null }));
jest.mock('@/components/code-reviews/ReviewConfigForm', () => ({
  ReviewConfigForm: ({
    platform,
    canManage,
    integrationConnected,
  }: {
    platform: string;
    canManage?: boolean;
    integrationConnected?: boolean;
  }) =>
    createElement('div', {
      'data-testid': 'review-config',
      'data-platform': platform,
      'data-can-manage': String(canManage),
      'data-integration-connected': String(integrationConnected),
    }),
}));
jest.mock('@/components/code-reviews/BitbucketReviewConfigForm', () => ({
  BitbucketReviewConfigForm: () => createElement('div', { 'data-testid': 'bitbucket-config' }),
}));
jest.mock('@/components/code-reviews/CodeReviewActionRequiredAlert', () => ({
  CodeReviewActionRequiredAlert: () => null,
}));
jest.mock('@/components/code-reviews/CodeReviewJobsCard', () => ({
  CodeReviewJobsCard: ({ councilUiEnabled }: { councilUiEnabled?: boolean }) =>
    createElement('div', {
      'data-testid': 'jobs-panel',
      'data-council-ui-enabled': String(Boolean(councilUiEnabled)),
    }),
}));
jest.mock('@/components/code-reviews/ReviewMemoryPanel', () => ({
  ReviewMemoryPanel: () => createElement('div', { 'data-testid': 'memory-panel' }),
}));
jest.mock('@/components/code-reviews/analytics/CodeReviewAnalyticsPanel', () => ({
  CodeReviewAnalyticsPanel: ({ platform }: { platform: string }) =>
    createElement('div', { 'data-testid': 'analytics-panel', 'data-platform': platform }),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: jest.fn(),
}));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentAuth: jest.fn(),
}));
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: () => null,
}));
jest.mock('@/lib/integrations/validate-return-path', () => ({
  validateReturnPath: (path: string) => path,
}));
jest.mock('@kilocode/app-shared/organizations', () => ({
  canManageOrganizationBilling: (role?: string) =>
    role === 'owner' || role === 'admin' || role === 'billing_manager',
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isLocalCodeReviewDevelopmentEnabled: () => false,
}));

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
    };
    document: Document;
  };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    getComputedStyle: () => ({ animationName: 'none', display: 'block' }),
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
    cancelAnimationFrame: () => undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('ReviewAgentPageClient test root missing');

  let currentUrl = 'https://example.test/organizations/org-1/code-reviews';
  const pushState = jest.fn((data: unknown, title: string, url?: string | URL | null) => {
    void data;
    void title;
    if (url != null) {
      currentUrl = new URL(String(url), currentUrl).href;
    }
  });
  const location = {
    get href() {
      return currentUrl;
    },
    get pathname() {
      return new URL(currentUrl).pathname;
    },
    get search() {
      return new URL(currentUrl).search;
    },
  };
  Object.defineProperty(window, 'location', { configurable: true, value: location });
  Object.defineProperty(window, 'history', {
    configurable: true,
    value: { pushState },
  });

  const testWindow = window as unknown as TestControls['window'];
  const controls: TestControls = {
    window: testWindow,
    location,
    setLocation: path => {
      currentUrl = new URL(path, currentUrl).href;
    },
  };
  testControls = controls;

  return {
    container: container as HTMLElement,
    controls,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

let ReviewAgentPageClient: typeof ReviewAgentPageClientComponent;

beforeAll(async () => {
  // Radix captures `useLayoutEffect` vs `useEffect` when its modules first load.
  // Install a DOM first so tab panels update synchronously under React's `act`.
  const dom = installDom();
  try {
    ({ ReviewAgentPageClient } = await import('./ReviewAgentPageClient'));
  } finally {
    dom.cleanup();
  }
});

describe('ReviewAgentPageClient URL tab state', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    mockPush.mockReset();
    mockQueryOptions.length = 0;
    for (const key of Object.keys(mockQueryData)) {
      delete mockQueryData[key];
    }
  });

  function renderClient(
    props: Partial<React.ComponentProps<typeof ReviewAgentPageClientComponent>> = {}
  ) {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    testControls = dom.controls;
    root = createRoot(container);
    act(() => {
      root?.render(
        createElement(ReviewAgentPageClient, {
          organizationId: 'org-1',
          organizationName: 'Acme',
          canManageGitLab: true,
          ...props,
        })
      );
    });
  }

  function tab(text: string): HTMLElement {
    const result = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find(
      element => element.textContent?.trim() === text
    );
    if (!result) throw new Error(`Tab not found: ${text}`);
    return result;
  }

  async function selectTab(text: string) {
    await act(async () => {
      const event = new Event('mousedown', { bubbles: true });
      Object.assign(event, { button: 0, ctrlKey: false });
      tab(text).dispatchEvent(event);
    });
  }

  async function dispatchPopState(search: string) {
    if (!testControls) throw new Error('Test window not installed');
    const controls = testControls;
    controls.setLocation(`/organizations/org-1/code-reviews${search}`);
    await act(async () => {
      controls.window.dispatchEvent(new controls.window.Event('popstate'));
    });
  }

  async function pageClientProps(search: Record<string, string | undefined>, role = 'owner') {
    const { default: ReviewAgentPage } = await import('./page');
    const element = await ReviewAgentPage({
      params: Promise.resolve({ id: 'org-1' }),
      searchParams: Promise.resolve(search),
    });
    const { render } = element.props as {
      render: (context: { organization: { id: string; name: string }; role: string }) => {
        props: { children?: React.ReactNode };
      };
    };
    const rendered = render({
      organization: { id: 'org-1', name: 'Acme' },
      role,
    });
    const child = React.Children.toArray(rendered.props.children)[0];
    if (
      !React.isValidElement<Partial<React.ComponentProps<typeof ReviewAgentPageClientComponent>>>(
        child
      )
    ) {
      throw new Error('missing review agent page content');
    }
    return child.props;
  }

  it('renders the Analytics tab when deep-linked with ?tab=analytics', async () => {
    const props = await pageClientProps({ tab: 'analytics' });
    expect(props.initialTab).toBe('analytics');

    renderClient(props);
    expect(container.querySelector('[data-testid="analytics-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();
    expect(tab('Analytics').getAttribute('aria-selected')).toBe('true');
  });

  it('validates the tab query parameter against the selected platform', async () => {
    expect((await pageClientProps({ platform: 'gitlab', tab: 'analytics' })).initialTab).toBe(
      'analytics'
    );
    expect((await pageClientProps({ platform: 'gitlab', tab: 'memory' })).initialTab).toBe(
      'config'
    );
    expect((await pageClientProps({ platform: 'gitlab', tab: 'bogus' })).initialTab).toBe('config');
    expect((await pageClientProps({})).initialTab).toBe('config');
    expect((await pageClientProps({ platform: 'github', tab: 'jobs' })).initialTab).toBe('jobs');
  });

  it('renders GitLab Analytics when deep-linked with ?platform=gitlab&tab=analytics', async () => {
    renderClient({ initialPlatform: 'gitlab', initialTab: 'analytics' });
    const panel = container.querySelector('[data-testid="analytics-panel"]');
    expect(panel?.getAttribute('data-platform')).toBe('gitlab');
    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();
  });

  it('preserves Bitbucket view parsing and switching', async () => {
    const props = await pageClientProps({ platform: 'bitbucket', view: 'jobs' });
    expect(props.initialPlatform).toBe('bitbucket');
    expect(props.initialBitbucketView).toBe('jobs');
  });

  it('updates client state and history URL when switching GitHub tabs', async () => {
    renderClient({ initialPlatform: 'github', initialTab: 'config' });

    await selectTab('Analytics');
    expect(mockPush).not.toHaveBeenCalled();
    expect(testControls?.window.history.pushState).toHaveBeenLastCalledWith(
      null,
      '',
      '/organizations/org-1/code-reviews?tab=analytics'
    );
    expect(testControls?.location.search).toBe('?tab=analytics');
    expect(container.querySelector('[data-testid="analytics-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();

    await selectTab('Config');
    expect(mockPush).not.toHaveBeenCalled();
    expect(testControls?.window.history.pushState).toHaveBeenLastCalledWith(
      null,
      '',
      '/organizations/org-1/code-reviews'
    );
    expect(testControls?.location.search).toBe('');
    expect(container.querySelector('[data-testid="review-config"]')).not.toBeNull();
  });

  it('switches platforms client-side and omits default query parameters', async () => {
    renderClient({ initialPlatform: 'github', initialTab: 'config' });

    await selectTab('GitLab');
    expect(mockPush).not.toHaveBeenCalled();
    expect(testControls?.window.history.pushState).toHaveBeenLastCalledWith(
      null,
      '',
      '/organizations/org-1/code-reviews?platform=gitlab'
    );
    expect(testControls?.location.search).toBe('?platform=gitlab');
    const gitlabConfig = container.querySelector('[data-testid="review-config"]');
    expect(gitlabConfig?.getAttribute('data-platform')).toBe('gitlab');

    mockQueryData.getBitbucketReadiness = {
      connected: true,
      ready: true,
      missingRequiredScopes: [],
    };
    await selectTab('Bitbucket');
    expect(mockPush).not.toHaveBeenCalled();
    expect(testControls?.window.history.pushState).toHaveBeenLastCalledWith(
      null,
      '',
      '/organizations/org-1/code-reviews?platform=bitbucket'
    );
    expect(testControls?.location.search).toBe('?platform=bitbucket');
    expect(container.querySelector('[data-testid="bitbucket-config"]')).not.toBeNull();

    await selectTab('Jobs');
    expect(mockPush).not.toHaveBeenCalled();
    expect(testControls?.window.history.pushState).toHaveBeenLastCalledWith(
      null,
      '',
      '/organizations/org-1/code-reviews?platform=bitbucket&view=jobs'
    );
    expect(container.querySelector('[data-testid="jobs-panel"]')).not.toBeNull();

    await selectTab('GitHub');
    expect(mockPush).not.toHaveBeenCalled();
    expect(testControls?.window.history.pushState).toHaveBeenLastCalledWith(
      null,
      '',
      '/organizations/org-1/code-reviews'
    );
    expect(
      container.querySelector('[data-testid="review-config"]')?.getAttribute('data-platform')
    ).toBe('github');
  });

  it.each(['github', 'gitlab'] as const)(
    'forwards the billing permission to ReviewConfigForm on the %s config tab',
    async platform => {
      const ownerProps = await pageClientProps({ platform }, 'owner');
      expect(ownerProps.canManageGitLab).toBe(true);
      renderClient(ownerProps);
      const ownerForm = container.querySelector('[data-testid="review-config"]');
      expect(ownerForm?.getAttribute('data-platform')).toBe(platform);
      expect(ownerForm?.getAttribute('data-can-manage')).toBe('true');

      if (root) act(() => root?.unmount());
      root = undefined;
      cleanup?.();
      cleanup = undefined;

      const memberProps = await pageClientProps({ platform }, 'member');
      expect(memberProps.canManageGitLab).toBe(false);
      renderClient(memberProps);
      const memberForm = container.querySelector('[data-testid="review-config"]');
      expect(memberForm?.getAttribute('data-platform')).toBe(platform);
      expect(memberForm?.getAttribute('data-can-manage')).toBe('false');
    }
  );

  it.each([
    { platform: 'github', connected: true, forwarded: true },
    // Org GitHub status only reflects workflow connections; delegated agent-only
    // organizations rely on the repository listing to report their connection.
    { platform: 'github', connected: false, forwarded: undefined },
    { platform: 'gitlab', connected: true, forwarded: true },
    { platform: 'gitlab', connected: false, forwarded: false },
  ] as const)(
    'forwards the $platform connection status ($connected) to ReviewConfigForm',
    async ({ platform, connected, forwarded }) => {
      if (platform === 'github') {
        mockQueryData.getGitHubStatus = { connected };
      } else {
        mockQueryData.getGitLabStatus = { connected };
      }

      renderClient({ initialPlatform: platform, initialTab: 'config' });

      const form = container.querySelector('[data-testid="review-config"]');
      expect(form?.getAttribute('data-platform')).toBe(platform);
      expect(form?.getAttribute('data-integration-connected')).toBe(String(forwarded));
    }
  );

  it.each([
    {
      label: 'connected and ready',
      readiness: { connected: true, ready: true, missingRequiredScopes: [] },
      showsConfig: true,
      showsConnectionRequired: false,
      showsPermissionsRequired: false,
    },
    {
      label: 'connected without required permissions',
      readiness: {
        connected: true,
        ready: false,
        missingRequiredScopes: ['repository:write'],
      },
      showsConfig: true,
      showsConnectionRequired: false,
      showsPermissionsRequired: true,
    },
    {
      label: 'disconnected',
      readiness: { connected: false, ready: false, missingRequiredScopes: [] },
      showsConfig: false,
      showsConnectionRequired: true,
      showsPermissionsRequired: false,
    },
  ])(
    'renders initial Bitbucket selection when $label',
    async ({ readiness, showsConfig, showsConnectionRequired, showsPermissionsRequired }) => {
      mockQueryData.getBitbucketReadiness = readiness;

      renderClient({ initialPlatform: 'bitbucket', initialTab: 'config' });

      const bitbucketTab = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find(
        element => element.textContent?.trim().startsWith('Bitbucket')
      );
      expect(bitbucketTab?.getAttribute('aria-selected')).toBe('true');
      expect(container.querySelector('[data-testid="bitbucket-config"]') !== null).toBe(
        showsConfig
      );
      const text = container.textContent ?? '';
      expect(text.includes('Bitbucket connection required')).toBe(showsConnectionRequired);
      expect(text.includes('Code Reviewer permissions required')).toBe(showsPermissionsRequired);
    }
  );

  it('preserves platform and returnTo when switching GitLab tabs', async () => {
    renderClient({
      initialPlatform: 'gitlab',
      initialTab: 'config',
      returnTo: '/settings?x=1',
    });

    await selectTab('Analytics');
    expect(mockPush).not.toHaveBeenCalled();
    expect(testControls?.window.history.pushState).toHaveBeenLastCalledWith(
      null,
      '',
      '/organizations/org-1/code-reviews?platform=gitlab&tab=analytics&returnTo=%2Fsettings%3Fx%3D1'
    );

    await selectTab('Config');
    expect(mockPush).not.toHaveBeenCalled();
    expect(testControls?.window.history.pushState).toHaveBeenLastCalledWith(
      null,
      '',
      '/organizations/org-1/code-reviews?platform=gitlab&returnTo=%2Fsettings%3Fx%3D1'
    );
  });

  it('restores platform, tab, and Bitbucket view on popstate', async () => {
    renderClient({ initialPlatform: 'github', initialTab: 'config' });

    await dispatchPopState('?platform=gitlab&tab=analytics');
    const gitlabAnalytics = container.querySelector('[data-testid="analytics-panel"]');
    expect(gitlabAnalytics?.getAttribute('data-platform')).toBe('gitlab');
    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();
    expect(tab('Analytics').getAttribute('aria-selected')).toBe('true');

    await dispatchPopState('?platform=bitbucket&view=jobs');
    expect(container.querySelector('[data-testid="jobs-panel"]')).not.toBeNull();
    expect(tab('Jobs').getAttribute('aria-selected')).toBe('true');

    await dispatchPopState('?platform=gitlab&tab=memory');
    const gitlabConfig = container.querySelector('[data-testid="review-config"]');
    expect(gitlabConfig?.getAttribute('data-platform')).toBe('gitlab');
    expect(tab('Config').getAttribute('aria-selected')).toBe('true');
  });

  it('resyncs local state when initial props change', async () => {
    renderClient({ initialPlatform: 'github', initialTab: 'config' });

    await act(async () => {
      root?.render(
        createElement(ReviewAgentPageClient, {
          organizationId: 'org-1',
          organizationName: 'Acme',
          canManageGitLab: true,
          initialPlatform: 'bitbucket',
          initialTab: 'config',
          initialBitbucketView: 'jobs',
        })
      );
    });

    expect(container.querySelector('[data-testid="jobs-panel"]')).not.toBeNull();
    expect(tab('Jobs').getAttribute('aria-selected')).toBe('true');
  });

  it('passes the local-development council UI gate to the jobs panel', () => {
    renderClient({
      initialPlatform: 'github',
      initialTab: 'jobs',
      localCodeReviewDevelopmentEnabled: true,
    });

    const jobsPanel = container.querySelector('[data-testid="jobs-panel"]');
    expect(jobsPanel).not.toBeNull();
    expect(jobsPanel?.getAttribute('data-council-ui-enabled')).toBe('true');
  });

  it('loads every platform status so the inactive tab badges render on first paint', () => {
    mockQueryData.getGitHubStatus = { connected: true };
    mockQueryData.getGitLabStatus = { connected: true };
    mockQueryData.getBitbucketReadiness = {
      connected: true,
      ready: false,
      missingRequiredScopes: ['repository:write'],
    };

    renderClient({ initialPlatform: 'github', initialTab: 'config' });

    for (const key of ['getGitHubStatus', 'getGitLabStatus', 'getBitbucketReadiness']) {
      const queries = mockQueryOptions.filter(query => query.key === key);
      expect(queries.length).toBeGreaterThan(0);
      expect(queries.some(query => query.enabled === false)).toBe(false);
    }
    const text = container.textContent ?? '';
    expect(text).toContain('GitHubConnected');
    expect(text).toContain('GitLabConnected');
    expect(text).toContain('BitbucketPermissions');
  });

  it('preserves unrelated query params and returnTo from the current URL when switching tabs', async () => {
    renderClient({ initialPlatform: 'gitlab', initialTab: 'config' });
    if (!testControls) throw new Error('Test window not installed');
    testControls.setLocation(
      '/organizations/org-1/code-reviews?utm=1&platform=gitlab&returnTo=%2Fsettings%3Fx%3D1'
    );

    await selectTab('Analytics');
    const search = new URLSearchParams(testControls.location.search);
    expect(search.get('utm')).toBe('1');
    expect(search.get('platform')).toBe('gitlab');
    expect(search.get('tab')).toBe('analytics');
    expect(search.get('returnTo')).toBe('/settings?x=1');
  });

  it('restores returnTo on popstate and drops stale returnTo when the destination omits it', async () => {
    renderClient({ initialPlatform: 'github', initialTab: 'config', returnTo: '/stale' });
    if (!testControls) throw new Error('Test window not installed');

    await dispatchPopState('?platform=gitlab&returnTo=%2Fsettings%3Fx%3D1');
    await selectTab('Analytics');
    expect(new URLSearchParams(testControls.location.search).get('returnTo')).toBe('/settings?x=1');

    await dispatchPopState('?platform=gitlab');
    await selectTab('Config');
    expect(new URLSearchParams(testControls.location.search).has('returnTo')).toBe(false);
  });

  it('keeps state changes working when history.pushState throws or is unavailable', async () => {
    renderClient({ initialPlatform: 'github', initialTab: 'config' });

    if (!testControls) throw new Error('Test window not installed');
    testControls.window.history.pushState = jest.fn(() => {
      throw new Error('history disabled');
    });

    await selectTab('Analytics');
    expect(mockPush).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="analytics-panel"]')).not.toBeNull();

    testControls.window.history.pushState = undefined;
    await selectTab('Config');
    expect(mockPush).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="review-config"]')).not.toBeNull();
  });
});
