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
    data: {
      providers: [
        {
          slug: 'anthropic',
          displayName: 'Anthropic',
          headquarters: 'US',
          byokOnly: false,
          noTraining: true,
          zdr: true,
          safetyRetention: false,
          models: [],
        },
      ],
    } as unknown,
    isPending: false,
    isError: false,
    isFetching: false,
  },
  isMoneyRole: true,
}));
const providerDetailsRefetch = vi.hoisted(() => vi.fn(() => Promise.resolve()));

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
  useOrgAvailableModels: () => ({ ...h.models, refetch: h.refetch }),
  useOrgGatewaySettings: () => ({ ...h.gateway, refetch: h.refetch }),
  useOrgModelCatalog: () => ({ ...h.catalog, refetch: h.refetch }),
  useProviderDisplayNames: () => ({ ...h.providerNames, refetch: h.refetch }),
  useModelProviderDetails: () => ({ ...h.providerDetails, refetch: providerDetailsRefetch }),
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
  h.providerDetails.data = {
    providers: [
      {
        slug: 'anthropic',
        displayName: 'Anthropic',
        headquarters: 'US',
        byokOnly: false,
        noTraining: true,
        zdr: true,
        safetyRetention: false,
        models: [],
      },
    ],
  };
  h.providerDetails.isPending = false;
  h.providerDetails.isError = false;
  h.providerDetails.isFetching = false;
  providerDetailsRefetch.mockClear();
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

  it('does not block first paint while provider policy details load', () => {
    h.providerDetails.data = undefined;
    h.providerDetails.isPending = true;
    h.providerDetails.isFetching = true;
    const root = mount();

    const form = root.findByType('ModelAccessForm' as never);
    expect(form.props.providerDetails).toEqual({ status: 'loading' });
    expect(form.props.providerDetailsIsFetching).toBe(true);
  });

  it('propagates provider detail failure and keeps it through a retry after failure', () => {
    h.providerDetails.data = undefined;
    h.providerDetails.isPending = false;
    h.providerDetails.isError = true;
    h.providerDetails.isFetching = false;
    const root = mount();
    expect(root.findByType('ModelAccessForm' as never).props.providerDetails).toEqual({
      status: 'error',
    });

    h.providerDetails.isPending = true;
    h.providerDetails.isError = false;
    h.providerDetails.isFetching = true;
    act(() => {
      renderer?.update(createElement(OrganizationProvidersAndModelsScreen));
    });
    if (!renderer) {
      throw new Error('Missing screen renderer');
    }
    const form = renderer.root.findByType('ModelAccessForm' as never);
    expect(form.props.providerDetails).toEqual({ status: 'error' });
    expect(form.props.providerDetailsIsFetching).toBe(true);
  });

  it('propagates ready provider policy details to the form', () => {
    const root = mount();

    const form = root.findByType('ModelAccessForm' as never);
    expect(form.props.providerDetails).toEqual({
      status: 'ready',
      providers: (h.providerDetails.data as { providers: unknown }).providers,
    });
    expect(form.props.providerDetailsIsFetching).toBe(false);
  });

  it('retries provider details with the screen-level retry', () => {
    h.models.data = null;
    h.models.isError = true;
    const root = mount();

    act(() => {
      (root.findByType('QueryError' as never).props.onRetry as () => void)();
    });

    expect(providerDetailsRefetch).toHaveBeenCalledOnce();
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
});
