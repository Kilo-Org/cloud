/* eslint-disable max-lines -- one mounted suite drives the four sheet states and the draft-bound switches. */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type ModelAccessDraft } from '@/lib/organization/model-access';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { ModelDetailsSheet, ModelDetailsSheetView } from './model-details-sheet';

const query = vi.hoisted(() => ({
  data: undefined as unknown,
  isPending: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
}));

vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useModelProviderDetails: () => query,
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666' }),
}));
vi.mock('@/components/ui/sheet', async () => {
  const React = await import('react');
  return {
    Sheet: (props: { visible: boolean; children?: unknown }) =>
      props.visible ? React.createElement('Sheet', null, props.children as never) : null,
  };
});
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/screen-footer', () => ({ ScreenFooter: 'ScreenFooter' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/preference-row', () => ({ PreferenceRow: 'PreferenceRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/switch', () => ({ Switch: 'Switch' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  Globe: 'Globe',
  KeyRound: 'KeyRound',
  PackageSearch: 'PackageSearch',
}));
vi.mock('@/components/agents/markdown-text', async () => {
  const React = await import('react');
  return {
    MarkdownText: (props: { value: string }) => React.createElement('MarkdownText', props),
  };
});
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));

const noop = () => undefined;

function setSwitch(node: ReactTestInstance | undefined, next: boolean) {
  if (node === undefined) {
    throw new Error('switch not found');
  }
  (node.props.onValueChange as (next: boolean) => void)(next);
}

