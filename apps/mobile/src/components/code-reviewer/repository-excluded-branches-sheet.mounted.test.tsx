/* eslint-disable max-lines -- one mounted suite covers the section, editor and picker sheet contracts */
import { type ComponentProps, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type ConfigPatch } from '@/lib/code-reviewer-config';
import {
  repositoryExcludedBranchesHandlers,
  type RepositoryExclusionTarget,
} from '@/lib/code-reviewer-excluded-branches';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import {
  RepositoryExcludedBranches,
  RepositoryExcludedBranchesSheet,
  RepositoryExclusionPickerSheet,
} from './repository-excluded-branches-sheet';

const state = vi.hoisted(() => ({
  inputClearCalls: 0,
}));

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
vi.mock('@shopify/flash-list', () => ({ FlashList: 'FlashList' }));
vi.mock('@/components/code-reviewer/repository-search-field', () => ({
  RepositorySearchField: 'RepositorySearchField',
}));
vi.mock('@/components/agents/session-page-sheet', async () => {
  const { createElement } = await import('react');
  return {
    SessionPageSheet: (props: { visible?: boolean; children?: ReactNode }) =>
      createElement('SessionPageSheet', { visible: props.visible }, props.children),
  };
});
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/section', async () => {
  const { createElement } = await import('react');
  return {
    Section: (props: { children?: ReactNode }) => createElement('Section', null, props.children),
  };
});
vi.mock('@/components/ui/row-group', async () => {
  const { createElement } = await import('react');
  return {
    RowGroup: (props: { children?: ReactNode }) => createElement('RowGroup', null, props.children),
  };
});
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/icons', () => ({ GitBranch: 'GitBranch', SearchX: 'SearchX', X: 'X' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#000000' }),
}));
vi.mock('@/lib/a11y/tap-target', () => ({
  COMPACT_CONTROL_BOX_CLASS: 'h-[32px] w-[32px] items-center justify-center',
  COMPACT_CONTROL_HIT_SLOP_DP: 8,
  TOUCH_TARGET_CLASS: 'min-h-[44px]',
}));
vi.mock('@/components/ui/row-frame', async () => {
  const { createElement } = await import('react');
  return {
    RowFrame: (props: {
      title?: string;
      subtitle?: { text: string };
      trailing?: { node?: ReactNode };
      onPress?: () => void;
      accessibilityLabel?: string;
      disabled?: boolean;
    }) =>
      createElement(
        'RowFrame',
        {
          title: props.title,
          subtitle: props.subtitle,
          onPress: props.onPress,
          accessibilityLabel: props.accessibilityLabel,
          disabled: props.disabled,
        },
        props.trailing?.node ?? null
      ),
  };
});
vi.mock('@/components/ui/input', async () => {
  const { createElement, forwardRef, useImperativeHandle } = await import('react');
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
        return createElement('Input', props);
      }
    ),
  };
});

const REPOSITORY: RepositoryExclusionTarget = { id: 17, fullName: 'acme/api' };
const OTHER_REPOSITORY: RepositoryExclusionTarget = { id: '17', fullName: 'acme/string' };
const SAMPLE_ENTRIES = [
  { repositoryId: 17, repoFullName: 'acme/api', branches: ['release'] },
  { repositoryId: '17', repoFullName: 'acme/string', branches: ['develop'] },
];

type Mounted = Awaited<ReturnType<typeof renderWithProviders>>;

function nodes(renderer: Mounted['renderer'], type: string) {
  return renderer.root.findAll(node => String(node.type) === type);
}

function input(renderer: Mounted['renderer']) {
  const found = nodes(renderer, 'Input')[0];
  if (!found) {
    throw new Error('Input not rendered');
  }
  return found;
}

function addButton(renderer: Mounted['renderer']) {
  const found = nodes(renderer, 'Button')[0];
  if (!found) {
    throw new Error('Add button not rendered');
  }
  return found;
}

function statusMessage(renderer: Mounted['renderer']) {
  return nodes(renderer, 'AccessibleStatus')[0]?.props.message ?? null;
}

