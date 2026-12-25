import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import type { OrganizationProvidersAndModelsPage as OrganizationProvidersAndModelsPageComponent } from './OrganizationProvidersAndModelsPage';
import {
  accountQueryRetryDelay,
  retryTransientAccountQuery,
} from '@/components/profile/account-query-retry';

const mockUseOrganizationWithMembers = jest.fn();
const mockGatewayQueryOptionsToken = { __gatewaySettings: true };
const mockGetGatewaySettingsQueryOptions = jest.fn(
  (..._args: unknown[]) => mockGatewayQueryOptionsToken
);
const mockGetKiloByokOnlyProviderRulesQueryOptions = jest.fn((..._args: unknown[]) => ({}));
const mockDispatch = jest.fn();
let mockGatewayData: { available: boolean; disable_new_models?: boolean } | undefined;
let mockIsKiloAdmin = false;
let mockAssumedRole: OrganizationRole | 'KILO ADMIN' | null = null;
let mockActiveTab = 'models';
let mockCatalog: { id: string; context_length: number }[] | undefined;
let mockHasUnsavedChanges = false;
let mockInfoModelIdOverride: string | null | undefined;
let mockInfoProviderSlug: string | null = null;
let mockProviders: unknown[] = [];

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({
    status: 'authenticated',
    identityPending: false,
    isAdmin: mockIsKiloAdmin,
  }),
}));
jest.mock('@/contexts/RoleTestingContext', () => ({
  useRoleTestingSafe: () => ({ assumedRole: mockAssumedRole }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
  useUpdateOrganizationSettings: () => ({ isPending: false, mutateAsync: jest.fn() }),
}));
jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useOpenRouterModels: (enabled: boolean) => ({
    data: enabled ? { data: mockCatalog } : undefined,
  }),
  useOpenRouterModelsAndProviders: () => ({
    models: mockCatalog ? [{ slug: 'vendor/model', name: 'Model', context_length: 4096 }] : [],
    providers: mockProviders,
    isLoading: false,
    refetch: jest.fn(),
  }),
}));
jest.mock('@/components/shared/usePreferredModels', () => ({
  usePreferredModels: () => [],
}));
jest.mock('./useProvidersAndModelsAllowListsState', () => ({
  useProvidersAndModelsAllowListsState: () => ({
    state: {
      status: 'ready',
      draftModels: { modelAllowList: [], pendingAutoEnable: [] },
      draftProviderAllowList: [],
      initialModels: { modelAllowList: [], pendingAutoEnable: [] },
      initialProviderAllowList: [],
      modelSearch: '',
      modelSelectedOnly: false,
      infoModelId:
        mockInfoModelIdOverride !== undefined
          ? mockInfoModelIdOverride
          : mockCatalog
            ? 'vendor/model'
            : null,
      providerSearch: '',
      enabledProvidersOnly: false,
      modelFilters: { noTraining: 'all', zdr: 'all', requirement: 'all' },
      providerFilters: { noTraining: 'all', zdr: 'all', requirement: 'all' },
      providerHeadquartersFilter: [],
      infoProviderSlug: mockInfoProviderSlug,
    },
    dispatch: mockDispatch,
    selectors: {
      allProviderSlugsWithEndpoints: [],
      enabledProviderSlugs: new Set<string>(),
      allowedModelIds: new Set<string>(),
      pendingAutoEnable: new Set<string>(),
      modelChanges: undefined,
      providerChanges: undefined,
      allModelIds: ['vendor/model'],
      modelProvidersIndex: new Map<string, Set<string>>(),
      hasUnsavedChanges: mockHasUnsavedChanges,
    },
    actions: {
      toggleProvider: jest.fn(),
      setModelsAllowed: jest.fn(),
      resetToInitial: jest.fn(),
      setModelSearch: jest.fn(),
      setModelSelectedOnly: jest.fn(),
      setInfoModelId: jest.fn(),
      setProviderSearch: jest.fn(),
      setEnabledProvidersOnly: jest.fn(),
      setModelFilters: jest.fn(),
      setProviderFilters: jest.fn(),
      setProviderHeadquartersFilter: jest.fn(),
      setInfoProviderSlug: jest.fn(),
    },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => ({
    data: options === mockGatewayQueryOptionsToken ? mockGatewayData : undefined,
  }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      settings: {
        getGatewaySettings: {
          queryOptions: (...args: unknown[]) => mockGetGatewaySettingsQueryOptions(...args),
        },
        getKiloByokOnlyProviderRules: {
          queryOptions: (...args: unknown[]) =>
            mockGetKiloByokOnlyProviderRulesQueryOptions(...args),
        },
      },
    },
  }),
}));
jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock('@/components/ui/tabs', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const TabsContext = ReactActual.createContext<{
    value: string;
    setValue: (value: string) => void;
  }>({ value: 'models', setValue: () => {} });
  const Container = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement('div', null, children);
  const Tabs = ({
    children,
    defaultValue,
    onValueChange,
  }: {
    children?: React.ReactNode;
    defaultValue?: string;
    onValueChange?: (value: string) => void;
  }) => {
    const [value, setValue] = ReactActual.useState(() => mockActiveTab || defaultValue || 'models');
    const changeValue = (next: string) => {
      setValue(next);
      onValueChange?.(next);
    };
    return ReactActual.createElement(
      TabsContext.Provider,
      { value: { value, setValue: changeValue } },
      ReactActual.createElement('div', null, children)
    );
  };
  const TabsTrigger = ({ children, value }: { children?: React.ReactNode; value: string }) => {
    const context = ReactActual.useContext(TabsContext);
    return ReactActual.createElement(
      'button',
      {
        type: 'button',
        'data-tab-trigger': value,
        onClick: () => context.setValue(value),
      },
      children
    );
  };
  const TabsContent = ({
    children,
    value,
    forceMount,
    className,
  }: {
    children?: React.ReactNode;
    value: string;
    forceMount?: boolean;
    className?: string;
  }) => {
    const context = ReactActual.useContext(TabsContext);
    const active = context.value === value;
    if (!forceMount && !active) return null;
    return ReactActual.createElement(
      'div',
      { className, 'data-state': active ? 'active' : 'inactive' },
      children
    );
  };
  return {
    Tabs,
    TabsContent,
    TabsList: Container,
    TabsTrigger,
  };
});
jest.mock('../OrganizationPageHeader', () => ({ OrganizationPageHeader: () => null }));
jest.mock('./ModelsTab', () => ({
  ModelsTab: ({
    canEdit,
    showAdvancedPoliciesTab,
    newModelsDisabledByDefault,
  }: {
    canEdit: boolean;
    showAdvancedPoliciesTab?: boolean;
    newModelsDisabledByDefault: boolean;
  }) =>
    createElement('output', {
      'data-tab': 'models',
      'data-canedit': String(canEdit),
      'data-advancedpoliciestab': String(showAdvancedPoliciesTab),
      'data-newmodelsdisabled': String(newModelsDisabledByDefault),
    }),
}));
jest.mock('./ProvidersTab', () => ({
  ProvidersTab: ({ canEdit }: { canEdit: boolean }) =>
    createElement('output', { 'data-tab': 'providers', 'data-canedit': String(canEdit) }),
}));
jest.mock('./ModelDetailsDialog', () => ({
  ModelDetailsDialog: ({
    canEdit,
    infoBaseModel,
    footer,
  }: {
    canEdit: boolean;
    infoBaseModel: { context_length: number | null } | null;
    footer: React.ReactNode;
  }) =>
    createElement(
      'output',
      {
        'data-dialog': 'model',
        'data-canedit': String(canEdit),
        'data-context': infoBaseModel?.context_length ?? 'unknown',
      },
      footer
    ),
}));
jest.mock('./ProviderDetailsDialog', () => ({
  ProviderDetailsDialog: ({
    canEdit,
    infoProviderModels,
    footer,
  }: {
    canEdit: boolean;
    infoProviderModels: { modelId: string; variantId: string }[];
    footer: React.ReactNode;
  }) =>
    createElement(
      'output',
      { 'data-dialog': 'provider', 'data-canedit': String(canEdit) },
      infoProviderModels.map(({ modelId, variantId }) => `[${variantId} policy=${modelId}]`),
      footer
    ),
}));
jest.mock('./AdvancedPoliciesTab', () => ({
  AdvancedPoliciesTab: ({ canEdit }: { canEdit: boolean }) =>
    createElement('output', { 'data-tab': 'advanced', 'data-canedit': String(canEdit) }),
}));
jest.mock('@/components/models/ModelSelectionStatusBar', () => ({
  ModelSelectionStatusBar: ({ isVisible }: { isVisible: boolean }) =>
    createElement('output', { 'data-status-bar': String(isVisible) }),
  ModelSelectionDialogFooter: ({ hasUnsavedChanges }: { hasUnsavedChanges: boolean }) =>
    createElement('output', {
      'data-footer': 'dialog',
      'data-unsaved': String(hasUnsavedChanges),
    }),
}));
jest.mock('@/components/auto-routing/ClassifierBlockNotice', () => ({
  ClassifierBlockNotice: () => createElement('output', { 'data-notice': 'classifier-block' }),
}));
jest.mock('@/components/auto-routing/AutoRoutingModeCard', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    AutoRoutingModeCard: ({ readonly }: { readonly: boolean }) => {
      const [draft, setDraft] = ReactActual.useState('saved');
      return ReactActual.createElement(
        'output',
        { 'data-card': 'auto-routing', 'data-readonly': String(readonly) },
        ReactActual.createElement(
          'button',
          { type: 'button', 'data-draft': draft, onClick: () => setDraft('unsaved') },
          draft
        )
      );
    },
  };
});
jest.mock('@/components/auto-routing/CustomRoutersCard', () => ({
  CustomRoutersCard: ({ readonly }: { readonly: boolean }) =>
    createElement('output', { 'data-card': 'custom-routers', 'data-readonly': String(readonly) }),
}));

