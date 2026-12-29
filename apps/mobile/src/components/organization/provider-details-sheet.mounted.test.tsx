/* eslint-disable max-lines -- one mounted suite covers all four provider-details phases, policy tags, bulk actions, and the draft callbacks. */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { i18n } from '@/i18n';
import {
  type ProviderDetailsEntry,
  type ProviderDetailsModel,
  type ProviderDetailsPhase,
  type ProviderDetailsSnapshot,
} from '@/lib/organization/provider-details';

import { ProviderDetailsSheet, ProviderDetailsView } from './provider-details-sheet';

vi.mock('@shopify/flash-list', async () => {
  const React = await import('react');
  return {
    FlashList: (props: {
      data: readonly unknown[];
      renderItem?: (info: { item: unknown; index: number }) => React.ReactNode;
      ListHeaderComponent?: React.ReactNode;
    }) =>
      React.createElement(
        'FlashList',
        props,
        props.ListHeaderComponent,
        ...props.data.map((item, index) => props.renderItem?.({ item, index }))
      ),
  };
});
const rn = vi.hoisted(() => ({ isRTL: false, os: 'android' }));
vi.mock('react-native', () => ({
  View: 'View',
  I18nManager: rn,
  Platform: {
    get OS() {
      return rn.os;
    },
  },
  useColorScheme: () => 'light',
}));
vi.mock('@/components/agents/session-page-sheet', () => ({ SessionPageSheet: 'SessionPageSheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/icons', () => ({ SearchX: 'SearchX' }));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: 'RowGroup',
  RowGroupItem: 'RowGroupItem',
  rowGroupPosition: ({ first, last }: { first: boolean; last: boolean }) => {
    if (first && last) {
      return 'only';
    }
    if (first) {
      return 'first';
    }
    if (last) {
      return 'last';
    }
    return 'middle';
  },
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section-header', () => ({ SectionHeader: 'SectionHeader' }));
vi.mock('@/components/ui/row-frame', async () => {
  const React = await import('react');
  return {
    RowFrame: (
      props: Record<string, unknown> & {
        footer?: unknown;
        trailing?: { node?: unknown; nodes?: unknown };
      }
    ) =>
      React.createElement(
        'RowFrame',
        props,
        props.footer as never,
        (props.trailing?.node ?? props.trailing?.nodes ?? null) as never
      ),
  };
});
vi.mock('@/components/ui/switch', async () => {
  const React = await import('react');
  return {
    Switch: (props: Record<string, unknown>) => React.createElement('Switch', props),
  };
});
vi.mock('@/components/ui/button', async () => {
  const React = await import('react');
  return {
    Button: (props: Record<string, unknown> & { children?: unknown }) =>
      React.createElement('Button', props, props.children as never),
  };
});
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return {
    Text: (props: Record<string, unknown> & { children?: unknown }) =>
      React.createElement('Text', props, props.children as never),
  };
});

const h = vi.hoisted(() => ({
  enabledCalls: [] as boolean[],
  modelsQuery: {
    isPending: true,
    isError: false,
    data: undefined as ProviderDetailsSnapshot | undefined,
    isFetching: false,
    refetch: vi.fn(),
  },
}));

vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useModelsByProvider: (enabled: boolean) => {
    h.enabledCalls.push(enabled);
    return h.modelsQuery;
  },
}));

function model(overrides: Partial<ProviderDetailsModel> = {}): ProviderDetailsModel {
  return {
    modelId: 'anthropic/claude',
    variantId: 'anthropic/claude',
    modelName: 'Claude',
    description: '',
    author: 'Anthropic',
    inputModalities: ['text'],
    outputModalities: ['text'],
    promptPrice: '$1 / 1M',
    completionPrice: '$2 / 1M',
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    openRouterRequired: false,
    inferenceRegions: ['us'],
    ...overrides,
  };
}

function provider(overrides: Partial<ProviderDetailsEntry> = {}): ProviderDetailsEntry {
  return {
    slug: 'anthropic',
    displayName: 'Anthropic',
    headquarters: 'US',
    byokOnly: false,
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    models: [
      model(),
      model({
        modelId: 'anthropic/haiku',
        variantId: 'anthropic/haiku',
        modelName: 'Haiku',
      }),
      model({
        modelId: 'kilo-auto/free',
        variantId: 'kilo-auto/free',
        modelName: 'Auto',
      }),
    ],
    ...overrides,
  };
}

const DRAFT = {
  providerAllowList: ['anthropic'],
  modelAllowList: ['anthropic/claude'],
  pendingAutoEnable: [],
};

