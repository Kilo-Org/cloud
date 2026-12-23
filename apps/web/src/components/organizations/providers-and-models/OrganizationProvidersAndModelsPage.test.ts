import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import type { OrganizationProvidersAndModelsPage as OrganizationProvidersAndModelsPageComponent } from './OrganizationProvidersAndModelsPage';

const mockUseOrganizationWithMembers = jest.fn();
let mockIsKiloAdmin = false;
let mockAssumedRole: OrganizationRole | 'KILO ADMIN' | null = null;
let mockActiveTab = 'models';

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
  useOpenRouterModelsAndProviders: () => ({
    models: [],
    providers: [],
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
      infoModelId: null,
      providerSearch: '',
      enabledProvidersOnly: false,
      providerTrainsFilter: 'all',
      providerRetainsPromptsFilter: 'all',
      providerLocationsFilter: [],
      infoProviderSlug: null,
    },
    dispatch: jest.fn(),
    selectors: {
      allProviderSlugsWithEndpoints: [],
      enabledProviderSlugs: new Set<string>(),
      allowedModelIds: new Set<string>(),
      pendingAutoEnable: new Set<string>(),
      modelChanges: undefined,
      providerChanges: undefined,
      allModelIds: ['vendor/model'],
      modelProvidersIndex: new Map<string, Set<string>>(),
      hasUnsavedChanges: false,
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
      setProviderTrainsFilter: jest.fn(),
      setProviderRetainsPromptsFilter: jest.fn(),
      setProviderLocationsFilter: jest.fn(),
      setInfoProviderSlug: jest.fn(),
    },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      settings: {
        getGatewaySettings: { queryOptions: () => ({}) },
        getKiloByokOnlyProviderRules: { queryOptions: () => ({}) },
      },
    },
  }),
}));
jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock('@/components/ui/tabs', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const TabContext = ReactActual.createContext('models');
  const Container = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement('div', null, children);
  const Tabs = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement(
      TabContext.Provider,
      { value: mockActiveTab },
      ReactActual.createElement('div', null, children)
    );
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
    const activeTab = ReactActual.useContext(TabContext);
    if (!forceMount && activeTab !== value) return null;
    return ReactActual.createElement('div', { className }, children);
  };
  return {
    Tabs,
    TabsContent,
    TabsList: Container,
    TabsTrigger: Container,
  };
});
jest.mock('../OrganizationPageHeader', () => ({ OrganizationPageHeader: () => null }));
jest.mock('./ModelsTab', () => ({
  ModelsTab: ({ canEdit }: { canEdit: boolean }) =>
    createElement('output', { 'data-tab': 'models', 'data-canedit': String(canEdit) }),
}));
jest.mock('./ProvidersTab', () => ({
  ProvidersTab: ({ canEdit }: { canEdit: boolean }) =>
    createElement('output', { 'data-tab': 'providers', 'data-canedit': String(canEdit) }),
}));
jest.mock('./ModelDetailsDialog', () => ({
  ModelDetailsDialog: ({ canEdit }: { canEdit: boolean }) =>
    createElement('output', { 'data-dialog': 'model', 'data-canedit': String(canEdit) }),
}));
jest.mock('./ProviderDetailsDialog', () => ({
  ProviderDetailsDialog: ({ canEdit }: { canEdit: boolean }) =>
    createElement('output', { 'data-dialog': 'provider', 'data-canedit': String(canEdit) }),
}));
jest.mock('./AdvancedPoliciesTab', () => ({
  AdvancedPoliciesTab: ({ canEdit }: { canEdit: boolean }) =>
    createElement('output', { 'data-tab': 'advanced', 'data-canedit': String(canEdit) }),
}));
jest.mock('@/components/models/ModelSelectionStatusBar', () => ({
  ModelSelectionStatusBar: () => null,
}));
jest.mock('@/components/auto-routing/AutoRoutingModeCard', () => ({
  AutoRoutingModeCard: ({ readonly }: { readonly: boolean }) =>
    createElement('output', { 'data-card': 'auto-routing', 'data-readonly': String(readonly) }),
}));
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
});
