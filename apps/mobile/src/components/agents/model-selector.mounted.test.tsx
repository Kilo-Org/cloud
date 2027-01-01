/* eslint-disable max-lines -- the row's disclosure contracts (badges, dimming, trailing columns, provider line) share one native mock harness. */
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TestRenderer } from '@/test/renderer';

import { CHIP_FRAME_DP, TOUCH_TARGET_CLASS, TOUCH_TARGET_DP } from '@/lib/a11y/tap-target';
import { formatList } from '@/lib/format';
import {
  BYOK_MODEL_LABEL,
  freeModelDataLabel,
  freeModelFreeLabel,
} from '@/lib/free-model-data-disclosure';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';
import { modelPickerSlot } from '@/lib/route-registry';
import { i18n } from '@/i18n';

import { ModelPickerOptionRow, ModelSelector } from './model-selector';
import {
  checkAccessories,
  cliCatalogOption,
  countWithAccessibilityLabel,
  isInstance,
  radioChoices,
  renderRow,
  renderSelector,
  rowContainer,
  textStrings,
  trailingSlots,
} from './model-selector.mounted.test-helpers';

const keyboardDismiss = vi.hoisted(() => vi.fn());
const routerPush = vi.hoisted(() => vi.fn());

vi.mock('react-native', () => ({
  Keyboard: { dismiss: keyboardDismiss },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('expo-haptics', () => ({
  selectionAsync: vi.fn(),
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: routerPush }),
}));
// The chip's opener is the guarded push; the ordering assertion below reads the
// same router spy.
vi.mock('@/lib/hooks/use-single-push-route', () => ({
  useSinglePushRoute: () => routerPush,
}));
vi.mock('@/components/ui/icons', () => ({
  BookOpenCheck: 'BookOpenCheck',
  Brain: 'Brain',
  Check: 'Check',
  ChevronDown: 'ChevronDown',
  Lock: 'Lock',
  Star: 'Star',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    warn: '#9F6612',
    foreground: '#1C1917',
    mutedForeground: '#6F6A61',
    primary: '#4F5A10',
  }),
}));
vi.mock('@/lib/hooks/use-available-models', () => ({
  thinkingEffortLabel: (variant: string) => variant,
}));
vi.mock('@/lib/picker-bridge', () => ({
  setModelPickerBridge: vi.fn(),
}));
vi.mock('@/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
}));

// Locale cases switch the shared instance; put English back so the remaining
// rows keep rendering the English catalog.
afterEach(async () => {
  if (i18n.language !== 'en') {
    await i18n.changeLanguage('en');
  }
});

function gatewayCatalogOption(overrides: Partial<SessionModelOption> = {}): SessionModelOption {
  return {
    id: 'gateway-model-0',
    name: 'Laguna S 2.1 (free)',
    displayId: 'laguna/s-2.1',
    variants: [],
    isPreferred: false,
    isFree: true,
    showGatewayMetadata: true,
    ...overrides,
  };
}

// The trailing icons of a row, in render order. The favorite star must be the
// last one so every row's star shares one right-alignment column, and the
// selected check sits in the reserved column to its left.
function trailingIconTypes(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => (node.type as string) === 'Check' || (node.type as string) === 'Star')
    .map(node => node.type as string);
}

describe('ModelPickerOptionRow memoization', () => {
  it('exports a memoized row component with a stable identity', () => {
    expect((ModelPickerOptionRow as { $$typeof?: unknown }).$$typeof).toBe(
      Symbol.for('react.memo')
    );
  });
});

describe('ModelPickerOptionRow touch target', () => {
  it('carries the 44pt target on the row pressable instead of clipped hitSlop', () => {
    const renderer = renderRow(cliCatalogOption());
    const [rowPressable] = rowContainer(renderer).findAllByType('Pressable' as never);

    expect(String(rowPressable?.props.className)).toContain(TOUCH_TARGET_CLASS);
    expect(rowPressable?.props.hitSlop).toBeUndefined();
    renderer.unmount();
  });
});

describe('ModelPickerOptionRow BYOK badge', () => {
  it('renders the BYOK badge for a CLI-catalog option with user BYOK available', () => {
    const renderer = renderRow(cliCatalogOption({ hasUserByokAvailable: true }));
    expect(textStrings(renderer.root)).toContain(BYOK_MODEL_LABEL);
  });

  it('renders no BYOK badge for a CLI-catalog option without the flag', () => {
    const renderer = renderRow(cliCatalogOption());
    expect(textStrings(renderer.root)).not.toContain(BYOK_MODEL_LABEL);
  });

  it('renders no Free or data-collection indicators for a CLI-catalog option', () => {
    const renderer = renderRow(cliCatalogOption({ isFree: true, mayTrainOnYourPrompts: true }));
    expect(textStrings(renderer.root)).not.toContain(freeModelFreeLabel());
    expect(countWithAccessibilityLabel(renderer.root, freeModelDataLabel())).toBe(0);
  });
});