function baseProps(
  overrides: Partial<Parameters<typeof ProviderDetailsView>[0]> = {}
): Parameters<typeof ProviderDetailsView>[0] {
  return {
    visible: true,
    providerSlug: 'anthropic',
    fallbackName: 'Anthropic',
    phase: { kind: 'ready', provider: provider() } satisfies ProviderDetailsPhase,
    showGatewayAvailability: true,
    canEdit: true,
    providerToggleDisabled: false,
    draft: DRAFT,
    onToggleProviderEnabled: vi.fn<(providerSlug: string, nextEnabled: boolean) => void>(),
    onToggleModelAllowed: vi.fn<(modelId: string, nextAllowed: boolean) => void>(),
    onSetModelsAllowed: vi.fn<(modelIds: readonly string[], nextAllowed: boolean) => void>(),
    onClose: vi.fn<() => void>(),
    onRetry: vi.fn<() => void>(),
    ...overrides,
  };
}

function sheetProps(
  overrides: Partial<Parameters<typeof ProviderDetailsSheet>[0]> = {}
): Parameters<typeof ProviderDetailsSheet>[0] {
  return {
    visible: true,
    providerSlug: 'anthropic',
    fallbackName: 'Anthropic',
    showGatewayAvailability: true,
    canEdit: true,
    providerToggleDisabled: false,
    draft: DRAFT,
    onToggleProviderEnabled: vi.fn<(providerSlug: string, nextEnabled: boolean) => void>(),
    onToggleModelAllowed: vi.fn<(modelId: string, nextAllowed: boolean) => void>(),
    onSetModelsAllowed: vi.fn<(modelIds: readonly string[], nextAllowed: boolean) => void>(),
    onClose: vi.fn<() => void>(),
    ...overrides,
  };
}

let renderer: ReactTestRenderer | undefined = undefined;

async function mountView(overrides: Partial<Parameters<typeof ProviderDetailsView>[0]> = {}) {
  const props = baseProps(overrides);
  const view = await renderWithProviders(createElement(ProviderDetailsView, props));
  renderer = view.renderer;
  return { root: view.renderer.root, props };
}

function buttonByLabel(root: ReactTestRenderer['root'], label: string) {
  return root
    .findAll(node => Object.is(node.type, 'Button'))
    .find(node =>
      node
        .findAll(child => Object.is(child.type, 'Text'))
        .some(child => child.props.children === label)
    );
}

