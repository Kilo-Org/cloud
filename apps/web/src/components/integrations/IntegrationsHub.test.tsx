import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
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
let actualBuildPlatforms: BuildPlatforms;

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

// Linkedom dispatches input events but does not emulate the browser change-event plugin.
jest.mock('@/components/ui/input', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const { inputClassName } = jest.requireActual('@/components/ui/primitive-classnames') as {
    inputClassName: string;
  };
  return {
    Input: ({ className, onChange, ...props }: ComponentProps<'input'>) =>
      ReactActual.createElement('input', {
        ...props,
        className: className ? `${inputClassName} ${className}` : inputClassName,
        onInput: onChange,
      }),
  };
});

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

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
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

function findTab(container: Element, label: string): HTMLElement {
  const tab = Array.from(container.querySelectorAll('[role="tab"]')).find(
    element => element.textContent?.trim() === label
  );
  if (!tab) throw new Error(`Missing tab: ${label}`);
  return tab as HTMLElement;
}

async function selectTab(container: Element, label: string) {
  const tab = findTab(container, label);
  await act(async () => {
    const event = new Event('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'key', { value: 'Enter' });
    tab.dispatchEvent(event);
    await Promise.resolve();
  });
}

async function typeSearch(container: HTMLElement, value: string) {
  const input = container.querySelector('input[type="search"]') as HTMLInputElement | null;
  if (!input) throw new Error('Missing search input');
  await act(async () => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value');
    if (descriptor?.set) {
      descriptor.set.call(input, value);
    } else {
      input.value = value;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
}

function getRenderedPlatformIds(container: Element): string[] {
  return Array.from(container.querySelectorAll('[data-platform-id]')).map(
    element => element.getAttribute('data-platform-id') ?? ''
  );
}

function getSearchInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector('input[type="search"]') as HTMLInputElement | null;
  if (!input) throw new Error('Missing search input');
  return input;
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
  const actualDefinitionsModule = jest.requireActual<{
    buildPlatforms: BuildPlatforms;
  }>('@/lib/integrations/platform-definitions');
  IntegrationsHub = hubModule.IntegrationsHub;
  buildPlatforms = definitionsModule.buildPlatforms as BuildPlatforms;
  getPlatformDefinitionCountForOwner = definitionsModule.getPlatformDefinitionCountForOwner;
  actualBuildPlatforms = actualDefinitionsModule.buildPlatforms;
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(buildPlatforms).mockReset();
  jest.mocked(buildPlatforms).mockImplementation(actualBuildPlatforms);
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

  test('defaults to All with accessible filters and distinct provider icons', () => {
    mockQueryState.installation = {
      data: [
        integrationStatus('github', true),
        integrationStatus('slack', false),
        integrationStatus('gitlab', false),
      ],
    };

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="Filter integrations by status"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('>All<');
    expect(html).toContain('>Connected<');
    expect(html).toContain('>Available<');
    expect(html).toContain('Search integrations');
    expect(html).toContain('type="search"');
    expect(html).toContain('placeholder="Search by name or description"');
    expect(html).toContain('min-h-control-touch');
    expect(html).toContain('data-platform-icon="github"');
    expect(html).toContain('data-platform-icon="slack"');
    expect(html).toContain('data-platform-icon="gitlab"');
  });

  test('shows GitHub repository installation and identity badges side by side', () => {
    mockQueryState.installation = { data: [integrationStatus('github', true)] };
    mockQueryState.github = { data: { connected: true, revoked: false } };

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('Installed');
    expect(html).toContain('Identity connected');
    expect(html).toContain('Manage Integration');
  });

  test('shows revoked GitHub identity separately from repository installation', () => {
    mockQueryState.installation = { data: [integrationStatus('github', false)] };
    mockQueryState.github = { data: { connected: false, revoked: true } };

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('Not Installed');
    expect(html).toContain('Reconnect identity');
    expect(html).toContain(
      'Reconnect your GitHub identity to let Cloud Agent act as you. Repository access is managed separately.'
    );
    expect(html).toContain('Configure');
  });

  test('renders a decorative fallback icon for legacy providers without a logo', () => {
    jest.mocked(buildPlatforms).mockReturnValueOnce([
      {
        id: 'legacy' as Platform['id'],
        name: 'Legacy',
        description: 'Legacy integration',
        status: 'not_installed',
        enabled: true,
      },
    ]);

    const html = renderToStaticMarkup(<IntegrationsHub />);

    expect(html).toContain('data-platform-icon="legacy"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('>L<');
  });
});

describe('IntegrationsHub filtering and search', () => {
  async function renderHub() {
    const dom = installDom();
    let root: Root | undefined;
    await act(async () => {
      root = createRoot(dom.container);
      root.render(<IntegrationsHub />);
    });
    return {
      dom,
      cleanup: () => {
        if (root) {
          act(() => {
            root?.unmount();
          });
        }
        dom.cleanup();
      },
    };
  }

  test('labels search and keeps tabs focusable with touch targets', async () => {
    mockQueryState.installation = { data: [integrationStatus('github', false)] };
    const { dom, cleanup } = await renderHub();
    try {
      const input = getSearchInput(dom.container);
      const label = dom.container.querySelector(`label[for="${input.id}"]`);
      expect(label?.textContent?.trim()).toBe('Search integrations');
      expect(input.className).toContain('min-h-control-touch');
      expect(input.className).toContain('focus-visible:ring-[3px]');

      const tabs = Array.from(dom.container.querySelectorAll('[role="tab"]')) as HTMLElement[];
      expect(tabs.map(tab => tab.textContent?.trim())).toEqual(['All', 'Connected', 'Available']);
      for (const tab of tabs) {
        expect(tab.className).toContain('min-h-control-touch');
        expect(tab.className).toContain('focus-visible:ring');
      }
    } finally {
      cleanup();
    }
  });

  test('Connected filter includes an installed integration', async () => {
    mockQueryState.installation = {
      data: [integrationStatus('slack', true), integrationStatus('linear', false)],
    };
    const { dom, cleanup } = await renderHub();
    try {
      await selectTab(dom.container, 'Connected');

      expect(getRenderedPlatformIds(dom.container)).toEqual(['slack']);
      expect(dom.container.textContent).toContain('Slack');
      expect(dom.container.textContent).not.toContain('Linear');
    } finally {
      cleanup();
    }
  });

  test('Connected includes a connected GitHub identity without installation', async () => {
    mockQueryState.installation = { data: [integrationStatus('github', false)] };
    mockQueryState.github = { data: { connected: true, revoked: false } };
    const { dom, cleanup } = await renderHub();
    try {
      await selectTab(dom.container, 'Connected');

      expect(getRenderedPlatformIds(dom.container)).toEqual(['github']);
      expect(dom.container.textContent).toContain('Identity connected');
      expect(dom.container.textContent).toContain('Not Installed');
    } finally {
      cleanup();
    }
  });

  test('Available excludes installed and coming-soon providers', async () => {
    const customPlatforms: Platform[] = [
      {
        id: 'slack',
        name: 'Slack',
        description: 'Coming soon chat integration',
        status: 'coming_soon',
        enabled: false,
      },
      {
        id: 'linear',
        name: 'Linear',
        description: 'Available issue integration',
        status: 'not_installed',
        enabled: true,
      },
      {
        id: 'github',
        name: 'GitHub',
        description: 'Identity-connected integration',
        status: 'not_installed',
        enabled: true,
      },
      {
        id: 'discord',
        name: 'Discord',
        description: 'Installed chat integration',
        status: 'installed',
        enabled: true,
      },
    ];
    jest.mocked(buildPlatforms).mockImplementation(() => customPlatforms);
    mockQueryState.github = { data: { connected: true, revoked: false } };

    const { dom, cleanup } = await renderHub();
    try {
      expect(getRenderedPlatformIds(dom.container)).toEqual([
        'slack',
        'linear',
        'github',
        'discord',
      ]);

      await selectTab(dom.container, 'Available');
      expect(getRenderedPlatformIds(dom.container)).toEqual(['linear']);

      await selectTab(dom.container, 'Connected');
      expect(getRenderedPlatformIds(dom.container)).toEqual(['github', 'discord']);

      await selectTab(dom.container, 'All');
      expect(getRenderedPlatformIds(dom.container)).toEqual([
        'slack',
        'linear',
        'github',
        'discord',
      ]);
    } finally {
      cleanup();
    }
  });

  test('searches names and descriptions with status filters in order', async () => {
    mockQueryState.installation = {
      data: [integrationStatus('github', true), integrationStatus('gitlab', false)],
    };
    const { dom, cleanup } = await renderHub();
    try {
      expect(getRenderedPlatformIds(dom.container)).toEqual([
        'github',
        'slack',
        'gitlab',
        'linear',
        'dolthub',
      ]);

      await typeSearch(dom.container, 'REVIEW');
      expect(getRenderedPlatformIds(dom.container)).toEqual(['github', 'gitlab']);

      await selectTab(dom.container, 'Connected');
      expect(getRenderedPlatformIds(dom.container)).toEqual(['github']);

      await selectTab(dom.container, 'Available');
      expect(getRenderedPlatformIds(dom.container)).toEqual(['gitlab']);

      await typeSearch(dom.container, 'GITLAB');
      expect(getRenderedPlatformIds(dom.container)).toEqual(['gitlab']);

      await selectTab(dom.container, 'All');
      expect(getRenderedPlatformIds(dom.container)).toEqual(['gitlab']);
    } finally {
      cleanup();
    }
  });

  test('shows no-match state and clears search and status filters', async () => {
    mockQueryState.installation = {
      data: [integrationStatus('github', false), integrationStatus('slack', false)],
    };
    const { dom, cleanup } = await renderHub();
    try {
      await typeSearch(dom.container, 'not-a-real-provider');

      expect(dom.container.textContent).toContain('No integrations match your filters');
      expect(dom.container.textContent).not.toContain('No integrations available');
      expect(getRenderedPlatformIds(dom.container)).toEqual([]);

      await act(async () => {
        findButton(dom.container, 'Clear filters').click();
      });
      expect(getSearchInput(dom.container).value).toBe('');
      expect(getRenderedPlatformIds(dom.container)).toEqual([
        'github',
        'slack',
        'gitlab',
        'linear',
        'dolthub',
      ]);
      expect(findTab(dom.container, 'All').getAttribute('aria-selected')).toBe('true');

      await selectTab(dom.container, 'Connected');
      expect(dom.container.textContent).toContain('No integrations match your filters');
      expect(dom.container.textContent).toContain('No integrations are connected right now.');

      await act(async () => {
        findButton(dom.container, 'Clear filters').click();
      });
      expect(findTab(dom.container, 'All').getAttribute('aria-selected')).toBe('true');
      expect(getRenderedPlatformIds(dom.container)).toEqual([
        'github',
        'slack',
        'gitlab',
        'linear',
        'dolthub',
      ]);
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

    const dom = installDom();
    let root: Root | undefined;
    try {
      await act(async () => {
        root = createRoot(dom.container);
        root.render(<IntegrationsHub />);
      });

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
        root?.render(<IntegrationsHub key="pending" />);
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
        root?.render(<IntegrationsHub key="both-failed" />);
      });
      await act(async () => {
        findButton(dom.container, 'Retry').click();
        await Promise.resolve();
      });

      expect(mockInstallationRefetch).toHaveBeenCalledTimes(2);
      expect(mockGithubRefetch).toHaveBeenCalledTimes(1);
    } finally {
      if (root) {
        act(() => {
          root?.unmount();
        });
      }
      dom.cleanup();
    }
  });

  test('navigates once when the platform action button is clicked', async () => {
    mockQueryState.installation = { data: [integrationStatus('github', true)] };
    mockQueryState.github = { data: { connected: true, revoked: false } };

    const dom = installDom();
    let root: Root | undefined;
    try {
      await act(async () => {
        root = createRoot(dom.container);
        root.render(<IntegrationsHub />);
      });

      await act(async () => {
        findButton(dom.container, 'Manage Integration').click();
      });

      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledWith('/integrations/github');
    } finally {
      if (root) {
        act(() => {
          root?.unmount();
        });
      }
      dom.cleanup();
    }
  });
});
