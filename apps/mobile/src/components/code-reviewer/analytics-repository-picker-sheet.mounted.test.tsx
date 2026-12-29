import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { act, TestRenderer } from '@/test/renderer';

import { AnalyticsRepositoryPickerSheet } from './analytics-repository-picker-sheet';

const pickerList = vi.hoisted(() => ({ dismiss: vi.fn<() => void>() }));
const listHandle = vi.hoisted(() => ({ scrollToOffset: vi.fn() }));
const fontScale = vi.hoisted(() => ({ current: 1 }));

vi.mock('@shopify/flash-list', async () => {
  // `vi.mock` factories are hoisted above this file's imports, so `react` has
  // to be loaded from inside the factory rather than at the top of the module.
  const React = await import('react');
  type Row = {
    key: string;
    label: string;
    repository: string | undefined;
    accessibleName?: string;
  };
  type ListProps = {
    data?: readonly Row[];
    renderItem?: (info: { item: Row; index: number }) => React.ReactNode;
    keyExtractor?: (item: Row, index: number) => string;
  };
  return {
    FlashList: React.forwardRef(function FlashListMock(listProps: ListProps, ref) {
      React.useImperativeHandle(ref, () => ({ scrollToOffset: listHandle.scrollToOffset }));
      const rows = (listProps.data ?? []).map((item, index) =>
        React.createElement(
          React.Fragment,
          {
            key: listProps.keyExtractor ? listProps.keyExtractor(item, index) : String(index),
          },
          listProps.renderItem ? listProps.renderItem({ item, index }) : null
        )
      );
      return React.createElement('FlashList', listProps, ...rows);
    }),
  };
});

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  View: 'View',
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/search-field', () => ({ SearchField: 'SearchField' }));
vi.mock('@/lib/font-scale/system-font-scale-context', () => ({
  useLiveFontScale: () => fontScale.current,
}));
vi.mock('@/components/ui/row-group', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/components/ui/row-group');
  return { ...actual, RowGroupItem: 'RowGroupItem' };
});
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/icons', () => ({ GitBranch: 'GitBranch', SearchX: 'SearchX' }));
vi.mock('@/lib/picker-list', () => ({
  SEARCHABLE_PICKER_LIST_PROPS: {
    keyboardShouldPersistTaps: 'always',
    keyboardDismissMode: 'on-drag',
  },
  dismissSearchPickerKeyboard: pickerList.dismiss,
}));

const REPOSITORIES = ['acme/web', 'acme/api', 'acme/café'] as const;

type SheetProps = {
  visible: boolean;
  repositoryOptions: readonly string[];
  selected: string | undefined;
  onSelect: (repository: string | undefined) => void;
  onClose: () => void;
};

function renderSheet(overrides: Partial<SheetProps> = {}) {
  const props: SheetProps = {
    visible: true,
    repositoryOptions: REPOSITORIES,
    selected: undefined,
    onSelect: vi.fn<(repository: string | undefined) => void>(),
    onClose: vi.fn<() => void>(),
    ...overrides,
  };
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(AnalyticsRepositoryPickerSheet, props));
  });
  if (!ref.current) {
    throw new Error('repository filter sheet did not render');
  }
  return { renderer: ref.current, props };
}

const type = (name: string) => (node: { type: unknown }) => Object.is(node.type, name);

function byType(root: TestRenderer.ReactTestInstance, name: string) {
  return root.findAll(type(name));
}

function choiceRowLabel(row: TestRenderer.ReactTestInstance) {
  const text = byType(row, 'Text')[0];
  return (text?.props.children ?? row.props.label) as string | undefined;
}

afterEach(() => {
  pickerList.dismiss.mockReset();
  listHandle.scrollToOffset.mockReset();
  fontScale.current = 1;
});

