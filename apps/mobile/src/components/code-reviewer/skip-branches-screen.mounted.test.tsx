import { createElement, type ReactNode, type Ref } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, TestRenderer } from '@/test/renderer';

import { SkipBranchesScreen } from './skip-branches-screen';

type BodyStatus = 'loading' | 'ready' | 'error';
type ScreenFailure = {
  variant: 'server' | 'offline';
  onRetry: () => void;
  isRetrying: boolean;
};

const state = vi.hoisted(() => ({
  config: {
    data: null as unknown,
    isFetching: false,
  },
  bodyState: {
    body: { status: 'loading' as BodyStatus },
    exhausted: false,
    retry: vi.fn<() => void>(),
  },
  failure: null as ScreenFailure | null,
  save: vi.fn(),
}));

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/code-reviewer/reviewer-header', () => ({ ReviewerHeader: 'ReviewerHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/components/ui/accessible-status', async () => {
  const { createElement: create } = await import('react');
  return {
    AccessibleStatus: (props: { message: string | null }): ReactNode =>
      props.message === null ? null : create('AccessibleStatus', props, props.message),
  };
});
vi.mock('@/components/ui/input', async () => {
  const { createElement: create, forwardRef, useImperativeHandle } = await import('react');
  return {
    Input: forwardRef(function InputStub(
      props: Record<string, unknown>,
      ref: Ref<{ clear: () => void; focus: () => void }>
    ) {
      useImperativeHandle(ref, () => ({ clear: () => undefined, focus: () => undefined }), []);
      return create('TextInput', props);
    }),
  };
});
vi.mock('@/components/ui/icons', () => ({ X: 'X' }));
vi.mock('@/components/query-error', async () => {
  const { createElement: create } = await import('react');
  return {
    QueryError: (props: {
      variant?: string;
      onRetry?: () => void;
      isRetrying?: boolean;
    }): ReactNode => create('QueryError', props),
  };
});
vi.mock('@/lib/a11y/tap-target', () => ({
  LINE_ACTION_BOX_CLASS: 'line-action',
  LINE_ACTION_HIT_SLOP: {},
}));
vi.mock('@/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666666' }),
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useReviewConfig: () => state.config,
  useSaveReviewConfig: () => ({ mutate: state.save, isPending: false }),
  useReviewConfigCacheReader: () => () => state.config.data,
}));
vi.mock('@/lib/hooks/use-query-body-state', () => ({
  useQueryBodyState: () => state.bodyState,
  queryBodyFailure: () => state.failure,
}));

function collectText(node: unknown): string[] {
  if (node == null) {
    return [];
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return [String(node)];
  }
  if (Array.isArray(node)) {
    return node.flatMap(item => collectText(item));
  }
  if (typeof node === 'object' && 'children' in node) {
    return collectText((node as { children?: unknown }).children);
  }
  return [];
}

function renderScreen() {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(SkipBranchesScreen, { scope: 'personal', platform: 'github' })
    );
  });
  if (!ref.current) {
    throw new Error('SkipBranchesScreen did not mount');
  }
  return ref.current;
}

function host(renderer: TestRenderer.ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => String(node.type) === type);
}

function input(renderer: TestRenderer.ReactTestRenderer) {
  const [field] = host(renderer, 'TextInput');
  if (!field) {
    throw new Error('branch input not found');
  }
  return field;
}

function addButton(renderer: TestRenderer.ReactTestRenderer) {
  const [button] = host(renderer, 'Button');
  if (!button) {
    throw new Error('Add button not found');
  }
  return button;
}

function removeChip(renderer: TestRenderer.ReactTestRenderer, branch: string) {
  return host(renderer, 'Pressable').find(
    node =>
      (node.props as { accessibilityLabel?: string }).accessibilityLabel ===
      i18n.t('codeReviewer.skipBranches.removeLabel', { branch })
  );
}

function hostOne(renderer: TestRenderer.ReactTestRenderer, type: string) {
  const [node] = host(renderer, type);
  if (!node) {
    throw new Error(`${type} not found`);
  }
  return node;
}

