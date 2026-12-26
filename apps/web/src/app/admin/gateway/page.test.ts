import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type AdminGatewayPageComponent from './page';

type DynamicOptions = { ssr?: boolean; loading?: React.ComponentType };
type ContentComponent = React.ComponentType<Record<string, unknown>>;

const mockDynamicOptions: DynamicOptions[] = [];
const mockLoaderCalls: number[] = [];
let mockTabParam: string | null = null;
const mockReplace = jest.fn();

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(mockTabParam ? `tab=${mockTabParam}` : ''),
  useRouter: () => ({ replace: mockReplace }),
  usePathname: () => '/admin/gateway',
}));

jest.mock('next/dynamic', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: (loader: () => Promise<unknown>, options: DynamicOptions) => {
      mockDynamicOptions.push(options);
      const index = mockDynamicOptions.length - 1;
      mockLoaderCalls[index] = 0;
      return function MockDynamic(props: Record<string, unknown>) {
        const [Component, setComponent] = react.useState<ContentComponent | null>(null);
        react.useEffect(() => {
          mockLoaderCalls[index] = (mockLoaderCalls[index] ?? 0) + 1;
          let cancelled = false;
          void Promise.resolve()
            .then(() => loader())
            .then(result => {
              if (cancelled) return;
              const resolved =
                typeof result === 'function'
                  ? (result as ContentComponent)
                  : (result as { default?: ContentComponent }).default;
              setComponent(() => resolved ?? null);
            });
          return () => {
            cancelled = true;
          };
        }, []);
        if (!Component) {
          const Loading = options.loading;
          return Loading ? react.createElement(Loading) : null;
        }
        return react.createElement(Component, props);
      };
    },
  };
});

jest.mock('@/components/ui/tabs', () => {
  const react = jest.requireActual<typeof React>('react');
  const TabsContext = react.createContext<{
    value?: string;
    onValueChange?: (value: string) => void;
  }>({});
  return {
    Tabs: ({
      value,
      onValueChange,
      children,
    }: {
      value?: string;
      onValueChange?: (value: string) => void;
      children?: React.ReactNode;
    }) =>
      react.createElement(
        TabsContext.Provider,
        { value: { value, onValueChange } },
        react.createElement('div', { 'data-testid': 'tabs' }, children)
      ),
    TabsList: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', { role: 'tablist' }, children),
    TabsTrigger: ({ value, children }: { value: string; children?: React.ReactNode }) => {
      const context = react.useContext(TabsContext);
      return react.createElement(
        'button',
        {
          type: 'button',
          'data-trigger-value': value,
          'data-active': String(context.value === value),
          onClick: () => context.onValueChange?.(value),
        },
        children
      );
    },
    TabsContent: ({ value, children }: { value: string; children?: React.ReactNode }) =>
      react.createElement('div', { 'data-content-value': value }, children),
  };
});

jest.mock('@/app/admin/components/AdminPage', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('main', null, children),
  };
});

jest.mock('@/components/ui/breadcrumb', () => {
  const react = jest.requireActual<typeof React>('react');
  const span = ({ children }: { children?: React.ReactNode }) =>
    react.createElement('span', null, children);
  return { BreadcrumbItem: span, BreadcrumbPage: span };
});

jest.mock('@/app/admin/sync-providers/SyncProvidersContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    SyncProvidersContent: () => react.createElement('div', null, 'marker:sync-providers'),
  };
});

jest.mock('@/app/admin/custom-llms/CustomLlmsContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    CustomLlmsContent: () => react.createElement('div', null, 'marker:custom-llms'),
  };
});

jest.mock('./RoutingContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    RoutingContent: () => react.createElement('div', null, 'marker:routing'),
  };
});

jest.mock('./AutoFreeContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    AutoFreeContent: () => react.createElement('div', null, 'marker:auto-free'),
  };
});

jest.mock('./GatewayModelListContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    GatewayModelListContent: (props: {
      list: string;
      title: string;
      ordered: boolean;
      description: React.ReactNode;
    }) =>
      react.createElement(
        'div',
        {
          'data-testid': 'gateway-model-list',
          'data-list': props.list,
          'data-title': props.title,
          'data-ordered': String(props.ordered),
        },
        `marker:gateway-model-list:${props.list}`
      ),
  };
});

jest.mock('./ModelAliasesContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    ModelAliasesContent: () => react.createElement('div', null, 'marker:aliases'),
  };
});

jest.mock('./VercelModelIdOverridesContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    VercelModelIdOverridesContent: () =>
      react.createElement('div', null, 'marker:vercel-overrides'),
  };
});

jest.mock('./PreferredProviderOrderContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    PreferredProviderOrderContent: () => react.createElement('div', null, 'marker:provider-order'),
  };
});

jest.mock('./ByokOnlyProvidersContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    ByokOnlyProvidersContent: () => react.createElement('div', null, 'marker:byok-only'),
  };
});

jest.mock('./CustomPricingContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    CustomPricingContent: () => react.createElement('div', null, 'marker:custom-pricing'),
  };
});

jest.mock('./OrganizationFeaturesContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    OrganizationFeaturesContent: () =>
      react.createElement('div', null, 'marker:organization-features'),
  };
});

jest.mock('./AnthropicUserProfilesContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    AnthropicUserProfilesContent: () =>
      react.createElement('div', null, 'marker:anthropic-profiles'),
  };
});

jest.mock('./ClaudeBillingContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    ClaudeBillingContent: () => react.createElement('div', null, 'marker:claude-billing'),
  };
});

jest.mock('@/app/admin/api-request-log/page', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: () => react.createElement('div', null, 'marker:api-request-log'),
  };
});

