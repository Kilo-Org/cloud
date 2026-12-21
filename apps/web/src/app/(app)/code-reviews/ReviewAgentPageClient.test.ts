import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReviewAgentPageClient as ReviewAgentPageClientComponent } from './ReviewAgentPageClient';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockPush = jest.fn<(href: string) => void>();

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

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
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
    queryOptions: () => ({ queryKey: [route], __query: route }),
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
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function flush(rounds = 3) {
    for (let index = 0; index < rounds; index += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  async function renderClient(
    props: Partial<React.ComponentProps<typeof ReviewAgentPageClientComponent>> = {}
  ) {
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

  it('renders setup CTAs as single links with 44px mobile and 36px desktop targets', async () => {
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

    const tabLists = Array.from(container.querySelectorAll<HTMLElement>('[role="tablist"]'));
    expect(tabLists.length).toBeGreaterThanOrEqual(2);
    for (const tabList of tabLists) {
      expect(tabList.className).toContain('h-auto');
    }

    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(tabs.length).toBeGreaterThanOrEqual(5);
    for (const tab of tabs) {
      expect(tab.className).toContain('min-h-11');
      expect(tab.className).toContain('sm:min-h-9');
      expect(tab.className).toContain('focus-visible:ring');
    }
  });

  it('renders the GitLab setup CTA as a single link at ?platform=gitlab', async () => {
    await renderClient({ initialPlatform: 'gitlab' });

    const setupCta = container.querySelector<HTMLAnchorElement>('a[href="/integrations/gitlab"]');
    expect(setupCta).not.toBeNull();
    expect(setupCta?.textContent).toContain('Connect GitLab');
    expect(setupCta?.closest('button')).toBeNull();
    expect(setupCta?.querySelector('button')).toBeNull();
    expect(setupCta?.className).toContain('min-h-11');
    expect(setupCta?.className).toContain('sm:min-h-9');
    expect(setupCta?.getAttribute('data-variant')).toBe('default');
    expect(
      container
        .querySelector<HTMLElement>('[data-testid="review-config"]')
        ?.getAttribute('data-integration-connected')
    ).toBe('false');

    const dashboardTabs = Array.from(
      container.querySelectorAll<HTMLElement>('[role="tablist"]')
    ).filter(list => list.textContent?.includes('Jobs'));
    expect(dashboardTabs.length).toBeGreaterThan(0);
    for (const list of dashboardTabs) {
      expect(list.className).toContain('h-auto');
    }
    for (const tab of Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'))) {
      expect(tab.className).toContain('min-h-11');
      expect(tab.className).toContain('sm:min-h-9');
    }
  });

  it('renders the connected happy state with semantic Connected badges', async () => {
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
  });

  it('reports the integration connection state so only one primary action is filled', async () => {
    await renderClient();

    expect(
      container
        .querySelector<HTMLElement>('[data-testid="review-config"]')
        ?.getAttribute('data-integration-connected')
    ).toBe('false');

    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;

    mockQueryStates.githubStatus = {
      data: { connected: true },
      isLoading: false,
      isError: false,
      error: null,
    };
    await renderClient();

    expect(container.querySelector('a[href="/integrations/github"]')).toBeNull();
    expect(
      container
        .querySelector<HTMLElement>('[data-testid="review-config"]')
        ?.getAttribute('data-integration-connected')
    ).toBe('true');
  });

  it('keeps Save Configuration primary in local development mode without an installed app', async () => {
    await renderClient({ localCodeReviewDevelopmentEnabled: true });

    expect(container.querySelector('a[href="/integrations/github"]')).toBeNull();
    expect(
      container
        .querySelector<HTMLElement>('[data-testid="review-config"]')
        ?.getAttribute('data-integration-connected')
    ).toBe('true');
  });

  it('keeps Save Configuration secondary while the connection status is loading', async () => {
    mockQueryStates.githubStatus = {
      data: undefined,
      isLoading: true,
      isError: false,
      error: null,
    };

    await renderClient();

    expect(
      container
        .querySelector<HTMLElement>('[data-testid="review-config"]')
        ?.getAttribute('data-integration-connected')
    ).toBe('false');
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

    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;

    mockQueryStates.gitlabStatus = {
      data: { connected: true },
      isLoading: false,
      isError: true,
      error: Object.assign(new Error('Temporary failure'), {
        data: { code: 'INTERNAL_SERVER_ERROR' },
      }),
    };
    await renderClient({ initialPlatform: 'gitlab' });

    expect(container.textContent).not.toContain('Could not check GitLab connection');
    expect(container.querySelector('a[href="/integrations/gitlab"]')).toBeNull();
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
});
