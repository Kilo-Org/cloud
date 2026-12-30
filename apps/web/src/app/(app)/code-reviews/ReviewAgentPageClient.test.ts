import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReviewAgentPageClient as ReviewAgentPageClientComponent } from './ReviewAgentPageClient';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockPush = jest.fn<(href: string) => void>();
const mockSearchListeners = new Set<() => void>();
let mockSearch = '';
const setMockSearch = (search: string) => {
  mockSearch = search;
  for (const listener of mockSearchListeners) listener();
};
const mockReplace = jest.fn((href: string, _options?: { scroll?: boolean }) => {
  const url = new URL(href, 'https://example.test');
  setMockSearch(url.search);
});

type QueryRoute = 'githubStatus' | 'gitlabStatus' | 'config';

type QueryState = {
  data: unknown;
  isLoading: boolean;
  isError: boolean;
  isFetching?: boolean;
  error: unknown;
};

const mockQueryStates: Record<QueryRoute, QueryState> = {
  githubStatus: { data: { connected: false }, isLoading: false, isError: false, error: null },
  gitlabStatus: { data: { connected: false }, isLoading: false, isError: false, error: null },
  config: { data: { actionRequired: null }, isLoading: false, isError: false, error: null },
};

const mockRefetchByRoute = {
  githubStatus: jest.fn<() => Promise<unknown>>(() => Promise.resolve(undefined)),
  gitlabStatus: jest.fn<() => Promise<unknown>>(() => Promise.resolve(undefined)),
  config: jest.fn<() => Promise<unknown>>(() => Promise.resolve(undefined)),
};

const mockQueryEnabledByRoute: Partial<Record<QueryRoute, boolean | undefined>> = {};

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  useSearchParams: () => {
    React.useSyncExternalStore(
      listener => {
        mockSearchListeners.add(listener);
        return () => {
          mockSearchListeners.delete(listener);
        };
      },
      () => mockSearch,
      () => mockSearch
    );
    return new URLSearchParams(mockSearch);
  },
}));
type MockElementProps = Record<string, unknown> & { children?: React.ReactNode };

