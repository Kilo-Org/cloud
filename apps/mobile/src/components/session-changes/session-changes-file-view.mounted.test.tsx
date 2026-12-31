// Review comment taps resolve a row's anchor through the same line-number rule
// the gutter draws: deleted rows keep their old number on the deletions side,
// and added/context rows use the new number on the additions side.

import { type ComponentProps, createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, expect, it, vi } from 'vitest';

import { parsePatch } from '@/lib/pr-review/diff/parse-patch';
import type * as ParsePatchModule from '@/lib/pr-review/diff/parse-patch';

import { SessionChangesFileView } from './session-changes-file-view';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  View: 'View',
  useWindowDimensions: () => ({ width: 390, height: 800, fontScale: 1 }),
}));
vi.mock('@shopify/flash-list', () => ({ FlashList: 'FlashList' }));
vi.mock('@/components/agents/rows-refresh-control', () => ({
  RowsRefreshControl: 'RowsRefreshControl',
}));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/icons', () => ({ FileDiff: 'FileDiff' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/pr-review/diff/diff-font-metrics', () => ({
  DiffFontMetricsContext: { Provider: 'Provider' },
  useBoundedDiffFontMetrics: () => ({ rowMinHeight: 20 }),
}));
vi.mock('@/components/pr-review/diff/diff-line', () => ({ DiffLine: 'DiffLine' }));
vi.mock('@/components/pr-review/diff/pr-diff-hunk-rows', () => ({
  HunkHeaderRow: 'HunkHeaderRow',
}));
vi.mock('@/components/pr-review/diff/pr-diff-file-list-loading', () => ({
  PrDiffFileListLoading: 'PrDiffFileListLoading',
}));
vi.mock('@/lib/pr-review/diff/highlight', () => ({ languageForPath: () => 'typescript' }));
vi.mock('@/lib/pr-review/diff/parse-patch', async importOriginal => {
  const actual = await importOriginal<typeof ParsePatchModule>();
  return { ...actual, parsePatch: vi.fn(actual.parsePatch) };
});
vi.mock('@/lib/screen-insets', () => ({ useDetailScreenBottomPadding: () => 0 }));

const PATCH = ['@@ -1,3 +1,3 @@', ' one', '-two', '+three', ' four', ''].join('\n');

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

type FileViewProps = ComponentProps<typeof SessionChangesFileView>;

function props(overrides: Partial<FileViewProps> = {}): FileViewProps {
  return {
    path: 'src/app.ts',
    patchState: { status: 'available', patch: PATCH },
    comments: [],
    isPending: false,
    isError: false,
    refreshing: false,
    onRefresh: () => undefined,
    onRetry: () => undefined,
    onTapLine: () => undefined,
    commentsDisabledReason: undefined,
    ...overrides,
  };
}

function mountFileView(overrides: Partial<FileViewProps> = {}): TestRenderer.ReactTestRenderer {
  act(() => {
    renderer = TestRenderer.create(createElement(SessionChangesFileView, props(overrides)));
  });
  const mounted = renderer;
  if (!mounted) {
    throw new Error('Session changes file view did not mount');
  }
  return mounted;
}

type LineRow = {
  kind: 'line';
  key: string;
  reviewSide: 'deletions' | 'additions';
  reviewLine: number;
  line: { type: string; text: string; oldLine?: number; newLine?: number };
};

type DiffRow = LineRow | { kind: 'hunk'; key: string; header: string };

type DiffLineElement = { props: { onTap?: () => void; isSelected?: boolean } };

type FlashListProps = {
  data: DiffRow[];
  extraData: string;
  renderItem: (info: { item: DiffRow; index: number; separators: object }) => DiffLineElement;
};

function flashListProps(mounted: TestRenderer.ReactTestRenderer): FlashListProps {
  const [list] = mounted.root.findAll(node => Object.is(node.type, 'FlashList'));
  if (!list) {
    throw new Error('Diff row list is missing');
  }
  return list.props as FlashListProps;
}

function lineRows(mounted: TestRenderer.ReactTestRenderer): LineRow[] {
  return flashListProps(mounted).data.filter((row): row is LineRow => row.kind === 'line');
}

it('keeps deleted rows on their old line number when a new number is also present', () => {
  vi.mocked(parsePatch).mockReturnValueOnce({
    isRename: false,
    hunks: [
      {
        header: '@@ -2,1 +9,1 @@',
        oldStart: 2,
        oldLines: 1,
        newStart: 9,
        newLines: 1,
        lines: [{ type: 'del', oldLine: 2, newLine: 9, text: 'two', noNewlineAtEndOfFile: false }],
      },
    ],
  });
  expect(lineRows(mountFileView())).toMatchObject([
    { reviewSide: 'deletions', reviewLine: 2, line: { type: 'del', oldLine: 2 } },
  ]);
});

