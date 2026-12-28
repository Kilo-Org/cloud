import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Platform } from '@/lib/integrations/platform-definitions';
import type { PlatformIntegrationSetupStatus } from '@/lib/integrations/platform-integration-setup-status';

type IntegrationsHubComponent = (props: { organizationId?: string }) => React.ReactNode;
type BuildPlatforms = (
  installationStatuses: readonly PlatformIntegrationSetupStatus[],
  organizationId?: string
) => Platform[];
type GetPlatformDefinitionCount = (organizationId?: string) => number;

let IntegrationsHub: IntegrationsHubComponent;
let buildPlatforms: BuildPlatforms;
let getPlatformDefinitionCountForOwner: GetPlatformDefinitionCount;

Object.assign(globalThis, { React });

type QueryState = {
  data?: unknown;
  isLoading?: boolean;
  isError?: boolean;
  error?: unknown;
  isFetching?: boolean;
};

const mockPush = jest.fn<(path: string) => void>();
const mockInstallationRefetch = jest.fn<() => Promise<unknown>>(async () => undefined);
const mockGithubRefetch = jest.fn<() => Promise<unknown>>(async () => undefined);
const mockQueryState: { installation: QueryState; github: QueryState } = {
  installation: {},
  github: {},
};

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    platformIntegrations: {
      listSetupStatus: {
        queryOptions: (input: unknown) => ({
          queryKey: ['platformIntegrations', 'listSetupStatus', input],
        }),
      },
    },
    githubApps: {
      getUserAuthorization: {
        queryOptions: () => ({ queryKey: ['githubApps', 'getUserAuthorization'] }),
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { queryKey?: unknown[]; enabled?: boolean }) => {
    const isInstallation = options.queryKey?.[0] === 'platformIntegrations';
    if (!isInstallation && options.enabled === false) {
      return {
        data: undefined,
        isLoading: false,
        isError: false,
        error: null,
        isFetching: false,
        refetch: mockGithubRefetch,
      };
    }
    const state = isInstallation ? mockQueryState.installation : mockQueryState.github;
    return {
      data: state.data,
      isLoading: state.isLoading ?? false,
      isError: state.isError ?? false,
      error: state.error ?? null,
      isFetching: state.isFetching ?? false,
      refetch: isInstallation ? mockInstallationRefetch : mockGithubRefetch,
    };
  },
}));

