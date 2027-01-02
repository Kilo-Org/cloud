/* eslint-disable max-lines -- one mounted suite covers the sheet's happy state, draft actions, read-only guards and three non-happy states. */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type CatalogModel, type ModelRow } from '@/lib/organization/model-access';
import { type ProviderDetailsPayload } from '@/lib/organization/provider-details';
import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';

import { ProviderDetailsSheet } from './provider-details-sheet';

type ProviderDetails = ProviderDetailsPayload['providers'][number];
type Offering = ProviderDetails['models'][number];

vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/preference-row', () => ({ PreferenceRow: 'PreferenceRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/icons', () => ({ PackageSearch: 'PackageSearch' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));

function offering(overrides: Partial<Offering> = {}): Offering {
  return {
    modelId: 'anthropic/claude',
    variantId: 'anthropic/claude',
    modelName: 'Claude',
    description: '',
    author: 'Anthropic',
    inputModalities: ['text'],
    outputModalities: ['text'],
    promptPrice: '0',
    completionPrice: '0',
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    openRouterRequired: false,
    inferenceRegions: ['us', 'eu'],
    ...overrides,
  };
}

function provider(overrides: Partial<ProviderDetails> = {}): ProviderDetails {
  return {
    slug: 'anthropic',
    displayName: 'Anthropic',
    headquarters: 'US',
    byokOnly: false,
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    models: [offering()],
    ...overrides,
  };
}

const CATALOG: readonly CatalogModel[] = [
  { id: 'anthropic/claude', name: 'Claude', inference_provider_ids: ['anthropic'] },
  { id: 'anthropic/claude-2', name: 'Claude 2', inference_provider_ids: ['anthropic'] },
];

const ROWS: readonly ModelRow[] = [
  { id: 'anthropic/claude', name: 'Claude' },
  { id: 'anthropic/claude-2', name: 'Claude 2' },
];

const DRAFT = { providerAllowList: ['anthropic'], modelAllowList: ['anthropic/claude'] };

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function renderSheet(overrides: Partial<Parameters<typeof ProviderDetailsSheet>[0]> = {}) {
  const onChange = vi.fn<(next: unknown) => void>();
  const onRetry = vi.fn<() => void>();
  const onClose = vi.fn<() => void>();
  const props = {
    visible: true,
    providerSlug: 'anthropic',
    providerName: 'Anthropic',
    details: { providers: [provider()] } satisfies ProviderDetailsPayload,
    catalog: CATALOG,
    modelRows: ROWS,
    draft: DRAFT,
    onChange,
    disabled: false,
    isPending: false,
    isError: false,
    isFetching: false,
    onRetry,
    onClose,
    ...overrides,
  };
  act(() => {
    if (renderer) {
      renderer.update(createElement(ProviderDetailsSheet, props));
    } else {
      renderer = TestRenderer.create(createElement(ProviderDetailsSheet, props));
    }
  });
  if (!renderer) {
    throw new Error('Missing sheet renderer');
  }
  return { root: renderer.root, onChange, onRetry, onClose };
}

function textOf(node: ReactTestInstance): string {
  const children: unknown = node.props.children;
  if (typeof children === 'string' || typeof children === 'number') {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children
      .map(child => {
        if (typeof child === 'string' || typeof child === 'number') {
          return String(child);
        }
        if (child !== null && typeof child === 'object' && 'props' in child) {
          return textOf(child as ReactTestInstance);
        }
        return '';
      })
      .join('');
  }
  if (children !== null && typeof children === 'object' && 'props' in children) {
    return textOf(children as ReactTestInstance);
  }
  return '';
}

function texts(root: ReactTestInstance): string[] {
  return root.findAllByType('Text').map(node => textOf(node));
}

