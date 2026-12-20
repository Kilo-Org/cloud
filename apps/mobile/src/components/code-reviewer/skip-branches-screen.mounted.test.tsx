import { createElement, type ReactNode, type Ref } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import { SkipBranchesScreen } from './skip-branches-screen';

const state = vi.hoisted(() => ({
  config: {
    data: null as unknown,
    isFetching: false,
    refetch: vi.fn(),
  },
  save: {
    isPending: false,
    mutate: vi.fn(),
  },
  body: { status: 'ready' as string },
  failure: null as { variant: 'server'; onRetry: () => void; isRetrying: boolean } | null,
  formField: null as { error?: string; onChangeText?: (value: string) => void } | null,
  cleared: 0,
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  I18nManager: { isRTL: false },
  View: 'View',
  Pressable: 'Pressable',
  TextInput: 'TextInput',
}));
vi.mock('@/components/code-reviewer/reviewer-header', () => ({
  ReviewerHeader: (props: { title: string }) => createElement('ReviewerHeader', props),
}));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: ReactNode }) =>
    createElement('TabScreenScrollView', null, props.children),
}));
vi.mock('@/components/ui/section', () => ({
  Section: (props: { label?: string; children?: ReactNode }) =>
    createElement('Section', { label: props.label }, props.children),
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: (props: { children?: ReactNode }) => createElement('RowGroup', null, props.children),
}));
vi.mock('@/components/ui/form-field', async () => {
  const { createElement: create, forwardRef: forward, useImperativeHandle } = await import('react');
  const FormField = forward(function FormFieldStub(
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
vi.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => createElement('Skeleton'),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { title?: string; description?: string }) =>
    createElement('EmptyState', props),
}));
vi.mock('@/components/query-error', () => ({
  QueryError: (props: { variant?: string; onRetry?: () => void; isRetrying?: boolean }) =>
    createElement('QueryError', props),
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ GitBranch: 'GitBranch' }));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useReviewConfig: () => state.config,
  useSaveReviewConfig: () => state.save,
}));
vi.mock('@/lib/hooks/use-query-body-state', () => ({
  useQueryBodyState: () => ({ body: state.body, exhausted: false, retry: vi.fn() }),
  queryBodyFailure: () => state.failure,
}));

async function renderScreen(): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(
      createElement(SkipBranchesScreen, { scope: 'personal', platform: 'github' })
    );
    await Promise.resolve();
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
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
  state.config.data = null;
  state.config.isFetching = false;
  state.config.refetch.mockReset();
  state.save.isPending = false;
  state.save.mutate.mockReset();
  state.body = { status: 'ready' };
  state.failure = null;
  state.formField = null;
  state.cleared = 0;
});

describe('SkipBranchesScreen states', () => {
  it('paints skeleton rows while the config read is loading', async () => {
    state.body = { status: 'loading' };
    const renderer = await renderScreen();

    expect(renderer.root.findAllByType('Skeleton' as never).length).toBeGreaterThan(0);
    expect(renderer.root.findAllByType('EmptyState' as never)).toHaveLength(0);
    expect(renderer.root.findAllByType('QueryError' as never)).toHaveLength(0);
    renderer.unmount();
  });

  it('paints the retryable error state with a working retry', async () => {
    const onRetry = vi.fn<() => void>();
    state.failure = { variant: 'server', onRetry, isRetrying: false };
    const renderer = await renderScreen();

    const [error] = renderer.root.findAllByType('QueryError' as never);
    expect(error?.props.variant).toBe('server');
    act(() => {
      (error?.props.onRetry as (() => void) | undefined)?.();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('paints the empty state and keeps the add control available', async () => {
    state.config.data = { excludedBaseBranches: [] };
    const renderer = await renderScreen();

    const [empty] = renderer.root.findAllByType('EmptyState' as never);
    expect(empty?.props.title).toBe(i18n.t('codeReviewer.skipBranches.emptyTitle'));
    expect(renderer.root.findAllByType('Button' as never).length).toBeGreaterThan(0);
    renderer.unmount();
  });

  it('lists skipped branches and sends a save when one is removed', async () => {
    state.config.data = { excludedBaseBranches: ['main', 'develop'] };
    const renderer = await renderScreen();

    const remove = renderer.root
      .findAllByType('Pressable' as never)
      .find(
        node =>
          node.props.accessibilityLabel ===
          i18n.t('codeReviewer.skipBranches.removeLabel', { branch: 'main' })
      );
    expect(String(remove?.props.className)).toContain('min-w-14');
    act(() => {
      (remove?.props.onPress as (() => void) | undefined)?.();
    });
    expect(state.save.mutate).toHaveBeenCalledWith({ excludedBaseBranches: ['develop'] });
    renderer.unmount();
  });

  it('trims and saves a valid branch', async () => {
    state.config.data = { excludedBaseBranches: ['main'] };
    const renderer = await renderScreen();

    act(() => {
      state.formField?.onChangeText?.('  release  ');
    });
    pressAdd(renderer);

    expect(state.save.mutate).toHaveBeenCalledWith({
      excludedBaseBranches: ['main', 'release'],
    });
    expect(state.cleared).toBe(1);
    renderer.unmount();
  });

  it('rejects whitespace without saving and shows the field error', async () => {
    state.config.data = { excludedBaseBranches: ['main'] };
    const renderer = await renderScreen();

    act(() => {
      state.formField?.onChangeText?.('feature branch');
    });
    pressAdd(renderer);

    expect(state.save.mutate).not.toHaveBeenCalled();
    expect(state.formField?.error).toBe(i18n.t('codeReviewer.skipBranches.invalidWhitespace'));
    renderer.unmount();
  });
});