const MODEL = { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' };

const PROVIDER_DETAILS = {
  providers: [
    {
      slug: 'alpha',
      displayName: 'Alpha Provider',
      byokOnly: false,
      noTraining: true,
      zdr: true,
      safetyRetention: false,
      models: [
        {
          modelId: MODEL.id,
          variantId: MODEL.id,
          modelName: MODEL.name,
          description: 'A useful model description.',
          author: 'Anthropic',
          inputModalities: ['text', 'image'],
          outputModalities: ['text'],
          promptPrice: '$3 / 1M',
          completionPrice: '$15 / 1M',
          noTraining: true,
          zdr: true,
          safetyRetention: false,
          openRouterRequired: true,
          inferenceRegions: ['us', 'eu'] as ('us' | 'eu' | 'au' | 'jp')[],
        },
      ],
    },
    {
      slug: 'beta',
      displayName: 'Beta Provider',
      byokOnly: true,
      noTraining: true,
      zdr: true,
      safetyRetention: true,
      models: [
        {
          modelId: MODEL.id,
          variantId: `${MODEL.id}:beta`,
          modelName: MODEL.name,
          description: 'A useful model description.',
          author: 'Anthropic',
          inputModalities: ['text', 'image'],
          outputModalities: ['text'],
          promptPrice: '$0 / 1M',
          completionPrice: '$0 / 1M',
          noTraining: true,
          zdr: true,
          safetyRetention: true,
          openRouterRequired: false,
          inferenceRegions: ['us'] as ('us' | 'eu' | 'au' | 'jp')[],
        },
      ],
    },
  ],
};

const AVAILABLE_MODELS = [
  {
    id: MODEL.id,
    name: MODEL.name,
    created: 0,
    description: '',
    architecture: {
      input_modalities: ['text'],
      output_modalities: ['text'],
      tokenizer: 'test',
    },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: 200_000,
    inference_provider_ids: ['alpha'],
  },
];

const DETAILS = {
  metadata: {
    description: 'A useful model description.',
    contextLength: 200_000,
    author: 'Anthropic',
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
  },
  offerings: [
    {
      providerSlug: 'alpha',
      providerDisplayName: 'Alpha Provider',
      byokOnly: false,
      openRouterRequired: true,
      promptPrice: '$3 / 1M',
      completionPrice: '$15 / 1M',
      noTraining: true,
      zdr: true,
      safetyRetention: false,
      inferenceRegions: ['us', 'eu'] as ('us' | 'eu' | 'au' | 'jp')[],
    },
    {
      providerSlug: 'beta',
      providerDisplayName: 'Beta Provider',
      byokOnly: true,
      openRouterRequired: false,
      promptPrice: '$0 / 1M',
      completionPrice: '$0 / 1M',
      noTraining: true,
      zdr: true,
      safetyRetention: true,
      inferenceRegions: ['us'] as ('us' | 'eu' | 'au' | 'jp')[],
    },
  ],
};

let renderer: ReactTestRenderer | undefined = undefined;

async function mount(element: ReturnType<typeof createElement>) {
  const view = await renderWithProviders(element);
  renderer = view.renderer;
  return view.renderer.root;
}

function buttonTexts(root: ReactTestRenderer['root']): string[] {
  return root
    .findAll(node => Object.is(node.type, 'Text'))
    .map(node => node.props.children)
    .filter((child): child is string => typeof child === 'string');
}

beforeEach(() => {
  query.data = undefined;
  query.isPending = false;
  query.isError = false;
  query.isFetching = false;
  query.refetch.mockReset();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('ModelDetailsSheetView states', () => {
  const baseProps = {
    visible: true,
    model: MODEL,
    phase: 'ready' as const,
    details: DETAILS,
    modelAllowed: true,
    enabledProviderSlugs: new Set(['alpha']),
    controlsDisabled: false,
    onModelAllowedChange: vi.fn<(next: boolean) => void>(),
    onProviderEnabledChange: vi.fn<(providerSlug: string, next: boolean) => void>(),
    onRetry: vi.fn<() => void>(),
    onClose: noop,
  };

  it('shows loading skeletons while provider details load', async () => {
    const root = await mount(
      createElement(ModelDetailsSheetView, { ...baseProps, phase: 'loading' })
    );

    expect(root.findAll(node => Object.is(node.type, 'Skeleton'))).toHaveLength(2);
    expect(root.findAll(node => Object.is(node.type, 'RowSkeleton'))).toHaveLength(2);
    expect(root.findAll(node => Object.is(node.type, 'Card'))).toHaveLength(0);
  });

  it('shows the error state with retry and the empty state with its explanation', async () => {
    const onRetry = vi.fn<() => void>();
    const errorRoot = await mount(
      createElement(ModelDetailsSheetView, { ...baseProps, phase: 'error', onRetry })
    );
    const error = errorRoot.find(node => Object.is(node.type, 'QueryError'));
    expect(error.props.title).toBe(i18n.t('organizationModelAccess.modelDetails.loadError'));
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    act(() => renderer?.unmount());
    renderer = undefined;

    const emptyRoot = await mount(
      createElement(ModelDetailsSheetView, {
        ...baseProps,
        phase: 'empty',
        details: { metadata: null, offerings: [] },
      })
    );
    const empty = emptyRoot.find(node => Object.is(node.type, 'EmptyState'));
    expect(empty.props.title).toBe(
      i18n.t('organizationModelAccess.modelDetails.providersEmptyTitle')
    );
  });

  it('renders metadata, provider pricing, privacy badges, regions and route requirements', async () => {
    const root = await mount(createElement(ModelDetailsSheetView, baseProps));

    expect(root.find(node => Object.is(node.type, 'MarkdownText')).props.value).toBe(
      DETAILS.metadata.description
    );
    const kvRows = root.findAll(node => Object.is(node.type, 'KvRow'));
    expect(kvRows.map(row => [row.props.label, row.props.value])).toEqual([
      [i18n.t('organizationModelAccess.modelDetails.contextLength'), '200,000'],
      [i18n.t('organizationModelAccess.modelDetails.author'), 'Anthropic'],
      [i18n.t('organizationModelAccess.modelDetails.inputModalities'), 'text, image'],
      [i18n.t('organizationModelAccess.modelDetails.outputModalities'), 'text'],
    ]);
    expect(root.findAll(node => Object.is(node.type, 'Card'))).toHaveLength(2);
    const copy = buttonTexts(root);
    expect(copy).toContain(i18n.t('organizationModelAccess.modelDetails.noTraining'));
    expect(copy).toContain(i18n.t('organizationModelAccess.modelDetails.zdr'));
    expect(copy).toContain(i18n.t('organizationModelAccess.modelDetails.safetyOnly'));
    expect(copy).toContain(i18n.t('organizationModelAccess.modelDetails.openRouterRequired'));
    expect(copy).toContain(i18n.t('organizationModelAccess.modelDetails.byokRequired'));
    expect(copy).toContain(i18n.t('organizationModelAccess.modelDetails.billedByProvider'));
    expect(copy.some(text => text.includes(i18n.t('organizationModelAccess.region.us')))).toBe(
      true
    );
    expect(copy.some(text => text.includes(i18n.t('organizationModelAccess.region.eu')))).toBe(
      true
    );
  });

  it('binds model and provider switches and honors disabled controls', async () => {
    const onModelAllowedChange = vi.fn<(next: boolean) => void>();
    const onProviderEnabledChange = vi.fn<(providerSlug: string, next: boolean) => void>();
    const root = await mount(
      createElement(ModelDetailsSheetView, {
        ...baseProps,
        onModelAllowedChange,
        onProviderEnabledChange,
      })
    );
    const modelSwitch = root.find(node => Object.is(node.type, 'PreferenceRow'));
    const providerSwitches = root.findAll(node => Object.is(node.type, 'Switch'));
    expect(providerSwitches.map(row => row.props.value)).toEqual([true, false]);
    act(() => {
      setSwitch(modelSwitch, false);
      setSwitch(providerSwitches[1], true);
    });
    expect(onModelAllowedChange).toHaveBeenCalledWith(false);
    expect(onProviderEnabledChange).toHaveBeenCalledWith('beta', true);
    act(() => renderer?.unmount());
    renderer = undefined;

    const disabledRoot = await mount(
      createElement(ModelDetailsSheetView, { ...baseProps, controlsDisabled: true })
    );
    expect(disabledRoot.find(node => Object.is(node.type, 'PreferenceRow')).props.disabled).toBe(
      true
    );
    expect(
      disabledRoot
        .findAll(node => Object.is(node.type, 'Switch'))
        .every(row => row.props.disabled === true)
    ).toBe(true);
  });
});

describe('ModelDetailsSheet connected behavior', () => {
  it('maps query loading and error states through the provider details hook', async () => {
    query.isPending = true;
    const loadingRoot = await mount(
      createElement(ModelDetailsSheet, {
        visible: true,
        model: MODEL,
        draft: { providerAllowList: [], modelAllowList: [] },
        onChange: noop,
        canEdit: true,
        providerRowsIncomplete: false,
        availableModels: AVAILABLE_MODELS as never,
        onClose: noop,
      })
    );
    expect(loadingRoot.findAll(node => Object.is(node.type, 'Skeleton'))).toHaveLength(2);
    act(() => renderer?.unmount());
    renderer = undefined;

    query.isPending = false;
    query.isError = true;
    const errorRoot = await mount(
      createElement(ModelDetailsSheet, {
        visible: true,
        model: MODEL,
        draft: { providerAllowList: [], modelAllowList: [] },
        onChange: noop,
        canEdit: true,
        providerRowsIncomplete: false,
        availableModels: AVAILABLE_MODELS as never,
        onClose: noop,
      })
    );
    const error = errorRoot.find(node => Object.is(node.type, 'QueryError'));
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(query.refetch).toHaveBeenCalledTimes(1);
  });

  it('toggles the model and providers against the draft', async () => {
    query.data = PROVIDER_DETAILS;
    const onChange = vi.fn<(next: ModelAccessDraft) => void>();
    const draft = { providerAllowList: ['alpha'], modelAllowList: [] };
    const root = await mount(
      createElement(ModelDetailsSheet, {
        visible: true,
        model: MODEL,
        draft,
        onChange,
        canEdit: true,
        providerRowsIncomplete: false,
        availableModels: AVAILABLE_MODELS as never,
        onClose: noop,
      })
    );

    expect(root.find(node => Object.is(node.type, 'PreferenceRow')).props.value).toBe(false);
    const switches = root.findAll(node => Object.is(node.type, 'Switch'));
    expect(switches.map(node => node.props.value)).toEqual([true, false]);
    act(() => {
      (
        root.find(node => Object.is(node.type, 'PreferenceRow')).props.onValueChange as (
          next: boolean
        ) => void
      )(true);
    });
    expect(onChange).toHaveBeenLastCalledWith({
      ...draft,
      modelAllowList: [MODEL.id],
    });
    act(() => {
      setSwitch(switches[1], true);
    });
    expect(onChange).toHaveBeenLastCalledWith({
      ...draft,
      providerAllowList: ['alpha', 'beta'],
    });
  });

  it('locks the switches for an exempt model or a viewer', async () => {
    query.data = PROVIDER_DETAILS;
    const exemptRoot = await mount(
      createElement(ModelDetailsSheet, {
        visible: true,
        model: { ...MODEL, exempt: true },
        draft: { providerAllowList: ['alpha'], modelAllowList: [] },
        onChange: noop,
        canEdit: true,
        providerRowsIncomplete: false,
        availableModels: AVAILABLE_MODELS as never,
        onClose: noop,
      })
    );
    expect(exemptRoot.find(node => Object.is(node.type, 'PreferenceRow')).props).toMatchObject({
      value: true,
      disabled: true,
    });
    expect(
      exemptRoot.findAll(node => Object.is(node.type, 'Switch')).every(node => node.props.disabled)
    ).toBe(true);
    act(() => renderer?.unmount());
    renderer = undefined;

    const viewerRoot = await mount(
      createElement(ModelDetailsSheet, {
        visible: true,
        model: MODEL,
        draft: { providerAllowList: ['alpha'], modelAllowList: [] },
        onChange: noop,
        canEdit: false,
        providerRowsIncomplete: false,
        availableModels: AVAILABLE_MODELS as never,
        onClose: noop,
      })
    );
    expect(viewerRoot.find(node => Object.is(node.type, 'PreferenceRow')).props.disabled).toBe(
      true
    );
  });
});
