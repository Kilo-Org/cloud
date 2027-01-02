/* eslint-disable max-lines -- one mounted suite covers labels, picker wiring and lookup work */

import { type RepositoryModelOverrideInput } from '@kilocode/app-shared/code-review';
import { type ComponentProps, createElement, type ReactNode, type Ref } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type ModelOption } from '@/lib/hooks/use-available-models';
import { act, TestRenderer } from '@/test/renderer';

import { type OverridableRepository, RepositoryModelOverrides } from './repository-model-overrides';
import { RepositoryModelOverridesFixture } from './repository-model-overrides-fixture';

const state = vi.hoisted(() => ({
  openModelPicker: vi.fn(),
  pushOnce: vi.fn(),
  keyboardDismiss: vi.fn(),
}));

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
  Keyboard: { dismiss: state.keyboardDismiss },
}));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', async () => {
  const { createElement: create } = await import('react');
  return {
    Button: (props: {
      accessibilityLabel?: string;
      disabled?: boolean;
      onPress?: () => void;
      children?: ReactNode;
    }) =>
      create(
        'Pressable',
        {
          accessibilityLabel: props.accessibilityLabel,
          disabled: props.disabled,
          onPress: props.onPress,
        },
        props.children
      ),
  };
});
vi.mock('@rn-primitives/portal', async () => {
  const { createElement: create } = await import('react');
  return {
    Portal: (props: { children?: ReactNode }) => create('Portal', null, props.children),
  };
});
vi.mock('@/components/agents/session-page-sheet', async () => {
  const { createElement: create } = await import('react');
  return {
    SessionPageSheet: (props: { visible?: boolean; children?: ReactNode }) =>
      props.visible === false ? null : create('SessionPageSheet', null, props.children),
  };
});
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/detail-screen', async () => {
  const { createElement: create } = await import('react');
  return {
    DetailScreenScrollView: (props: { children?: ReactNode }) =>
      create('DetailScreenScrollView', null, props.children),
  };
});
vi.mock('@/components/ui/search-field', async () => {
  const { createElement: create } = await import('react');
  return {
    SearchField: (props: {
      onChangeText?: (text: string) => void;
      accessibilityLabel?: string;
      placeholder?: string;
      hasText?: boolean;
    }) => create('SearchField', props),
  };
});
vi.mock('@/components/ui/choice-row', async () => {
  const { createElement: create } = await import('react');
  return {
    ChoiceRow: (props: {
      accessibleName?: string;
      children?: ReactNode;
      onPress?: () => void;
      disabled?: boolean;
    }) =>
      create(
        'Pressable',
        {
          accessibilityLabel: props.accessibleName,
          onPress: props.onPress,
          disabled: props.disabled,
        },
        props.children
      ),
  };
});
vi.mock('@shopify/flash-list', async () => {
  const { createElement: create, forwardRef, useImperativeHandle } = await import('react');
  return {
    FlashList: forwardRef(function FlashListStub(
      props: {
        data?: unknown[];
        renderItem?: (info: { item: unknown; index: number }) => ReactNode;
      },
      ref: Ref<unknown>
    ) {
      useImperativeHandle(ref, () => ({ scrollToOffset: () => undefined }), []);
      const data = props.data ?? [];
      return create(
        'FlashList',
        props,
        data.map((item, index) =>
          create('FlashListItem', { key: index }, props.renderItem?.({ item, index }))
        )
      );
    }),
  };
});
vi.mock('@/lib/screen-insets', () => ({
  useDetailScreenBottomPadding: () => 16,
}));
vi.mock('@/lib/a11y/tap-target', () => ({
  LINE_ACTION_BOX_CLASS: 'line-action',
  LINE_ACTION_HIT_SLOP: {},
  ROW_TARGET_CLASS: 'row-target',
}));
vi.mock('@/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
}));
vi.mock('@/components/agents/model-selector', () => ({
  openModelPicker: state.openModelPicker,
}));
vi.mock('@/lib/hooks/use-single-push-route', () => ({
  useSinglePushRoute: () => state.pushOnce,
}));
vi.mock('@/lib/hooks/use-available-models', () => ({
  thinkingEffortLabel: (variant: string) => `Effort ${variant}`,
}));

function modelOption(id: string, name: string): ModelOption {
  return { id, name, variants: ['low', 'high'], isPreferred: false };
}

