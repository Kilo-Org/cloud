import { createElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, TestRenderer } from '@/test/renderer';

import { RepositoryExcludedBranchesSection } from './repository-excluded-branches-editor';
import { RepositoryExcludedBranchesSheet } from './repository-excluded-branches-sheet';

const state = vi.hoisted(() => ({
  inputClearCalls: 0,
}));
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

const REPOSITORY = { id: 17, fullName: 'acme/api' };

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

function removeControl(renderer: TestRenderer.ReactTestRenderer, branch: string) {
  const label = i18n.t('codeReviewer.excludedBranches.remove', { branch });
  const found = nodes(renderer, 'Pressable').find(node => node.props.accessibilityLabel === label);
  if (!found) {
    throw new Error(`remove control for ${branch} not rendered`);
  }
  return found;
}

function renderSheet(
  overrides: Partial<Parameters<typeof RepositoryExcludedBranchesSheet>[0]> = {}
) {
  const onSave = vi.fn<(branches: string[]) => void>();
  const onClose = vi.fn<() => void>();
  const renderer = renderComponent(
    createElement(RepositoryExcludedBranchesSheet, {
      visible: true,
      repository: REPOSITORY,
      branches: [],
      onSave,
      onClose,
      ...overrides,
    })
  );
  return { renderer, onSave, onClose };
}

describe('RepositoryExcludedBranchesSheet states', () => {
  it('renders the page sheet header and loading skeleton without editor controls', () => {
    const { renderer } = renderSheet({ branches: ['release'], loading: true });

    expect(nodes(renderer, 'SessionPageSheet')).toHaveLength(1);
    const header = nodes(renderer, 'SheetHeader')[0];
    expect(header?.props.title).toBe(i18n.t('codeReviewer.repoExcludedBranches.title'));
    expect(header?.props.eyebrow).toBe(REPOSITORY.fullName);
    expect(nodes(renderer, 'Skeleton').length).toBeGreaterThan(0);
    expect(nodes(renderer, 'Input')).toHaveLength(0);
    expect(nodes(renderer, 'RowFrame')).toHaveLength(0);
  });

  it('renders the retryable error state and forwards retry', () => {
    const onRetry = vi.fn<() => void>();
    const { renderer } = renderSheet({ branches: ['release'], error: true, onRetry });

    const [error] = nodes(renderer, 'QueryError');
    expect(error?.props.variant).toBe('server');
    expect(error?.props.onRetry).toBe(onRetry);
    expect(nodes(renderer, 'Input')).toHaveLength(0);
    expect(nodes(renderer, 'RowFrame')).toHaveLength(0);
  });

  it('renders the empty state with an add field', () => {
    const { renderer } = renderSheet();

    const [empty] = nodes(renderer, 'EmptyState');
    expect(empty?.props.title).toBe(i18n.t('codeReviewer.repoExcludedBranches.emptyTitle'));
    expect(nodes(renderer, 'RowFrame')).toHaveLength(0);
    expect(nodes(renderer, 'Input')).toHaveLength(1);
  });

  it('renders the happy state with list rows and remove controls', () => {
    const { renderer } = renderSheet({ branches: ['release', 'production'] });

    expect(nodes(renderer, 'RowFrame').map(row => row.props.title)).toEqual([
      'release',
      'production',
    ]);
    expect(nodes(renderer, 'EmptyState')).toHaveLength(0);
    expect(nodes(renderer, 'Pressable')).toHaveLength(2);
  });

  it('shows the read-only note and hides editing controls when disabled', () => {
    const { renderer } = renderSheet({ branches: ['release'], disabled: true });

    expect(nodes(renderer, 'Input')).toHaveLength(0);
    expect(nodes(renderer, 'Button')).toHaveLength(0);
    expect(nodes(renderer, 'Pressable')).toHaveLength(0);
    expect(
      nodes(renderer, 'Text').some(
        node => node.props.children === i18n.t('securityAgent.sla.permissionNote')
      )
    ).toBe(true);
  });
});