jest.mock('@/lib/integrations/platform-definitions', () => {
  const actual = jest.requireActual<Record<string, unknown> & { buildPlatforms: BuildPlatforms }>(
    '@/lib/integrations/platform-definitions'
  );
  return {
    ...actual,
    buildPlatforms: jest.fn((...args: Parameters<BuildPlatforms>) =>
      actual.buildPlatforms(...args)
    ),
  };
});

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
    linkedom = requireFromNext('linkedom') as LinkedomModule;
  }

  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  if (!window.location) window.location = { protocol: 'about:' };
  (document as Document & { oninput?: unknown }).oninput = null;
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  const names = [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Text',
    'Comment',
    'DocumentFragment',
    'Document',
    'SVGElement',
    'Event',
    'CustomEvent',
    'navigator',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  for (const name of names) previous.set(name, globals[name]);
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

function findButton(container: Element, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(element =>
    element.textContent?.includes(label)
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  return button as HTMLButtonElement;
}

function findButtonByText(container: Element, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    element => element.textContent?.trim() === label
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  return button as HTMLButtonElement;
}

function visiblePlatformIds(container: Element): string[] {
  return Array.from(container.querySelectorAll('[data-slot="platform-card"]')).map(
    element => element.getAttribute('data-platform') ?? ''
  );
}

function searchInputValue(container: Element) {
  return container.querySelector<HTMLInputElement>('#integrations-search')?.value;
}

async function typeIntoSearch(container: Element, value: string) {
  const input = container.querySelector<HTMLInputElement>('#integrations-search');
  if (!input) throw new Error('Missing integrations search input');

  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
    if (!setter) throw new Error('Input value setter missing');
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
}

async function renderHub(props: { organizationId?: string } = {}) {
  const dom = installDom();
  let root: Root | undefined;
  try {
    const { createRoot } = await import('react-dom/client');
    await act(async () => {
      root = createRoot(dom.container);
      root.render(<IntegrationsHub {...props} />);
    });
    if (!root) throw new Error('Failed to create React root');
  } catch (error) {
    try {
      if (root) {
        act(() => {
          root?.unmount();
        });
      }
    } catch {
      // Preserve the setup error; globals are still restored below.
    }
    dom.cleanup();
    throw error;
  }
  const mountedRoot: Root = root;

  return {
    dom,
    root: mountedRoot,
    cleanup: () => {
      try {
        act(() => {
          mountedRoot.unmount();
        });
      } finally {
        dom.cleanup();
      }
    },
  };
}

async function clickButton(container: Element, label: string) {
  await act(async () => {
    findButtonByText(container, label).click();
    await Promise.resolve();
  });
}

function integrationStatus(
  platform: PlatformIntegrationSetupStatus['platform'],
  installed: boolean
): PlatformIntegrationSetupStatus {
  return { platform, installed, installation: null };
}

beforeAll(async () => {
  const [hubModule, definitionsModule] = await Promise.all([
    import('./IntegrationsHub'),
    import('@/lib/integrations/platform-definitions'),
  ]);
  IntegrationsHub = hubModule.IntegrationsHub;
  buildPlatforms = definitionsModule.buildPlatforms as BuildPlatforms;
  getPlatformDefinitionCountForOwner = definitionsModule.getPlatformDefinitionCountForOwner;
});

beforeEach(() => {
  jest.clearAllMocks();
  mockQueryState.installation = { data: [] };
  mockQueryState.github = { data: { connected: false, revoked: false } };
});

describe('IntegrationsHub loading state', () => {
  test.each([
    { organizationId: undefined, label: 'Loading integrations…' },
    {
      organizationId: '00000000-0000-4000-8000-000000000001',
      label: 'Loading organization integrations…',
    },
  ])(
    'renders owner-scoped anatomy-matched skeletons inside the three-column grid ($organizationId)',
    ({ organizationId, label }) => {
      mockQueryState.installation = { isLoading: true };
      mockQueryState.github = { isLoading: true };

      const html = renderToStaticMarkup(<IntegrationsHub organizationId={organizationId} />);
      const expectedCount = getPlatformDefinitionCountForOwner(organizationId);

      expect(html).toContain('role="status"');
      expect(html).toContain('aria-busy="true"');
      expect(html).toContain('md:grid-cols-2');
      expect(html).toContain('lg:grid-cols-3');
      expect(html).toContain(label);
      expect((html.match(/data-slot="platform-card-skeleton"/g) ?? []).length).toBe(expectedCount);
      expect(html).toContain('data-slot="skeleton"');
      expect(html).toContain('bg-accent');
      expect(html).not.toContain('bg-muted');
      expect(html).not.toContain('Not Installed');
    }
  );
});

describe('IntegrationsHub error state', () => {
  test('shows a retryable alert card instead of falling through to platform cards', () => {
    mockQueryState.installation = {
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    };

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('role="alert"');
    expect(html).toContain('Unable to load integrations');
    expect(html).toContain('Retry');
    expect(html).toContain('min-h-control-touch');
    expect(html).toContain('sm:min-h-9');
    expect(html).not.toContain('Not Installed');
    expect(html).not.toContain('Configure');
  });

  test('shows pending copy and disables the retry action while retrying', () => {
    mockQueryState.installation = {
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      isFetching: true,
    };

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('Retrying…');
    expect(html).toContain('disabled=""');
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain('>Retry<');
  });

  test('treats a failed GitHub identity query on personal integrations as an error', () => {
    mockQueryState.installation = { data: [] };
    mockQueryState.github = {
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    };

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('role="alert"');
    expect(html).toContain('Unable to load integrations');
    expect(html).not.toContain('Not Installed');
    expect(html).not.toContain('Manage Integration');
  });

  test.each([
    {
      code: 'FORBIDDEN',
      title: 'You don’t have access to integrations',
      guidance: 'doesn’t have permission to view integrations',
    },
    {
      code: 'UNAUTHORIZED',
      title: 'Sign in to view integrations',
      guidance: 'Your session has expired',
    },
    {
      code: 'NOT_FOUND',
      title: 'Integrations could not be found',
      guidance: 'Integrations could not be found for this account',
    },
    {
      code: 'BAD_REQUEST',
      title: 'Integration request could not be completed',
      guidance: 'The page requested invalid integration details',
    },
    {
      code: 'METHOD_NOT_SUPPORTED',
      title: 'Integrations could not be loaded',
      guidance: 'Integrations are not available in this environment',
    },
    {
      code: 'PAYLOAD_TOO_LARGE',
      title: 'Integrations response could not be loaded',
      guidance: 'The integration status was too large to display',
    },
  ])('shows $code guidance without a retry action', ({ code, title, guidance }) => {
    mockQueryState.installation = { isError: true, error: { data: { code } } };

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('role="alert"');
    expect(html).toContain(title);
    expect(html).toContain(guidance);
    expect(html).not.toContain('<button');
    expect(html).not.toContain('Retry');
  });

  test('reads a non-retryable code nested under shape.data.code without retry copy', () => {
    mockQueryState.installation = {
      isError: true,
      error: { shape: { data: { code: 'PAYLOAD_TOO_LARGE' } } },
    };

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('Integrations response could not be loaded');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('Check your connection');
  });

  test('prefers a non-retryable code over a concurrent retryable failure', () => {
    mockQueryState.installation = {
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    };
    mockQueryState.github = {
      isError: true,
      error: { data: { code: 'METHOD_NOT_SUPPORTED' } },
    };

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('Integrations could not be loaded');
    expect(html).not.toContain('<button');
  });

  test('directs organization members without access to an organization admin', () => {
    mockQueryState.installation = {
      isError: true,
      error: { data: { code: 'FORBIDDEN' } },
    };

    const html = renderToStaticMarkup(
      <IntegrationsHub organizationId="00000000-0000-4000-8000-000000000001" />
    );

    expect(html).toContain('organization admin');
    expect(html).not.toContain('<button');
  });
});

describe('IntegrationsHub resting states', () => {
  test('shows a calm empty state when no platforms are available', () => {
    jest.mocked(buildPlatforms).mockReturnValueOnce([]);

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('No integrations available');
    expect(html).toContain('No integrations are available for your account yet');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain('Manage Integration');
  });

  test('renders integrations while the secondary GitHub identity status is still loading', () => {
    mockQueryState.installation = { data: [integrationStatus('github', false)] };
    mockQueryState.github = { isLoading: true };

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('GitHub');
    expect(html).toContain('Configure');
    expect(html).not.toContain('data-slot="platform-card-skeleton"');
  });

  test('preserves platform statuses, GitHub identity badges, and actions', () => {
    mockQueryState.installation = {
      data: [
        integrationStatus('github', true),
        integrationStatus('slack', true),
        integrationStatus('linear', false),
      ],
    };
    mockQueryState.github = { data: { connected: true, revoked: false } };

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('GitHub');
    expect(html).toContain('Identity connected');
    expect(html).toContain('Slack');
    expect(html).toContain('Installed');
    expect(html).toContain('Manage Integration');
    expect(html).toContain('Linear');
    expect(html).toContain('Not Installed');
    expect(html).toContain('Configure');
    expect(html).not.toContain('Discord');
    expect(html).not.toContain('role="alert"');
  });

  test('omits personal GitHub identity status on organization integrations', () => {
    mockQueryState.installation = { data: [integrationStatus('github', false)] };
    mockQueryState.github = { data: { connected: true, revoked: false } };

    const html = renderToStaticMarkup(
      <IntegrationsHub organizationId="00000000-0000-4000-8000-000000000001" />
    );

    expect(html).not.toContain('Identity connected');
    expect(html).toContain('Configure');
  });

  test('shows installation and GitHub identity badges separately with their semantic variants', () => {
    mockQueryState.installation = {
      data: [integrationStatus('github', true), integrationStatus('slack', false)],
    };
    mockQueryState.github = { data: { connected: false, revoked: true } };

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('Installed');
    expect(html).toContain('Reconnect identity');
    expect(html).toContain('Not Installed');
    expect(html).toContain('border-status-success-border');
    expect(html).toContain('border-status-warning-border');
    expect(html).toContain('bg-secondary');
  });
});

describe('IntegrationsHub filtering', () => {
  test('filters installed and enabled-not-installed providers for status options', async () => {
    mockQueryState.installation = {
      data: [
        integrationStatus('github', true),
        integrationStatus('slack', false),
        integrationStatus('linear', false),
      ],
    };

    const { dom, cleanup } = await renderHub();
    try {
      expect(visiblePlatformIds(dom.container)).toEqual(
        expect.arrayContaining(['github', 'slack', 'linear'])
      );

      await clickButton(dom.container, 'Connected');

      const connectedButton = findButtonByText(dom.container, 'Connected');
      expect(connectedButton.getAttribute('aria-pressed')).toBe('true');
      expect(visiblePlatformIds(dom.container)).toEqual(['github']);

      await clickButton(dom.container, 'Available');

      const availableButton = findButtonByText(dom.container, 'Available');
      expect(availableButton.getAttribute('aria-pressed')).toBe('true');
      expect(visiblePlatformIds(dom.container)).toContain('slack');
      expect(visiblePlatformIds(dom.container)).toContain('linear');
      expect(visiblePlatformIds(dom.container)).not.toContain('github');

      await clickButton(dom.container, 'All');

      expect(visiblePlatformIds(dom.container)).toEqual(
        expect.arrayContaining(['github', 'slack', 'linear'])
      );
    } finally {
      cleanup();
    }
  });

  test('keeps coming-soon providers in All but excludes them from Available', async () => {
    const platforms: Platform[] = [
      {
        id: 'github',
        name: 'GitHub',
        description: 'GitHub integration',
        status: 'installed',
        enabled: true,
        route: '/integrations/github',
      },
      {
        id: 'slack',
        name: 'Slack',
        description: 'Slack integration',
        status: 'not_installed',
        enabled: true,
        route: '/integrations/slack',
      },
      {
        id: 'discord',
        name: 'Discord',
        description: 'Discord integration',
        status: 'coming_soon',
        enabled: false,
      },
    ];
    const actualDefinitions = jest.requireActual<{ buildPlatforms: BuildPlatforms }>(
      '@/lib/integrations/platform-definitions'
    );
    const buildPlatformsMock = jest.mocked(buildPlatforms);
    buildPlatformsMock.mockReturnValue(platforms);

    let cleanup: (() => void) | undefined;
    try {
      const rendered = await renderHub();
      cleanup = rendered.cleanup;
      const { dom } = rendered;

      expect(visiblePlatformIds(dom.container)).toEqual(['github', 'slack', 'discord']);

      await clickButton(dom.container, 'Available');

      expect(visiblePlatformIds(dom.container)).toEqual(['slack']);

      await clickButton(dom.container, 'All');

      expect(visiblePlatformIds(dom.container)).toEqual(['github', 'slack', 'discord']);
    } finally {
      cleanup?.();
      buildPlatformsMock.mockImplementation(actualDefinitions.buildPlatforms);
    }
  });

  test('combines trimmed case-insensitive provider search with status filters and clears empty results', async () => {
    mockQueryState.installation = {
      data: [
        integrationStatus('github', true),
        integrationStatus('slack', true),
        integrationStatus('linear', false),
      ],
    };

    const { dom, cleanup } = await renderHub();
    try {
      const searchLabel = dom.container.querySelector('label[for="integrations-search"]');
      const statusGroup = dom.container.querySelector(
        '[role="group"][aria-labelledby="integrations-status-label"]'
      );
      const searchInput = dom.container.querySelector<HTMLInputElement>('#integrations-search');
      if (!searchInput) throw new Error('Missing integrations search input');
      const searchFocus = jest.fn<() => void>();
      Object.defineProperty(searchInput, 'focus', {
        configurable: true,
        writable: true,
        value: searchFocus,
      });
      expect(searchLabel?.textContent).toContain('Search providers');
      expect(statusGroup).not.toBeNull();
      expect(statusGroup?.className).toContain('sm:min-h-9');
      expect(statusGroup?.className).not.toContain('sm:h-9');

      await typeIntoSearch(dom.container, '  SL  ');

      expect(visiblePlatformIds(dom.container)).toEqual(['slack']);

      await clickButton(dom.container, 'Connected');

      expect(visiblePlatformIds(dom.container)).toEqual(['slack']);

      await clickButton(dom.container, 'Available');

      expect(visiblePlatformIds(dom.container)).toEqual([]);
      expect(dom.container.textContent).toContain('No matching integrations');
      expect(dom.container.querySelector('#integrations-search')).not.toBeNull();
      expect(findButtonByText(dom.container, 'All')).toBeTruthy();
      expect(searchInputValue(dom.container)).toBe('  SL  ');

      await clickButton(dom.container, 'Clear search and filters');

      expect(searchFocus).toHaveBeenCalledTimes(1);
      expect(searchInputValue(dom.container)).toBe('');
      expect(findButtonByText(dom.container, 'All').getAttribute('aria-pressed')).toBe('true');
      expect(visiblePlatformIds(dom.container)).toEqual(
        expect.arrayContaining(['github', 'slack', 'linear'])
      );
      expect(dom.container.textContent).not.toContain('No matching integrations');

      await typeIntoSearch(dom.container, '  gItHuB  ');

      expect(visiblePlatformIds(dom.container)).toEqual(['github']);

      const clearSearch = dom.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Clear search"]'
      );
      if (!clearSearch) throw new Error('Missing clear search button');
      await act(async () => {
        clearSearch.click();
        await Promise.resolve();
      });

      expect(searchFocus).toHaveBeenCalledTimes(2);
      expect(searchInputValue(dom.container)).toBe('');
      expect(visiblePlatformIds(dom.container)).toEqual(
        expect.arrayContaining(['github', 'slack', 'linear'])
      );
    } finally {
      cleanup();
    }
  });
});

describe('IntegrationsHub recovery flow', () => {
  test('retries failed queries and disables the action while pending', async () => {
    mockQueryState.installation = {
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    };
    mockQueryState.github = { data: { connected: true, revoked: false } };

    const { dom, root, cleanup } = await renderHub();
    try {
      await act(async () => {
        findButton(dom.container, 'Retry').click();
        await Promise.resolve();
      });

      expect(mockInstallationRefetch).toHaveBeenCalledTimes(1);
      expect(mockGithubRefetch).not.toHaveBeenCalled();

      mockQueryState.installation = {
        isError: true,
        error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
        isFetching: true,
      };
      await act(async () => {
        root.render(<IntegrationsHub key="pending" />);
      });
      expect(findButton(dom.container, 'Retrying…').disabled).toBe(true);

      mockQueryState.installation = {
        isError: true,
        error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      };
      mockQueryState.github = {
        isError: true,
        error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      };
      await act(async () => {
        root.render(<IntegrationsHub key="both-failed" />);
      });
      await act(async () => {
        findButton(dom.container, 'Retry').click();
        await Promise.resolve();
      });

      expect(mockInstallationRefetch).toHaveBeenCalledTimes(2);
      expect(mockGithubRefetch).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  test('navigates once when the platform action button is clicked', async () => {
    mockQueryState.installation = { data: [integrationStatus('github', true)] };
    mockQueryState.github = { data: { connected: true, revoked: false } };

    const { dom, cleanup } = await renderHub();
    try {
      await act(async () => {
        findButton(dom.container, 'Manage Integration').click();
      });

      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledWith('/integrations/github');
    } finally {
      cleanup();
    }
  });
});