const REPOSITORIES: OverridableRepository[] = [
  { id: 1, fullName: 'acme/api' },
  { id: '2', fullName: 'acme/web' },
  { id: 3, fullName: 'acme/docs' },
  { id: 4, fullName: 'acme/Café' },
];

const MODELS = [
  modelOption('anthropic/claude-sonnet-4', 'Claude Sonnet 4'),
  modelOption('kilo-auto/efficient', 'Auto Efficient'),
  modelOption('kilocode/kilo-auto/balanced', 'Auto Balanced'),
];

type Props = ComponentProps<typeof RepositoryModelOverrides>;

const onSet = vi.fn<(override: RepositoryModelOverrideInput) => void>();
const onRemove = vi.fn<(repositoryId: number | string) => void>();

const defaultProps: Props = {
  repositories: REPOSITORIES,
  overrides: [],
  selectedRepositoryIds: [1, '2', 3, 4],
  reviewAllRepositories: false,
  repositoriesLoaded: true,
  defaultModelSlug: 'anthropic/claude-sonnet-4',
  models: MODELS,
  modelsLoading: false,
  disabled: false,
  onSet,
  onRemove,
};

function renderComponent(props: Partial<Props> = {}) {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(RepositoryModelOverrides, { ...defaultProps, ...props })
    );
  });
  if (!ref.current) {
    throw new Error('RepositoryModelOverrides did not mount');
  }
  return ref.current;
}

function rowPressableOrUndefined(renderer: TestRenderer.ReactTestRenderer, fullName: string) {
  return renderer.root
    .findAllByType('Pressable')
    .find(node => (node.props as { accessibilityLabel?: string }).accessibilityLabel === fullName);
}

function rowPressable(renderer: TestRenderer.ReactTestRenderer, fullName: string) {
  const node = rowPressableOrUndefined(renderer, fullName);
  if (!node) {
    throw new Error(`expected one row pressable for ${fullName}`);
  }
  return node;
}

function resetPressable(renderer: TestRenderer.ReactTestRenderer, repository: string) {
  const label = i18n.t('codeReviewer.repoModels.resetLabel', { repository });
  return renderer.root
    .findAllByType('Pressable')
    .find(node => (node.props as { accessibilityLabel?: string }).accessibilityLabel === label);
}

function removePressable(renderer: TestRenderer.ReactTestRenderer, repository: string) {
  const label = i18n.t('codeReviewer.repoModels.removeLabel', { repository });
  return renderer.root
    .findAllByType('Pressable')
    .find(node => (node.props as { accessibilityLabel?: string }).accessibilityLabel === label);
}

function addPressable(renderer: TestRenderer.ReactTestRenderer) {
  const label = i18n.t('codeReviewer.repoModels.addButton');
  return renderer.root
    .findAllByType('Pressable')
    .find(node => (node.props as { accessibilityLabel?: string }).accessibilityLabel === label);
}

function rowModelLine(renderer: TestRenderer.ReactTestRenderer, fullName: string): string {
  const texts = rowPressable(renderer, fullName)
    .findAllByType('Text')
    .map(node => String(node.props.children));
  return texts[1] ?? '';
}

function textValues(renderer: TestRenderer.ReactTestRenderer): string[] {
  return renderer.root
    .findAllByType('Text')
    .map(node => node.props.children)
    .filter((child): child is string => typeof child === 'string');
}

function sheetData(renderer: TestRenderer.ReactTestRenderer): OverridableRepository[] {
  const [list] = renderer.root.findAll(node => String(node.type) === 'FlashList');
  return ((list?.props as { data?: OverridableRepository[] } | undefined)?.data ??
    []) as OverridableRepository[];
}

function searchField(renderer: TestRenderer.ReactTestRenderer) {
  const [field] = renderer.root.findAll(node => String(node.type) === 'SearchField');
  if (!field) {
    throw new Error('expected a search field in the add sheet');
  }
  return field;
}

function press(node: TestRenderer.ReactTestInstance) {
  act(() => {
    (node.props as { onPress?: () => void }).onPress?.();
  });
}

beforeEach(() => {
  state.openModelPicker.mockClear();
  state.pushOnce.mockClear();
  state.keyboardDismiss.mockClear();
  onSet.mockClear();
  onRemove.mockClear();
});

afterEach(async () => {
  if (i18n.language !== 'en') {
    await i18n.changeLanguage('en');
  }
});