describe('ModelPickerOptionRow free badge', () => {
  // The gateway catalogue names free models "… (free)" and Kilo's own Auto Free
  // model is named for it in every catalog, so the green free badge would print
  // a fact the row title already carries.
  it('renders no free badge when the displayed name already states it', () => {
    const renderer = renderRow(gatewayCatalogOption({ name: 'Laguna S 2.1 (free)' }));

    expect(textStrings(renderer.root)).not.toContain(freeModelFreeLabel());
  });

  it('still renders the free badge when the name does not state it', () => {
    const renderer = renderRow(gatewayCatalogOption({ name: 'Laguna S 2.1' }));

    expect(textStrings(renderer.root)).toContain(freeModelFreeLabel());
  });

  // The badge must be suppressed from the model's identity, not from matching
  // copy: these nine catalogs name the Auto Free model with a free word the
  // badge label does not literally contain (ru "Авто Бесплатный" vs
  // "Бесплатно"), which was the localized half of the duplication.
  it.each(['be', 'bg', 'bs', 'hr', 'mk', 'ru', 'sr', 'ta', 'uk'])(
    'renders no free badge for the localized Auto Free name (%s)',
    async locale => {
      await i18n.changeLanguage(locale);
      const renderer = renderRow(
        gatewayCatalogOption({
          id: 'kilo-auto/free',
          displayId: 'kilo-auto/free',
          name: 'backend name',
        })
      );

      expect(textStrings(renderer.root)).toContain(i18n.t('models.auto.free'));
      expect(textStrings(renderer.root)).not.toContain(freeModelFreeLabel());
    }
  );
});

describe('ModelPickerOptionRow unavailable row', () => {
  // The row dimmed itself with a row-level opacity, which multiplied the
  // reasons it carries: the `unavailable` line and the metadata fell to about
  // 2:1 on the picker surface. The name carries the dim now.
  const nameClass = (renderer: TestRenderer.ReactTestRenderer, text: string) =>
    renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Text' &&
        node.props.children === text
    )[0]?.props.className;

  it('dims the name and keeps the reason at full contrast', () => {
    const renderer = renderRow(
      cliCatalogOption({ unavailable: true, name: 'Minimax M2.5', displayId: 'minimax/m2.5' })
    );

    expect(String(rowContainer(renderer).props.className)).not.toContain('opacity-50');
    expect(nameClass(renderer, 'Minimax M2.5')).toContain('text-muted-foreground');
    expect(nameClass(renderer, i18n.t('agentChat.modelSelector.unavailable'))).toBe(
      'mt-1 text-xs text-muted-foreground'
    );
  });

  it('keeps an available row name at full contrast', () => {
    const renderer = renderRow(cliCatalogOption({ name: 'Minimax M2.5' }));

    expect(nameClass(renderer, 'Minimax M2.5')).toBe('text-base text-foreground');
  });

  it('marks a selected unavailable row with the muted check and keeps the badge copy readable', () => {
    const renderer = renderRow(
      cliCatalogOption({ unavailable: true, hasUserByokAvailable: true, name: 'Minimax M2.5' }),
      { selected: true }
    );

    // A container opacity would re-multiply the badge copy, which is the
    // defect this change removes; only the non-text check carries the dim.
    const views = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'View'
    );
    expect(views.some(node => String(node.props.className).includes('opacity-50'))).toBe(false);
    expect(checkAccessories(renderer)).toEqual([{ color: '#6F6A61', size: 18 }]);
  });

  it('draws the muted check and speaks the selection on a selected unavailable row', () => {
    const renderer = renderRow(cliCatalogOption({ unavailable: true, name: 'Minimax M2.5' }), {
      selected: true,
    });

    // The all-unavailable sheet still draws the check: the row's spoken state
    // says selected too, so dropping it would hide a state it announces.
    expect(checkAccessories(renderer)).toEqual([{ color: '#6F6A61', size: 18 }]);
    const [row] = renderer.root.findAll(node => node.props.accessibilityRole === 'button');
    expect(String(row?.props.accessibilityLabel)).toContain(
      i18n.t('agentChat.modelSelector.selectedState')
    );
    expect((row?.props.accessibilityState as { selected?: boolean } | undefined)?.selected).toBe(
      true
    );
  });

  it('still draws the check on a selected available row', () => {
    const renderer = renderRow(cliCatalogOption({ name: 'Minimax M2.5' }), { selected: true });

    expect(checkAccessories(renderer)).toEqual([{ color: '#1C1917', size: 18 }]);
  });
});

