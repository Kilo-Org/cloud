import { createElement, type ReactNode, type Ref, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { foldForSearch } from '@/i18n/fold-for-search';
import { act } from '@/test/renderer';
import { renderWithProviders, type RenderWithProvidersResult } from '@/test/render-with-providers';

import { type RepositoryRow, RepositoryRowsList } from './repository-rows-list';

vi.mock('@/i18n/fold-for-search', async importOriginal => {
  const actual = await importOriginal<{ foldForSearch: typeof foldForSearch }>();
  return {
    ...actual,
    foldForSearch: vi.fn(actual.foldForSearch),
  };
});

const foldForSearchSpy = vi.mocked(foldForSearch);

const ROWS: RepositoryRow[] = [
  { id: 1, fullName: 'kilo-org/cloud' },
  { id: 2, fullName: 'kilo-org/cloud-tools' },
  { id: 3, fullName: 'acme/widgets' },
];

const harness = vi.hoisted(() => ({
  rowRenders: new Map<string, number>(),
  flashProps: undefined as
    | {
        renderItem?: unknown;
        keyExtractor?: unknown;
      }
    | undefined,
}));

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  useColorScheme: () => 'light',
  View: 'View',
}));
vi.mock('@/components/ui/input', () => ({ Input: 'TextInput' }));
vi.mock('@/components/ui/icons', () => ({ Search: 'Search', SearchX: 'SearchX', X: 'X' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/repo-toggle-row', async () => {
  const { createElement: create } = await import('react');
  return {
    RepoToggleRow: (props: { repo: RepositoryRow; selected: boolean }) => {
      const key = String(props.repo.id);
      harness.rowRenders.set(key, (harness.rowRenders.get(key) ?? 0) + 1);
      return create('RepoToggleRow', props);
    },
  };
});
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@shopify/flash-list', async () => {
  // `vi.mock` factories run before the file's imports bind.
  const { createElement: create, forwardRef, useImperativeHandle } = await import('react');
  return {
    FlashList: forwardRef(function FlashListStub(
      props: {
        data?: RepositoryRow[];
        renderItem: (info: { item: RepositoryRow; index: number }) => ReactNode;
        keyExtractor?: (item: RepositoryRow | undefined, index: number) => string;
        ListHeaderComponent?: ReactNode;
        ListFooterComponent?: ReactNode;
      },
      ref: Ref<unknown>
    ) {
      // The list resets its offset when the query changes.
      useImperativeHandle(ref, () => ({ scrollToOffset: () => undefined }), []);
      harness.flashProps = props;
      return create(
        'FlashList',
        props,
        props.ListHeaderComponent,
        (props.data ?? []).map((item, index) =>
          create('ReviewRow', { key: index }, props.renderItem({ item, index }))
        ),
        props.ListFooterComponent
      );
    }),
  };
});

/** Lets a test flip the prop the screen derives, without remounting the list. */
const controls: { setSearchable: (next: boolean) => void } = {
  setSearchable: () => undefined,
};

function Harness({ initialSearchable = true }: Readonly<{ initialSearchable?: boolean }>) {
  const [searchable, setSearchable] = useState(initialSearchable);
  controls.setSearchable = setSearchable;
  return (
    <RepositoryRowsList
      repositories={ROWS}
      selectedIds={[]}
      disabled={false}
      onToggle={() => undefined}
      searchable={searchable}
      header={null}
      headerGapClass="pb-2"
      style={{}}
      onLayout={() => undefined}
    />
  );
}

function rowNames(renderer: RenderWithProvidersResult['renderer']): string[] {
  return renderer.root
    .findAll(node => String(node.type) === 'RepoToggleRow')
    .map(node => {
      // The row stub is a host node, so the test renderer exposes its props
      // untyped; this suite renders the real row component's props.
      const { repo } = node.props as { repo: { fullName: string } };
      return repo.fullName;
    });
}

function typeQuery(renderer: RenderWithProvidersResult['renderer'], query: string): void {
  const input = renderer.root.findByType('TextInput');
  act(() => {
    (input.props.onChangeText as (text: string) => void)(query);
  });
}

const selectionControls: {
  setSelectedIds: (ids: readonly (number | string)[]) => void;
  setRepositories: (repositories: RepositoryRow[]) => void;
} = {
  setSelectedIds: () => undefined,
  setRepositories: () => undefined,
};