describe('AnalyticsRepositoryPickerSheet', () => {
  it('renders as a content-sized sheet with the close header and search field', () => {
    const { renderer } = renderSheet();
    const sheet = byType(renderer.root, 'Sheet')[0];
    expect(sheet?.props.visible).toBe(true);
    expect(sheet?.props.snapPoints).toBeUndefined();
    expect(sheet?.props.dismissGestures).toBe(false);

    const header = byType(renderer.root, 'SheetHeader')[0];
    expect(header?.props).toMatchObject({
      title: 'Repository',
      variant: 'close',
      topInset: 'never',
      underHandle: true,
    });

    const search = byType(renderer.root, 'SearchField')[0];
    expect(search?.props).toMatchObject({
      accessibilityLabel: 'Search repositories',
      placeholder: 'Search repositories...',
      hasText: false,
    });

    act(() => {
      renderer.unmount();
    });
  });

  it('lists All repositories and each repository in grouped cells with a bounded list', () => {
    const { renderer } = renderSheet({ selected: 'acme/api' });
    const rows = byType(renderer.root, 'ChoiceRow');
    expect(rows.map(row => choiceRowLabel(row))).toEqual([
      'All repositories',
      'acme/web',
      'acme/api',
      'acme/café',
    ]);
    expect(rows[0]?.props.selected).toBe(false);
    expect(rows[2]?.props.selected).toBe(true);
    expect(rows[2]?.props.accessibleName).toBe('Repository: acme/api');
    const label = rows[2] ? byType(rows[2], 'Text')[0] : undefined;
    expect(label?.props).toMatchObject({ numberOfLines: 1, ellipsizeMode: 'middle' });

    const cells = byType(renderer.root, 'RowGroupItem');
    expect(cells.map(cell => cell.props.position)).toEqual(['only', 'first', 'middle', 'last']);

    const list = byType(renderer.root, 'FlashList')[0];
    expect(list?.props).toMatchObject({
      keyboardShouldPersistTaps: 'always',
      keyboardDismissMode: 'on-drag',
    });
    const style = list?.props.style as { height?: number; flex?: number };
    expect(style.flex).toBe(0);
    expect(style.height).toBeGreaterThan(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('filters repositories case- and diacritic-insensitively and shows the empty state on no match', () => {
    const { renderer } = renderSheet();

    const searchField = byType(renderer.root, 'SearchField')[0];
    if (!searchField) {
      throw new Error('expected the search field');
    }
    act(() => {
      (searchField.props.onChangeText as (text: string) => void)('CAFE');
    });
    expect(byType(renderer.root, 'ChoiceRow').map(row => choiceRowLabel(row))).toEqual([
      'All repositories',
      'acme/café',
    ]);
    expect(byType(renderer.root, 'SearchField')[0]?.props.hasText).toBe(true);

    act(() => {
      (searchField.props.onChangeText as (text: string) => void)('missing');
    });
    expect(byType(renderer.root, 'ChoiceRow').map(row => choiceRowLabel(row))).toEqual([
      'All repositories',
    ]);
    expect(byType(renderer.root, 'FlashList')).toHaveLength(0);
    expect(byType(renderer.root, 'EmptyState')[0]?.props).toMatchObject({
      icon: 'SearchX',
      placement: 'top',
      compact: true,
      title: 'No matches',
      description: 'Try a different search term.',
    });

    act(() => {
      renderer.unmount();
    });
  });

  it('selects a repository or clears back to all repositories and closes the sheet', () => {
    const { renderer, props } = renderSheet();
    const webRow = byType(renderer.root, 'ChoiceRow').find(
      row => choiceRowLabel(row) === 'acme/web'
    );
    if (!webRow) {
      throw new Error('expected the acme/web row');
    }

    act(() => {
      (webRow.props.onPress as () => void)();
    });
    expect(pickerList.dismiss).toHaveBeenCalledTimes(1);
    expect(props.onSelect).toHaveBeenCalledWith('acme/web');
    expect(props.onClose).toHaveBeenCalledTimes(1);

    const allRow = byType(renderer.root, 'ChoiceRow')[0];
    if (!allRow) {
      throw new Error('expected the all repositories row');
    }
    act(() => {
      (allRow.props.onPress as () => void)();
    });
    expect(pickerList.dismiss).toHaveBeenCalledTimes(2);
    expect(props.onSelect).toHaveBeenLastCalledWith(undefined);
    expect(props.onClose).toHaveBeenCalledTimes(2);

    act(() => {
      renderer.unmount();
    });
  });

  it('clears the search query once the dismissed sheet reports dismissal', () => {
    const { renderer } = renderSheet();

    const searchField = byType(renderer.root, 'SearchField')[0];
    if (!searchField) {
      throw new Error('expected the search field');
    }
    act(() => {
      (searchField.props.onChangeText as (text: string) => void)('web');
    });
    expect(byType(renderer.root, 'ChoiceRow').map(row => choiceRowLabel(row))).toEqual([
      'All repositories',
      'acme/web',
    ]);

    const sheet = byType(renderer.root, 'Sheet')[0];
    if (!sheet) {
      throw new Error('expected the sheet');
    }
    act(() => {
      (sheet.props.onDismiss as () => void)();
    });
    expect(byType(renderer.root, 'SearchField')[0]?.props.hasText).toBe(false);
    expect(byType(renderer.root, 'ChoiceRow')).toHaveLength(4);

    act(() => {
      renderer.unmount();
    });
  });

  it('shows the no-repositories state on a blank search and no matches only for a query', () => {
    const { renderer } = renderSheet({ repositoryOptions: [] });

    expect(byType(renderer.root, 'EmptyState')[0]?.props).toMatchObject({
      icon: 'GitBranch',
      title: 'No repositories available',
      description: 'Connect GitHub or GitLab to load repositories.',
    });

    const searchField = byType(renderer.root, 'SearchField')[0];
    if (!searchField) {
      throw new Error('expected the search field');
    }
    act(() => {
      (searchField.props.onChangeText as (text: string) => void)('missing');
    });
    expect(byType(renderer.root, 'EmptyState')[0]?.props).toMatchObject({
      icon: 'SearchX',
      title: 'No matches',
      description: 'Try a different search term.',
    });

    act(() => {
      renderer.unmount();
    });
  });

  it('scales the list estimate with the font scale and uses measured row heights', () => {
    const { renderer } = renderSheet();
    const list = byType(renderer.root, 'FlashList')[0];
    const baseHeight = (list?.props.style as { height?: number } | undefined)?.height ?? 0;

    const cells = byType(renderer.root, 'RowGroupItem');
    const firstListCell = cells[1];
    if (!firstListCell || typeof firstListCell.props.onLayout !== 'function') {
      throw new Error('expected the first list cell to report its layout');
    }
    act(() => {
      (firstListCell.props.onLayout as (event: unknown) => void)({
        nativeEvent: { layout: { height: 80 } },
      });
    });
    const measuredHeight =
      (byType(renderer.root, 'FlashList')[0]?.props.style as { height?: number } | undefined)
        ?.height ?? 0;
    expect(measuredHeight).toBeGreaterThan(baseHeight);

    act(() => {
      renderer.unmount();
    });

    fontScale.current = 2;
    const scaled = renderSheet();
    const scaledList = byType(scaled.renderer.root, 'FlashList')[0];
    const scaledHeight = (scaledList?.props.style as { height?: number } | undefined)?.height ?? 0;
    expect(scaledHeight).toBeGreaterThan(baseHeight);

    act(() => {
      scaled.renderer.unmount();
    });
  });
});
