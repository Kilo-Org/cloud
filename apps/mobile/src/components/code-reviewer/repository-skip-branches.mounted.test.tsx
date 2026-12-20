import { createElement, type ReactNode, type Ref } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';

import { i18n } from '@/i18n';

import { RepositorySkipBranches } from './repository-skip-branches';

const state = vi.hoisted(() => ({
  formField: null as { error?: string; onChangeText?: (value: string) => void } | null,
  cleared: 0,
  sheetVisible: false,
  sheetSnapPoints: undefined as unknown,
  sheetHeader: null as {
    title?: string;
    onDone?: () => void;
    surfaceClassName?: string;
  } | null,
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  I18nManager: { isRTL: false },
  View: 'View',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
}));
vi.mock('@/components/ui/sheet', () => ({
  Sheet: (props: { visible?: boolean; snapPoints?: unknown; children?: ReactNode }) => {
    state.sheetVisible = props.visible === true;
    state.sheetSnapPoints = props.snapPoints;
    return props.visible === true ? createElement('Sheet', null, props.children) : null;
  },
}));
vi.mock('@/components/sheet-header', () => ({
  SheetHeader: (props: { title?: string; onDone?: () => void }) => {
    state.sheetHeader = props;
    return createElement('SheetHeader', props);
  },
}));
vi.mock('@/components/ui/section', () => ({
  Section: (props: { label?: string; children?: ReactNode }) =>
    createElement('Section', { label: props.label }, props.children),
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: (props: { children?: ReactNode }) => createElement('RowGroup', null, props.children),
}));
vi.mock('@/components/ui/form-field', async () => {
  const { createElement: create, forwardRef, useImperativeHandle } = await import('react');
  const FormField = forwardRef(function FormFieldStub(
    props: { error?: string; onChangeText?: (value: string) => void },
    ref: Ref<unknown>
  ) {
    state.formField = props;
    useImperativeHandle(ref, () => ({
      clear: () => {
        state.cleared += 1;
      },
    }));
    return create('TextInput', props);
  });
  return { FormField };
});
vi.mock('@/components/ui/button', () => ({
  Button: (props: { children?: ReactNode; disabled?: boolean; onPress?: () => void }) =>
    createElement('Button', props, props.children),
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

const repositories = [
  { id: 101, fullName: 'acme/api' },
  { id: 102, fullName: 'acme/web' },
];
const entries: RepositoryExcludedBaseBranchesInput[] = [
  { repositoryId: 101, repoFullName: 'acme/api', branches: ['develop', 'release'] },
];

async function renderComponent(options?: { initialOpenRepositoryId?: number | string }) {
  const onSet =
    vi.fn<(repository: { id: number | string; fullName: string }, branches: string[]) => void>();
  const result: { renderer?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    result.renderer = TestRenderer.create(
      createElement(RepositorySkipBranches, {
        repositories,
        entries,
        disabled: false,
        onSet,
        initialOpenRepositoryId: options?.initialOpenRepositoryId,
      })
    );
    await Promise.resolve();
  });
  return { renderer: result.renderer as TestRenderer.ReactTestRenderer, onSet };
}

function pressAdd(renderer: TestRenderer.ReactTestRenderer) {
  const button = renderer.root
    .findAllByType('Button' as never)
    .find(node =>
      node.findAllByType('Text' as never).some(text => text.props.children === 'Add branch')
    );
  act(() => {
    (button?.props.onPress as (() => void) | undefined)?.();
  });
}

beforeEach(() => {
  state.formField = null;
  state.cleared = 0;
  state.sheetVisible = false;
  state.sheetSnapPoints = undefined;
  state.sheetHeader = null;
});

describe('RepositorySkipBranches', () => {
  it('shows a sibling Reset action only for repositories with saved branches', async () => {
    const { renderer, onSet } = await renderComponent();

    const resetLabels = renderer.root
      .findAllByType('Pressable' as never)
      .map(node => node.props.accessibilityLabel)
      .filter((label): label is string => typeof label === 'string' && label.includes('Reset'));
    expect(resetLabels).toEqual([
      i18n.t('codeReviewer.repoSkipBranches.resetLabel', { repository: 'acme/api' }),
    ]);

    const reset = renderer.root
      .findAllByType('Pressable' as never)
      .find(node => node.props.accessibilityLabel === resetLabels[0]);
    act(() => {
      (reset?.props.onPress as (() => void) | undefined)?.();
    });
    expect(onSet).toHaveBeenCalledWith(repositories[0], []);
    renderer.unmount();
  });

  it('opens a content-sized sheet with the repository branches and adds a valid branch', async () => {
    const { renderer, onSet } = await renderComponent({ initialOpenRepositoryId: 101 });

    expect(state.sheetVisible).toBe(true);
    expect(state.sheetSnapPoints).toBeUndefined();
    expect(state.sheetHeader?.title).toBe(
      i18n.t('codeReviewer.repoSkipBranches.sheetTitle', { repository: 'acme/api' })
    );
    expect(state.sheetHeader?.surfaceClassName).toBe('bg-card');
    expect(renderer.root.findAllByType('Text' as never).map(node => node.props.children)).toEqual(
      expect.arrayContaining(['develop', 'release'])
    );

    act(() => {
      state.formField?.onChangeText?.(' hotfix ');
    });
    pressAdd(renderer);
    expect(onSet).toHaveBeenCalledWith(repositories[0], ['develop', 'release', 'hotfix']);
    expect(state.cleared).toBe(1);
    renderer.unmount();
  });

  it('rejects whitespace and does not call onSet', async () => {
    const { renderer, onSet } = await renderComponent({ initialOpenRepositoryId: 101 });

    act(() => {
      state.formField?.onChangeText?.('hot fix');
    });
    pressAdd(renderer);

    expect(onSet).not.toHaveBeenCalled();
    expect(state.formField?.error).toBe(i18n.t('codeReviewer.skipBranches.invalidWhitespace'));
    renderer.unmount();
  });

  it('removes one branch from the repository list', async () => {
    const { renderer, onSet } = await renderComponent({ initialOpenRepositoryId: 101 });

    const removeRelease = renderer.root
      .findAllByType('Pressable' as never)
      .find(
        node =>
          node.props.accessibilityLabel ===
          i18n.t('codeReviewer.skipBranches.removeLabel', { branch: 'release' })
      );
    expect(String(removeRelease?.props.className)).toContain('min-w-14');
    act(() => {
      (removeRelease?.props.onPress as (() => void) | undefined)?.();
    });
    expect(onSet).toHaveBeenCalledWith(repositories[0], ['develop']);
    renderer.unmount();
  });

  it('closes the sheet from the header Done action', async () => {
    const { renderer } = await renderComponent({ initialOpenRepositoryId: 101 });

    act(() => {
      state.sheetHeader?.onDone?.();
    });
    expect(state.sheetVisible).toBe(false);
    renderer.unmount();
  });
});