describe('Auto model labels', () => {
  // The backend names Kilo's own Auto models in English ("Auto Efficient"),
  // which no catalog translates; the chip and the picker row must show the
  // catalog's label instead so the Arabic composer is not half translated.
  const autoOption = cliCatalogOption({
    id: 'kilo-auto/efficient',
    displayId: 'kilo-auto/efficient',
    name: 'backend name',
  });

  it('renders the catalog label, not the backend name, on the chip', () => {
    const renderer = renderSelector({ value: autoOption.id, options: [autoOption] });
    const texts = textStrings(renderer.root);
    expect(texts).toContain(i18n.t('models.auto.efficient'));
    expect(texts).not.toContain('backend name');
  });

  it('renders the catalog label, not the backend name, in the picker row', () => {
    const renderer = renderRow(autoOption);
    const texts = textStrings(renderer.root);
    expect(texts).toContain(i18n.t('models.auto.efficient'));
    expect(texts).not.toContain('backend name');
  });
});

describe('ModelPickerOptionRow trailing accessory slot', () => {
  it('reserves the same trailing column whether or not the row is selected', () => {
    const selectedRow = rowContainer(renderRow(cliCatalogOption(), { selected: true }));
    const unselectedRow = rowContainer(renderRow(cliCatalogOption(), { selected: false }));

    const selectedChildren = selectedRow.children.filter(isInstance);
    const unselectedChildren = unselectedRow.children.filter(isInstance);

    // content, reserved check column, star — in both rows.
    expect(selectedChildren).toHaveLength(3);
    expect(unselectedChildren).toHaveLength(3);

    const selectedSlot = selectedChildren[1];
    const unselectedSlot = unselectedChildren[1];

    // The reserved column is the same element with the same fixed width in
    // both rows, so selecting a row never moves the content or the star.
    expect(selectedSlot?.type).toBe('View');
    expect(unselectedSlot?.type).toBe('View');
    expect(selectedSlot?.props.className).toBe(unselectedSlot?.props.className);
    expect(selectedSlot?.props.style).toEqual({ width: 18 });

    // Only the contents differ: the check marks the selected row.
    expect(selectedSlot?.findAllByType('Check')).toHaveLength(1);
    expect(unselectedSlot?.findAllByType('Check')).toHaveLength(0);

    // The star stays the row's last child, so it holds one right-alignment
    // column whichever row is selected.
    expect(selectedChildren[2]?.type).toBe('Pressable');
    expect(unselectedChildren[2]?.type).toBe('Pressable');
  });

  it('keeps the check then the star in one order on every row', () => {
    const option = cliCatalogOption();
    // The check only renders when the row is selected; the star is the last
    // trailing slot either way, so every row's star holds one column.
    expect(trailingSlots(renderRow(option, { selected: false }))).toEqual(['Star:20']);
    expect(trailingSlots(renderRow(option, { selected: true }))).toEqual(['Check:18', 'Star:20']);
  });

  it('hides the reserved check on unselected rows and shows it on selected rows', () => {
    const option = cliCatalogOption();
    expect(checkAccessories(renderRow(option, { selected: false }))).toHaveLength(0);
    expect(checkAccessories(renderRow(option, { selected: true }))).toHaveLength(1);
  });
});

describe('ModelPickerOptionRow trailing alignment', () => {
  it('keeps the favorite star rightmost so every row star shares one column', () => {
    const selectedRow = renderRow(cliCatalogOption(), { selected: true });
    expect(trailingIconTypes(selectedRow.root)).toEqual(['Check', 'Star']);

    const plainRow = renderRow(cliCatalogOption());
    expect(trailingIconTypes(plainRow.root)).toEqual(['Star']);
  });
});