const mockElement = (tag: string, props: Record<string, unknown>, children?: React.ReactNode) =>
  createElement(tag, props as React.HTMLAttributes<HTMLElement>, children);

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: MockElementProps) =>
    mockElement('a', { href, ...props }, children),
}));
jest.mock('sonner', () => ({ toast: { error: jest.fn(), success: jest.fn() } }));
jest.mock('posthog-js/react', () => ({ useFeatureFlagEnabled: () => false }));
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { __query?: QueryRoute }) => {
    const route = options?.__query;
    if (!route) throw new Error('useQuery received an unrouted options object');
    return {
      ...mockQueryStates[route],
      refetch: mockRefetchByRoute[route],
    };
  },
}));
jest.mock('@/lib/trpc/utils', () => {
  const queryFor = (route: QueryRoute) => ({
    queryOptions: (_input?: unknown, options?: { enabled?: boolean }) => {
      mockQueryEnabledByRoute[route] = options?.enabled;
      return { queryKey: [route], __query: route, __enabled: options?.enabled };
    },
    queryKey: () => [route],
  });
  return {
    useTRPC: () => ({
      personalReviewAgent: {
        getGitHubStatus: queryFor('githubStatus'),
        getGitLabStatus: queryFor('gitlabStatus'),
        getReviewConfig: queryFor('config'),
      },
    }),
  };
});
jest.mock('@/components/SetPageTitle', () => ({
  SetPageTitle: ({ children }: { children?: React.ReactNode }) => children,
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children, variant: _variant, ...props }: MockElementProps) =>
    mockElement('span', props, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    asChild = false,
    variant,
    size: _size,
    ...props
  }: MockElementProps & { asChild?: boolean }) => {
    if (asChild && React.isValidElement<Record<string, unknown>>(children)) {
      const child = children as React.ReactElement<{ className?: string }>;
      const mergedProps = {
        ...props,
        'data-variant': variant ?? 'default',
        className: [props.className, child.props.className].filter(Boolean).join(' '),
      };
      return React.cloneElement(child, mergedProps as React.HTMLAttributes<HTMLElement>);
    }
    return mockElement(
      'button',
      { type: 'button', ...props, 'data-variant': variant ?? 'default' },
      children
    );
  },
}));
jest.mock('@/components/ui/alert', () => ({
  Alert: ({ children, variant, ...props }: MockElementProps) =>
    mockElement('div', { ...props, 'data-variant': variant ?? 'default' }, children),
  AlertTitle: ({ children, ...props }: MockElementProps) => mockElement('strong', props, children),
  AlertDescription: ({ children, ...props }: MockElementProps) =>
    mockElement('div', props, children),
}));
jest.mock('@/components/auth/GitHubLogo', () => ({ GitHubLogo: () => null }));
jest.mock('@/components/auth/GitLabLogo', () => ({ GitLabLogo: () => null }));
jest.mock('@/components/code-reviews/ReviewConfigForm', () => ({
  ReviewConfigForm: ({
    platform,
    integrationConnected,
  }: {
    platform: string;
    integrationConnected?: boolean;
  }) =>
    createElement('div', {
      'data-testid': 'review-config',
      'data-platform': platform,
      'data-integration-connected': String(integrationConnected),
    }),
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

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      location: { href: string };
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
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/code-reviews') }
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
    matchMedia: () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const history = {
    replaceState: (_state: unknown, _title: string, url?: string | URL | null) => {
      if (url == null) return;
      const next = new URL(String(url), window.location.href);
      window.location.href = next.toString();
    },
  };
  Object.defineProperty(window, 'history', {
    configurable: true,
    value: history,
  });
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('ReviewAgentPageClient test root missing');
  return {
    container: container as HTMLElement,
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

describe('ReviewAgentPageClient setup and configuration states', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    mockPush.mockReset();
    mockReplace.mockClear();
    mockRefetchByRoute.githubStatus.mockClear();
    mockRefetchByRoute.gitlabStatus.mockClear();
    mockRefetchByRoute.config.mockClear();
    mockQueryStates.githubStatus = {
      data: { connected: false },
      isLoading: false,
      isError: false,
      error: null,
    };
    mockQueryStates.gitlabStatus = {
      data: { connected: false },
      isLoading: false,
      isError: false,
      error: null,
    };
    mockQueryStates.config = {
      data: { actionRequired: null },
      isLoading: false,
      isError: false,
      error: null,
    };
    mockQueryEnabledByRoute.githubStatus = undefined;
    mockQueryEnabledByRoute.gitlabStatus = undefined;
  });

  function resetClient() {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  }

  afterEach(() => {
    resetClient();
  });

  async function flush(rounds = 3) {
    for (let index = 0; index < rounds; index += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  async function renderClient(
    props: Partial<React.ComponentProps<typeof ReviewAgentPageClientComponent>> = {},
    search = ''
  ) {
    mockSearch = search;
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ReviewAgentPageClient, {
          userId: 'user-1',
          userName: 'Test User',
          ...props,
        })
      );
    });
    await flush();
  }

  function buttonByText(text: string): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        element => element.textContent?.trim() === text
      ) ?? null
    );
  }

  function providerTab(name: 'GitHub' | 'GitLab'): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(tab =>
        tab.textContent?.trim().startsWith(name)
      ) ?? null
    );
  }

  async function activateProviderTab(tab: HTMLButtonElement | null) {
    expect(tab).not.toBeNull();
    await act(async () => {
      const event = new Event('mousedown', { bubbles: true });
      Object.defineProperties(event, {
        button: { value: 0 },
        ctrlKey: { value: false },
      });
      tab?.dispatchEvent(event);
    });
    await flush();
  }

  function preInstallTrigger(): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(element =>
        element.textContent?.includes('Pre-install review settings')
      ) ?? null
    );
  }

  async function setPreInstallExpanded(expanded: boolean) {
    const trigger = preInstallTrigger();
    expect(trigger).not.toBeNull();
    if (trigger?.getAttribute('aria-expanded') === String(expanded)) return;
    await act(async () => {
      trigger?.click();
    });
    await flush();
  }

  async function expandPreInstallSettings() {
    await setPreInstallExpanded(true);
  }

  async function collapsePreInstallSettings() {
    await setPreInstallExpanded(false);
  }

  it('focuses the disconnected GitHub screen on setup without operational tabs or settings form', async () => {
    await renderClient();

    const setupCta = container.querySelector<HTMLAnchorElement>('a[href="/integrations/github"]');
    expect(setupCta).not.toBeNull();
    expect(setupCta?.textContent).toContain('Install GitHub App');
    expect(setupCta?.closest('button')).toBeNull();
    expect(setupCta?.querySelector('button')).toBeNull();
    expect(container.querySelectorAll('a button, button a')).toHaveLength(0);
    expect(setupCta?.className).toContain('min-h-11');
    expect(setupCta?.className).toContain('sm:min-h-9');
    expect(setupCta?.className).toContain('focus-visible:ring');
    expect(setupCta?.getAttribute('data-variant')).toBe('default');

    // The setup card replaces the operational dashboard until the integration is connected,
    // while the pre-install settings stay visible so current coverage is never hidden.
    expect(container.textContent).toContain('Connect GitHub to start reviewing pull requests');
    expect(container.querySelector('[data-testid="jobs-panel"]')).toBeNull();
    expect(container.querySelector('[data-testid="memory-panel"]')).toBeNull();

    // Setup steps sit directly on the parent card surface instead of nested sub-cards.
    const setupSteps = Array.from(container.querySelectorAll<HTMLElement>('ol > li'));
    expect(setupSteps).toHaveLength(3);
    for (const step of setupSteps) {
      expect(step.className).not.toMatch(/\brounded-/);
      expect(step.className).not.toContain('bg-surface');
    }

    const tabLists = Array.from(container.querySelectorAll<HTMLElement>('[role="tablist"]'));
    expect(tabLists).toHaveLength(1);
    for (const tabList of tabLists) {
      expect(tabList.className).toContain('h-auto');
    }
    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(tabs).toHaveLength(2);
    for (const tab of tabs) {
      expect(tab.textContent).not.toContain('Jobs');
      expect(tab.textContent).not.toContain('Memory');
      expect(tab.hasAttribute('disabled')).toBe(false);
      expect(tab.className).toContain('min-h-11');
      expect(tab.className).toContain('sm:min-h-9');
      expect(tab.className).toContain('focus-visible:ring');
    }

    // Pre-install settings are expanded by default so the coverage status and scope controls are
    // immediately observable, and remain collapsible for users who want to focus on setup.
    const trigger = preInstallTrigger();
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(trigger?.className).toContain('min-h-11');
    expect(trigger?.className).toContain('sm:min-h-9');
    expect(trigger?.className).toContain('focus-visible:ring');
    const config = container.querySelector<HTMLElement>('[data-testid="review-config"]');
    expect(config).not.toBeNull();
    expect(config?.getAttribute('data-platform')).toBe('github');
    expect(config?.getAttribute('data-integration-connected')).toBe('false');
  });

  it('keeps pre-install settings collapsible and restores them with a secondary Save action', async () => {
    await renderClient();

    await collapsePreInstallSettings();
    expect(preInstallTrigger()?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();

    await expandPreInstallSettings();

    const trigger = preInstallTrigger();
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    const setupCta = container.querySelector<HTMLAnchorElement>('a[href="/integrations/github"]');
    expect(setupCta?.getAttribute('data-variant')).toBe('default');
    const config = container.querySelector<HTMLElement>('[data-testid="review-config"]');
    expect(config).not.toBeNull();
    expect(config?.getAttribute('data-platform')).toBe('github');
    expect(config?.getAttribute('data-integration-connected')).toBe('false');
  });

  it('focuses the disconnected GitLab screen on setup at ?platform=gitlab', async () => {
    await renderClient({}, '?platform=gitlab');

    const setupCta = container.querySelector<HTMLAnchorElement>('a[href="/integrations/gitlab"]');
    expect(setupCta).not.toBeNull();
    expect(setupCta?.textContent).toContain('Connect GitLab');
    expect(setupCta?.closest('button')).toBeNull();
    expect(setupCta?.querySelector('button')).toBeNull();
    expect(setupCta?.className).toContain('min-h-11');
    expect(setupCta?.className).toContain('sm:min-h-9');
    expect(setupCta?.getAttribute('data-variant')).toBe('default');
    expect(container.textContent).toContain('Connect GitLab to start reviewing merge requests');
    expect(preInstallTrigger()).not.toBeNull();

    await collapsePreInstallSettings();
    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();
    await expandPreInstallSettings();

    const config = container.querySelector<HTMLElement>('[data-testid="review-config"]');
    expect(config?.getAttribute('data-platform')).toBe('gitlab');
    expect(config?.getAttribute('data-integration-connected')).toBe('false');
  });

  it('renders the connected happy state with operational tabs and semantic Connected badges', async () => {
    mockQueryStates.githubStatus = {
      data: { connected: true },
      isLoading: false,
      isError: false,
      error: null,
    };
    mockQueryStates.gitlabStatus = {
      data: { connected: true },
      isLoading: false,
      isError: false,
      error: null,
    };

    await renderClient();

    expect(container.querySelector('a[href="/integrations/github"]')).toBeNull();
    expect(container.textContent).not.toContain('Connect GitHub to start reviewing pull requests');
    const connectedBadges = Array.from(container.querySelectorAll<HTMLElement>('span')).filter(
      element => element.textContent?.trim() === 'Connected'
    );
    expect(connectedBadges.length).toBeGreaterThanOrEqual(2);
    for (const badge of connectedBadges) {
      expect(badge.className).toContain('text-status-success');
      expect(badge.className).toContain('bg-status-success-surface');
      expect(badge.className).toContain('border-status-success-border');
    }
    expect(container.querySelector('[data-testid="review-config"]')).not.toBeNull();
    expect(
      container
        .querySelector<HTMLElement>('[data-testid="review-config"]')
        ?.getAttribute('data-integration-connected')
    ).toBe('true');

    const dashboardTabList = Array.from(
      container.querySelectorAll<HTMLElement>('[role="tablist"]')
    ).find(list => list.textContent?.includes('Jobs'));
    expect(dashboardTabList).toBeDefined();
    expect(dashboardTabList?.className).toContain('h-auto');
    const dashboardTabs = Array.from(
      dashboardTabList?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []
    );
    expect(dashboardTabs.map(tab => tab.textContent?.trim())).toEqual(['Config', 'Jobs', 'Memory']);
    for (const tab of dashboardTabs) {
      expect(tab.className).toContain('min-h-11');
      expect(tab.className).toContain('sm:min-h-9');
      expect(tab.className).toContain('focus-visible:ring');
    }
  });

  it('visually separates the repository provider switcher from dashboard section tabs', async () => {
    await renderClient();

    const providerTabList = container.querySelector<HTMLElement>(
      '[role="tablist"][aria-label="Repository provider"]'
    );
    expect(providerTabList).not.toBeNull();
    expect(providerTabList?.className).toContain('bg-surface-raised');
    expect(providerTabList?.className).toContain('border-border');
    expect(providerTabList?.className).toContain('grid-cols-2');
    expect(providerTabList?.className).toContain('sm:inline-grid');
    expect(providerTabList?.className).not.toContain('rounded-none');

    const providerTabs = Array.from(
      providerTabList?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []
    );
    expect(providerTabs).toHaveLength(2);
    for (const tab of providerTabs) {
      expect(tab.className).toContain('data-[state=active]:bg-surface-selected');
      expect(tab.className).toContain('data-[state=active]:border-[color:var(--border-strong)]');
      expect(tab.className).toContain('hover:bg-surface-hover');
      expect(tab.className).toContain('min-h-11');
      expect(tab.className).toContain('sm:min-h-9');
      expect(tab.className).toContain('focus-visible:ring-[3px]');
      expect(tab.className).toContain('motion-reduce:transition-none');
    }

    resetClient();

    mockQueryStates.githubStatus = {
      data: { connected: true },
      isLoading: false,
      isError: false,
      error: null,
    };
    await renderClient();

    const connectedProviderTabList = container.querySelector<HTMLElement>(
      '[role="tablist"][aria-label="Repository provider"]'
    );
    const dashboardTabList = container.querySelector<HTMLElement>(
      '[role="tablist"][aria-label="Code Reviewer sections"]'
    );
    expect(connectedProviderTabList).not.toBeNull();
    expect(dashboardTabList).not.toBeNull();
    expect(connectedProviderTabList).not.toBe(dashboardTabList);
    expect(connectedProviderTabList?.className).toContain('bg-surface-raised');
    expect(connectedProviderTabList?.className).not.toContain('rounded-none');
    expect(dashboardTabList?.className).toContain('rounded-none');
    expect(dashboardTabList?.className).toContain('border-b');
    expect(dashboardTabList?.className).toContain('bg-transparent');
    expect(dashboardTabList?.className).toContain('p-0');
    expect(dashboardTabList?.className).toContain('gap-6');
    expect(dashboardTabList?.className).not.toContain('bg-surface-raised');

    const dashboardTabs = Array.from(
      dashboardTabList?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []
    );
    expect(dashboardTabs).toHaveLength(3);
    for (const tab of dashboardTabs) {
      expect(tab.className).toContain('rounded-none');
      expect(tab.className).toContain('border-b-2');
      expect(tab.className).toContain('data-[state=active]:border-foreground');
      expect(tab.className).toContain('data-[state=active]:bg-transparent');
      expect(tab.className).toContain('data-[state=active]:shadow-none');
      expect(tab.className).not.toContain('data-[state=active]:bg-surface-selected');
      expect(tab.className).not.toContain(
        'data-[state=active]:border-[color:var(--border-strong)]'
      );
      expect(tab.className).toContain('min-h-11');
      expect(tab.className).toContain('sm:min-h-9');
      expect(tab.className).toContain('focus-visible:ring-[3px]');
      expect(tab.className).toContain('motion-reduce:transition-none');
    }

    resetClient();

    mockQueryStates.gitlabStatus = {
      data: { connected: true },
      isLoading: false,
      isError: false,
      error: null,
    };
    await renderClient({}, '?platform=gitlab');

    const gitlabTabList = container.querySelector<HTMLElement>(
      '[role="tablist"][aria-label="Code Reviewer sections"]'
    );
    expect(gitlabTabList?.className).toContain('rounded-none');
    expect(gitlabTabList?.className).toContain('border-b');
    expect(gitlabTabList?.className).toContain('bg-transparent');
    const gitlabTabs = Array.from(
      gitlabTabList?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []
    );
    expect(gitlabTabs.map(tab => tab.textContent?.trim())).toEqual(['Config', 'Jobs']);
    for (const tab of gitlabTabs) {
      expect(tab.className).toContain('data-[state=active]:border-foreground');
      expect(tab.className).toContain('data-[state=active]:bg-transparent');
      expect(tab.className).not.toContain('data-[state=active]:bg-surface-selected');
    }
  });

  it('reports integration connected to the form only once the integration is connected', async () => {
    await renderClient();

    expect(
      container
        .querySelector<HTMLElement>('[data-testid="review-config"]')
        ?.getAttribute('data-integration-connected')
    ).toBe('false');

    resetClient();

    mockQueryStates.githubStatus = {
      data: { connected: true },
      isLoading: false,
      isError: false,
      error: null,
    };
    await renderClient();

    expect(container.querySelector('a[href="/integrations/github"]')).toBeNull();
    expect(container.querySelector('[data-testid="review-config"]')).not.toBeNull();
    expect(
      container
        .querySelector<HTMLElement>('[data-testid="review-config"]')
        ?.getAttribute('data-integration-connected')
    ).toBe('true');
  });

  it('keeps Save Configuration primary in local development mode without an installed app', async () => {
    await renderClient({ localCodeReviewDevelopmentEnabled: true });

    expect(container.querySelector('a[href="/integrations/github"]')).toBeNull();
    expect(container.querySelector('[data-testid="review-config"]')).not.toBeNull();
    expect(
      container
        .querySelector<HTMLElement>('[data-testid="review-config"]')
        ?.getAttribute('data-integration-connected')
    ).toBe('true');
  });

  it('shows a loading state while the connection status is pending', async () => {
    mockQueryStates.githubStatus = {
      data: undefined,
      isLoading: true,
      isError: false,
      error: null,
    };

    await renderClient();

    const status = container.querySelector<HTMLElement>('[role="status"]');
    expect(status?.textContent).toContain('Checking GitHub connection');
    expect(status?.textContent).toContain('Loading your GitHub App installation status');
    expect(container.querySelector('a[href="/integrations/github"]')).toBeNull();
    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();
    expect(container.querySelector('[data-testid="jobs-panel"]')).toBeNull();
    expect(preInstallTrigger()).toBeNull();
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2);
  });

  it('shows the connection loading state when the status query is pending without a fetch', async () => {
    mockQueryStates.githubStatus = {
      data: undefined,
      isLoading: false,
      isError: false,
      error: null,
    };

    await renderClient();

    const status = container.querySelector<HTMLElement>('[role="status"]');
    expect(status?.textContent).toContain('Checking GitHub connection');
    expect(container.querySelector('a[href="/integrations/github"]')).toBeNull();
    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();
  });

  it('keeps cached connection status when a background status refetch fails', async () => {
    mockQueryStates.githubStatus = {
      data: { connected: true },
      isLoading: false,
      isError: true,
      error: Object.assign(new Error('Temporary failure'), {
        data: { code: 'INTERNAL_SERVER_ERROR' },
      }),
    };

    await renderClient();

    expect(container.textContent).not.toContain('Could not check GitHub connection');
    expect(container.querySelector('a[href="/integrations/github"]')).toBeNull();
    expect(container.querySelector('[data-testid="review-config"]')).not.toBeNull();

    resetClient();

    mockQueryStates.gitlabStatus = {
      data: { connected: true },
      isLoading: false,
      isError: true,
      error: Object.assign(new Error('Temporary failure'), {
        data: { code: 'INTERNAL_SERVER_ERROR' },
      }),
    };
    await renderClient({}, '?platform=gitlab');

    expect(container.textContent).not.toContain('Could not check GitLab connection');
    expect(container.querySelector('a[href="/integrations/gitlab"]')).toBeNull();
    expect(container.querySelector('[data-testid="review-config"]')).not.toBeNull();
  });

  it('disables the retry control while a status retry is in flight', async () => {
    mockQueryStates.githubStatus = {
      data: undefined,
      isLoading: false,
      isError: true,
      isFetching: true,
      error: Object.assign(new Error('Temporary failure'), {
        data: { code: 'INTERNAL_SERVER_ERROR' },
      }),
    };

    await renderClient();

    const retrying = buttonByText('Retrying...');
    expect(retrying).not.toBeNull();
    expect(retrying?.hasAttribute('disabled')).toBe(true);
    expect(buttonByText('Try again')).toBeNull();
    expect(container.querySelector('a[href="/integrations/github"]')).toBeNull();
    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();
  });

  it('offers retry for a retryable status error', async () => {
    mockQueryStates.githubStatus = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: Object.assign(new Error('Temporary failure'), {
        data: { code: 'INTERNAL_SERVER_ERROR' },
      }),
    };

    await renderClient();

    expect(container.textContent).toContain('Could not check GitHub connection');
    expect(container.textContent).toContain('Check your connection and try again');
    const retry = buttonByText('Try again');
    expect(retry).not.toBeNull();
    expect(retry?.className).toContain('min-h-11');
    expect(retry?.className).toContain('sm:min-h-9');

    await act(async () => {
      retry?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(mockRefetchByRoute.githubStatus).toHaveBeenCalledTimes(1);
  });

  it('shows access guidance without retry for a non-retryable status error', async () => {
    mockQueryStates.githubStatus = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: Object.assign(new Error('Forbidden'), { data: { code: 'FORBIDDEN' } }),
    };

    await renderClient();

    expect(container.textContent).toContain('Could not check GitHub connection');
    expect(container.textContent).toContain('You do not have access to this information');
    expect(buttonByText('Try again')).toBeNull();
    expect(container.querySelector('a[href="/integrations/github"]')).toBeNull();
    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();
  });

  it('replaces the config form with a retryable config error state', async () => {
    mockQueryStates.githubStatus = {
      data: { connected: true },
      isLoading: false,
      isError: false,
      error: null,
    };
    mockQueryStates.config = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: Object.assign(new Error('Request timed out'), { data: { code: 'TIMEOUT' } }),
    };

    await renderClient();

    expect(container.querySelector('[data-testid="review-config"]')).toBeNull();
    expect(container.textContent).toContain('Could not load review settings');
    const retry = buttonByText('Try again');
    expect(retry).not.toBeNull();

    await act(async () => {
      retry?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(mockRefetchByRoute.config).toHaveBeenCalledTimes(1);
  });

  it('enables only the active provider status query and flips it when switching tabs', async () => {
    await renderClient({}, '');
    expect(mockQueryEnabledByRoute.githubStatus).toBe(true);
    expect(mockQueryEnabledByRoute.gitlabStatus).toBe(false);

    await activateProviderTab(providerTab('GitLab'));
    expect(mockQueryEnabledByRoute.githubStatus).toBe(false);
    expect(mockQueryEnabledByRoute.gitlabStatus).toBe(true);

    await activateProviderTab(providerTab('GitHub'));
    expect(mockQueryEnabledByRoute.githubStatus).toBe(true);
    expect(mockQueryEnabledByRoute.gitlabStatus).toBe(false);

    resetClient();

    await renderClient({}, '?platform=gitlab');
    expect(mockQueryEnabledByRoute.githubStatus).toBe(false);
    expect(mockQueryEnabledByRoute.gitlabStatus).toBe(true);
  });

  it('switches provider tabs through the URL while preserving unrelated query parameters', async () => {
    mockQueryStates.githubStatus = {
      data: { connected: false },
      isLoading: false,
      isError: false,
      error: null,
    };
    mockQueryStates.gitlabStatus = {
      data: { connected: true },
      isLoading: false,
      isError: false,
      error: null,
    };
    mockQueryStates.config = {
      data: { actionRequired: null, platforms: {} },
      isLoading: false,
      isError: false,
      error: null,
    };

    await renderClient({}, '?returnTo=%2Fsettings%3Fx%3D1');

    await activateProviderTab(providerTab('GitLab'));

    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplace).toHaveBeenLastCalledWith(
      '/code-reviews?returnTo=%2Fsettings%3Fx%3D1&platform=gitlab',
      { scroll: false }
    );
    const gitlabConfig = container.querySelector<HTMLElement>('[data-testid="review-config"]');
    expect(gitlabConfig).not.toBeNull();
    expect(gitlabConfig?.getAttribute('data-platform')).toBe('gitlab');

    await activateProviderTab(providerTab('GitHub'));

    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplace).toHaveBeenLastCalledWith('/code-reviews?returnTo=%2Fsettings%3Fx%3D1', {
      scroll: false,
    });
    const githubConfig = container.querySelector<HTMLElement>('[data-testid="review-config"]');
    expect(githubConfig).not.toBeNull();
    expect(githubConfig?.getAttribute('data-platform')).toBe('github');
  });

  it('derives the rendered provider from the URL query parameter', async () => {
    mockReplace.mockImplementationOnce(() => {});
    await renderClient({}, '?platform=gitlab');
    expect(
      container
        .querySelector<HTMLElement>('[data-testid="review-config"]')
        ?.getAttribute('data-platform')
    ).toBe('gitlab');

    await activateProviderTab(providerTab('GitHub'));

    expect(mockReplace).toHaveBeenLastCalledWith('/code-reviews', { scroll: false });
    expect(
      container
        .querySelector<HTMLElement>('[data-testid="review-config"]')
        ?.getAttribute('data-platform')
    ).toBe('gitlab');
  });

  it('shows the config error inside pre-install settings for disconnected users', async () => {
    mockQueryStates.config = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: Object.assign(new Error('Forbidden'), { data: { code: 'FORBIDDEN' } }),
    };

    await renderClient();

    expect(container.querySelector('a[href="/integrations/github"]')).not.toBeNull();
    expect(container.textContent).toContain('Could not load review settings');
    expect(buttonByText('Try again')).toBeNull();
    expect(container.querySelector('a[href="/integrations/github"]')).not.toBeNull();

    await collapsePreInstallSettings();
    expect(container.textContent).not.toContain('Could not load review settings');

    await expandPreInstallSettings();
    expect(container.textContent).toContain('Could not load review settings');
  });
});