const mockOrganization = {
  id: 'org_123',
  plan: 'enterprise',
  settings: {},
};

const previousReact = Reflect.get(globalThis, 'React');
let OrganizationProvidersAndModelsPage: typeof OrganizationProvidersAndModelsPageComponent;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ OrganizationProvidersAndModelsPage } = await import('./OrganizationProvidersAndModelsPage'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  jest.clearAllMocks();
  mockIsKiloAdmin = false;
  mockAssumedRole = null;
  mockActiveTab = 'models';
  mockCatalog = undefined;
  mockHasUnsavedChanges = false;
  mockInfoModelIdOverride = undefined;
  mockInfoProviderSlug = null;
  mockProviders = [];
  mockGatewayData = undefined;
  mockDispatch.mockReset();
  mockUseOrganizationWithMembers.mockReturnValue({ data: mockOrganization });
});

function renderPage(
  role: OrganizationRole = 'member',
  options: {
    initialOrganization?: { plan: 'enterprise' | 'teams'; settings: OrganizationSettings };
    activeTab?: string;
  } = {}
) {
  mockActiveTab = options.activeTab ?? 'models';
  return renderToStaticMarkup(
    createElement(OrganizationProvidersAndModelsPage, {
      organizationId: 'org_123',
      role,
      ...(options.initialOrganization ? { initialOrganization: options.initialOrganization } : {}),
    })
  );
}

