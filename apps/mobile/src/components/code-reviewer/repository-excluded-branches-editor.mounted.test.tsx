import { createElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, TestRenderer } from '@/test/renderer';

import { RepositoryExcludedBranchesEditor } from './repository-excluded-branches-editor';
import { RepositoryExcludedBranchesSheet } from './repository-excluded-branches-sheet';

const state = vi.hoisted(() => ({ inputClearCalls: 0 }));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useReviewConfigCacheReader: () => () => undefined,
}));

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('@/components/agents/session-page-sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    SessionPageSheet: (props: { visible?: boolean; children?: ReactNode }) =>
      h('SessionPageSheet', { visible: props.visible }, props.children),
  };
});
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/components/ui/icons', () => ({ GitBranch: 'GitBranch', X: 'X' }));
vi.mock('@/components/ui/row-frame', async () => {
  const { createElement: h } = await import('react');
  return {
    RowFrame: (props: { trailing?: { kind: 'node'; node?: ReactNode } }) =>
      h('RowFrame', props, props.trailing?.kind === 'node' ? props.trailing.node : null),
  };
});
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/input', async () => {
  const { createElement: h, forwardRef, useImperativeHandle } = await import('react');
  return {
    Input: forwardRef<{ clear: () => void }, Record<string, unknown>>(
      function InputStub(props, ref) {
        useImperativeHandle(
          ref,
          () => ({
            clear: () => {
              state.inputClearCalls += 1;
            },
          }),
          []
        );
        return h('Input', props);
      }
    ),
  };
});
vi.mock('@/lib/a11y/tap-target', () => ({
  COMPACT_CONTROL_BOX_CLASS: 'compact-control',
  COMPACT_CONTROL_HIT_SLOP_DP: 8,
  TOUCH_TARGET_CLASS: 'touch-target',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#000000' }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 12, left: 0, right: 0 }),
}));
vi.mock('@/lib/layout', () => ({ SCREEN_BODY_CLASS: 'screen-body' }));
vi.mock('@/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
}));

function renderComponent(element: ReactElement): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(element);
  });
  if (!ref.current) {
    throw new Error('component did not mount');
  }
  return ref.current;
}

function nodes(renderer: TestRenderer.ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => String(node.type) === type);
}

function input(renderer: TestRenderer.ReactTestRenderer) {
  const [found] = nodes(renderer, 'Input');
  if (!found) {
    throw new Error('Input not rendered');
  }
  return found;
}

function addButton(renderer: TestRenderer.ReactTestRenderer) {
  const [found] = nodes(renderer, 'Button');
  if (!found) {
    throw new Error('Add button not rendered');
  }
  return found;
}

function statusMessage(renderer: TestRenderer.ReactTestRenderer) {
  const statuses = nodes(renderer, 'AccessibleStatus');
  return statuses.find(node => node.props.message != null)?.props.message ?? null;
}

describe('RepositoryExcludedBranchesEditor limits', () => {
  it('keeps the sheet open and surfaces the limit instead of saving past the repository cap', () => {
    const entries = Array.from({ length: 1000 }, (_, index) => ({
      repositoryId: index,
      repoFullName: `acme/repo-${index}`,
      branches: ['main'],
    }));
    const mutate = vi.fn<(patch: unknown) => void>();
    const renderer = renderComponent(
      createElement(RepositoryExcludedBranchesEditor, {
        scope: 'personal',
        platform: 'github',
        repositories: [{ id: 'new', fullName: 'acme/new' }],
        entries,
        save: { isPending: false, mutate },
      })
    );

    const [row] = nodes(renderer, 'RowFrame');
    if (!row) {
      throw new Error('repository row not rendered');
    }
    act(() => {
      (row.props.onPress as () => void)();
    });
    act(() => {
      (input(renderer).props.onChangeText as (value: string) => void)('release');
    });
    act(() => {
      (addButton(renderer).props.onPress as () => void)();
    });
    const onDone = nodes(renderer, 'SheetHeader')[0]?.props.onDone as (() => void) | undefined;
    act(() => {
      onDone?.();
    });

    expect(mutate).not.toHaveBeenCalled();
    expect(nodes(renderer, 'SessionPageSheet')).toHaveLength(1);
    expect(statusMessage(renderer)).toBe(
      i18n.t('codeReviewer.repoExcludedBranches.repositoryLimit', { max: 1000 })
    );
  });

  it('announces the repository entry limit save error in the sheet', () => {
    const renderer = renderComponent(
      createElement(RepositoryExcludedBranchesSheet, {
        visible: true,
        repository: { id: 17, fullName: 'acme/api' },
        branches: [],
        saveError: 'limit',
        onSave: vi.fn<(branches: string[]) => void>(),
        onClose: vi.fn<() => void>(),
      })
    );

    expect(statusMessage(renderer)).toBe(
      i18n.t('codeReviewer.repoExcludedBranches.repositoryLimit', { max: 1000 })
    );
  });
});
