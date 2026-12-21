import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationProvidersAndModelsPage as OrganizationProvidersAndModelsPageComponent } from './OrganizationProvidersAndModelsPage';

const mockUseOrganizationWithMembers = jest.fn();
let mockIsKiloAdmin = false;
let mockAssumedRole: OrganizationRole | 'KILO ADMIN' | null = null;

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
  const Container = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement('div', null, children);
  return {
    Tabs: Container,
    TabsContent: Container,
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
  mockUseOrganizationWithMembers.mockReturnValue({ data: mockOrganization });
});

function renderPage(role: OrganizationRole = 'member') {
  return renderToStaticMarkup(
    createElement(OrganizationProvidersAndModelsPage, {
      organizationId: 'org_123',
      role,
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
    const html = renderPage('member');

    expect(html).toContain('data-tab="models" data-canedit="false"');
    expect(html).toContain('data-tab="providers" data-canedit="false"');
    expect(html).toContain('data-dialog="model" data-canedit="false"');
    expect(html).toContain('data-dialog="provider" data-canedit="false"');
    expect(html).toContain('data-card="auto-routing" data-readonly="true"');
    expect(html).toContain('data-card="custom-routers" data-readonly="true"');
  });

  it.each(['owner', 'admin'] as const)('enables edit controls for an effective %s role', role => {
    const html = renderPage(role);

    expect(html).toContain('data-tab="models" data-canedit="true"');
    expect(html).toContain('data-tab="providers" data-canedit="true"');
    expect(html).toContain('data-dialog="model" data-canedit="true"');
    expect(html).toContain('data-dialog="provider" data-canedit="true"');
    expect(html).toContain('data-card="auto-routing" data-readonly="false"');
    expect(html).toContain('data-card="custom-routers" data-readonly="false"');
  });

  it('allows auto-routing edits but not allow-list edits for a billing manager', () => {
    const html = renderPage('billing_manager');

    expect(html).toContain('data-tab="models" data-canedit="false"');
    expect(html).toContain('data-tab="providers" data-canedit="false"');
    expect(html).toContain('data-card="auto-routing" data-readonly="false"');
    expect(html).toContain('data-card="custom-routers" data-readonly="false"');
  });

  it('enables edit controls for an assumed KILO ADMIN override', () => {
    mockAssumedRole = 'KILO ADMIN';
    const html = renderPage('member');

    expect(html).toContain('data-tab="models" data-canedit="true"');
    expect(html).toContain('data-tab="providers" data-canedit="true"');
    expect(html).toContain('data-card="auto-routing" data-readonly="false"');
    expect(html).toContain('data-card="custom-routers" data-readonly="false"');
  });
});