describe('model details context window', () => {
  const free = { id: 'vendor/model:free', context_length: 32_000 };
  const standard = { id: 'vendor/model', context_length: 128_000 };
  const other = { id: 'vendor/model:exacto', context_length: 64_000 };

  it.each([
    { catalog: [free, standard], expected: '128000' },
    { catalog: [free], expected: '32000' },
    { catalog: [free, other], expected: 'unknown' },
    { catalog: [], expected: 'unknown' },
  ])('uses catalog limits instead of the first provider for $catalog', ({ catalog, expected }) => {
    mockCatalog = catalog;
    expect(renderPage()).toContain(`data-context="${expected}"`);
  });
});

describe('provider details model rows', () => {
  it('keeps the variant in the listed ID while policy uses the base model', () => {
    const slug = '~vendor/model-latest';
    const model = (name: string, variant: string | null) => ({
      slug,
      name,
      output_modalities: ['text'],
      endpoint: { variant, pricing: { prompt: '0', completion: '0' } },
    });
    mockProviders = [
      {
        slug: 'example',
        displayName: 'Example',
        dataPolicy: {},
        models: [model('Model Latest', null), model('Model Latest (TEE)', 'tee')],
      },
    ];
    mockInfoProviderSlug = 'example';

    const html = renderPage('owner', { activeTab: 'providers' });

    expect(html).toContain(`[${slug} policy=${slug}][${slug}:tee policy=${slug}]`);
  });
});