function removeControl(renderer: Mounted['renderer'], branch: string) {
  const found = nodes(renderer, 'Pressable').find(
    node =>
      node.props.accessibilityLabel === i18n.t('codeReviewer.excludedBranches.remove', { branch })
  );
  if (!found) {
    throw new Error(`remove control for ${branch} not rendered`);
  }
  return found;
}

function typeBranch(renderer: Mounted['renderer'], value: string) {
  act(() => {
    (input(renderer).props.onChangeText as (value: string) => void)(value);
  });
}

function pressAdd(renderer: Mounted['renderer']) {
  act(() => {
    (addButton(renderer).props.onPress as () => void)();
  });
}

function mountSheet({
  entries = SAMPLE_ENTRIES,
  repository = REPOSITORY,
  repositoryEntryCount = entries.length,
  disabled = false,
}: {
  entries?: typeof SAMPLE_ENTRIES;
  repository?: RepositoryExclusionTarget;
  repositoryEntryCount?: number;
  disabled?: boolean;
} = {}) {
  const saves: ConfigPatch[] = [];
  const handlers = repositoryExcludedBranchesHandlers(entries, patch => {
    saves.push(patch);
  });
  const branches = entries.find(entry => entry.repositoryId === repository.id)?.branches ?? [];
  const props: ComponentProps<typeof RepositoryExcludedBranchesSheet> = {
    visible: true,
    repository,
    branches,
    repositoryEntryCount,
    disabled,
    onAdd: branch => {
      handlers.add(repository.id, repository.fullName, branch);
    },
    onRemove: branch => {
      handlers.remove(repository.id, repository.fullName, branch);
    },
    onClose: () => undefined,
  };
  return { props, saves };
}

beforeEach(() => {
  state.inputClearCalls = 0;
});

describe('RepositoryExcludedBranchesSheet', () => {
  it('adds a trimmed branch through the repository-scoped handler', async () => {
    const { props, saves } = mountSheet({ repository: OTHER_REPOSITORY });
    const { renderer, unmount } = await renderWithProviders(
      <RepositoryExcludedBranchesSheet {...props} />
    );

    typeBranch(renderer, '  hotfix  ');
    pressAdd(renderer);

    expect(saves).toEqual([
      {
        repositoryExcludedBaseBranches: [
          SAMPLE_ENTRIES[0],
          {
            repositoryId: '17',
            repoFullName: 'acme/string',
            branches: ['develop', 'hotfix'],
          },
        ],
      },
    ]);
    expect(state.inputClearCalls).toBe(1);
    unmount();
  });

  it('drops the repository entry when its last branch is removed', async () => {
    const { props, saves } = mountSheet();
    const { renderer, unmount } = await renderWithProviders(
      <RepositoryExcludedBranchesSheet {...props} />
    );

    act(() => {
      (removeControl(renderer, 'release').props.onPress as () => void)();
    });

    expect(saves).toEqual([
      {
        repositoryExcludedBaseBranches: [SAMPLE_ENTRIES[1]],
      },
    ]);
    unmount();
  });

  it('enforces the 1000 repository-entry cap when the repository has no entry yet', async () => {
    const { props, saves } = mountSheet({
      repository: REPOSITORY,
      entries: [],
      repositoryEntryCount: 1000,
    });
    const { renderer, unmount } = await renderWithProviders(
      <RepositoryExcludedBranchesSheet {...props} />
    );

    typeBranch(renderer, 'release');
    pressAdd(renderer);

    expect(saves).toEqual([]);
    expect(statusMessage(renderer)).toBe(
      i18n.t('codeReviewer.excludedBranches.repoLimit', { max: 1000 })
    );
    unmount();
  });

  it('shows the repository-scoped hint and empty state', async () => {
    const { props } = mountSheet({ repository: REPOSITORY, entries: [], repositoryEntryCount: 0 });
    const { renderer, unmount } = await renderWithProviders(
      <RepositoryExcludedBranchesSheet {...props} />
    );

    expect(
      nodes(renderer, 'Text').some(
        node => node.props.children === i18n.t('codeReviewer.excludedBranches.repoHint')
      )
    ).toBe(true);
    expect(nodes(renderer, 'EmptyState')[0]?.props.title).toBe(
      i18n.t('codeReviewer.excludedBranches.emptyTitle')
    );
    expect(nodes(renderer, 'SheetHeader')[0]?.props.eyebrow).toBe('acme/api');
    unmount();
  });

  it('hides editing controls and shows the permission note when read-only', async () => {
    const { props } = mountSheet({ disabled: true });
    const { renderer, unmount } = await renderWithProviders(
      <RepositoryExcludedBranchesSheet {...props} />
    );

    expect(nodes(renderer, 'Input')).toHaveLength(0);
    expect(nodes(renderer, 'Button')).toHaveLength(0);
    expect(
      nodes(renderer, 'Text').some(
        node => node.props.children === i18n.t('securityAgent.sla.permissionNote')
      )
    ).toBe(true);
    unmount();
  });
});

