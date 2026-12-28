// The session diff list paints its added/removed totals as two sibling runs
// whose leading sign is a neutral: on a right-to-left screen the paragraph
// takes the sign and `+3` paints as `3+`. Each total must carry its own
// left-to-right isolate, while the row itself keeps mirroring.

import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { LTR_ISOLATE_CLOSE, LTR_ISOLATE_OPEN } from '@/lib/bidi';
import { SessionDiffFileList } from './session-diff-file-list';

const state = vi.hoisted(() => ({
  insets: { left: 0, right: 0 },
  expanded: undefined as Record<string, boolean> | undefined,
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false, doLeftAndRightSwapInRTL: true },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  Text: 'Text',
  View: 'View',
}));
vi.mock('@rn-primitives/slot', () => ({ Text: 'Slot.Text' }));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({
    top: 0,
    bottom: 0,
    left: state.insets.left,
    right: state.insets.right,
  }),
}));
vi.mock('@shopify/flash-list', () => ({ FlashList: 'FlashList' }));
vi.mock('@/components/pr-review/diff/diff-font-metrics', () => ({
  DiffFontMetricsContext: { Provider: 'DiffFontMetricsContext.Provider' },
  useBoundedDiffFontMetrics: () => ({
    scale: 1,
    codeFontSize: 12,
    labelFontSize: 11,
    lineHeight: 18,
    rowMinHeight: 22,
  }),
}));
vi.mock('@/components/pr-review/diff/pr-diff-file-list-render', () => ({
  useDiffRenderItem: () => vi.fn(),
}));
// The real `@/lib/screen-insets` helpers run, so the suite asserts the shipped
// placement rule; only the window's insets are served per test.
vi.mock('@/lib/pr-review/diff/pr-diff-list-builder', () => ({
  buildFileItems: (options: { expanded: Record<string, boolean> }) => {
    state.expanded = options.expanded;
    return [];
  },
}));
vi.mock('@/lib/pr-review/diff/pr-diff-list-items', () => ({ itemTypeFor: () => 'file' }));
vi.mock('@/lib/pr-review/diff/sticky-file-headers', () => ({ stickyFileHeaderIndices: () => [] }));

const ADDITIONS_RUN = `${LTR_ISOLATE_OPEN}+3${LTR_ISOLATE_CLOSE}`;
const DELETIONS_RUN = `${LTR_ISOLATE_OPEN}-1${LTR_ISOLATE_CLOSE}`;

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  state.insets = { left: 0, right: 0 };
  state.expanded = undefined;
});

type TestFile = {
  path: string;
  patch: string | null;
  additions?: number;
  deletions?: number;
};

function makeFile(file: TestFile): Parameters<typeof SessionDiffFileList>[0]['files'][number] {
  return {
    path: file.path,
    previousPath: null,
    status: 'modified',
    additions: file.additions ?? 1,
    deletions: file.deletions ?? 0,
    patch: file.patch,
    patchMissing: false,
  };
}

const SMALL_FILES: TestFile[] = [
  {
    path: 'src/greeting.ts',
    additions: 2,
    deletions: 1,
    patch: '@@ -1 +1 @@\n-export const greeting = "Hi";\n+export const greeting = "Hello";',
  },
  {
    path: 'src/index.ts',
    patch: '@@ -1 +1 @@\n-export const index = 0;\n+export const index = 1;',
  },
];

function mountList(files: TestFile[] = SMALL_FILES): void {
  state.expanded = undefined;
  act(() => {
    renderer = TestRenderer.create(
      createElement(SessionDiffFileList, {
        files: files.map(file => makeFile(file)),
      })
    );
  });
}

function allExpanded(files: TestFile[]): Record<string, boolean> {
  return Object.fromEntries(files.map(file => [file.path, true]));
}

/** The totals runs the header paints, in document order. */
function totalsRuns(): TestRenderer.ReactTestInstance[] {
  if (!renderer) {
    throw new Error('the list did not render');
  }
  const [totalsHeader] = renderer.root.findAll(
    node => Object.is(node.type, 'View') && node.props.testID === 'session-changes-totals'
  );
  if (!totalsHeader) {
    throw new Error('the list paints no totals header');
  }
  const hosts = totalsHeader.findAll(
    node => Object.is(node.type, 'Text') && typeof node.props.children === 'string'
  );
  return hosts.filter(
    node => node.props.children === ADDITIONS_RUN || node.props.children === DELETIONS_RUN
  );
}