describe('RepositoryExcludedBranchesSheet editing', () => {
  it('adds, removes and saves the per-repository branch draft', () => {
    const { renderer, onSave } = renderSheet({ branches: ['release'] });

    act(() => {
      (input(renderer).props.onChangeText as (value: string) => void)('  develop  ');
    });
    expect(addButton(renderer).props.disabled).toBe(false);
    act(() => {
      (addButton(renderer).props.onPress as () => void)();
    });
    expect(nodes(renderer, 'RowFrame').map(row => row.props.title)).toEqual(['release', 'develop']);
    expect(state.inputClearCalls).toBe(1);
    expect(addButton(renderer).props.disabled).toBe(true);

    act(() => {
      (removeControl(renderer, 'release').props.onPress as () => void)();
    });
    expect(nodes(renderer, 'RowFrame').map(row => row.props.title)).toEqual(['develop']);

    const onDone = nodes(renderer, 'SheetHeader')[0]?.props.onDone as (() => void) | undefined;
    act(() => {
      onDone?.();
    });
    expect(onSave).toHaveBeenCalledWith(['develop']);
  });

  it('cancels without saving', () => {
    const { renderer, onSave, onClose } = renderSheet({ branches: ['release'] });

    const onCancel = nodes(renderer, 'SheetHeader')[0]?.props.onCancel as (() => void) | undefined;
    act(() => {
      onCancel?.();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('rejects invalid names, keeps the text and announces the inline error', () => {
    const { renderer, onSave } = renderSheet();
    state.inputClearCalls = 0;

    act(() => {
      (input(renderer).props.onChangeText as (value: string) => void)('bad branch');
    });
    act(() => {
      (addButton(renderer).props.onPress as () => void)();
    });

    expect(nodes(renderer, 'RowFrame')).toHaveLength(0);
    expect(state.inputClearCalls).toBe(0);
    expect(statusMessage(renderer)).toBe(i18n.t('codeReviewer.excludedBranches.invalid'));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('treats a duplicate as a silent clear without adding another row', () => {
    const { renderer } = renderSheet({ branches: ['release'] });
    state.inputClearCalls = 0;

    act(() => {
      (input(renderer).props.onChangeText as (value: string) => void)(' release ');
    });
    act(() => {
      (addButton(renderer).props.onPress as () => void)();
    });

    expect(nodes(renderer, 'RowFrame').map(row => row.props.title)).toEqual(['release']);
    expect(state.inputClearCalls).toBe(1);
    expect(statusMessage(renderer)).toBeNull();
  });

  it('shows the per-repository limit message when the list is full', () => {
    const branches = Array.from({ length: 100 }, (_, index) => `b${index}`);
    const { renderer } = renderSheet({ branches });

    act(() => {
      (input(renderer).props.onChangeText as (value: string) => void)('another');
    });
    act(() => {
      (addButton(renderer).props.onPress as () => void)();
    });

    expect(statusMessage(renderer)).toBe(
      i18n.t('codeReviewer.repoExcludedBranches.limit', { max: 100 })
    );
  });
});

describe('RepositoryExcludedBranchesSection', () => {
  it('lists every selected repository with its exact-typed skipped-branch count and opens it', () => {
    const onOpen = vi.fn<(repository: { id: number | string; fullName: string }) => void>();
    const repositories = [
      { id: 17, fullName: 'acme/numeric' },
      { id: '17', fullName: 'acme/string' },
    ];
    const entries = [
      { repositoryId: 17, repoFullName: 'acme/numeric', branches: ['release'] },
      { repositoryId: '17', repoFullName: 'acme/string', branches: ['release', 'production'] },
    ];
    const renderer = renderComponent(
      createElement(RepositoryExcludedBranchesSection, {
        repositories,
        entries,
        onOpen,
      })
    );

    const rows = nodes(renderer, 'RowFrame');
    expect(rows.map(row => row.props.title)).toEqual(['acme/numeric', 'acme/string']);
    const subtitles = rows.map(row => (row.props as { subtitle: { text: string } }).subtitle.text);
    expect(subtitles).toEqual([
      i18n.t('codeReviewer.excludedBranches.count', { count: 1, displayCount: 1 }),
      i18n.t('codeReviewer.excludedBranches.count', { count: 2, displayCount: 2 }),
    ]);

    const secondRow = rows[1];
    if (!secondRow) {
      throw new Error('second row not rendered');
    }
    act(() => {
      (secondRow.props.onPress as () => void)();
    });
    expect(onOpen).toHaveBeenCalledWith({ id: '17', fullName: 'acme/string' });
  });

  it('renders nothing when no repositories are selected', () => {
    const renderer = renderComponent(
      createElement(RepositoryExcludedBranchesSection, {
        repositories: [],
        entries: [],
        onOpen: vi.fn<() => void>(),
      })
    );

    expect(nodes(renderer, 'Section')).toHaveLength(0);
  });
});
