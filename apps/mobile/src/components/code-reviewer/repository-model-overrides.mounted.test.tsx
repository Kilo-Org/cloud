import { type RepositoryModelOverrideInput } from '@kilocode/app-shared/code-review';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { RepositoryModelOverrides } from './repository-model-overrides';

const openModelPicker = vi.hoisted(() => vi.fn());
const push = vi.hoisted(() => vi.fn());

vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({
  LINE_ACTION_BOX_CLASS: 'line-action',
  LINE_ACTION_HIT_SLOP: {},
  ROW_TARGET_CLASS: 'row-target',
}));
vi.mock('@/lib/utils', () => ({
  cn: (...values: (string | undefined | false)[]) => values.filter(Boolean).join(' '),
}));
vi.mock('@/lib/auto-model-name', () => ({
  modelLabelFromCatalogue: (_models: unknown, slug: string) => slug,
}));
vi.mock('@/lib/hooks/use-available-models', () => ({
  thinkingEffortLabel: (effort: string) => effort,
}));
vi.mock('@/lib/hooks/use-single-push-route', () => ({ useSinglePushRoute: () => push }));
vi.mock('@/components/agents/model-selector', () => ({ openModelPicker }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { repository?: string }) =>
      options?.repository ? `${key}:${options.repository}` : key,
  }),
}));

const REPOSITORIES = [
  { id: 1, fullName: 'acme/a' },
  { id: 2, fullName: 'acme/b' },
];

const OVERRIDES: RepositoryModelOverrideInput[] = [
  { repositoryId: 1, repoFullName: 'acme/a', modelSlug: 'm1', thinkingEffort: 'high' },
];

type OpenModelPickerOptions = {
  value?: string;
  variant?: string;
  acceptsVariant?: boolean;
  onSelect?: (modelSlug: string, variant: string) => void;
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('RepositoryModelOverrides', () => {
  it('matches overrides from a Map without rescanning the override list per row', async () => {
    const overrides = OVERRIDES.map(entry => ({ ...entry }));
    const findSpy = vi.spyOn(overrides, 'find');

    const { renderer, unmount } = await renderWithProviders(
      createElement(RepositoryModelOverrides, {
        repositories: REPOSITORIES,
        overrides,
        defaultModelSlug: 'default-model',
        models: [],
        modelsLoading: false,
        disabled: false,
        onSet: vi.fn<(override: RepositoryModelOverrideInput) => void>(),
        onRemove: vi.fn<(repositoryId: number | string) => void>(),
      })
    );

    const texts = renderer.root
      .findAll(node => String(node.type) === 'Text')
      .map(node => node.props.children);
    expect(texts).toContain('m1 · high');
    expect(texts).toContain('codeReviewer.repoModels.defaultModel');
    expect(findSpy).not.toHaveBeenCalled();
    unmount();
  });

  it('writes a picked override and removes an existing one', async () => {
    const onSet = vi.fn<(override: RepositoryModelOverrideInput) => void>();
    const onRemove = vi.fn<(repositoryId: number | string) => void>();
    const { renderer, unmount } = await renderWithProviders(
      createElement(RepositoryModelOverrides, {
        repositories: REPOSITORIES,
        overrides: OVERRIDES,
        defaultModelSlug: 'default-model',
        models: [],
        modelsLoading: false,
        disabled: false,
        onSet,
        onRemove,
      })
    );

    const pressables = renderer.root
      .findAll(node => String(node.type) === 'Pressable')
      .map(node => node.props as { accessibilityLabel: string; onPress: () => void });
    const firstRow = pressables.find(props => props.accessibilityLabel === 'acme/a');
    if (!firstRow) {
      throw new Error('the overridden repository row did not render');
    }
    act(() => {
      firstRow.onPress();
    });

    const [route, options] = (openModelPicker.mock.calls.at(-1) ?? []) as [
      unknown,
      OpenModelPickerOptions | undefined,
    ];
    expect(route).toBe(push);
    expect(options).toMatchObject({ value: 'm1', variant: 'high', acceptsVariant: true });
    act(() => {
      options?.onSelect?.('m2', 'low');
    });
    expect(onSet).toHaveBeenCalledWith({
      repositoryId: 1,
      repoFullName: 'acme/a',
      modelSlug: 'm2',
      thinkingEffort: 'low',
    });

    const reset = pressables.find(
      props => props.accessibilityLabel === 'codeReviewer.repoModels.resetLabel:acme/a'
    );
    if (!reset) {
      throw new Error('the overridden repository reset action did not render');
    }
    act(() => {
      reset.onPress();
    });
    expect(onRemove).toHaveBeenCalledWith(1);
    unmount();
  });
});