function SelectionHarness({
  initialSelectedIds = [],
  initialRepositories = ROWS,
}: Readonly<{
  initialSelectedIds?: readonly (number | string)[];
  initialRepositories?: RepositoryRow[];
}>) {
  const [selectedIds, setSelectedIds] = useState<readonly (number | string)[]>(initialSelectedIds);
  const [repositories, setRepositories] = useState(initialRepositories);
  selectionControls.setSelectedIds = setSelectedIds;
  selectionControls.setRepositories = setRepositories;
  return (
    <RepositoryRowsList
      repositories={repositories}
      selectedIds={selectedIds}
      disabled={false}
      onToggle={id => {
        setSelectedIds(previous =>
          previous.includes(id) ? previous.filter(existing => existing !== id) : [...previous, id]
        );
      }}
      searchable
      header={null}
      headerGapClass="pb-2"
      style={{}}
      onLayout={() => undefined}
    />
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  harness.rowRenders.clear();
  harness.flashProps = undefined;
  selectionControls.setSelectedIds = () => undefined;
  selectionControls.setRepositories = () => undefined;
});

describe('RepositoryRowsList search', () => {
  it('narrows the rows to the query and restores them on clear', async () => {
    const { renderer, unmount } = await renderWithProviders(createElement(Harness));
    expect(rowNames(renderer)).toEqual(['kilo-org/cloud', 'kilo-org/cloud-tools', 'acme/widgets']);

    typeQuery(renderer, 'CLOUD');
    expect(rowNames(renderer)).toEqual(['kilo-org/cloud', 'kilo-org/cloud-tools']);

    typeQuery(renderer, '');
    expect(rowNames(renderer)).toEqual(['kilo-org/cloud', 'kilo-org/cloud-tools', 'acme/widgets']);
    unmount();
  });

  it('drops the query when the field is not shown, so the list cannot come back filtered', async () => {
    const { renderer, unmount } = await renderWithProviders(createElement(Harness));
    typeQuery(renderer, 'widgets');
    expect(rowNames(renderer)).toEqual(['acme/widgets']);

    act(() => {
      controls.setSearchable(false);
    });
    expect(renderer.root.findAll(node => String(node.type) === 'TextInput')).toHaveLength(0);

    act(() => {
      controls.setSearchable(true);
    });
    expect(rowNames(renderer)).toEqual(['kilo-org/cloud', 'kilo-org/cloud-tools', 'acme/widgets']);
    unmount();
  });

  it('folds each repository once per snapshot and only the query on search updates', async () => {
    const { renderer, unmount } = await renderWithProviders(createElement(Harness));
    foldForSearchSpy.mockClear();

    typeQuery(renderer, 'CLÖUD');

    expect(rowNames(renderer)).toEqual(['kilo-org/cloud', 'kilo-org/cloud-tools']);
    expect(foldForSearchSpy).toHaveBeenCalledTimes(1);
    expect(foldForSearchSpy).toHaveBeenCalledWith('CLÖUD');
    unmount();
  });
});

describe('RepositoryRowsList selection', () => {
  it('reads selection from a set without scanning the selected ids array', async () => {
    const includes = vi.fn((id: number) => id === 1);
    const selectedIds = [1];
    Object.defineProperty(selectedIds, 'includes', { value: includes });
    const { renderer, unmount } = await renderWithProviders(
      createElement(RepositoryRowsList, {
        repositories: ROWS,
        selectedIds,
        disabled: false,
        onToggle: () => undefined,
        searchable: false,
        header: null,
        headerGapClass: 'pb-2',
        style: {},
        onLayout: () => undefined,
      })
    );

    const rows = renderer.root.findAll(node => String(node.type) === 'RepoToggleRow');
    expect(rows.map(row => (row.props as { selected: boolean }).selected)).toEqual([
      true,
      false,
      false,
    ]);
    expect(includes).not.toHaveBeenCalled();
    unmount();
  });
});