jest.mock('./ProviderMetadataContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    ProviderMetadataContent: () => react.createElement('div', null, 'marker:provider-metadata'),
  };
});

jest.mock('@/app/admin/request-logging-opt-ins/RequestLoggingOptInsContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: () => react.createElement('div', null, 'marker:request-logging-opt-ins'),
  };
});

jest.mock('./EnkryptCallsContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    EnkryptCallsContent: () => react.createElement('div', null, 'marker:enkrypt-calls'),
  };
});

jest.mock('./EnkryptLimitsContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    EnkryptLimitsContent: () => react.createElement('div', null, 'marker:enkrypt-limits'),
  };
});

jest.mock('./UsageBackfillContent', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    UsageBackfillContent: () => react.createElement('div', null, 'marker:usage-backfill'),
  };
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('AdminGatewayPage tab code splitting', () => {
  let root: Root;
  let container: HTMLElement;
  let cleanup: () => void;
  let Page: typeof AdminGatewayPageComponent;

  beforeEach(async () => {
    mockTabParam = null;
    mockReplace.mockClear();
    const requireFromNext = createRequire(require.resolve('next/package.json'));
    const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
      '<!doctype html><html><body><div id="root"></div></body></html>'
    );
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, replacements);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    const { createRoot }: { createRoot: typeof createReactRoot } = await import('react-dom/client');
    const { default: AdminGatewayPage }: { default: typeof AdminGatewayPageComponent } =
      await import('./page');
    Page = AdminGatewayPage;
    root = createRoot(container);
    for (let index = 0; index < mockLoaderCalls.length; index++) {
      mockLoaderCalls[index] = 0;
    }
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  async function renderPage() {
    await act(async () => {
      root.render(createElement(Page));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }

  function activeLoaderCount() {
    return mockLoaderCalls.filter(count => count > 0).length;
  }

  it('registers every non-default tab as a client-only dynamic import with a loading fallback', () => {
    expect(mockDynamicOptions).toHaveLength(18);
    for (const options of mockDynamicOptions) {
      expect(options.ssr).toBe(false);
      expect(typeof options.loading).toBe('function');
    }
  });

  it('renders the default sync providers tab without evaluating any inactive tab loaders', async () => {
    await renderPage();

    expect(container.textContent).toContain('marker:sync-providers');
    expect(container.textContent).not.toContain('marker:custom-llms');
    expect(container.textContent).not.toContain('marker:enkrypt-calls');
    expect(activeLoaderCount()).toBe(0);

    for (const label of [
      'Providers',
      'Models',
      'Features',
      'Monitoring',
      'Sync providers',
      'Custom LLMs',
      'Preferred',
      'Unavailable',
      'Enkrypt',
    ]) {
      expect(container.textContent).toContain(label);
    }
  });

  it('loads only the deep-linked preferred models tab and forwards its props', async () => {
    mockTabParam = 'preferred-models';
    await renderPage();

    const list = container.querySelector('[data-testid="gateway-model-list"]');
    expect(list?.getAttribute('data-list')).toBe('preferred_models');
    expect(list?.getAttribute('data-title')).toBe('Preferred models');
    expect(list?.getAttribute('data-ordered')).toBe('true');
    expect(container.textContent).not.toContain('marker:sync-providers');
    expect(container.textContent).not.toContain('marker:custom-llms');
    expect(activeLoaderCount()).toBe(1);
    expect(
      container
        .querySelector('[data-trigger-value="preferred-models"]')
        ?.getAttribute('data-active')
    ).toBe('true');
  });

  it('forwards unavailable_models props for the deep-linked unavailable tab', async () => {
    mockTabParam = 'unavailable-models';
    await renderPage();

    const list = container.querySelector('[data-testid="gateway-model-list"]');
    expect(list?.getAttribute('data-list')).toBe('unavailable_models');
    expect(list?.getAttribute('data-title')).toBe('Unavailable models');
    expect(list?.getAttribute('data-ordered')).toBe('false');
    expect(container.textContent).not.toContain('marker:sync-providers');
    expect(activeLoaderCount()).toBe(1);
  });

  it('loads both panels of a multi-panel tab without loading other tabs', async () => {
    mockTabParam = 'routing';
    await renderPage();

    expect(container.textContent).toContain('marker:routing');
    expect(container.textContent).toContain('marker:vercel-overrides');
    expect(container.textContent).not.toContain('marker:sync-providers');
    expect(container.textContent).not.toContain('marker:custom-llms');
    expect(activeLoaderCount()).toBe(2);
  });

  it('loads both panels of the enkrypt calls tab without loading other tabs', async () => {
    mockTabParam = 'enkrypt-calls';
    await renderPage();

    expect(container.textContent).toContain('marker:enkrypt-limits');
    expect(container.textContent).toContain('marker:enkrypt-calls');
    expect(container.textContent).not.toContain('marker:sync-providers');
    expect(activeLoaderCount()).toBe(2);
  });

  it('updates the tab query parameter on selection and clears it for the default tab', async () => {
    await renderPage();

    const customLlms = container.querySelector<HTMLButtonElement>(
      '[data-trigger-value="custom-llms"]'
    );
    if (!customLlms) throw new Error('Custom LLMs trigger missing');
    act(() => customLlms.click());
    expect(mockReplace).toHaveBeenLastCalledWith('/admin/gateway?tab=custom-llms', {
      scroll: false,
    });

    const syncProviders = container.querySelector<HTMLButtonElement>(
      '[data-trigger-value="sync-providers"]'
    );
    if (!syncProviders) throw new Error('Sync providers trigger missing');
    act(() => syncProviders.click());
    expect(mockReplace).toHaveBeenLastCalledWith('/admin/gateway', { scroll: false });
  });
});
