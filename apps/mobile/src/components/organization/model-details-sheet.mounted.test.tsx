/* eslint-disable max-lines -- one mounted suite covers the sheet chrome, its four data states and the happy-state controls */
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';
import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatNumber } from '@/lib/format';
import { type AvailableModel, type ModelRow } from '@/lib/organization/model-access';
import { type ModelsByProviderResult } from '@/lib/organization/model-details';

import { ModelDetailsSheet } from './model-details-sheet';

const viewport = vi.hoisted(() => ({
  os: 'ios' as 'ios' | 'android',
  height: 800,
  width: 400,
  statusBarHeight: 48,
  insets: { top: 24, bottom: 24, left: 0, right: 0 },
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false, doLeftAndRightSwapInRTL: true },
  Platform: {
    get OS() {
      return viewport.os;
    },
  },
  ScrollView: 'ScrollView',
  StatusBar: {
    get currentHeight() {
      return viewport.os === 'android' ? viewport.statusBarHeight : undefined;
    },
  },
  View: 'View',
  useWindowDimensions: () => ({ height: viewport.height, width: viewport.width }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => viewport.insets,
}));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/icons', () => ({ Info: 'Info' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/preference-row', () => ({ PreferenceRow: 'PreferenceRow' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

type Props = Parameters<typeof ModelDetailsSheet>[0];

const MODEL: ModelRow = { id: 'vendor/model', name: 'Model' };

const AVAILABLE_MODEL: AvailableModel = {
  id: 'vendor/model',
  name: 'Model',
  created: 0,
  description: 'Catalog description',
  architecture: {
    input_modalities: ['text', 'image'],
    output_modalities: ['text'],
    tokenizer: 'test',
  },
  top_provider: { is_moderated: false },
  pricing: { prompt: '0', completion: '0' },
  context_length: 200_000,
  inference_provider_ids: ['alpha'],
};

type Provider = ModelsByProviderResult['providers'][number];
type Offering = Provider['models'][number];

function offering(modelId: string, overrides: Partial<Offering> = {}): Offering {
  return {
    modelId,
    variantId: modelId,
    modelName: 'Model',
    description: 'Offering description',
    author: 'vendor',
    inputModalities: ['text'],
    outputModalities: ['text'],
    promptPrice: '$1.00/1M',
    completionPrice: '$2.00/1M',
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    openRouterRequired: false,
    inferenceRegions: ['eu'],
    ...overrides,
  };
}

function provider(
  slug: string,
  displayName: string,
  options: { overrides?: Partial<Provider>; modelOverrides?: Partial<Offering> } = {}
): Provider {
  return {
    slug,
    displayName,
    byokOnly: false,
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    models: [offering('vendor/model', options.modelOverrides)],
    ...options.overrides,
  };
}

const PROVIDER_DETAILS: ModelsByProviderResult = {
  providers: [
    provider('gamma', 'Gamma', {
      modelOverrides: {
        promptPrice: '$3.00/1M',
        completionPrice: '$4.00/1M',
        zdr: true,
        safetyRetention: true,
        inferenceRegions: ['us'],
      },
    }),
    provider('beta', 'Beta', {
      overrides: { byokOnly: true },
      modelOverrides: {
        modelId: 'vendor/model:free',
        promptPrice: '$0.00/1M',
        noTraining: true,
        zdr: false,
        inferenceRegions: [],
      },
    }),
    provider('alpha', 'Alpha', {
      modelOverrides: {
        promptPrice: '$1.00/1M',
        completionPrice: '$2.00/1M',
        openRouterRequired: true,
      },
    }),
  ],
};

const noop = () => undefined;

function element(overrides: Partial<Props> = {}) {
  return createElement(ModelDetailsSheet, {
    model: MODEL,
    availableModels: [AVAILABLE_MODEL],
    providerDetails: PROVIDER_DETAILS,
    providerDetailsIsPending: false,
    providerDetailsIsError: false,
    providerDetailsIsFetching: false,
    onRetryProviderDetails: noop,
    showGatewayAvailability: true,
    disabled: false,
    modelEnabled: true,
    modelExempt: false,
    enabledProviderSlugs: new Set(['alpha']),
    onToggleModel: noop,
    onToggleProvider: noop,
    onClose: noop,
    ...overrides,
  });
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function mount(overrides: Partial<Props> = {}): ReactTestInstance {
  act(() => {
    renderer = TestRenderer.create(element(overrides));
  });
  if (renderer === undefined) {
    throw new Error('ModelDetailsSheet did not mount');
  }
  return renderer.root;
}

function textOf(node: ReactTestInstance | string): string {
  if (typeof node === 'string') {
    return node;
  }
  return node.children.map(child => textOf(child)).join(' ');
}

function texts(root: ReactTestInstance): string[] {
  return root.findAllByType('Text' as never).map(node => textOf(node).trim());
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  viewport.os = 'ios';
  viewport.height = 800;
  viewport.width = 400;
  viewport.statusBarHeight = 48;
  viewport.insets = { top: 24, bottom: 24, left: 0, right: 0 };
});

describe('ModelDetailsSheet chrome', () => {
  it('uses the native close-header sheet without snap points or dismiss gestures', () => {
    const root = mount();

    const sheet = root.findByType('Sheet' as never);
    expect(sheet.props).toMatchObject({ visible: true, dismissGestures: false });
    expect(sheet.props.snapPoints).toBeUndefined();
    expect(sheet.children[0]).toMatchObject({ type: 'SheetHeader' });
    expect(root.findByType('SheetHeader' as never).props).toMatchObject({
      title: 'Model',
      eyebrow: 'vendor/model',
      variant: 'close',
      topInset: 'never',
      underHandle: true,
      surfaceClassName: 'bg-card',
    });
  });

  it('closes from both the header and the sheet', () => {
    const onClose = vi.fn<() => void>();
    const root = mount({ onClose });

    act(() => {
      (root.findByType('SheetHeader' as never).props.onDone as () => void)();
      (root.findByType('Sheet' as never).props.onClose as () => void)();
    });

    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('renders nothing without a selected model', () => {
    act(() => {
      renderer = TestRenderer.create(element({ model: null }));
    });

    expect(renderer?.toJSON()).toBeNull();
  });

  it('sizes the scrolling body to the window and reserves bottom safe-area clearance', () => {
    const root = mount();
    const scroller = root.findByType('ScrollView' as never);

    expect(scroller.props).toMatchObject({ style: { maxHeight: 800 - 24 - 40 - 148 - 16 } });
    expect(scroller.props.className).not.toContain('max-h-96');
    const insetWrappers = root
      .findAllByType('View' as never)
      .filter(
        node => (node.props.style as { paddingBottom?: number } | undefined)?.paddingBottom === 40
      );
    expect(insetWrappers).toHaveLength(1);
  });

  it('clears the Android status bar and gesture area on compact heights', () => {
    viewport.os = 'android';
    viewport.height = 640;
    viewport.width = 360;
    viewport.statusBarHeight = 48;
    viewport.insets = { top: 0, bottom: 0, left: 0, right: 0 };

    const root = mount();
    const scroller = root.findByType('ScrollView' as never);

    expect(scroller.props).toMatchObject({ style: { maxHeight: 640 - 48 - 32 - 148 - 16 } });
    const insetWrappers = root
      .findAllByType('View' as never)
      .filter(
        node => (node.props.style as { paddingBottom?: number } | undefined)?.paddingBottom === 32
      );
    expect(insetWrappers).toHaveLength(1);
  });
});

describe('ModelDetailsSheet states', () => {
  it('shows skeleton placeholders while the provider details load', () => {
    const root = mount({ providerDetails: undefined, providerDetailsIsPending: true });

    expect(root.findAllByType('Skeleton' as never).length).toBeGreaterThan(0);
    expect(root.findAllByType('EmptyState' as never)).toHaveLength(0);
    expect(root.findAllByType('QueryError' as never)).toHaveLength(0);
    expect(root.findAllByType('PreferenceRow' as never)).toHaveLength(0);
  });

  it('shows the retryable error state when provider details fail', () => {
    const onRetry = vi.fn<() => void>();
    const root = mount({
      providerDetails: undefined,
      providerDetailsIsPending: false,
      providerDetailsIsError: true,
      providerDetailsIsFetching: true,
      onRetryProviderDetails: onRetry,
    });

    const error = root.findByType('QueryError' as never);
    expect(error.props.message).toBe(i18n.t('organizationModelAccess.modelDetails.loadError'));
    expect(error.props.isRetrying).toBe(true);
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledExactlyOnceWith();
  });

  it('shows the empty state when neither the catalog nor providers describe the model', () => {
    const root = mount({ providerDetails: { providers: [] }, availableModels: [] });

    const empty = root.findByType('EmptyState' as never);
    expect(empty.props.title).toBe(i18n.t('organizationModelAccess.modelDetails.emptyTitle'));
    expect(empty.props.description).toBe(
      i18n.t('organizationModelAccess.modelDetails.emptyDescription')
    );
    expect(root.findAllByType('PreferenceRow' as never)).toHaveLength(0);
    expect(root.findAllByType('KvRow' as never)).toHaveLength(0);
  });
});

describe('ModelDetailsSheet happy state', () => {
  it('shows metadata, description, provider prices, privacy tags and regions', () => {
    const root = mount();
    const textsShown = texts(root);

    expect(textsShown).toContain('Catalog description');
    expect(
      root.findAllByType('KvRow' as never).map(node => [node.props.label, node.props.value])
    ).toEqual([
      [
        i18n.t('organizationModelAccess.modelDetails.contextLength'),
        formatNumber(200_000, i18n.language),
      ],
      [i18n.t('organizationModelAccess.modelDetails.author'), 'vendor'],
      [i18n.t('agentChat.messageDetails.input'), 'text, image'],
      [i18n.t('agentChat.messageDetails.output'), 'text'],
    ]);

    const rows = root.findAllByType('RowFrame' as never);
    expect(rows).toHaveLength(3);
    expect(rows.map(row => textOf(row).replaceAll(/\s+/g, ' ').trim())).toEqual([
      expect.stringContaining('Alpha'),
      expect.stringContaining('Beta'),
      expect.stringContaining('Gamma'),
    ]);
    const [alphaRow, betaRow, gammaRow] = rows;
    if (alphaRow === undefined || betaRow === undefined || gammaRow === undefined) {
      throw new Error('Missing provider rows');
    }
    const alpha = textOf(alphaRow);
    const beta = textOf(betaRow);
    const gamma = textOf(gammaRow);
    expect(alpha).toContain(isolateLtrBidiText('$1.00/1M'));
    expect(alpha).toContain(isolateLtrBidiText('$2.00/1M'));
    expect(alpha).toContain(i18n.t('organizationModelAccess.modelDetails.zdr'));
    expect(alpha).not.toContain(i18n.t('organizationModelAccess.modelDetails.noTraining'));
    expect(alpha).toContain(i18n.t('organizationModelAccess.modelDetails.openRouterRequired'));
    expect(alpha).toContain('European Union');
    expect(beta).toContain(i18n.t('organizationModelAccess.modelDetails.billedByProvider'));
    expect(beta).toContain(i18n.t('organizationModelAccess.modelDetails.noTraining'));
    expect(beta).toContain(i18n.t('organizationModelAccess.modelDetails.byokRequired'));
    expect(beta).not.toContain(i18n.t('organizationModelAccess.modelDetails.zdr'));
    expect(gamma).toContain(i18n.t('organizationModelAccess.modelDetails.safetyOnly'));
    expect(gamma).not.toContain(i18n.t('organizationModelAccess.modelDetails.noTraining'));
    expect(gamma).toContain('United States');
  });

  it('toggles the model and provider switches from the draft values', () => {
    const onToggleModel = vi.fn<(next: boolean) => void>();
    const onToggleProvider = vi.fn<(slug: string, next: boolean) => void>();
    const root = mount({ onToggleModel, onToggleProvider });

    const modelToggle = root.findByType('PreferenceRow' as never);
    expect(modelToggle.props).toMatchObject({ value: true, disabled: false });
    act(() => {
      (modelToggle.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(onToggleModel).toHaveBeenCalledExactlyOnceWith(false);

    const switches = root
      .findAllByType('RowFrame' as never)
      .map(
        node => node.props.trailing as { value: boolean; onValueChange: (next: boolean) => void }
      );
    expect(switches.map(item => item.value)).toEqual([true, false, false]);
    act(() => {
      switches[1]?.onValueChange(true);
    });
    expect(onToggleProvider).toHaveBeenCalledExactlyOnceWith('beta', true);
  });

  it('keeps switches disabled and muted for read-only viewers and exempt models', () => {
    const readOnly = mount({ disabled: true, modelEnabled: false });
    expect(readOnly.findByType('PreferenceRow' as never).props).toMatchObject({
      value: false,
      disabled: true,
    });
    for (const row of readOnly.findAllByType('RowFrame' as never)) {
      expect((row.props.trailing as { disabled: boolean }).disabled).toBe(true);
    }

    act(() => {
      renderer?.unmount();
      renderer = undefined;
    });
    const exempt = mount({ modelEnabled: true, modelExempt: true });
    expect(exempt.findByType('PreferenceRow' as never).props).toMatchObject({
      value: true,
      disabled: true,
    });
    for (const row of exempt.findAllByType('RowFrame' as never)) {
      expect((row.props.trailing as { disabled: boolean }).disabled).toBe(false);
    }
  });

  it('hides gateway-only requirements and regions without gateway availability', () => {
    const root = mount({ showGatewayAvailability: false });
    const shown = texts(root).join(' ');

    expect(shown).not.toContain(i18n.t('organizationModelAccess.modelDetails.openRouterRequired'));
    expect(shown).not.toContain('Regions:');
    expect(shown).not.toContain('European Union');
    expect(shown).toContain(i18n.t('organizationModelAccess.modelDetails.byokRequired'));
    expect(shown).toContain(i18n.t('organizationModelAccess.modelDetails.billedByProvider'));
  });
});
