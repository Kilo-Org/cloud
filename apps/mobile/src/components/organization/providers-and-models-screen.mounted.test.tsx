/* eslint-disable max-lines -- one mounted suite drives the screen's query guards and the props it hands the form. */
// The screen's first paint only waits for the membership, available-models and
// provider-name queries. The heavy gateway catalog stays out of the guard: the
// form renders from the saved lists and organization models at once, receives
// `catalogIsPending`, and renders its own retry state once the query fails.

import { createElement } from 'react';
import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrganizationProvidersAndModelsScreen } from './providers-and-models-screen';

const h = vi.hoisted(() => ({
  refetch: () => Promise.resolve(),
  boundary: {
    organizationId: 'org-1' as string | null,
    role: 'owner',
    org: { plan: 'enterprise' },
    isResolving: false,
  },
  membership: {
    data: {
      settings: {
        provider_allow_list: ['anthropic'],
        model_allow_list: ['anthropic/claude'],
        model_deny_list: [],
        disable_new_models: false,
      },
    } as unknown,
    isError: false,
    isFetching: false,
    isPending: false,
  },
  models: {
    data: {
      data: [{ id: 'anthropic/claude', name: 'Claude', inference_provider_ids: ['anthropic'] }],
    } as unknown,
    isPending: false,
    isError: false,
    isFetching: false,
  },
  catalog: {
    data: undefined as unknown,
    isPending: true,
    isError: false,
    isFetching: true,
  },
  gateway: {
    data: undefined as unknown,
    isError: false,
    isFetching: false,
    isPending: false,
  },
  providerNames: {
    data: [{ slug: 'anthropic', displayName: 'Anthropic' }] as unknown,
    isPending: false,
    isError: false,
    isFetching: false,
  },
  providerDetails: {
    data: undefined as unknown,
    isPending: false,
    isError: false,
    isFetching: false,
  },
  providerDetailsRefetchCalls: 0,
  isMoneyRole: true,
}));

