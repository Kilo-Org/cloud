// The saved provider and model lists do not need the gateway-wide catalog: the
// screen must paint the form as soon as membership, available models and
// provider display names are ready, then rebase when the catalog lands.

import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrganizationProvidersAndModelsScreen } from './providers-and-models-screen';

type CatalogRow = { id: string; name: string; inference_provider_ids: string[] };

const harness = vi.hoisted(() => ({
  boundary: {
    organizationId: 'org-1',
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
    },
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  },
  models: {
    data: { data: [] },
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  },
  catalog: {
    data: undefined as CatalogRow[] | undefined,
    isPending: true,
    isError: false,
    isFetching: true,
    isFetched: false,
    refetch: vi.fn(),
  },
  providerNames: {
    data: [{ slug: 'anthropic', displayName: 'Anthropic' }],
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  },
  gateway: {
    data: undefined,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  },
}));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@/components/organization/model-access-form', () => ({
  ModelAccessForm: (props: Record<string, unknown>) => createElement('ModelAccessForm', props),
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
  SEGMENTED_FRAME_HEIGHT_CLASS: 'h-9',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/lib/screen-insets', () => ({ useSideInsetStyle: () => undefined }));
vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useOrgAvailableModels: () => harness.models,
  useOrgModelCatalog: () => harness.catalog,
  useOrgGatewaySettings: () => harness.gateway,
  useProviderDisplayNames: () => harness.providerNames,
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => harness.boundary,
  useOrgWithMembers: () => harness.membership,
  isMoneyRole: () => false,
}));

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function render() {
  act(() => {
    renderer = TestRenderer.create(createElement(OrganizationProvidersAndModelsScreen));
  });
  if (!renderer) {
    throw new Error('Missing screen renderer');
  }
  return renderer.root;
}

function rerender() {
  if (!renderer) {
    throw new Error('Missing screen renderer');
  }
  act(() => {
    renderer?.update(createElement(OrganizationProvidersAndModelsScreen));
  });
  return renderer.root;
}

beforeEach(() => {
  harness.catalog.data = [
    { id: 'anthropic/claude', name: 'Claude', inference_provider_ids: ['anthropic'] },
  ];
  harness.catalog.isPending = true;
  harness.catalog.isError = false;
  harness.catalog.isFetching = true;
  harness.catalog.isFetched = false;
  harness.models.isPending = false;
  harness.providerNames.isPending = false;
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('OrganizationProvidersAndModelsScreen first paint', () => {
  it('renders the form while the catalog query is still pending', () => {
    const root = render();

    const form = root.findByType('ModelAccessForm' as never);
    expect(form.props.catalogIsPending).toBe(true);
    expect(form.props.catalogUnavailable).toBe(false);
    expect(root.findAllByType('Skeleton' as never)).toHaveLength(0);
  });

  it.each(['models', 'providerNames'] as const)(
    'still shows the skeleton while %s is pending',
    pendingQuery => {
      harness[pendingQuery].isPending = true;

      const root = render();

      expect(root.findAllByType('ModelAccessForm' as never)).toHaveLength(0);
      expect(root.findAllByType('Skeleton' as never).length).toBeGreaterThan(0);
    }
  );

  it('offers the catalog retry once the catalog query fails', () => {
    const root = render();
    harness.catalog.isPending = false;
    harness.catalog.isFetching = false;
    harness.catalog.isError = true;
    harness.catalog.isFetched = true;
    harness.catalog.data = undefined;

    const updated = rerender();

    const form = updated.findByType('ModelAccessForm' as never);
    expect(form.props.catalogIsPending).toBe(false);
    expect(form.props.catalogUnavailable).toBe(true);
    expect(root.findAllByType('ModelAccessForm' as never)).toHaveLength(1);
  });

  it('keeps the failed catalog state through a no-data retry', () => {
    const root = render();
    harness.catalog.isPending = false;
    harness.catalog.isFetching = false;
    harness.catalog.isError = true;
    harness.catalog.isFetched = true;
    harness.catalog.data = undefined;
    rerender();

    // TanStack Query v5 runs a retry as pending with the error cleared, while
    // isFetched stays true from the failed attempt.
    harness.catalog.isPending = true;
    harness.catalog.isFetching = true;
    harness.catalog.isError = false;
    const updated = rerender();

    const form = updated.findByType('ModelAccessForm' as never);
    expect(form.props.catalogIsPending).toBe(false);
    expect(form.props.catalogUnavailable).toBe(true);
    expect(root.findAllByType('ModelAccessForm' as never)).toHaveLength(1);
  });
});