describe('RepositoryRowsList selection work', () => {
  it('re-renders only the toggled row and keeps the list callbacks stable', async () => {
    const { renderer, unmount } = await renderWithProviders(createElement(SelectionHarness));
    expect(Object.fromEntries(harness.rowRenders)).toEqual({ '1': 1, '2': 1, '3': 1 });
    const callbacks = harness.flashProps;

    const row = renderer.root.findAll(node => String(node.type) === 'RepoToggleRow')[1];
    const onPress = row?.props.onPress as (() => void) | undefined;
    if (!onPress) {
      throw new Error('expected the repository row to handle presses');
    }
    act(() => {
      onPress();
    });
    expect(
      renderer.root
        .findAll(node => String(node.type) === 'RepoToggleRow')
        .map(node => (node.props as { selected: boolean }).selected)
    ).toEqual([false, true, false]);
    expect(Object.fromEntries(harness.rowRenders)).toEqual({ '1': 1, '2': 2, '3': 1 });
    expect(harness.flashProps?.renderItem).toBe(callbacks?.renderItem);
    expect(harness.flashProps?.keyExtractor).toBe(callbacks?.keyExtractor);
    unmount();
  });

  it('reconciles external selection changes and rollbacks to the changed rows only', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(SelectionHarness, { initialSelectedIds: [1] })
    );
    expect(Object.fromEntries(harness.rowRenders)).toEqual({ '1': 1, '2': 1, '3': 1 });

    act(() => {
      selectionControls.setSelectedIds([2]);
    });
    expect(Object.fromEntries(harness.rowRenders)).toEqual({ '1': 2, '2': 2, '3': 1 });

    act(() => {
      selectionControls.setSelectedIds([1]);
    });
    expect(Object.fromEntries(harness.rowRenders)).toEqual({ '1': 3, '2': 3, '3': 1 });
    expect(
      renderer.root
        .findAll(node => String(node.type) === 'RepoToggleRow')
        .map(node => (node.props as { selected: boolean }).selected)
    ).toEqual([true, false, false]);
    unmount();
  });

  it('re-subscribes a recycled cell to its new repository id', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(SelectionHarness, { initialSelectedIds: [1] })
    );
    act(() => {
      selectionControls.setRepositories([
        { id: 4, fullName: 'acme/recycled' },
        { id: 2, fullName: 'kilo-org/cloud-tools' },
      ]);
    });
    expect(harness.rowRenders.get('4')).toBe(1);
    const recycledCount = harness.rowRenders.get('4');

    // Removing id 1 must not reach the cell that replaced it.
    act(() => {
      selectionControls.setSelectedIds([]);
    });
    expect(harness.rowRenders.get('4')).toBe(recycledCount);

    const recycled = renderer.root.findAll(node => String(node.type) === 'RepoToggleRow')[0];
    const recycledOnPress = recycled?.props.onPress as (() => void) | undefined;
    if (!recycledOnPress) {
      throw new Error('expected the recycled repository row to handle presses');
    }
    act(() => {
      recycledOnPress();
    });
    expect(
      renderer.root
        .findAll(node => String(node.type) === 'RepoToggleRow')
        .map(node => (node.props as { selected: boolean }).selected)
    ).toEqual([true, false]);
    unmount();
  });

  it('keeps a selected row selected when search hides and re-shows it', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(SelectionHarness, { initialSelectedIds: [3] })
    );
    typeQuery(renderer, 'widgets');
    expect(
      renderer.root
        .findAll(node => String(node.type) === 'RepoToggleRow')
        .map(node => (node.props as { selected: boolean }).selected)
    ).toEqual([true]);

    typeQuery(renderer, '');
    expect(
      renderer.root
        .findAll(node => String(node.type) === 'RepoToggleRow')
        .map(node => (node.props as { selected: boolean }).selected)
    ).toEqual([false, false, true]);
    unmount();
  });
});

describe('RepositoryRowsList footer', () => {
  it('keeps a full-bleed footer at the page gutter', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(RepositoryRowsList, {
        repositories: ROWS,
        selectedIds: [],
        disabled: false,
        onToggle: () => undefined,
        searchable: false,
        header: null,
        headerGapClass: 'pb-2',
        footer: createElement('FooterStub'),
        style: {},
        onLayout: () => undefined,
      })
    );

    // The rows are full-bleed and the screen's footer content carries no
    // padding of its own, so the list gives it the page gutter.
    const footer = renderer.root.findByType('FooterStub');
    expect(footer.parent?.props.className).toBe('px-4');
    unmount();
  });
});