describe('RepositoryExcludedBranches section', () => {
  it('offers the add-repository row when picking a repository is available', async () => {
    const picked = vi.fn<() => void>();
    const { renderer, unmount } = await renderWithProviders(
      <RepositoryExcludedBranches
        repositories={[]}
        entries={[]}
        disabled={false}
        onOpen={vi.fn<(repository: RepositoryExclusionTarget) => void>()}
        onPickRepository={picked}
      />
    );

    const rows = nodes(renderer, 'RowFrame');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.props.title).toBe(i18n.t('codeReviewer.excludedBranches.addRepository'));
    act(() => {
      (rows[0]?.props.onPress as (() => void) | undefined)?.();
    });
    expect(picked).toHaveBeenCalledTimes(1);
    unmount();
  });
  it('lists repositories and saved entries with exact typed ids and opens a row', async () => {
    const opened: RepositoryExclusionTarget[] = [];
    const { renderer, unmount } = await renderWithProviders(
      <RepositoryExcludedBranches
        repositories={[REPOSITORY, OTHER_REPOSITORY]}
        entries={SAMPLE_ENTRIES}
        disabled={false}
        onOpen={repository => {
          opened.push(repository);
        }}
      />
    );

    const rows = nodes(renderer, 'RowFrame');
    expect(rows.map(row => row.props.title)).toEqual(['acme/api', 'acme/string']);
    expect(rows[0]?.props.subtitle).toEqual({ text: '1 branch', numberOfLines: 1 });
    expect(rows[1]?.props.subtitle).toEqual({ text: '1 branch', numberOfLines: 1 });

    act(() => {
      (rows[1]?.props.onPress as (() => void) | undefined)?.();
    });
    expect(opened).toEqual([OTHER_REPOSITORY]);
    unmount();
  });
});

describe('RepositoryExclusionPickerSheet', () => {
  it('passes the repository snapshot to the virtualized list and reports a selection', async () => {
    const onSelect = vi.fn<(repository: RepositoryExclusionTarget) => void>();
    const { renderer, unmount } = await renderWithProviders(
      <RepositoryExclusionPickerSheet
        visible
        repositories={[REPOSITORY, OTHER_REPOSITORY]}
        onSelect={onSelect}
        onClose={vi.fn<() => void>()}
      />
    );

    const listProps = nodes(renderer, 'FlashList')[0]?.props as
      | {
          data?: RepositoryExclusionTarget[];
          renderItem?: (info: {
            item: RepositoryExclusionTarget | undefined;
            index: number;
          }) => { props: { onPress: () => void } } | null;
        }
      | undefined;
    expect(listProps?.data).toEqual([REPOSITORY, OTHER_REPOSITORY]);
    const row = listProps?.renderItem?.({
      item: OTHER_REPOSITORY,
      index: 1,
    });
    act(() => {
      row?.props.onPress();
    });
    expect(onSelect).toHaveBeenCalledWith(OTHER_REPOSITORY);
    unmount();
  });
});