vi.mock('react-i18next', () => ({
  // The app's real i18n module installs this plugin at import time.
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@kilocode/app-shared/organizations', () => ({ canManageOrganization: () => true }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/organization/model-access-form', () => ({
  ModelAccessForm: 'ModelAccessForm',
}));
vi.mock('@/components/organization/auto-routing-handoff-section', () => ({
  AutoRoutingHandoffSection: 'AutoRoutingHandoffSection',
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ui/icons', () => ({ Lock: 'Lock' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/segmented-control', () => ({
  SEGMENTED_FRAME_HEIGHT_CLASS: 'h-12',
  SegmentedControl: 'SegmentedControl',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/lib/screen-insets', () => ({ useSideInsetStyle: () => ({}) }));
vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useModelsByProvider: () => ({
    ...h.providerDetails,
    refetch: () => {
      h.providerDetailsRefetchCalls += 1;
      return Promise.resolve();
    },
  }),
  useOrgAvailableModels: () => ({ ...h.models, refetch: h.refetch }),
  useOrgGatewaySettings: () => ({ ...h.gateway, refetch: h.refetch }),
  useOrgModelCatalog: () => ({ ...h.catalog, refetch: h.refetch }),
  useProviderDisplayNames: () => ({ ...h.providerNames, refetch: h.refetch }),
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => h.boundary,
  useOrgWithMembers: () => ({ ...h.membership, refetch: h.refetch }),
  isMoneyRole: () => h.isMoneyRole,
}));

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function mount(): ReactTestInstance {
  act(() => {
    renderer = TestRenderer.create(createElement(OrganizationProvidersAndModelsScreen));
  });
  if (!renderer) {
    throw new Error('Missing screen renderer');
  }
  return renderer.root;
}

function setCatalog(overrides: Partial<typeof h.catalog>): void {
  h.catalog.data = undefined;
  h.catalog.isPending = true;
  h.catalog.isError = false;
  h.catalog.isFetching = true;
  Object.assign(h.catalog, overrides);
}

beforeEach(() => {
  h.boundary.organizationId = 'org-1';
  h.boundary.role = 'owner';
  h.boundary.org = { plan: 'enterprise' };
  h.boundary.isResolving = false;
  h.isMoneyRole = true;
  h.membership.data = {
    settings: {
      provider_allow_list: ['anthropic'],
      model_allow_list: ['anthropic/claude'],
      model_deny_list: [],
      disable_new_models: false,
    },
  };
  h.membership.isError = false;
  h.membership.isFetching = false;
  h.membership.isPending = false;
  h.models.data = {
    data: [{ id: 'anthropic/claude', name: 'Claude', inference_provider_ids: ['anthropic'] }],
  };
  h.models.isPending = false;
  h.models.isError = false;
  h.models.isFetching = false;
  h.providerNames.data = [{ slug: 'anthropic', displayName: 'Anthropic' }];
  h.providerNames.isPending = false;
  h.providerNames.isError = false;
  h.providerNames.isFetching = false;
  h.providerDetails.data = undefined;
  h.providerDetails.isPending = false;
  h.providerDetails.isError = false;
  h.providerDetails.isFetching = false;
  h.providerDetailsRefetchCalls = 0;
  setCatalog({});
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('OrganizationProvidersAndModelsScreen query guards', () => {
  it('renders ModelAccessForm while the catalog is pending', () => {
    const root = mount();

    const form = root.findByType('ModelAccessForm' as never);
    expect(form.props.catalogIsPending).toBe(true);
    expect(form.props.catalog).toEqual([]);
    expect(form.props.catalogUnavailable).toBe(false);
    expect(form.props.models).toHaveLength(1);
  });

  it('marks the catalog unavailable once the pending query fails', () => {
    setCatalog({ isPending: false, isError: true, isFetching: false });
    const root = mount();

    const form = root.findByType('ModelAccessForm' as never);
    expect(form.props.catalogIsPending).toBe(false);
    expect(form.props.catalogUnavailable).toBe(true);
  });

  it('keeps the catalog unavailable while a retry after failure is pending', () => {
    setCatalog({ isPending: false, isError: true, isFetching: false });
    mount();

    setCatalog({ isPending: true, isError: false, isFetching: true });
    act(() => {
      renderer?.update(createElement(OrganizationProvidersAndModelsScreen));
    });
    if (!renderer) {
      throw new Error('Missing screen renderer');
    }
    const form = renderer.root.findByType('ModelAccessForm' as never);
    expect(form.props.catalogIsPending).toBe(true);
    expect(form.props.catalogUnavailable).toBe(true);
  });

  it('keeps the first-paint skeleton until the available models settle', () => {
    h.models.isPending = true;
    const root = mount();

    expect(root.findAllByType('ModelAccessForm' as never)).toHaveLength(0);
    expect(root.findAllByType('Skeleton' as never).length).toBeGreaterThan(0);
  });

  it('keeps the first-paint skeleton until provider display names settle', () => {
    h.providerNames.isPending = true;
    const root = mount();

    expect(root.findAllByType('ModelAccessForm' as never)).toHaveLength(0);
    expect(root.findAllByType('Skeleton' as never).length).toBeGreaterThan(0);
  });
});

describe('OrganizationProvidersAndModelsScreen plan parity', () => {
  it('shows the Auto routing hand-off instead of the enterprise-only empty state for a non-enterprise admin', () => {
    h.boundary.org = { plan: 'teams' };

    const root = mount();

    const section = root.findByType('AutoRoutingHandoffSection' as never);
    expect(section.props.organizationId).toBe('org-1');
    expect(section.props.canEditBilling).toBe(true);
    expect(root.findByType('ScreenHeader' as never).props.title).toBe(
      'organizationModelAccess.autoRouting'
    );
    expect(root.findAllByType('EmptyState' as never)).toHaveLength(0);
    expect(root.findAllByType('ModelAccessForm' as never)).toHaveLength(0);
  });

  it('keeps Auto routing read-only for a non-billing member on a non-enterprise plan', () => {
    h.boundary.org = { plan: 'teams' };
    h.boundary.role = 'member';
    h.isMoneyRole = false;

    const root = mount();

    const section = root.findByType('AutoRoutingHandoffSection' as never);
    expect(section.props.canEditBilling).toBe(false);
    expect(root.findByType('ScreenHeader' as never).props.title).toBe(
      'organizationModelAccess.autoRouting'
    );
    expect(root.findAllByType('EmptyState' as never)).toHaveLength(0);
  });

  it('titles the enterprise screen for providers and models', () => {
    const root = mount();

    expect(root.findByType('ScreenHeader' as never).props.title).toBe(
      'organization.settingsOnWeb.providersAndModels'
    );
    expect(root.findByType('ModelAccessForm' as never)).toBeDefined();
  });

  it('keeps painting the form while provider details load and hands the sheet its state', () => {
    const details = { providers: [] };
    h.providerDetails = {
      ...h.providerDetails,
      data: undefined,
      isPending: true,
      isError: false,
      isFetching: true,
    };
    const root = mount();

    expect(root.findAllByType('Skeleton' as never)).toHaveLength(0);
    const form = root.findByType('ModelAccessForm' as never);
    expect(form.props).toMatchObject({
      providerDetails: undefined,
      providerDetailsIsPending: true,
      providerDetailsIsError: false,
      providerDetailsIsFetching: true,
    });

    act(() => {
      renderer?.unmount();
      renderer = undefined;
    });
    h.providerDetails = {
      data: details,
      isPending: false,
      isError: false,
      isFetching: true,
    };
    const loaded = mount();
    const loadedForm = loaded.findByType('ModelAccessForm' as never);
    expect(loadedForm.props).toMatchObject({
      providerDetails: details,
      providerDetailsIsPending: false,
      providerDetailsIsFetching: true,
    });
    act(() => {
      (loadedForm.props.onRetryProviderDetails as () => void)();
    });
    expect(h.providerDetailsRefetchCalls).toBe(1);
  });
});