describe('OrganizationProvidersAndModelsPage effective role gates', () => {
  it.each([
    { role: 'owner', readonly: false },
    { role: 'admin', readonly: false },
    { role: 'billing_manager', readonly: false },
    { role: 'member', readonly: true },
  ] as const)('shows only routing settings to a Teams $role', ({ role, readonly }) => {
    mockUseOrganizationWithMembers.mockReturnValue({
      data: { ...mockOrganization, plan: 'teams' },
    });

    const html = renderPage(role);

    expect(html).toContain(`data-card="auto-routing" data-readonly="${readonly}"`);
    expect(html).toContain(`data-card="custom-routers" data-readonly="${readonly}"`);
    expect(html).not.toContain('data-tab=');
    expect(html).not.toContain('data-dialog=');
  });

  it('keeps edit controls disabled for a platform admin with a member role', () => {
    mockIsKiloAdmin = true;
    const modelsHtml = renderPage('member');
    const providersHtml = renderPage('member', { activeTab: 'providers' });
    const routingHtml = renderPage('member', { activeTab: 'auto-routing' });

    expect(modelsHtml).toContain('data-tab="models" data-canedit="false"');
    expect(providersHtml).toContain('data-tab="providers" data-canedit="false"');
    expect(modelsHtml).toContain('data-dialog="model" data-canedit="false"');
    expect(modelsHtml).toContain('data-dialog="provider" data-canedit="false"');
    expect(routingHtml).toContain('data-card="auto-routing" data-readonly="true"');
    expect(routingHtml).toContain('data-card="custom-routers" data-readonly="true"');
  });

  it.each(['owner', 'admin'] as const)('enables edit controls for an effective %s role', role => {
    const modelsHtml = renderPage(role);
    const providersHtml = renderPage(role, { activeTab: 'providers' });
    const routingHtml = renderPage(role, { activeTab: 'auto-routing' });

    expect(modelsHtml).toContain('data-tab="models" data-canedit="true"');
    expect(providersHtml).toContain('data-tab="providers" data-canedit="true"');
    expect(modelsHtml).toContain('data-dialog="model" data-canedit="true"');
    expect(modelsHtml).toContain('data-dialog="provider" data-canedit="true"');
    expect(routingHtml).toContain('data-card="auto-routing" data-readonly="false"');
    expect(routingHtml).toContain('data-card="custom-routers" data-readonly="false"');
  });

  it('allows auto-routing edits but not allow-list edits for a billing manager', () => {
    const modelsHtml = renderPage('billing_manager');
    const providersHtml = renderPage('billing_manager', { activeTab: 'providers' });
    const routingHtml = renderPage('billing_manager', { activeTab: 'auto-routing' });

    expect(modelsHtml).toContain('data-tab="models" data-canedit="false"');
    expect(providersHtml).toContain('data-tab="providers" data-canedit="false"');
    expect(routingHtml).toContain('data-card="auto-routing" data-readonly="false"');
    expect(routingHtml).toContain('data-card="custom-routers" data-readonly="false"');
  });

  it('enables edit controls for an assumed KILO ADMIN override', () => {
    mockAssumedRole = 'KILO ADMIN';
    const modelsHtml = renderPage('member');
    const providersHtml = renderPage('member', { activeTab: 'providers' });
    const routingHtml = renderPage('member', { activeTab: 'auto-routing' });

    expect(modelsHtml).toContain('data-tab="models" data-canedit="true"');
    expect(providersHtml).toContain('data-tab="providers" data-canedit="true"');
    expect(routingHtml).toContain('data-card="auto-routing" data-readonly="false"');
    expect(routingHtml).toContain('data-card="custom-routers" data-readonly="false"');
  });
});