describe('RepositoryModelOverrides', () => {
  it('shows the empty state with an enabled add button when there are no overrides', () => {
    const renderer = renderComponent();

    expect(textValues(renderer)).toContain(i18n.t('codeReviewer.repoModels.emptyTitle'));
    expect(textValues(renderer)).toContain(i18n.t('codeReviewer.repoModels.emptyDescription'));
    expect(addPressable(renderer)?.props.disabled).toBe(false);
    expect(rowPressableOrUndefined(renderer, 'acme/api')).toBeUndefined();
  });

  it('shows the catalogue label and thinking-effort suffix for an override', () => {
    const renderer = renderComponent({
      overrides: [
        {
          repositoryId: 1,
          repoFullName: 'acme/api',
          modelSlug: 'anthropic/claude-sonnet-4',
          thinkingEffort: 'high',
        },
      ],
    });

    expect(rowModelLine(renderer, 'acme/api')).toBe('Claude Sonnet 4 · Effort high');
    expect(resetPressable(renderer, 'acme/api')).toBeDefined();
    expect(rowPressableOrUndefined(renderer, 'acme/web')).toBeUndefined();
  });

  it('localizes Auto model labels, including provider-prefixed ids', async () => {
    await i18n.changeLanguage('de');
    const renderer = renderComponent({
      overrides: [
        {
          repositoryId: 1,
          repoFullName: 'acme/api',
          modelSlug: 'kilo-auto/efficient',
        },
        {
          repositoryId: '2',
          repoFullName: 'acme/web',
          modelSlug: 'kilocode/kilo-auto/balanced',
        },
      ],
    });

    expect(rowModelLine(renderer, 'acme/api')).toBe(i18n.t('models.auto.efficient'));
    expect(rowModelLine(renderer, 'acme/web')).toBe(i18n.t('models.auto.balanced'));
    expect(rowModelLine(renderer, 'acme/api')).not.toBe('Auto Efficient');
  });

  it('falls back to a readable reference for a model missing from the catalogue', () => {
    const renderer = renderComponent({
      overrides: [
        {
          repositoryId: 3,
          repoFullName: 'acme/docs',
          modelSlug: 'openai/gpt-5',
        },
      ],
    });

    expect(rowModelLine(renderer, 'acme/docs')).toBe('gpt 5');
  });

  it('keeps the first duplicate override and the first duplicate catalogue model', () => {
    const renderer = renderComponent({
      overrides: [
        { repositoryId: 1, repoFullName: 'acme/api', modelSlug: 'duplicate-model' },
        { repositoryId: 1, repoFullName: 'acme/api', modelSlug: 'anthropic/claude-sonnet-4' },
      ],
      models: [
        modelOption('duplicate-model', 'First Catalogue Name'),
        modelOption('duplicate-model', 'Second Catalogue Name'),
        ...MODELS,
      ],
    });

    expect(rowModelLine(renderer, 'acme/api')).toBe('First Catalogue Name');
  });

  it('keeps repository ids type-strict, so number 1 does not match string "1"', () => {
    const renderer = renderComponent({
      repositories: [
        { id: 1, fullName: 'acme/number-one' },
        { id: '1', fullName: 'acme/string-one' },
      ],
      selectedRepositoryIds: [1],
      overrides: [
        {
          repositoryId: 1,
          repoFullName: 'acme/number-one',
          modelSlug: 'anthropic/claude-sonnet-4',
        },
      ],
    });

    expect(rowModelLine(renderer, 'acme/number-one')).toBe('Claude Sonnet 4');
    expect(resetPressable(renderer, 'acme/number-one')).toBeDefined();
    expect(rowPressableOrUndefined(renderer, 'acme/string-one')).toBeUndefined();
  });

  it('shows the empty state and renders rows once overrides or repositories arrive', () => {
    const renderer = renderComponent({ repositories: [], overrides: [] });
    expect(textValues(renderer)).toContain(i18n.t('codeReviewer.repoModels.emptyTitle'));
    // The add action is unavailable with no provider repositories, so the copy
    // does not tell the reader to use the disabled Add button.
    expect(textValues(renderer)).not.toContain(i18n.t('codeReviewer.repoModels.emptyDescription'));
    expect(addPressable(renderer)?.props.disabled).toBe(true);

    act(() => {
      renderer.update(
        createElement(RepositoryModelOverrides, {
          ...defaultProps,
          overrides: [
            {
              repositoryId: 1,
              repoFullName: 'acme/api',
              modelSlug: 'anthropic/claude-sonnet-4',
            },
          ],
        })
      );
    });
    expect(rowModelLine(renderer, 'acme/api')).toBe('Claude Sonnet 4');
  });

  it('rebuilds its indexes when overrides or models change', () => {
    const renderer = renderComponent({
      overrides: [
        {
          repositoryId: 1,
          repoFullName: 'acme/api',
          modelSlug: 'new-model',
          thinkingEffort: 'low',
        },
      ],
    });
    expect(rowModelLine(renderer, 'acme/api')).toBe('new model · Effort low');

    const loadedModels = [modelOption('new-model', 'New Model Catalogue'), ...MODELS];
    act(() => {
      renderer.update(
        createElement(RepositoryModelOverrides, {
          ...defaultProps,
          overrides: [
            {
              repositoryId: 1,
              repoFullName: 'acme/api',
              modelSlug: 'new-model',
              thinkingEffort: 'low',
            },
          ],
          models: loadedModels,
        })
      );
    });
    expect(rowModelLine(renderer, 'acme/api')).toBe('New Model Catalogue · Effort low');

    act(() => {
      renderer.update(
        createElement(RepositoryModelOverrides, {
          ...defaultProps,
          overrides: [
            {
              repositoryId: '2',
              repoFullName: 'acme/web',
              modelSlug: 'new-model',
              thinkingEffort: null,
            },
          ],
          models: loadedModels,
        })
      );
    });
    expect(rowPressableOrUndefined(renderer, 'acme/api')).toBeUndefined();
    expect(rowModelLine(renderer, 'acme/web')).toBe('New Model Catalogue');
    expect(resetPressable(renderer, 'acme/web')).toBeDefined();
  });

  it('shows outside-scope and unavailable indicators only when the list is known', () => {
    const overrides: RepositoryModelOverrideInput[] = [
      { repositoryId: '2', repoFullName: 'acme/old-web', modelSlug: 'anthropic/claude-sonnet-4' },
      { repositoryId: 99, repoFullName: 'acme/archived', modelSlug: 'anthropic/claude-sonnet-4' },
    ];
    const renderer = renderComponent({
      selectedRepositoryIds: [1],
      overrides,
    });

    const knownTexts = textValues(renderer);
    expect(knownTexts).toContain(i18n.t('codeReviewer.repoModels.outsideScopeBadge'));
    expect(knownTexts).toContain(i18n.t('codeReviewer.repoModels.outsideScopeNote'));
    expect(knownTexts).toContain(i18n.t('codeReviewer.repoModels.unavailableBadge'));
    expect(knownTexts).toContain(i18n.t('codeReviewer.repoModels.unavailableNote'));
    // Provider current name replaces a stale saved name.
    expect(rowModelLine(renderer, 'acme/web')).toBe('Claude Sonnet 4');

    act(() => {
      renderer.update(
        createElement(RepositoryModelOverrides, {
          ...defaultProps,
          selectedRepositoryIds: [1],
          repositoriesLoaded: false,
          repositories: [],
          overrides,
        })
      );
    });
    const unknownTexts = textValues(renderer);
    expect(unknownTexts).not.toContain(i18n.t('codeReviewer.repoModels.unavailableBadge'));
    expect(rowModelLine(renderer, 'acme/archived')).toBe('Claude Sonnet 4');
  });

  it('treats saved overrides outside the selection as in scope in all-repositories mode', () => {
    const renderer = renderComponent({
      selectedRepositoryIds: [],
      reviewAllRepositories: true,
      overrides: [
        { repositoryId: 2, repoFullName: 'acme/web', modelSlug: 'anthropic/claude-sonnet-4' },
      ],
    });

    expect(rowModelLine(renderer, 'acme/web')).toBe('Claude Sonnet 4');
    expect(textValues(renderer)).not.toContain(i18n.t('codeReviewer.repoModels.outsideScopeBadge'));
  });

  it('keeps saved overrides visible with no provider repositories loaded', () => {
    const renderer = renderComponent({
      repositories: [],
      repositoriesLoaded: false,
      overrides: [
        { repositoryId: 7, repoFullName: 'acme/gone', modelSlug: 'anthropic/claude-sonnet-4' },
      ],
    });

    expect(rowModelLine(renderer, 'acme/gone')).toBe('Claude Sonnet 4');
    expect(resetPressable(renderer, 'acme/gone')).toBeDefined();
    expect(addPressable(renderer)?.props.disabled).toBe(true);
  });

  it('passes the full catalogue, current selection and callbacks to the picker and Reset', () => {
    const override = {
      repositoryId: 1,
      repoFullName: 'acme/api',
      modelSlug: 'kilo-auto/efficient',
      thinkingEffort: 'high',
    };
    const renderer = renderComponent({ overrides: [override] });

    press(rowPressable(renderer, 'acme/api'));
    expect(state.openModelPicker).toHaveBeenCalledTimes(1);
    const [push, pickerParams] = state.openModelPicker.mock.calls[0] as [
      unknown,
      {
        options: ModelOption[];
        value: string;
        variant: string;
        acceptsVariant: boolean;
        onSelect: (modelSlug: string, variant: string) => void;
      },
    ];
    expect(push).toBe(state.pushOnce);
    expect(pickerParams.options).toBe(defaultProps.models);
    expect(pickerParams.value).toBe('kilo-auto/efficient');
    expect(pickerParams.variant).toBe('high');
    expect(pickerParams.acceptsVariant).toBe(true);

    pickerParams.onSelect('anthropic/claude-sonnet-4', 'low');
    expect(defaultProps.onSet).toHaveBeenCalledWith({
      repositoryId: 1,
      repoFullName: 'acme/api',
      modelSlug: 'anthropic/claude-sonnet-4',
      thinkingEffort: 'low',
    });

    const reset = resetPressable(renderer, 'acme/api');
    if (!reset) {
      throw new Error('expected a Reset control for acme/api');
    }
    press(reset);
    expect(defaultProps.onRemove).toHaveBeenCalledWith(1);

    // Reset keeps the row as a session draft after the saved override leaves
    // the props, so the reader can pick another model without re-adding it.
    act(() => {
      renderer.update(createElement(RepositoryModelOverrides, { ...defaultProps }));
    });
    expect(rowModelLine(renderer, 'acme/api')).toBe(i18n.t('codeReviewer.repoModels.defaultModel'));
    expect(resetPressable(renderer, 'acme/api')).toBeUndefined();
    expect(removePressable(renderer, 'acme/api')).toBeDefined();
  });

  it('adds a session draft from the searchable sheet and dismisses the keyboard', async () => {
    const renderer = renderComponent();
    const add = addPressable(renderer);
    if (!add) {
      throw new Error('expected an add button');
    }
    press(add);

    const [list] = renderer.root.findAll(node => String(node.type) === 'FlashList');
    expect(list?.props).toMatchObject({
      keyboardShouldPersistTaps: 'always',
      keyboardDismissMode: 'on-drag',
      nestedScrollEnabled: true,
      maintainVisibleContentPosition: { disabled: true },
    });
    expect(sheetData(renderer).map(repo => repo.id)).toEqual([1, '2', 3, 4]);

    const field = searchField(renderer);
    await act(async () => {
      (field.props as { onChangeText?: (text: string) => void }).onChangeText?.('cafe');
      await Promise.resolve();
    });
    expect(sheetData(renderer).map(repo => repo.fullName)).toEqual(['acme/Café']);

    await act(async () => {
      (field.props as { onChangeText?: (text: string) => void }).onChangeText?.('');
      await Promise.resolve();
    });
    const docs = renderer.root
      .findAllByType('Pressable')
      .find(
        node => (node.props as { accessibilityLabel?: string }).accessibilityLabel === 'acme/docs'
      );
    if (!docs) {
      throw new Error('expected acme/docs in the add sheet');
    }
    press(docs);

    expect(state.keyboardDismiss).toHaveBeenCalledTimes(1);
    expect(renderer.root.findAll(node => String(node.type) === 'SessionPageSheet')).toHaveLength(0);
    expect(rowModelLine(renderer, 'acme/docs')).toBe(
      i18n.t('codeReviewer.repoModels.defaultModel')
    );
    expect(resetPressable(renderer, 'acme/docs')).toBeUndefined();
    expect(removePressable(renderer, 'acme/docs')).toBeDefined();
  });

  it('excludes repositories already listed from the add sheet', () => {
    const renderer = renderComponent({
      overrides: [
        { repositoryId: 1, repoFullName: 'acme/api', modelSlug: 'anthropic/claude-sonnet-4' },
      ],
    });
    const add = addPressable(renderer);
    if (!add) {
      throw new Error('expected an add button');
    }
    press(add);

    expect(sheetData(renderer).map(repo => repo.id)).toEqual(['2', 3, 4]);
  });

  it('keeps a session draft visible after Reset and dismisses it on Remove', () => {
    const renderer = renderComponent();
    const add = addPressable(renderer);
    if (!add) {
      throw new Error('expected an add button');
    }
    press(add);
    const docs = renderer.root
      .findAllByType('Pressable')
      .find(
        node => (node.props as { accessibilityLabel?: string }).accessibilityLabel === 'acme/docs'
      );
    if (!docs) {
      throw new Error('expected acme/docs in the add sheet');
    }
    press(docs);

    press(rowPressable(renderer, 'acme/docs'));
    const [, pickerParams] = state.openModelPicker.mock.calls[0] as [
      unknown,
      {
        value: string;
        variant: string;
        onSelect: (modelSlug: string, variant: string) => void;
      },
    ];
    expect(pickerParams.value).toBe('anthropic/claude-sonnet-4');
    expect(pickerParams.variant).toBe('');
    pickerParams.onSelect('anthropic/claude-sonnet-4', 'high');
    expect(onSet).toHaveBeenCalledWith({
      repositoryId: 3,
      repoFullName: 'acme/docs',
      modelSlug: 'anthropic/claude-sonnet-4',
      thinkingEffort: 'high',
    });

    act(() => {
      renderer.update(
        createElement(RepositoryModelOverrides, {
          ...defaultProps,
          overrides: [
            {
              repositoryId: 3,
              repoFullName: 'acme/docs',
              modelSlug: 'anthropic/claude-sonnet-4',
              thinkingEffort: 'high',
            },
          ],
        })
      );
    });
    const reset = resetPressable(renderer, 'acme/docs');
    if (!reset) {
      throw new Error('expected a Reset control for the draft override');
    }
    press(reset);
    expect(onRemove).toHaveBeenCalledWith(3);

    act(() => {
      renderer.update(createElement(RepositoryModelOverrides, { ...defaultProps }));
    });
    expect(rowModelLine(renderer, 'acme/docs')).toBe(
      i18n.t('codeReviewer.repoModels.defaultModel')
    );
    expect(resetPressable(renderer, 'acme/docs')).toBeUndefined();

    const remove = removePressable(renderer, 'acme/docs');
    if (!remove) {
      throw new Error('expected a Remove control for the draft');
    }
    press(remove);
    expect(
      renderer.root.findAllByType('Text').some(node => node.props.children === 'acme/docs')
    ).toBe(false);
  });

  it('opens the add sheet from the fixture add-picker state through the Add control handler', () => {
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      ref.current = TestRenderer.create(
        createElement(RepositoryModelOverridesFixture, { state: 'add-picker' })
      );
    });
    if (!ref.current) {
      throw new Error('RepositoryModelOverridesFixture did not mount');
    }
    expect(ref.current.root.findAll(node => String(node.type) === 'SessionPageSheet')).toHaveLength(
      1
    );
    act(() => ref.current?.unmount());
  });

  it('looks up overrides and model labels linearly in the number of entries', () => {
    const size = 200;
    let overrideIdReads = 0;
    let modelIdReads = 0;

    const repositories: OverridableRepository[] = Array.from({ length: size }, (_, index) => ({
      id: index,
      fullName: `acme/repo-${index}`,
    }));

    // Reverse order makes every matching override late in the list, so a
    // full-array search reads O(size^2) getters while an index reads each once.
    const overrides: RepositoryModelOverrideInput[] = Array.from({ length: size }, (_, index) => {
      const repositoryId = size - index - 1;
      return {
        get repositoryId() {
          overrideIdReads += 1;
          return repositoryId;
        },
        repoFullName: `acme/repo-${repositoryId}`,
        modelSlug: `model-${repositoryId}`,
        thinkingEffort: null,
      };
    });

    const models: ModelOption[] = Array.from({ length: size }, (_, index) => {
      const id = `model-${size - index - 1}`;
      return {
        get id() {
          modelIdReads += 1;
          return id;
        },
        name: `Model ${id}`,
        variants: [],
        isPreferred: false,
      };
    });

    const renderer = renderComponent({
      repositories,
      overrides,
      selectedRepositoryIds: repositories.map(repo => repo.id),
      models,
    });
    expect(rowModelLine(renderer, 'acme/repo-0')).toBe('Model model-0');

    const linearBound = 3 * (repositories.length + overrides.length + models.length);
    expect(overrideIdReads).toBeLessThanOrEqual(linearBound);
    expect(modelIdReads).toBeLessThanOrEqual(linearBound);
  });
});