function button(root: ReactTestInstance, label: string): ReactTestInstance {
  const match = root.findAllByType('Button').find(node => textOf(node) === label);
  if (!match) {
    throw new Error(`missing button ${label}`);
  }
  return match;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('ProviderDetailsSheet happy state', () => {
  it('shows provider identity, policy badges, headquarters, deduplicated regions and models', () => {
    const { root } = renderSheet({
      details: {
        providers: [
          provider({
            models: [
              offering({ inferenceRegions: ['us', 'eu'] }),
              offering({
                modelId: 'anthropic/claude-2',
                variantId: 'anthropic/claude-2',
                modelName: 'Claude 2',
                inferenceRegions: ['eu', 'jp'],
              }),
            ],
          }),
        ],
      },
    });

    const header = root.findByType('SheetHeader');
    expect(header.props).toMatchObject({
      title: 'Anthropic',
      eyebrow: 'anthropic',
      variant: 'close',
    });
    const labels = texts(root);
    expect(labels).not.toContain('No training');
    expect(labels).toContain(i18n.t('organizationModelAccess.badgeZdr'));
    expect(labels.join('\n')).toContain('ZDR');
    expect(labels.join('\n')).toContain('Headquarters: US');
    expect(labels.join('\n')).toContain('Inference regions: United States, European Union, Japan');

    const rows = root.findAllByType('PreferenceRow');
    expect(rows.map(row => row.props.title)).toEqual([
      i18n.t('organizationModelAccess.providerEnabled'),
      'Claude',
      'Claude 2',
    ]);
    expect(root.findByType('Sheet').props).toMatchObject({
      visible: true,
      dismissGestures: false,
    });
  });

  it('shows BYOK-only status and Safety only instead of ZDR', () => {
    const { root } = renderSheet({
      details: {
        providers: [
          provider({
            byokOnly: true,
            zdr: true,
            safetyRetention: true,
            models: [offering({ zdr: true, safetyRetention: true })],
          }),
        ],
      },
    });

    const labels = texts(root);
    expect(labels).toContain('BYOK only');
    expect(labels).toContain(i18n.t('organizationModelAccess.byokOnlyDescription'));
    expect(labels).toContain('Safety only');
    expect(labels).not.toContain(i18n.t('organizationModelAccess.badgeZdr'));
  });

  it('narrows policy badges to the draft allow list instead of the global provider aggregate', () => {
    const { root } = renderSheet({
      details: {
        providers: [
          provider({
            noTraining: false,
            zdr: true,
            safetyRetention: true,
            models: [
              offering({ modelId: 'anthropic/claude', zdr: true, safetyRetention: false }),
              offering({
                modelId: 'anthropic/claude-2',
                variantId: 'anthropic/claude-2',
                modelName: 'Claude 2',
                zdr: false,
                noTraining: false,
                safetyRetention: true,
              }),
            ],
          }),
        ],
      },
      draft: { providerAllowList: ['anthropic'], modelAllowList: ['anthropic/claude'] },
    });

    const labels = texts(root);
    expect(labels).not.toContain('No training');
    expect(labels).toContain(i18n.t('organizationModelAccess.badgeZdr'));
    expect(labels).not.toContain('Safety only');
  });

  it('includes pending auto-enable models in the policy badge summary', () => {
    const { root } = renderSheet({
      details: {
        providers: [
          provider({
            noTraining: false,
            zdr: false,
            safetyRetention: false,
            models: [
              offering({
                modelId: 'anthropic/claude',
                noTraining: false,
                zdr: false,
                safetyRetention: false,
              }),
              offering({
                modelId: 'anthropic/claude-2',
                variantId: 'anthropic/claude-2',
                modelName: 'Claude 2',
                noTraining: true,
                zdr: true,
                safetyRetention: false,
              }),
            ],
          }),
        ],
      },
      draft: {
        providerAllowList: ['anthropic'],
        modelAllowList: [],
        pendingAutoEnable: ['anthropic/claude-2'],
      },
    });

    const labels = texts(root);
    expect(labels).toContain(i18n.t('organizationModelAccess.badgeZdr'));
  });

  it('shows no policy badges when every enabled model is disabled', () => {
    const { root } = renderSheet({
      details: {
        providers: [provider({ noTraining: true, zdr: true })],
      },
      draft: { providerAllowList: ['anthropic'], modelAllowList: [] },
    });

    const labels = texts(root);
    expect(labels).not.toContain('No training');
    expect(labels).not.toContain(i18n.t('organizationModelAccess.badgeZdr'));
    expect(labels).not.toContain('Safety only');
  });

  it('closes from the sheet header', () => {
    const { root, onClose } = renderSheet();

    act(() => {
      (root.findByType('SheetHeader').props.onDone as () => void)();
    });

    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('ProviderDetailsSheet draft actions', () => {
  it('updates the shared draft from the provider and per-model switches', () => {
    const { root, onChange } = renderSheet();
    const [providerRow, claudeRow] = root.findAllByType('PreferenceRow');
    if (!providerRow || !claudeRow) {
      throw new Error('missing provider or model row');
    }

    act(() => {
      (providerRow.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(onChange).toHaveBeenLastCalledWith({ ...DRAFT, providerAllowList: [] });

    act(() => {
      (claudeRow.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(onChange).toHaveBeenLastCalledWith({ ...DRAFT, modelAllowList: [] });
  });

  it('selects and deselects every editable model through bulk actions', () => {
    const { root, onChange } = renderSheet({
      draft: { providerAllowList: ['anthropic'], modelAllowList: [] },
    });

    act(() => {
      (button(root, 'Select all').props.onPress as () => void)();
    });
    expect(onChange).toHaveBeenLastCalledWith({
      providerAllowList: ['anthropic'],
      modelAllowList: ['anthropic/claude', 'anthropic/claude-2'],
    });

    act(() => {
      (button(root, 'Deselect all').props.onPress as () => void)();
    });
    expect(onChange).toHaveBeenLastCalledWith({
      providerAllowList: ['anthropic'],
      modelAllowList: [],
    });
  });

  it('keeps exempt routes on and read-only and Deselect all available for pending models', () => {
    const { root, onChange } = renderSheet({
      catalog: [
        ...CATALOG,
        { id: 'kilo-auto/free', name: 'Auto', inference_provider_ids: ['anthropic'] },
      ],
      modelRows: [...ROWS, { id: 'kilo-auto/free', name: 'Auto', exempt: true }],
      draft: {
        providerAllowList: ['anthropic'],
        modelAllowList: [],
        pendingAutoEnable: ['anthropic/claude'],
      },
    });

    const rows = root.findAllByType('PreferenceRow');
    const exempt = rows.find(row => row.props.title === 'Auto');
    if (!exempt) {
      throw new Error('missing exempt row');
    }
    expect(exempt.props).toMatchObject({ value: true, disabled: true });
    act(() => {
      (exempt.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(onChange).not.toHaveBeenCalled();

    const deselect = button(root, 'Deselect all');
    expect(deselect.props.disabled).toBe(false);
    act(() => {
      (deselect.props.onPress as () => void)();
    });
    expect(onChange).toHaveBeenLastCalledWith({
      providerAllowList: ['anthropic'],
      modelAllowList: [],
    });
    const claudeRow = rows.find(row => row.props.title === 'Claude');
    expect(claudeRow?.props.note).toContain(i18n.t('organizationModelAccess.pendingAutoEnable'));
  });

  it('disables both bulk actions when only exempt models remain', () => {
    const { root } = renderSheet({
      details: { providers: [provider({ models: [] })] },
      catalog: [{ id: 'kilo-auto/free', name: 'Auto', inference_provider_ids: ['anthropic'] }],
      modelRows: [{ id: 'kilo-auto/free', name: 'Auto', exempt: true }],
    });

    expect(button(root, 'Select all').props.disabled).toBe(true);
    expect(button(root, 'Deselect all').props.disabled).toBe(true);
  });

  it('disables every control for a read-only viewer', () => {
    const { root, onChange } = renderSheet({ disabled: true });
    const rows = root.findAllByType('PreferenceRow');

    expect(rows.every(row => row.props.disabled === true)).toBe(true);
    expect(button(root, 'Select all').props.disabled).toBe(true);
    expect(button(root, 'Deselect all').props.disabled).toBe(true);
    const [firstRow] = rows;
    if (!firstRow) {
      throw new Error('missing provider row');
    }
    act(() => {
      (firstRow.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('ProviderDetailsSheet loading, empty and error states', () => {
  it('renders row skeletons while provider details load', () => {
    const { root } = renderSheet({ details: undefined, isPending: true, isFetching: true });

    expect(root.findAllByType('Skeleton').length).toBeGreaterThan(0);
    expect(root.findAllByType('RowSkeleton')).toHaveLength(3);
    expect(root.findAllByType('EmptyState')).toHaveLength(0);
    expect(root.findAllByType('QueryError')).toHaveLength(0);
  });

  it('renders provider offerings while the gateway catalog is still loading', () => {
    const { root } = renderSheet({
      details: {
        providers: [
          provider({
            models: [
              offering({
                modelId: 'anthropic/denied-model',
                variantId: 'anthropic/denied-model',
                modelName: 'Denied Model',
              }),
            ],
          }),
        ],
      },
      catalog: [],
      modelRows: [],
    });

    expect(root.findAllByType('EmptyState')).toHaveLength(0);
    expect(root.findAllByType('PreferenceRow').map(row => row.props.title)).toContain(
      'Denied Model'
    );
  });

  it('renders the empty state when the provider has no models', () => {
    const { root } = renderSheet({
      details: { providers: [provider({ models: [] })] },
      catalog: [],
      modelRows: [],
    });

    const empty = root.findByType('EmptyState');
    expect(empty.props.title).toBe(i18n.t('organizationModelAccess.providerDetailsEmpty'));
    expect(root.findAllByType('PreferenceRow').map(row => row.props.title)).toEqual([
      i18n.t('organizationModelAccess.providerEnabled'),
    ]);
  });

  it('renders the retryable error state when details failed without cached data', () => {
    const { root, onRetry } = renderSheet({
      details: undefined,
      isPending: false,
      isError: true,
      isFetching: false,
    });

    const error = root.findByType('QueryError');
    expect(error.props.title).toBe(i18n.t('organizationModelAccess.providerMetadataError'));
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledOnce();
  });
});