describe('OrganizationProvidersAndModelsPage initial render and tab mounting', () => {
  it('renders the enterprise view immediately from initialOrganization while withMembers is pending', () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined });

    const html = renderPage('member', {
      initialOrganization: { plan: 'enterprise', settings: {} },
    });

    expect(html).toContain('data-tab="models"');
    expect(html).not.toContain('data-card="auto-routing"');
  });

  it('renders the Teams routing view immediately from initialOrganization while withMembers is pending', () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined });

    const html = renderPage('owner', {
      initialOrganization: { plan: 'teams', settings: {} },
    });

    expect(html).toContain('data-card="auto-routing"');
    expect(html).not.toContain('data-tab="models"');
  });

  it('prefers fresh organizationData over initialOrganization once withMembers resolves', () => {
    const html = renderPage('member', {
      initialOrganization: { plan: 'teams', settings: {} },
    });

    expect(html).toContain('data-tab="models"');
    expect(html).not.toContain('data-card="auto-routing"');
  });

  it('returns nothing when neither initialOrganization nor organizationData is available', () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined });

    expect(renderPage('member')).toBe('');
  });

  it('does not mount the auto-routing tab while the models tab is active', () => {
    const modelsHtml = renderPage('owner');
    expect(modelsHtml).not.toContain('data-card="auto-routing"');
    expect(modelsHtml).not.toContain('data-card="custom-routers"');

    const routingHtml = renderPage('owner', { activeTab: 'auto-routing' });
    expect(routingHtml).toContain('data-card="auto-routing"');
    expect(routingHtml).toContain('data-card="custom-routers"');
  });

  it('keeps the mounted auto-routing tab and its draft state across tab switches', async () => {
    const requireHere = createRequire(__filename);
    const requireNext = createRequire(requireHere.resolve('next/package.json'));
    const { parseHTML } = requireNext('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');

    const globals = {
      window,
      document,
      React,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map<string, PropertyDescriptor | undefined>();
    for (const [name, value] of Object.entries(globals)) {
      previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    }

    try {
      const { createRoot } = await import('react-dom/client');
      const container = document.getElementById('root');
      if (!container) throw new Error('Missing root container');

      const click = async (selector: string) => {
        const element = container.querySelector(selector) as HTMLButtonElement | null;
        if (!element) throw new Error(`Missing element: ${selector}`);
        await act(async () => {
          element.click();
        });
      };

      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(OrganizationProvidersAndModelsPage, {
              organizationId: 'org_123',
              role: 'owner',
            })
          );
        });
        expect(container.querySelector('[data-card="auto-routing"]')).toBeNull();

        await click('[data-tab-trigger="auto-routing"]');
        await click('[data-draft="saved"]');
        expect(container.querySelector('[data-draft="unsaved"]')).not.toBeNull();

        await click('[data-tab-trigger="models"]');
        expect(container.querySelector('[data-tab="models"]')).not.toBeNull();
        expect(
          container.querySelector('[data-state="inactive"] [data-draft="unsaved"]')
        ).not.toBeNull();

        await click('[data-tab-trigger="auto-routing"]');
        expect(container.querySelector('[data-draft="unsaved"]')).not.toBeNull();
      } finally {
        await act(async () => root.unmount());
      }
    } finally {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  });
});