beforeEach(() => {
  state.config = { data: null, isFetching: false };
  state.bodyState = {
    body: { status: 'loading' },
    exhausted: false,
    retry: vi.fn<() => void>(),
  };
  state.failure = null;
  state.save.mockReset();
});

afterEach(async () => {
  if (i18n.language !== 'en') {
    await i18n.changeLanguage('en');
  }
});

describe('SkipBranchesScreen', () => {
  it('shows the loading skeleton without an error or input', () => {
    const renderer = renderScreen();

    expect(host(renderer, 'Skeleton').length).toBeGreaterThan(0);
    expect(host(renderer, 'QueryError')).toHaveLength(0);
    expect(host(renderer, 'TextInput')).toHaveLength(0);
  });

  it('shows the retryable error state and retries from it', () => {
    const onRetry = vi.fn<() => void>();
    state.failure = { variant: 'server', onRetry, isRetrying: false };
    const renderer = renderScreen();

    const error = hostOne(renderer, 'QueryError');
    expect(error.props.variant).toBe('server');
    (error.props as { onRetry?: () => void }).onRetry?.();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(host(renderer, 'Skeleton')).toHaveLength(0);
  });

  it('shows the empty state and saves a typed branch', () => {
    state.config.data = { excludedBaseBranches: [], repositoryExcludedBaseBranches: [] };
    state.bodyState.body = { status: 'ready' };
    const renderer = renderScreen();

    const text = collectText(renderer.toJSON());
    expect(text).toContain(i18n.t('codeReviewer.skipBranches.description'));
    expect(text).toContain(i18n.t('codeReviewer.skipBranches.empty'));

    act(() => {
      (input(renderer).props as { onChangeText?: (value: string) => void }).onChangeText?.(
        '  develop  '
      );
    });
    act(() => {
      (addButton(renderer).props as { onPress?: () => void }).onPress?.();
    });

    expect(state.save).toHaveBeenCalledWith({ excludedBaseBranches: ['develop'] });
  });

  it('removes an existing branch and keeps the list persisted through the patch', () => {
    state.config.data = {
      excludedBaseBranches: ['develop', 'release'],
      repositoryExcludedBaseBranches: [],
    };
    state.bodyState.body = { status: 'ready' };
    const renderer = renderScreen();

    const chip = removeChip(renderer, 'develop');
    if (!chip) {
      throw new Error('branch chip not found');
    }
    act(() => {
      (chip.props as { onPress?: () => void }).onPress?.();
    });

    expect(state.save).toHaveBeenCalledWith({ excludedBaseBranches: ['release'] });
  });

  it('rejects an invalid branch inline without saving', () => {
    state.config.data = { excludedBaseBranches: [], repositoryExcludedBaseBranches: [] };
    state.bodyState.body = { status: 'ready' };
    const renderer = renderScreen();

    act(() => {
      (input(renderer).props as { onChangeText?: (value: string) => void }).onChangeText?.(
        'feature branch'
      );
    });
    act(() => {
      (addButton(renderer).props as { onPress?: () => void }).onPress?.();
    });

    expect(state.save).not.toHaveBeenCalled();
    const [status] = host(renderer, 'AccessibleStatus');
    expect(status?.props.message).toBe(i18n.t('codeReviewer.skipBranches.invalid'));
  });

  it('treats a duplicate branch as a silent no-op', () => {
    state.config.data = { excludedBaseBranches: ['develop'], repositoryExcludedBaseBranches: [] };
    state.bodyState.body = { status: 'ready' };
    const renderer = renderScreen();

    act(() => {
      (input(renderer).props as { onChangeText?: (value: string) => void }).onChangeText?.(
        ' develop '
      );
    });
    act(() => {
      (addButton(renderer).props as { onPress?: () => void }).onPress?.();
    });

    expect(state.save).not.toHaveBeenCalled();
    expect(host(renderer, 'AccessibleStatus')).toHaveLength(0);
  });
});
