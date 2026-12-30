import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReviewAgentPageClient as ReviewAgentPageClientComponent } from './ReviewAgentPageClient';
import { parseReviewAgentUrlState } from './review-agent-url-state';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockPush = jest.fn<(href: string) => void>();
const mockQueryData: Record<string, unknown> = {};
const mockQueryOptions: Array<{ key: string; enabled: unknown }> = [];
const mockSearchListeners = new Set<() => void>();
const subscribeSearch = (listener: () => void) => {
  mockSearchListeners.add(listener);
  return () => {
    mockSearchListeners.delete(listener);
  };
};
const notifySearch = () => {
  for (const listener of mockSearchListeners) listener();
};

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
  useSearchParams: () => {
    const search = React.useSyncExternalStore(
      subscribeSearch,
      () => window.location.search,
      () => ''
    );
    return new URLSearchParams(search);
  },
}));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href?: string; children: React.ReactNode }) =>
    createElement('a', { href }, children),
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
  CodeReviewJobsCard: () => createElement('div', { 'data-testid': 'jobs-panel' }),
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
      notifySearch();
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
      notifySearch();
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
  let renderedProps: React.ComponentProps<typeof ReviewAgentPageClientComponent>;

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
    props: Partial<React.ComponentProps<typeof ReviewAgentPageClientComponent>> = {},
    search = ''
  ) {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    testControls = dom.controls;
    if (search) {
      testControls.setLocation(`/organizations/org-1/code-reviews${search}`);
    }
    renderedProps = {
      organizationId: 'org-1',
      organizationName: 'Acme',
      canManageGitLab: true,
      ...props,
    };
    root = createRoot(container);
    act(() => {
      root?.render(createElement(ReviewAgentPageClient, renderedProps));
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

  it('renders the Analytics tab when deep-linked with ?tab=analytics', () => {
    renderClient({}, '?tab=analytics');
    expect(container.querySelector('[data-testid="analytics-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();
    expect(tab('Analytics').getAttribute('aria-selected')).toBe('true');
  });

  it('validates the tab query parameter against the selected platform', () => {
    const tabFor = (search: string) => parseReviewAgentUrlState(new URLSearchParams(search)).tab;
    expect(tabFor('platform=gitlab&tab=analytics')).toBe('analytics');
    expect(tabFor('platform=gitlab&tab=memory')).toBe('config');
    expect(tabFor('platform=gitlab&tab=bogus')).toBe('config');
    expect(tabFor('')).toBe('config');
    expect(tabFor('platform=github&tab=jobs')).toBe('jobs');
    expect(tabFor('platform=github&view=jobs')).toBe('jobs');
    expect(tabFor('platform=gitlab&view=jobs')).toBe('jobs');
    expect(tabFor('platform=github&tab=config&view=jobs')).toBe('config');
    expect(tabFor('platform=github&tab=memory&view=jobs')).toBe('memory');
    expect(tabFor('platform=bitbucket&view=jobs')).toBe('config');
  });

  it.each(['github', 'gitlab'] as const)(
    'opens the Jobs tab for %s links built with view=jobs',
    platform => {
      if (platform === 'github') {
        mockQueryData.getGitHubStatus = { connected: true };
      } else {
        mockQueryData.getGitLabStatus = { connected: true };
      }
      renderClient({}, `?platform=${platform}&view=jobs`);
      expect(container.querySelector('[data-testid="jobs-panel"]')).not.toBeNull();
      expect(tab('Jobs').getAttribute('aria-selected')).toBe('true');
    }
  );

  it('renders GitLab Analytics when deep-linked with ?platform=gitlab&tab=analytics', () => {
    renderClient({}, '?platform=gitlab&tab=analytics');
    const panel = container.querySelector('[data-testid="analytics-panel"]');
    expect(panel?.getAttribute('data-platform')).toBe('gitlab');
    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();
  });

  it('preserves Bitbucket view parsing and switching', async () => {
    const urlState = parseReviewAgentUrlState(new URLSearchParams('platform=bitbucket&view=jobs'));
    expect(urlState.platform).toBe('bitbucket');
    expect(urlState.bitbucketView).toBe('jobs');

    renderClient({}, '?platform=bitbucket&view=jobs');
    expect(container.querySelector('[data-testid="jobs-panel"]')).not.toBeNull();
    expect(tab('Jobs').getAttribute('aria-selected')).toBe('true');
  });

  it('updates history URL and rendered state when switching GitHub tabs', async () => {
    renderClient();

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
    renderClient();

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
      renderClient({ canManageGitLab: true }, `?platform=${platform}`);
      const ownerForm = container.querySelector('[data-testid="review-config"]');
      expect(ownerForm?.getAttribute('data-platform')).toBe(platform);
      expect(ownerForm?.getAttribute('data-can-manage')).toBe('true');

      if (root) act(() => root?.unmount());
      root = undefined;
      cleanup?.();
      cleanup = undefined;

      renderClient({ canManageGitLab: false }, `?platform=${platform}`);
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

      renderClient({}, `?platform=${platform}`);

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

      renderClient({}, '?platform=bitbucket&view=config');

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
    renderClient({}, '?platform=gitlab&returnTo=%2Fsettings%3Fx%3D1');

    await selectTab('Analytics');
    expect(mockPush).not.toHaveBeenCalled();
    expect(testControls?.location.search).toContain('platform=gitlab');
    expect(testControls?.location.search).toContain('tab=analytics');
    expect(testControls?.location.search).toContain('returnTo=%2Fsettings%3Fx%3D1');

    await selectTab('Config');
    expect(mockPush).not.toHaveBeenCalled();
    expect(testControls?.location.search).toBe('?platform=gitlab&returnTo=%2Fsettings%3Fx%3D1');
  });

  it('preserves unrelated query parameters when changing tabs', async () => {
    renderClient({}, '?tab=config&returnTo=%2Fsettings%3Fx%3D1&success=github_connected&unknown=1');

    await selectTab('Analytics');

    const params = new URLSearchParams(testControls?.location.search ?? '');
    expect(params.get('tab')).toBe('analytics');
    expect(params.get('returnTo')).toBe('/settings?x=1');
    expect(params.get('success')).toBe('github_connected');
    expect(params.get('unknown')).toBe('1');
  });

  it('restores platform, tab, and Bitbucket view on history navigation', async () => {
    renderClient();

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

  it('updates returnTo from the restored URL on history navigation', async () => {
    renderClient({}, '?returnTo=%2Fsettings%3Fx%3D1');
    const returnLink = () =>
      Array.from(container.querySelectorAll<HTMLAnchorElement>('a')).find(anchor =>
        anchor.textContent?.includes('Return to setup')
      );
    expect(returnLink()?.getAttribute('href')).toBe('/settings?x=1&code_reviewer_return=true');

    await dispatchPopState('?returnTo=%2Fsettings%3Fx%3D2');
    expect(returnLink()?.getAttribute('href')).toBe('/settings?x=2&code_reviewer_return=true');
  });

  it('ignores invalid returnTo values', () => {
    renderClient({}, '?returnTo=https%3A%2F%2Fevil.example%2Fpath');

    expect(container.textContent).not.toContain('Return to setup');
    const installLink = Array.from(container.querySelectorAll<HTMLAnchorElement>('a')).find(
      anchor => anchor.textContent?.includes('Install GitHub App')
    );
    expect(installLink?.getAttribute('href')).toBe('/organizations/org-1/integrations/github');
  });

  it('loads every platform status so the inactive tab badges render on first paint', () => {
    mockQueryData.getGitHubStatus = { connected: true };
    mockQueryData.getGitLabStatus = { connected: true };
    mockQueryData.getBitbucketReadiness = {
      connected: true,
      ready: false,
      missingRequiredScopes: ['repository:write'],
    };

    renderClient();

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

  it('keeps tab controls usable when history.pushState throws or is unavailable', async () => {
    renderClient();

    if (!testControls) throw new Error('Test window not installed');
    testControls.window.history.pushState = jest.fn(() => {
      throw new Error('history disabled');
    });

    await selectTab('Analytics');
    expect(mockPush).not.toHaveBeenCalled();
    expect(testControls?.location.search).toBe('');
    expect(container.querySelector('[data-testid="analytics-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();

    testControls.window.history.pushState = undefined;
    await selectTab('Config');
    expect(mockPush).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="review-config"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="analytics-panel"]')).toBeNull();
  });
});
