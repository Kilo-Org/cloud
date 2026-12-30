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

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  useColorScheme: () => 'light',
  View: 'View',
}));
vi.mock('@/components/ui/input', () => ({ Input: 'TextInput' }));
vi.mock('@/components/ui/icons', () => ({ Search: 'Search', SearchX: 'SearchX', X: 'X' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/repo-toggle-row', () => ({ RepoToggleRow: 'RepoToggleRow' }));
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
        ListHeaderComponent?: ReactNode;
        ListFooterComponent?: ReactNode;
      },
      ref: Ref<unknown>
    ) {
      // The list resets its offset when the query changes.
      useImperativeHandle(ref, () => ({ scrollToOffset: () => undefined }), []);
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

beforeEach(() => {
  vi.clearAllMocks();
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