describe('OrganizationProvidersAndModelsPage dialog footer handoff', () => {
  it.each([
    { role: 'owner', canEdit: true },
    { role: 'admin', canEdit: true },
    { role: 'member', canEdit: false },
    { role: 'billing_manager', canEdit: false },
  ] as const)(
    'passes the dialog footer to both dialogs for $role ($canEdit)',
    ({ role, canEdit }) => {
      mockHasUnsavedChanges = true;

      const html = renderPage(role);

      expect(html).toContain(`data-dialog="model" data-canedit="${canEdit}"`);
      expect(html).toContain(`data-dialog="provider" data-canedit="${canEdit}"`);
      if (canEdit) {
        expect(html).toMatch(
          /<output data-dialog="model"[^>]*><output data-footer="dialog" data-unsaved="true"><\/output><\/output>/
        );
        expect(html).toMatch(
          /<output data-dialog="provider"[^>]*><output data-footer="dialog" data-unsaved="true"><\/output><\/output>/
        );
      } else {
        expect(html).not.toContain('data-footer="dialog"');
      }
    }
  );

  it.each([
    { open: 'none', infoModelId: null, infoProviderSlug: null, visible: true },
    { open: 'model', infoModelId: 'vendor/model', infoProviderSlug: null, visible: false },
    { open: 'provider', infoModelId: null, infoProviderSlug: 'provider-0', visible: false },
  ] as const)(
    'shows the status bar only when both dialogs are closed ($open)',
    ({ infoModelId, infoProviderSlug, visible }) => {
      mockHasUnsavedChanges = true;
      mockInfoModelIdOverride = infoModelId;
      mockInfoProviderSlug = infoProviderSlug;

      const html = renderPage('owner');

      expect(html).toContain(`data-status-bar="${visible}"`);
    }
  );

  it('hides the status bar when there are no unsaved changes', () => {
    mockHasUnsavedChanges = false;

    const html = renderPage('owner');

    expect(html).toContain('data-status-bar="false"');
    expect(html).toMatch(
      /<output data-dialog="model"[^>]*><output data-footer="dialog" data-unsaved="false"><\/output><\/output>/
    );
  });
});

describe('OrganizationProvidersAndModelsPage new-model policy', () => {
  async function renderInDom() {
    const requireHere = createRequire(__filename);
    const requireNext = createRequire(requireHere.resolve('next/package.json'));
    const { parseHTML } = requireNext('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');

    const globals = {
      window,
      document,
      React,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map<string, PropertyDescriptor | undefined>();
    for (const [name, value] of Object.entries(globals)) {
      previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    }

    try {
      const { createRoot } = await import('react-dom/client');
      const container = document.getElementById('root');
      if (!container) throw new Error('Missing root container');

      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(OrganizationProvidersAndModelsPage, {
              organizationId: 'org_123',
              role: 'owner',
            })
          );
        });
      } finally {
        await act(async () => root.unmount());
      }
    } finally {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  }

  it('falls back to organization settings when gateway settings are unavailable', async () => {
    mockGatewayData = undefined;
    const settings = { model_allow_list: ['other/model'], disable_new_models: true };
    mockUseOrganizationWithMembers.mockReturnValue({
      data: { ...mockOrganization, settings },
    });

    const html = renderPage('owner');
    expect(html).toContain('data-newmodelsdisabled="true"');
    expect(html).toContain('data-advancedpoliciestab="false"');

    await renderInDom();
    const refresh = mockDispatch.mock.calls.find(
      ([action]) => (action as { type?: string }).type === 'REFRESH_FROM_SERVER'
    );
    if (!refresh) throw new Error('Missing refresh action');
    const models = (refresh[0] as { models?: { pendingAutoEnable?: string[] } }).models;
    expect(models?.pendingAutoEnable ?? []).not.toContain('vendor/model');
  });

  it('prefers available gateway settings over organization settings', async () => {
    mockGatewayData = { available: true, disable_new_models: false };
    const settings = { model_allow_list: ['other/model'], disable_new_models: true };
    mockUseOrganizationWithMembers.mockReturnValue({
      data: { ...mockOrganization, settings },
    });

    const html = renderPage('owner');
    expect(html).toContain('data-newmodelsdisabled="false"');
    expect(html).toContain('data-advancedpoliciestab="true"');

    await renderInDom();
    const refresh = mockDispatch.mock.calls.find(
      ([action]) => (action as { type?: string }).type === 'REFRESH_FROM_SERVER'
    );
    if (!refresh) throw new Error('Missing refresh action');
    const models = (refresh[0] as { models?: { pendingAutoEnable?: string[] } }).models;
    expect(models?.pendingAutoEnable).toContain('vendor/model');
  });
});

describe('OrganizationProvidersAndModelsPage protection query options', () => {
  it('isolates BYOK rules and gateway queries from shared batches with transient retries', () => {
    renderPage('owner');

    const queryOptions = {
      trpc: { context: { skipBatch: true } },
      retry: retryTransientAccountQuery,
      retryDelay: accountQueryRetryDelay,
    };
    expect(mockGetKiloByokOnlyProviderRulesQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org_123' },
      queryOptions
    );
    expect(mockGetGatewaySettingsQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org_123' },
      queryOptions
    );
  });
});