function switchByLabel(root: ReactTestRenderer['root'], label: string) {
  const control = root
    .findAll(node => Object.is(node.type, 'Switch'))
    .find(node => node.props.accessibilityLabel === label);
  if (!control) {
    throw new Error(`expected switch ${label}`);
  }
  return control;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  h.enabledCalls = [];
  h.modelsQuery.isPending = true;
  h.modelsQuery.isError = false;
  h.modelsQuery.data = undefined;
  h.modelsQuery.isFetching = false;
  h.modelsQuery.refetch.mockReset();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('ProviderDetailsView states', () => {
  it('renders the provider header and loading skeleton rows', async () => {
    const { root } = await mountView({ phase: { kind: 'loading' } });

    const header = root.findByType('SheetHeader' as never);
    expect(header.props).toMatchObject({
      title: 'Anthropic',
      eyebrow: 'anthropic',
      variant: 'close',
      topInset: 'ios-page-sheet',
    });
    expect(root.findAllByType('RowSkeleton' as never)).toHaveLength(4);
    expect(root.findAll(node => Object.is(node.type, 'FlashList'))).toHaveLength(0);
  });

  it('renders the error state with retry and calls onRetry', async () => {
    const { root, props } = await mountView({ phase: { kind: 'error' } });

    const error = root.findByType('QueryError' as never);
    expect(error.props.title).toBe(i18n.t('organizationModelAccess.providerDetails.loadError'));
    expect(error.props.message).toBeUndefined();
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(props.onRetry).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['provider', 'organizationModelAccess.providerDetails.emptyProviderTitle'],
    ['models', 'common.noModelsAvailable'],
  ] as const)('renders the empty %s state', async (reason, titleKey) => {
    const { root } = await mountView({ phase: { kind: 'empty', reason } });

    const empty = root.findByType('EmptyState' as never);
    expect(empty.props.title).toBe(i18n.t(titleKey));
    expect(empty.props.placement).toBe('center');
  });

  it('closes through the header close action', async () => {
    const { root, props } = await mountView();

    const header = root.findByType('SheetHeader' as never);
    act(() => {
      (header.props.onDone as () => void)();
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });
});

describe('ProviderDetailsView policy and models', () => {
  it('renders policy tags, headquarters, prices, regions, and served model rows', async () => {
    const { root } = await mountView({
      phase: { kind: 'ready', provider: provider({ byokOnly: true }) },
    });

    const texts = root
      .findAll(node => Object.is(node.type, 'Text'))
      .map(node => node.props.children);
    expect(texts).toContain(i18n.t('organizationModelAccess.providerDetails.byokOnlyDescription'));
    expect(texts).toContain(i18n.t('organizationModelAccess.providerDetails.byokRequired'));
    expect(texts).toContain(
      i18n.t('organizationModelAccess.providerDetails.headquarters', { country: 'US' })
    );
    expect(texts).toContain(i18n.t('organizationModelAccess.providerDetails.billedByProvider'));
    expect(texts).toContain(
      i18n.t('organizationModelAccess.providerDetails.regions', {
        regions: i18n.t('organizationModelAccess.region.us'),
      })
    );
    expect(root.findAll(node => Object.is(node.type, 'RowFrame'))).toHaveLength(4);
  });

  it('hides regions and OpenRouter requirements when gateway availability is off', async () => {
    const { root } = await mountView({
      showGatewayAvailability: false,
      phase: {
        kind: 'ready',
        provider: provider({
          models: [
            model({
              openRouterRequired: true,
              inferenceRegions: ['us', 'eu'],
            }),
          ],
        }),
      },
    });

    const texts = root
      .findAll(node => Object.is(node.type, 'Text'))
      .map(node => node.props.children);
    expect(texts).not.toContain(
      i18n.t('organizationModelAccess.providerDetails.openRouterRequired')
    );
    expect(texts).not.toContain(
      i18n.t('organizationModelAccess.providerDetails.regions', {
        regions: i18n.t('organizationModelAccess.region.us'),
      })
    );
    expect(texts).toContain(
      i18n.t('organizationModelAccess.providerDetails.priceLine', {
        prompt: '$1 / 1M',
        completion: '$2 / 1M',
      })
    );
  });

  it('toggles the provider switch when allowed', async () => {
    const { root, props } = await mountView();

    const control = switchByLabel(
      root,
      i18n.t('organizationModelAccess.providerDetails.providerAccess')
    );
    expect(control.props.value).toBe(true);
    expect(control.props.disabled).toBe(false);
    act(() => {
      (control.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(props.onToggleProviderEnabled).toHaveBeenCalledWith('anthropic', false);
  });

  it('does not toggle the provider while its switch is disabled', async () => {
    const { root, props } = await mountView({ providerToggleDisabled: true });

    const control = switchByLabel(
      root,
      i18n.t('organizationModelAccess.providerDetails.providerAccess')
    );
    expect(control.props.disabled).toBe(true);
    act(() => {
      (control.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(props.onToggleProviderEnabled).not.toHaveBeenCalled();
  });

  it('toggles a normal model and leaves exempt virtual routers disabled', async () => {
    const { root, props } = await mountView();

    const haikuSwitch = switchByLabel(root, 'Haiku');
    const autoSwitch = switchByLabel(root, 'Auto');
    expect(haikuSwitch.props).toMatchObject({ value: false, disabled: false });
    expect(autoSwitch.props).toMatchObject({ value: true, disabled: true });

    act(() => {
      (haikuSwitch.props.onValueChange as (next: boolean) => void)(true);
      (autoSwitch.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(props.onToggleModelAllowed).toHaveBeenCalledTimes(1);
    expect(props.onToggleModelAllowed).toHaveBeenCalledWith('anthropic/haiku', true);
  });

  it('disables and ignores model toggles for a read-only viewer', async () => {
    const { root, props } = await mountView({ canEdit: false, providerToggleDisabled: true });

    const haikuSwitch = switchByLabel(root, 'Haiku');
    expect(haikuSwitch.props.disabled).toBe(true);
    act(() => {
      (haikuSwitch.props.onValueChange as (next: boolean) => void)(true);
    });
    expect(props.onToggleModelAllowed).not.toHaveBeenCalled();

    const providerSwitch = switchByLabel(
      root,
      i18n.t('organizationModelAccess.providerDetails.providerAccess')
    );
    expect(providerSwitch.props.disabled).toBe(true);

    const texts = root
      .findAll(node => Object.is(node.type, 'Text'))
      .map(node => node.props.children);
    expect(texts).toContain(i18n.t('organizationModelAccess.providerDetails.viewOnly'));
    expect(texts).not.toContain(i18n.t('organizationModelAccess.providerDetails.editNote'));
  });

  it('Select all passes only non-exempt provider model ids once', async () => {
    const { root, props } = await mountView();
    const selectAll = buttonByLabel(
      root,
      i18n.t('organizationModelAccess.providerDetails.selectAll')
    );
    if (!selectAll) {
      throw new Error('expected Select all');
    }
    expect(selectAll.props.disabled).toBe(false);
    act(() => {
      (selectAll.props.onPress as () => void)();
    });
    expect(props.onSetModelsAllowed).toHaveBeenCalledWith(
      ['anthropic/claude', 'anthropic/haiku'],
      true
    );
  });

  it('Deselect all passes only non-exempt provider model ids once', async () => {
    const { root, props } = await mountView();
    const deselectAll = buttonByLabel(
      root,
      i18n.t('organizationModelAccess.providerDetails.deselectAll')
    );
    if (!deselectAll) {
      throw new Error('expected Deselect all');
    }
    expect(deselectAll.props.disabled).toBe(false);
    act(() => {
      (deselectAll.props.onPress as () => void)();
    });
    expect(props.onSetModelsAllowed).toHaveBeenCalledWith(
      ['anthropic/claude', 'anthropic/haiku'],
      false
    );
  });

  it('disables and ignores both bulk actions for a read-only viewer', async () => {
    const { root, props } = await mountView({ canEdit: false, providerToggleDisabled: true });
    const selectAll = buttonByLabel(
      root,
      i18n.t('organizationModelAccess.providerDetails.selectAll')
    );
    const deselectAll = buttonByLabel(
      root,
      i18n.t('organizationModelAccess.providerDetails.deselectAll')
    );
    if (!selectAll || !deselectAll) {
      throw new Error('expected bulk actions');
    }
    expect(selectAll.props.disabled).toBe(true);
    expect(deselectAll.props.disabled).toBe(true);
    act(() => {
      (selectAll.props.onPress as () => void)();
      (deselectAll.props.onPress as () => void)();
    });
    expect(props.onSetModelsAllowed).not.toHaveBeenCalled();
  });

  it('mirrors Android switches in an RTL interface and leaves iOS alone', async () => {
    rn.isRTL = true;
    try {
      const { root } = await mountView();
      const mirrored = switchByLabel(root, 'Haiku');
      expect(mirrored.props.style).toEqual(
        expect.arrayContaining([expect.objectContaining({ transform: [{ scaleX: -1 }] })])
      );

      rn.os = 'ios';
      act(() => renderer?.unmount());
      renderer = undefined;
      const ios = await mountView();
      const native = switchByLabel(ios.root, 'Haiku');
      expect(native.props.style).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ transform: [{ scaleX: -1 }] })])
      );
    } finally {
      rn.isRTL = false;
      rn.os = 'android';
    }
  });
});

describe('ProviderDetailsSheet query wiring', () => {
  it('keeps the query disabled while closed and enabled when opened', async () => {
    h.modelsQuery.isPending = false;
    h.modelsQuery.isError = false;
    h.modelsQuery.data = { providers: [provider()] };

    const closed = await renderWithProviders(
      createElement(ProviderDetailsSheet, {
        ...sheetProps(),
        visible: false,
      })
    );
    renderer = closed.renderer;
    expect(h.enabledCalls.at(-1)).toBe(false);
    expect(renderer.root.findByType('SessionPageSheet' as never).props.visible).toBe(false);

    act(() => renderer?.unmount());
    renderer = undefined;
    h.enabledCalls = [];

    const opened = await renderWithProviders(
      createElement(ProviderDetailsSheet, {
        ...sheetProps(),
        visible: true,
      })
    );
    renderer = opened.renderer;
    expect(h.enabledCalls.at(-1)).toBe(true);
    expect(renderer.root.findAll(node => Object.is(node.type, 'RowFrame'))).toHaveLength(4);
  });

  it('maps a failed query to the retryable error state and retries', async () => {
    h.modelsQuery.isPending = false;
    h.modelsQuery.isError = true;
    h.modelsQuery.data = undefined;

    const view = await renderWithProviders(createElement(ProviderDetailsSheet, sheetProps()));
    renderer = view.renderer;
    const error = view.renderer.root.findByType('QueryError' as never);
    expect(error.props.title).toBe(i18n.t('organizationModelAccess.providerDetails.loadError'));
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(h.modelsQuery.refetch).toHaveBeenCalledTimes(1);
  });
});
