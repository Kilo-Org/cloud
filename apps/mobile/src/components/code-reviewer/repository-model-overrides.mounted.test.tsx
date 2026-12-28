/* eslint-disable max-lines -- one mounted suite covers labels, picker wiring and lookup work */

import { type RepositoryModelOverrideInput } from '@kilocode/app-shared/code-review';
import { type ComponentProps, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type ModelOption } from '@/lib/hooks/use-available-models';
import { act, TestRenderer } from '@/test/renderer';

import { type OverridableRepository, RepositoryModelOverrides } from './repository-model-overrides';

const state = vi.hoisted(() => ({
  openModelPicker: vi.fn(),
  pushOnce: vi.fn(),
}));

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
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

function rowPressable(renderer: TestRenderer.ReactTestRenderer, fullName: string) {
  const nodes = renderer.root
    .findAllByType('Pressable')
    .filter(
      node => (node.props as { accessibilityLabel?: string }).accessibilityLabel === fullName
    );
  const node = nodes[0];
  if (nodes.length !== 1 || !node) {
    throw new Error(`expected one row pressable for ${fullName}, found ${nodes.length}`);
  }
  return node;
}

function resetPressable(renderer: TestRenderer.ReactTestRenderer, repository: string) {
  const label = i18n.t('codeReviewer.repoModels.resetLabel', { repository });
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

function press(node: TestRenderer.ReactTestInstance) {
  act(() => {
    (node.props as { onPress?: () => void }).onPress?.();
  });
}

beforeEach(() => {
  state.openModelPicker.mockClear();
  state.pushOnce.mockClear();
  onSet.mockClear();
  onRemove.mockClear();
});

afterEach(async () => {
  if (i18n.language !== 'en') {
    await i18n.changeLanguage('en');
  }
});

describe('RepositoryModelOverrides', () => {
  it('shows the default model without Reset for an unoverridden repository', () => {
    const renderer = renderComponent();

    expect(rowModelLine(renderer, 'acme/api')).toBe(i18n.t('codeReviewer.repoModels.defaultModel'));
    expect(resetPressable(renderer, 'acme/api')).toBeUndefined();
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
    expect(rowModelLine(renderer, 'acme/web')).toBe(i18n.t('codeReviewer.repoModels.defaultModel'));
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
    expect(rowModelLine(renderer, 'acme/string-one')).toBe(
      i18n.t('codeReviewer.repoModels.defaultModel')
    );
    expect(resetPressable(renderer, 'acme/string-one')).toBeUndefined();
  });

  it('returns null for an empty repository list and renders once repositories arrive', () => {
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      ref.current = TestRenderer.create(
        createElement(RepositoryModelOverrides, { ...defaultProps, repositories: [] })
      );
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('RepositoryModelOverrides did not mount');
    }
    expect(renderer.toJSON()).toBeNull();

    act(() => {
      renderer.update(createElement(RepositoryModelOverrides, defaultProps));
    });
    expect(rowModelLine(renderer, 'acme/api')).toBe(i18n.t('codeReviewer.repoModels.defaultModel'));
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
    expect(rowModelLine(renderer, 'acme/api')).toBe(i18n.t('codeReviewer.repoModels.defaultModel'));
    expect(rowModelLine(renderer, 'acme/web')).toBe('New Model Catalogue');
    expect(resetPressable(renderer, 'acme/api')).toBeUndefined();
    expect(resetPressable(renderer, 'acme/web')).toBeDefined();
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

    state.openModelPicker.mockClear();
    const defaultRow = renderComponent();
    press(rowPressable(defaultRow, 'acme/web'));
    const [, defaultParams] = state.openModelPicker.mock.calls[0] as [
      unknown,
      {
        value: string;
        variant: string;
        onSelect: (modelSlug: string, variant: string) => void;
      },
    ];
    expect(defaultParams.value).toBe('anthropic/claude-sonnet-4');
    expect(defaultParams.variant).toBe('');
    defaultParams.onSelect('anthropic/claude-sonnet-4', '');
    expect(defaultProps.onSet).toHaveBeenCalledWith({
      repositoryId: '2',
      repoFullName: 'acme/web',
      modelSlug: 'anthropic/claude-sonnet-4',
      thinkingEffort: null,
    });

    const reset = resetPressable(renderer, 'acme/api');
    if (!reset) {
      throw new Error('expected a Reset control for acme/api');
    }
    press(reset);
    expect(defaultProps.onRemove).toHaveBeenCalledWith(1);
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

    const renderer = renderComponent({ repositories, overrides, models });
    expect(rowModelLine(renderer, 'acme/repo-0')).toBe('Model model-0');

    const linearBound = 3 * (repositories.length + overrides.length + models.length);
    expect(overrideIdReads).toBeLessThanOrEqual(linearBound);
    expect(modelIdReads).toBeLessThanOrEqual(linearBound);
  });
});