describe('SessionDiffFileList totals under an RTL interface', () => {
  it('keeps each signed total in its own isolated left-to-right run', () => {
    mountList();

    // Both totals exist, so a reverted wrapper drops a run instead of passing.
    expect(totalsRuns().map(node => node.props.children)).toEqual([ADDITIONS_RUN, DELETIONS_RUN]);
  });

  it('keeps each total muted and at the small row size', () => {
    mountList();
    const runs = totalsRuns();

    expect(runs).toHaveLength(2);
    for (const run of runs) {
      expect(run.props.className).toContain('text-muted-foreground');
      expect(run.props.className).toContain('text-xs');
      expect(run.props.className).toContain('tabular-nums');
    }
  });
});

describe('SessionDiffFileList initial expansion', () => {
  it('expands every file for a small list with small patches', () => {
    mountList();

    expect(state.expanded).toEqual(allExpanded(SMALL_FILES));
  });

  it('keeps every file collapsed when combined patch characters exceed the budget', () => {
    const files: TestFile[] = [{ path: 'src/huge.ts', patch: 'a'.repeat(50_001) }];
    mountList(files);

    expect(state.expanded).toEqual({});
  });

  it('keeps every file collapsed when combined patch newlines exceed the budget', () => {
    const files: TestFile[] = [{ path: 'src/tall.ts', patch: '\n'.repeat(501) }];
    mountList(files);

    expect(state.expanded).toEqual({});
  });

  it('keeps every file collapsed when several files overflow the aggregate character budget', () => {
    const files: TestFile[] = [
      { path: 'src/a.ts', patch: 'a'.repeat(25_001) },
      { path: 'src/b.ts', patch: 'b'.repeat(25_001) },
    ];
    mountList(files);

    expect(state.expanded).toEqual({});
  });

  it('keeps every file collapsed when several files overflow the aggregate line budget', () => {
    const files: TestFile[] = [
      { path: 'src/a.ts', patch: '\n'.repeat(251) },
      { path: 'src/b.ts', patch: '\n'.repeat(251) },
    ];
    mountList(files);

    expect(state.expanded).toEqual({});
  });

  it('expands every file when the combined patch characters are exactly at the budget', () => {
    const patch = `${'\n'.repeat(249)}${'a'.repeat(50_000 - 249)}`;
    const files: TestFile[] = [{ path: 'src/limit.ts', patch }];
    mountList(files);

    expect(patch).toHaveLength(50_000);
    expect(state.expanded).toEqual(allExpanded(files));
  });

  it('expands every file when the combined patch newlines are exactly at the budget', () => {
    const files: TestFile[] = [{ path: 'src/limit.ts', patch: '\n'.repeat(500) }];
    mountList(files);

    expect(state.expanded).toEqual(allExpanded(files));
  });

  it('ignores files whose patch is null', () => {
    const files: TestFile[] = [
      { path: 'src/no-patch.ts', patch: null },
      { path: 'src/small.ts', patch: '@@ -1 +1 @@\n-a\n+b' },
    ];
    mountList(files);

    expect(state.expanded).toEqual(allExpanded(files));
  });

  it('keeps every file collapsed when the list has more than five files', () => {
    const files: TestFile[] = Array.from({ length: 6 }, (_, index) => ({
      path: `src/file-${index}.ts`,
      patch: '@@ -1 +1 @@\n-a\n+b',
    }));
    mountList(files);

    expect(state.expanded).toEqual({});
  });
});

describe('SessionDiffFileList under a landscape side inset', () => {
  /** The list's own style: the box that holds the scroller and the sticky overlay. */
  function listStyle(): unknown {
    if (!renderer) {
      throw new Error('the list did not render');
    }
    return renderer.root.findByType('FlashList').props.style;
  }

  /** The scroller's content container, which the sticky header overlay ignores. */
  function listContentStyle(): Record<string, unknown> {
    if (!renderer) {
      throw new Error('the list did not render');
    }
    const style: unknown = renderer.root.findByType('FlashList').props.contentContainerStyle;
    if (typeof style !== 'object' || style === null) {
      throw new Error('the list paints no content container style');
    }
    return style as Record<string, unknown>;
  }

  it('puts the side insets on the list style, where the sticky header rows sit', () => {
    state.insets = { left: 62, right: 62 };
    mountList();

    // A file header row is a sticky header, and FlashList paints sticky headers
    // in an overlay beside the scroller: content-container padding never reaches
    // those rows, so the insets have to be margins on the list itself.
    expect(listStyle()).toEqual({ marginLeft: 62, marginRight: 62 });
    expect(listContentStyle()).toEqual({ paddingBottom: 32 });
  });

  it('leaves no style in portrait, where the side insets are zero', () => {
    mountList();

    expect(listStyle()).toBeUndefined();
    expect(listContentStyle()).toEqual({ paddingBottom: 32 });
  });
});