// A provider section's header already names the provider, so its rows drop the
// line that repeats it. Rows in FAVORITES, recommended and all-models have no
// provider header above them and keep the line. Every row shows the bare model
// id under its name: the row name and the sheet title already say it is a model.
describe('ModelPickerOptionRow provider and model id lines', () => {
  const providerOption = cliCatalogOption({
    displayId: 'anthropic-model-00',
    modelRef: { providerID: 'anthropic', modelID: 'anthropic-model-00' },
    provider: { id: 'anthropic', name: 'Anthropic' },
  });
  const providerLine = i18n.t('agentChat.modelSelector.provider', { id: 'anthropic' });
  const modelIdLine = 'anthropic-model-00';

  it('omits the provider line under a provider section and keeps the model id', () => {
    const texts = textStrings(renderRow(providerOption, { showProvider: false }).root);

    expect(texts).not.toContain(providerLine);
    expect(texts).toContain(modelIdLine);
  });

  it('keeps the provider line where no section names the provider', () => {
    const texts = textStrings(renderRow(providerOption, { showProvider: true }).root);

    expect(texts).toContain(providerLine);
    expect(texts).toContain(modelIdLine);
  });

  it('renders the id line as the bare id, with no label in front of it', () => {
    for (const showProvider of [false, true]) {
      const idLines = textStrings(renderRow(providerOption, { showProvider }).root).filter(text =>
        text.includes(modelIdLine)
      );

      expect(idLines).toEqual([modelIdLine]);
    }
  });

  // The visible line is the duplicate, not the fact: a screen reader that lands
  // on a row without the header still hears the provider.
  it('names the provider in the accessibility label either way', () => {
    const labelTextsOf = (showProvider: boolean) =>
      renderRow(providerOption, { showProvider })
        .root.findAll(node => typeof node.props.accessibilityLabel === 'string')
        .map(node => node.props.accessibilityLabel as string);
    const expected = 'Anthropic, Minimax M2.5, and anthropic-model-00';

    expect(labelTextsOf(false)).toContain(expected);
    expect(labelTextsOf(true)).toContain(expected);
  });
});