it('anchors deleted rows to deletions at their old line number', () => {
  const rows = lineRows(mountFileView());
  const deleted = rows.find(row => row.line.type === 'del');
  expect(deleted).toMatchObject({
    reviewSide: 'deletions',
    reviewLine: 2,
    line: { type: 'del', oldLine: 2 },
  });
});

it('anchors added and context rows to additions using the new line number', () => {
  const rows = lineRows(mountFileView());
  expect(
    rows
      .filter(row => row.line.type !== 'del')
      .map(row => ({ type: row.line.type, side: row.reviewSide, line: row.reviewLine }))
  ).toEqual([
    { type: 'context', side: 'additions', line: 1 },
    { type: 'add', side: 'additions', line: 2 },
    { type: 'context', side: 'additions', line: 3 },
  ]);
});

it('reports the same anchor when a deleted row is tapped', () => {
  const onTapLine = vi.fn((_line: unknown): void => undefined);
  const list = flashListProps(mountFileView({ onTapLine }));
  const deleted = list.data.find(
    (row): row is LineRow => row.kind === 'line' && row.line.type === 'del'
  );
  if (!deleted) {
    throw new Error('Deleted row is missing');
  }
  const rendered = list.renderItem({ item: deleted, index: 0, separators: {} });
  if (!rendered.props.onTap) {
    throw new Error('Deleted row is not tappable');
  }
  rendered.props.onTap();
  expect(onTapLine).toHaveBeenCalledWith({ side: 'deletions', lineNumber: 2 });
});

it('parses a patch once on mount and emits no quote data when rows are tapped', () => {
  const lines = Array.from({ length: 40 }, (_, index) => ` line${index}`);
  const patch = ['@@ -1,40 +1,40 @@', ...lines, ''].join('\n');
  vi.mocked(parsePatch).mockClear();
  const onTapLine = vi.fn((_line: unknown): void => undefined);
  const mounted = mountFileView({
    patchState: { status: 'available', patch },
    onTapLine,
  });
  expect(vi.mocked(parsePatch)).toHaveBeenCalledTimes(1);
  const list = flashListProps(mounted);
  const rows = list.data.filter((row): row is LineRow => row.kind === 'line');
  expect(rows).toHaveLength(40);
  for (const [index, row] of rows.entries()) {
    const rendered = list.renderItem({ item: row, index, separators: {} });
    rendered.props.onTap?.();
  }
  expect(onTapLine).toHaveBeenCalledTimes(40);
  for (const [payload] of onTapLine.mock.calls) {
    expect(Object.keys(payload as object).sort()).toEqual(['lineNumber', 'side']);
  }
  expect(vi.mocked(parsePatch)).toHaveBeenCalledTimes(1);
});

function reviewCommentAt(side: 'deletions' | 'additions', line: number) {
  return {
    id: `comment-${side}-${line}`,
    anchor: {
      capture: {
        userId: 'user',
        organizationId: undefined,
        workspaceScope: 'workspace',
        sourceCloudAgentSessionId: 'session',
        revision: 1,
        capturedAt: '2026-01-01T00:00:00.000Z',
        comparison: { baseRef: 'main', mergeBase: 'base', head: 'head' },
      },
      path: 'src/app.ts',
      range: { side, startLine: line, endLine: line },
      quote: { source: 'saved-patch' as const, lines: [] },
    },
    text: 'note',
  };
}

it('invalidates rows when a comment moves to another line without changing the count', () => {
  const mounted = mountFileView({ comments: [reviewCommentAt('additions', 1)] });
  const before = flashListProps(mounted);
  const line1 = before.data.find(
    (row): row is LineRow => row.kind === 'line' && row.reviewLine === 1
  );
  const line3 = before.data.find(
    (row): row is LineRow => row.kind === 'line' && row.reviewLine === 3
  );
  if (!line1 || !line3) {
    throw new Error('Expected context rows on lines 1 and 3');
  }
  expect(before.renderItem({ item: line1, index: 0, separators: {} }).props.isSelected).toBe(true);
  expect(before.renderItem({ item: line3, index: 0, separators: {} }).props.isSelected).toBe(false);

  act(() => {
    mounted.update(
      createElement(SessionChangesFileView, props({ comments: [reviewCommentAt('additions', 3)] }))
    );
  });
  const after = flashListProps(mounted);
  expect(after.extraData).not.toBe(before.extraData);
  expect(after.renderItem({ item: line1, index: 0, separators: {} }).props.isSelected).toBe(false);
  expect(after.renderItem({ item: line3, index: 0, separators: {} }).props.isSelected).toBe(true);
});

it('keeps the invalidation key stable when comments reorder without moving anchors', () => {
  const first = reviewCommentAt('additions', 1);
  const second = reviewCommentAt('additions', 3);
  const mounted = mountFileView({ comments: [first, second] });
  const before = flashListProps(mounted).extraData;
  act(() => {
    mounted.update(createElement(SessionChangesFileView, props({ comments: [second, first] })));
  });
  expect(flashListProps(mounted).extraData).toBe(before);
});