// The retirement note is a fact about the model beside its name, so it renders
// on its own muted line under the id and never inside the title: the row keeps
// the Latin name as its primary text in every reading direction.
describe('ModelPickerOptionRow retirement note', () => {
  const retiresOn = '2026-11-22';
  const englishNote = 'Retires Nov 22';
  const textNodes = (root: TestRenderer.ReactTestInstance) =>
    root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Text' &&
        typeof node.props.children === 'string'
    );

  it('renders the note on its own muted line after the model id, with the bare name as title', () => {
    const renderer = renderRow(cliCatalogOption({ retires_on: retiresOn }));
    const texts = textStrings(renderer.root);
    const title = texts.indexOf('Minimax M2.5');
    const id = texts.indexOf('minimax/minimax-m2.5');
    const note = texts.indexOf(englishNote);

    expect(title).toBeGreaterThanOrEqual(0);
    expect(id).toBeGreaterThan(title);
    expect(note).toBeGreaterThan(id);
    expect(
      textNodes(renderer.root).find(node => node.props.children === englishNote)?.props.className
    ).toBe('text-xs text-muted-foreground');
  });

  it('places the note above the row badge copy', () => {
    const texts = textStrings(
      renderRow(cliCatalogOption({ retires_on: retiresOn, hasUserByokAvailable: true })).root
    );

    expect(texts.indexOf(englishNote)).toBeLessThan(texts.indexOf(BYOK_MODEL_LABEL));
  });

  it('reads the note inside the row accessibility label', () => {
    const renderer = renderRow(cliCatalogOption({ retires_on: retiresOn }));
    const [row] = renderer.root.findAll(node => node.props.accessibilityRole === 'button');

    expect(String(row?.props.accessibilityLabel)).toContain(englishNote);
  });

  it('renders no note for a model the catalogue does not date', () => {
    const renderer = renderRow(cliCatalogOption());
    const labels = renderer.root
      .findAll(node => typeof node.props.accessibilityLabel === 'string')
      .map(node => node.props.accessibilityLabel as string);

    expect(textStrings(renderer.root)).not.toContain(englishNote);
    expect(labels.some(label => label.includes(englishNote))).toBe(false);
  });

  it('words the note in the catalog language and keeps the Latin name as the title', async () => {
    await i18n.changeLanguage('hi');
    try {
      const renderer = renderRow(cliCatalogOption({ retires_on: retiresOn }));
      const texts = textStrings(renderer.root);
      const title = texts.indexOf('Minimax M2.5');
      const note = texts.indexOf('22 नव॰ को बंद हो जाएगा');

      expect(title).toBeGreaterThanOrEqual(0);
      expect(note).toBeGreaterThan(texts.indexOf('minimax/minimax-m2.5'));
      expect(
        String(
          textNodes(renderer.root).find(node => node.props.children === 'Minimax M2.5')?.props
            .className
        )
      ).toBe('text-base text-foreground');
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

// Kilo's auto models arrive from the gateway with an English product name
// ("Auto Efficient"), which was the one English word left on the Arabic
// new-session screen. The name must come from the catalogs instead, in both
// places the composer renders it: the picker row and the chip that opens it.
describe('Kilo auto model names', () => {
  const autoOption = cliCatalogOption({
    name: 'gateway-spelled auto name',
    displayId: 'kilo-auto/efficient',
    modelRef: { providerID: 'kilo', modelID: 'kilo-auto/efficient' },
  });

  it('names a Kilo auto model from the catalog in the picker row', () => {
    const texts = textStrings(renderRow(autoOption).root);
    expect(texts).toContain('Auto Efficient');
    expect(texts).not.toContain('gateway-spelled auto name');
  });

  it('keeps the gateway name for a vendor model', () => {
    const texts = textStrings(renderRow(cliCatalogOption({ name: 'DeepSeek V4.1 Flash' })).root);
    expect(texts).toContain('DeepSeek V4.1 Flash');
  });

  it('names a Kilo auto model from the catalog in the chip', () => {
    const renderer = renderSelector({
      value: 'kilo-auto/efficient',
      options: [{ ...autoOption, id: 'kilo-auto/efficient', showGatewayMetadata: true }],
    });
    const texts = textStrings(renderer.root);
    expect(texts).toContain('Auto Efficient');
    expect(texts).not.toContain('gateway-spelled auto name');
  });
});

// The model sheet anchors over the keyboard only at its first layout and never
// re-anchors when the keyboard hides, so opening it while the composer holds
// the IME up keeps the keyboard-height bottom inset and exposes a strip of the
// screen behind the sheet. The picker must drop the keyboard before it pushes
// the route (the model-picker bleed along the bottom edge).
describe('openModelPicker sheet anchoring', () => {
  it('dismisses the keyboard before opening the sheet', () => {
    keyboardDismiss.mockClear();
    routerPush.mockClear();
    const renderer = renderSelector({ options: [cliCatalogOption()] });
    const [chip] = renderer.root.findAllByType('Pressable');
    if (!chip) {
      throw new Error('model chip not found');
    }
    const chipProps = chip.props as { onPress?: () => void };

    TestRenderer.act(() => {
      chipProps.onPress?.();
    });

    // Dismissed before the route push: the sheet reads the window's bottom
    // inset at first layout, so the keyboard must already be down.
    expect(keyboardDismiss).toHaveBeenCalledTimes(1);
    expect(routerPush).toHaveBeenCalledTimes(1);
    expect(keyboardDismiss.mock.invocationCallOrder[0]).toBeLessThan(
      routerPush.mock.invocationCallOrder[0] ?? 0
    );
  });
});

// The row only offers a thinking effort where the picker's caller keeps one. A
// chip under a caller that stores only the model id closes the sheet and drops
// the pick, so those callers get a plain model row instead.
describe('ModelPickerOptionRow thinking effort availability', () => {
  const effortOptions = cliCatalogOption({ variants: ['low', 'high'] });

  it('offers one chip per effort on the selected multi-variant row a caller can keep', () => {
    const renderer = renderRow(effortOptions, { selected: true });

    expect(radioChoices(renderer)).toHaveLength(2);
  });

  it('leaves the chips out when the picker caller keeps no variant', () => {
    const renderer = renderRow(effortOptions, { selected: true, acceptsVariant: false });

    expect(radioChoices(renderer)).toHaveLength(0);
  });
});

describe('ModelSelector picker effort availability', () => {
  it('opens the picker as a model-only selection when its caller keeps no variant', () => {
    const option = cliCatalogOption({ variants: ['low', 'high'] });
    const renderer = renderSelector({
      value: option.id,
      options: [option],
      acceptsVariant: false,
    });
    const [chip] = renderer.root.findAllByType('Pressable');
    if (!chip) {
      throw new Error('model chip not found');
    }

    TestRenderer.act(() => {
      (chip.props as { onPress?: () => void }).onPress?.();
    });

    expect(modelPickerSlot.get('unscoped')?.acceptsVariant).toBe(false);
  });

  it('opens the picker with the effort kept when its caller stores a variant', () => {
    const option = cliCatalogOption({ variants: ['low', 'high'] });
    const renderer = renderSelector({ value: option.id, options: [option] });
    const [chip] = renderer.root.findAllByType('Pressable');
    if (!chip) {
      throw new Error('model chip not found');
    }

    TestRenderer.act(() => {
      (chip.props as { onPress?: () => void }).onPress?.();
    });

    expect(modelPickerSlot.get('unscoped')?.acceptsVariant).toBe(true);
  });
});

describe('ModelSelector catalog normalization memoization', () => {
  it('normalizes the catalog once per options identity across unrelated updates', () => {
    const first = cliCatalogOption({ id: 'model-first', name: 'First Model' });
    const options = [first];
    const mapSpy = vi.spyOn(options, 'map');
    const onSelect = vi.fn<(modelId: string, variant: string) => void>();
    const props = {
      value: first.id,
      variant: 'low',
      options,
      acceptsVariant: true,
      onSelect,
    };

    const rendered = { current: undefined as TestRenderer.ReactTestRenderer | undefined };
    TestRenderer.act(() => {
      rendered.current = TestRenderer.create(
        createElement(ModelSelector, { ...props, isLoading: true })
      );
    });
    const renderer = rendered.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    expect(mapSpy).toHaveBeenCalledTimes(1);

    TestRenderer.act(() => {
      renderer.update(createElement(ModelSelector, { ...props, isLoading: false }));
    });
    expect(mapSpy).toHaveBeenCalledTimes(1);
    expect(textStrings(renderer.root)).toContain('First Model');

    TestRenderer.act(() => {
      renderer.update(createElement(ModelSelector, { ...props, variant: 'high' }));
    });
    expect(mapSpy).toHaveBeenCalledTimes(1);

    const second = cliCatalogOption({ id: 'model-second', name: 'Second Model' });
    const nextOptions = [second];
    const nextMapSpy = vi.spyOn(nextOptions, 'map');
    TestRenderer.act(() => {
      renderer.update(
        createElement(ModelSelector, { ...props, options: nextOptions, value: second.id })
      );
    });
    expect(mapSpy).toHaveBeenCalledTimes(1);
    expect(nextMapSpy).toHaveBeenCalledTimes(1);
    expect(textStrings(renderer.root)).toContain('Second Model');
  });
});

describe('ModelSelector loading chip', () => {
  it('reserves the name slot with a skeleton bar while the catalog loads', () => {
    const renderer = renderSelector({ isLoading: true });

    // A text label reads as a resolved value before the catalogue lands (the
    // chip looks unset), and the pill would resize when the default model's
    // name arrives. The bar holds the slot instead; the wrapper's busy label
    // is what assistive tech gets.
    expect(textStrings(renderer.root)).not.toContain('Model');
    const skeletons = renderer.root.findAllByType('Skeleton');
    expect(skeletons).toHaveLength(1);
    // The bar takes the label line's own `text-sm` box (`h-5` on the scale), so
    // the pill is the height it will have once the model arrives. Its width is a
    // spacing step, not the arriving label's measured width: the width belongs to
    // the label, and the contract keeps that decision on the scale.
    expect(skeletons[0]?.props.className).toContain('h-5');
    expect(skeletons[0]?.props.className).toContain('w-20');
    // `bg-muted-soft`, not the default fill: that one equals the pill's own
    // `bg-secondary` in the light palette, so the bar would paint nothing.
    expect(skeletons[0]?.props.className).toContain('bg-muted-soft');
    expect(renderer.root.findAllByType('ChevronDown')).toHaveLength(1);
  });

  it('marks the loading chip as a busy disabled button', () => {
    const renderer = renderSelector({ isLoading: true });

    const chip = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'View' &&
        (node.props.accessibilityState as { busy?: boolean } | undefined)?.busy === true
    )[0];

    expect(chip).toBeDefined();
    expect(chip?.props.accessibilityRole).toBe('button');
    expect(chip?.props.accessibilityState).toEqual({ busy: true, disabled: true });
    expect(chip?.props.accessibilityLabel).toBe('Model');
    // A plain View is not an accessibility element by default (unlike the
    // pressable the loaded chip renders), so the label and busy state above
    // reach a screen reader only when the view is marked accessible.
    expect(chip?.props.accessible).toBe(true);
  });

  it('renders the resolved model name once the catalog lands', () => {
    const option = cliCatalogOption();
    const renderer = renderSelector({ value: option.id, options: [option] });

    expect(textStrings(renderer.root)).toContain(option.name);
  });
});

// The chip's own node is its visual surface (28.3pt on device), so the touch
// region has to come from hit slop, and only from the vertical axis: the chip
// on the same line and the paste button beside it each own the space next to
// it.
describe('ModelSelector pill touch target', () => {
  it('reaches the design target from its own frame plus vertical hit slop', () => {
    const option = cliCatalogOption();
    const renderer = renderSelector({ value: option.id, options: [option] });

    const pill = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'Pressable'
    )[0];
    if (pill === undefined) {
      throw new Error('model pill not found');
    }
    const slop = pill.props.hitSlop as { top?: number; bottom?: number };
    const reach = CHIP_FRAME_DP + (slop.top ?? 0) + (slop.bottom ?? 0);

    expect(reach).toBeGreaterThan(TOUCH_TARGET_DP);
    expect(slop).not.toHaveProperty('left');
    expect(slop).not.toHaveProperty('right');

    renderer.unmount();
  });
});

// A chip whose whole catalog was unavailable disabled itself and returned
// before opening the picker, so the per-model reason only the sheet carries was
// unreachable. The chip stays pressable and states the reason itself.
describe('ModelSelector chip availability disclosure', () => {
  function chip(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance {
    const [pressable] = renderer.root.findAllByType('Pressable');
    if (!pressable) {
      throw new Error('model chip not found');
    }
    return pressable;
  }

  it('keeps an every-unavailable chip pressable and opens the picker', () => {
    routerPush.mockClear();
    const option = cliCatalogOption({ unavailable: true });
    const renderer = renderSelector({ value: option.id, options: [option] });
    const pill = chip(renderer);

    expect(pill.props.disabled).toBe(false);
    expect(pill.props.accessibilityState).toEqual({ disabled: false });
    expect(String(pill.props.accessibilityLabel)).toContain(
      i18n.t('agentChat.modelSelector.unavailable')
    );

    TestRenderer.act(() => {
      const press = pill.props.onPress as (() => void) | undefined;
      press?.();
    });

    expect(routerPush).toHaveBeenCalledTimes(1);
  });

  it('states an empty catalog in the pill and still opens the picker', () => {
    routerPush.mockClear();
    const renderer = renderSelector({ options: [] });
    const pill = chip(renderer);

    // The pill says the state itself, and the spoken value repeats it: a
    // disabled pill would hide both the reason and the picker's Retry.
    expect(textStrings(renderer.root)).toContain(i18n.t('common.noModelsAvailable'));
    expect(pill.props.disabled).toBe(false);
    expect(String(pill.props.accessibilityLabel)).toContain(i18n.t('common.noModelsAvailable'));

    TestRenderer.act(() => {
      const press = pill.props.onPress as (() => void) | undefined;
      press?.();
    });

    expect(routerPush).toHaveBeenCalledTimes(1);
  });

  // A cloud-agent or read-only session keeps its stored model while the
  // gateway catalog read fails, so `options: []` with a chosen value is the
  // common failed-read state: the pill must keep naming that model instead of
  // claiming nothing is available.
  it('keeps naming a chosen model whose catalog came back empty', () => {
    const renderer = renderSelector({ value: 'gone-vendor/retired-model', options: [] });
    const pill = chip(renderer);
    const texts = textStrings(renderer.root);
    const emptyCopy = i18n.t('common.noModelsAvailable');

    expect(texts).toContain('retired model');
    expect(texts).not.toContain(emptyCopy);
    // The empty state still has to reach a screen reader, which reads the
    // model's own name as well.
    const label = String(pill.props.accessibilityLabel);
    expect(label).toContain('retired model');
    expect(label).toContain(emptyCopy);
    expect(pill.props.disabled).toBe(false);
  });

  // A composer disables its chip exactly when the models read failed, so a
  // disabled chip over an empty catalog would hide the sheet's Retry.
  it('keeps an empty catalog pressable under a disabled composer', () => {
    routerPush.mockClear();
    const renderer = renderSelector({
      options: [],
      disabled: true,
      onRetryModels: () => undefined,
    });
    const pill = chip(renderer);

    expect(pill.props.disabled).toBe(false);
    expect(pill.props.accessibilityState).toEqual({ disabled: false });

    TestRenderer.act(() => {
      const press = pill.props.onPress as (() => void) | undefined;
      press?.();
    });

    expect(routerPush).toHaveBeenCalledTimes(1);
  });

  // The press outlives the composer only because a Retry waits behind the
  // sheet. A caller with nothing to refetch gets a zero-row sheet with no
  // action, so its chip keeps the composer's refusal.
  it('keeps an empty catalog without a retry disabled', () => {
    routerPush.mockClear();
    const renderer = renderSelector({ options: [], disabled: true });
    const pill = chip(renderer);

    expect(pill.props.disabled).toBe(true);
    expect(pill.props.accessibilityState).toEqual({ disabled: true });

    TestRenderer.act(() => {
      const press = pill.props.onPress as (() => void) | undefined;
      press?.();
    });

    expect(routerPush).not.toHaveBeenCalled();
  });

  it('keeps an empty catalog locked on an agent-pinned chip', () => {
    routerPush.mockClear();
    const renderer = renderSelector({
      options: [],
      disabled: true,
      lockLabel: 'Reviewer',
      onRetryModels: () => undefined,
    });
    const pill = chip(renderer);

    expect(pill.props.disabled).toBe(true);
    expect(pill.props.accessibilityState).toEqual({ disabled: true });

    TestRenderer.act(() => {
      const press = pill.props.onPress as (() => void) | undefined;
      press?.();
    });

    expect(routerPush).not.toHaveBeenCalled();
  });

  it('draws a lock marker beside a locked chip and keeps its value at full contrast', () => {
    const option = cliCatalogOption({ name: 'Minimax M2.5' });
    const renderer = renderSelector({
      value: option.id,
      options: [option],
      disabled: true,
      lockLabel: 'Reviewer',
    });

    // The chip announces the lock reason, so the pill draws the same state.
    expect(renderer.root.findAll(node => (node.type as string) === 'Lock')).toHaveLength(1);
    const value = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Text' &&
        node.props.children === option.name
    )[0];
    expect(String(value?.props.className)).toContain('text-foreground');
  });

  it('draws the unavailable marker instead of a lock for a selected unavailable model', () => {
    const option = cliCatalogOption({ unavailable: true });
    const renderer = renderSelector({ value: option.id, options: [option] });

    expect(textStrings(renderer.root)).toContain(i18n.t('agentChat.modelSelector.unavailable'));
    expect(renderer.root.findAll(node => (node.type as string) === 'Lock')).toHaveLength(0);
  });

  it('keeps a stored effort visible while the catalog options are deferred', () => {
    const renderer = renderSelector({
      value: 'saved-model',
      variant: 'high',
      options: [],
      optionsDeferred: true,
    });

    expect(renderer.root.findAll(node => (node.type as string) === 'Brain')).toHaveLength(1);
    expect(String(renderer.root.findAllByType('Pressable')[0]?.props.accessibilityLabel)).toContain(
      'high'
    );
  });

  it('speaks a pinned effort of a single-variant locked model, matching the drawn badge', () => {
    const option = cliCatalogOption({ variants: ['high'] });
    const renderer = renderSelector({
      value: option.id,
      variant: 'high',
      options: [option],
      disabled: true,
      lockLabel: 'Reviewer',
    });

    // The badge renders for a pinned variant even when the option carries one,
    // so the spoken name states the effort too.
    expect(String(chip(renderer).props.accessibilityLabel)).toContain(
      i18n.t('agentChat.modelSelector.thinkingEffortWithModel', {
        model: option.name,
        variant: 'high',
      })
    );
  });

  it('names a provider-aware catalog miss as unknown', () => {
    const option = cliCatalogOption({ modelRef: { providerID: 'gone', modelID: 'model' } });
    const renderer = renderSelector({ value: 'gone/model', options: [option] });

    expect(textStrings(renderer.root)).toContain(i18n.t('common.unknown'));
  });

  it('reads a locked chip as one sentence with the lock reason', () => {
    const option = cliCatalogOption();
    const renderer = renderSelector({
      value: option.id,
      options: [option],
      disabled: true,
      lockLabel: 'Reviewer',
    });
    const label = String(chip(renderer).props.accessibilityLabel);
    const lockedSentence = i18n.t('agentChat.modelSelector.lockedByAgent', { agent: 'Reviewer' });

    expect(label).toBe(`${option.name}${i18n.t('common.sentenceJoiner')}${lockedSentence}`);
  });

  it('states availability for the model the chip names, not for the whole catalog', () => {
    const unavailable = cliCatalogOption({ id: 'remote-model-gone', unavailable: true });
    const available = cliCatalogOption({ id: 'remote-model-here' });
    const mixed = renderSelector({ value: available.id, options: [unavailable, available] });
    expect(String(chip(mixed).props.accessibilityLabel)).not.toContain(
      i18n.t('agentChat.modelSelector.unavailable')
    );

    const selectedGone = renderSelector({
      value: unavailable.id,
      options: [unavailable, available],
    });
    expect(String(chip(selectedGone).props.accessibilityLabel)).toContain(
      i18n.t('agentChat.modelSelector.unavailable')
    );
    expect(chip(selectedGone).props.disabled).toBe(false);
  });

  it('joins the model name and BYOK through the active locale list format', async () => {
    await i18n.changeLanguage('de');
    const option = cliCatalogOption({ hasUserByokAvailable: true });
    const renderer = renderSelector({ value: option.id, options: [option] });
    const label = String(chip(renderer).props.accessibilityLabel);

    expect(label).toBe(formatList([option.name, BYOK_MODEL_LABEL], i18n.language));
    expect(label).not.toContain(', ');
  });
});
