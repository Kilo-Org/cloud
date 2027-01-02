import { describe, expect, it, vi } from 'vitest';

import { buildFileItems, buildItems } from '@/lib/pr-review/diff/pr-diff-list-builder';
import {
  type BuildItemsArgs,
  type DiffFileItemsArgs,
  type ListItem,
} from '@/lib/pr-review/diff/pr-diff-list-items';
import { type PrReviewFile } from '@/lib/pr-review/diff/pr-review-file-types';

const work = vi.hoisted(() => ({ language: 0 }));
vi.mock('@/lib/pr-review/diff/highlight', () => ({
  languageForPath: () => {
    work.language += 1;
    return 'typescript';
  },
}));

type FilePatchMissingItem = Extract<ListItem, { kind: 'file-patch-missing' }>;

type SeparatorItem = Extract<ListItem, { kind: 'expand-separator' }>;
type DiffLineListItem = Extract<ListItem, { kind: 'diff-line' }>;
type PaginationItem = Extract<ListItem, { kind: 'pagination-row' }>;

function patchMissingItems(items: ListItem[]): FilePatchMissingItem[] {
  return items.filter((i): i is FilePatchMissingItem => i.kind === 'file-patch-missing');
}

function separators(items: ListItem[]): SeparatorItem[] {
  return items.filter((i): i is SeparatorItem => i.kind === 'expand-separator');
}
function diffLines(items: ListItem[]): DiffLineListItem[] {
  return items.filter((i): i is DiffLineListItem => i.kind === 'diff-line');
}
function paginationRow(items: ListItem[]): PaginationItem | undefined {
  return items.find((i): i is PaginationItem => i.kind === 'pagination-row');
}

function makeFile(patch: string, path = 'a.ts'): PrReviewFile {
  return {
    path,
    previousPath: null,
    status: 'modified',
    additions: 1,
    deletions: 1,
    patch,
    patchMissing: false,
  };
}

function baseArgs(overrides: Partial<BuildItemsArgs> = {}): BuildItemsArgs {
  return {
    files: [],
    expanded: {},
    expandedContext: {},
    headSha: 'abc',
    owner: 'owner',
    repo: 'repo',
    number: 1,
    changedFiles: 0,
    isLoading: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    laterPageError: false,
    fetchToCompletionRunning: false,
    fetchToCompletionLoaded: 0,
    totalFiles: null,
    ...overrides,
  };
}

const singleHunkPatch = [
  'diff --git a/a.ts b/a.ts',
  '@@ -5,3 +5,3 @@',
  ' context line 5',
  '-old line 6',
  '+new line 6',
  ' context line 7',
].join('\n');

const twoHunkPatch = [
  'diff --git a/a.ts b/a.ts',
  '@@ -5,3 +5,3 @@',
  ' context line 5',
  '-old line 6',
  '+new line 6',
  ' context line 7',
  '@@ -15,3 +15,3 @@',
  ' context line 15',
  '-old line 16',
  '+new line 16',
  ' context line 17',
].join('\n');

const largeGapPatch = [
  'diff --git a/a.ts b/a.ts',
  '@@ -5,3 +5,3 @@',
  ' context line 5',
  '-old line 6',
  '+new line 6',
  ' context line 7',
  '@@ -45,3 +45,3 @@',
  ' context line 45',
  '-old line 46',
  '+new line 46',
  ' context line 47',
].join('\n');

describe('buildItems later-page error', () => {
  it('emits an error pagination row when laterPageError + hasNextPage', () => {
    const items = buildItems(baseArgs({ hasNextPage: true, laterPageError: true }));
    expect(paginationRow(items)).toMatchObject({ kind: 'pagination-row', state: 'error' });
  });

  it('does not emit an error pagination row when laterPageError is false', () => {
    const items = buildItems(baseArgs({ hasNextPage: true, laterPageError: false }));
    expect(paginationRow(items)?.state).not.toBe('error');
  });

  it('does not emit an error pagination row when there is no next page', () => {
    const items = buildItems(baseArgs({ hasNextPage: false, laterPageError: true }));
    expect(paginationRow(items)?.state).not.toBe('error');
  });
});

function gapLinesFor(items: ListItem[], path: string, gapIndex: number): DiffLineListItem[] {
  const prefix = `gap-line:${path}:${gapIndex}:`;
  return diffLines(items).filter(l => l.lineKey.startsWith(prefix));
}

function separatorFor(items: ListItem[], gapIndex: number): SeparatorItem | undefined {
  return separators(items).find(s => s.context.gapIndex === gapIndex);
}

describe('buildItems gap separators', () => {
  it('renders a leading separator when the first hunk starts after line 1', () => {
    const items = buildItems(
      baseArgs({ files: [makeFile(singleHunkPatch)], expanded: { 'a.ts': true } })
    );
    expect(separatorFor(items, -1)).toMatchObject({
      context: { gapIndex: -1, startLine: 1, endLine: 4 },
    });
  });

  it('renders a trailing separator after the last hunk', () => {
    const items = buildItems(
      baseArgs({ files: [makeFile(singleHunkPatch)], expanded: { 'a.ts': true } })
    );
    const trailing = separatorFor(items, 1);
    expect(trailing).toMatchObject({ context: { gapIndex: 1, startLine: 8 }, state: 'idle' });
    // The trailing end is unknown, so the expand row must take its
    // `isUnknownEnd` branch (default window, no Expand-all affordance).
    // Asserted as the builder hands it over; the bounded half of the same
    // contract is covered by `uses totalLines to bound the trailing gap once
    // known`.
    expect(trailing?.context.endLine).toBe(Infinity);
  });

  it('renders between-hunk separators for gaps larger than 3 lines', () => {
    const items = buildItems(
      baseArgs({ files: [makeFile(twoHunkPatch)], expanded: { 'a.ts': true } })
    );
    expect(separatorFor(items, 0)).toMatchObject({
      context: { gapIndex: 0, startLine: 8, endLine: 14 },
    });
  });
});

describe('buildItems progressive context windowing', () => {
  it('first tap loads window 1 and keeps a partial separator for the remainder', () => {
    const items = buildItems(
      baseArgs({
        files: [makeFile(largeGapPatch)],
        expanded: { 'a.ts': true },
        expandedContext: {
          'a.ts': {
            0: { status: 'partial', lines: Array.from({ length: 20 }, (_, i) => `gap-line-${i}`) },
          },
        },
      })
    );
    const gapLines = gapLinesFor(items, 'a.ts', 0);
    expect(gapLines).toHaveLength(20);
    expect(gapLines[0]?.line.newLine).toBe(8);
    expect(gapLines[19]?.line.newLine).toBe(27);
    expect(separatorFor(items, 0)).toMatchObject({
      state: 'partial',
      context: { gapIndex: 0, startLine: 28, endLine: 44 },
    });
  });

  it('second tap advances to window 2 without duplicating earlier lines', () => {
    const lines = Array.from({ length: 37 }, (_, i) => `gap-line-${i}`);
    const items = buildItems(
      baseArgs({
        files: [makeFile(largeGapPatch)],
        expanded: { 'a.ts': true },
        expandedContext: { 'a.ts': { 0: { status: 'partial', lines } } },
      })
    );
    const gapLines = gapLinesFor(items, 'a.ts', 0);
    expect(gapLines).toHaveLength(37);
    expect(gapLines.map(l => l.line.text)).toEqual(lines);
    expect(gapLines[0]?.line.newLine).toBe(8);
    expect(gapLines[36]?.line.newLine).toBe(44);
    expect(separatorFor(items, 0)).toBeUndefined();
  });

  it('expand all for a small gap removes the separator', () => {
    const items = buildItems(
      baseArgs({
        files: [makeFile(twoHunkPatch)],
        expanded: { 'a.ts': true },
        expandedContext: {
          'a.ts': {
            0: { status: 'partial', lines: Array.from({ length: 7 }, (_, i) => `gap-line-${i}`) },
          },
        },
      })
    );
    expect(gapLinesFor(items, 'a.ts', 0)).toHaveLength(7);
    expect(separatorFor(items, 0)).toBeUndefined();
  });

  it('a failed later window keeps earlier lines and surfaces an error separator', () => {
    const items = buildItems(
      baseArgs({
        files: [makeFile(largeGapPatch)],
        expanded: { 'a.ts': true },
        expandedContext: {
          'a.ts': {
            0: { status: 'error', lines: Array.from({ length: 20 }, (_, i) => `gap-line-${i}`) },
          },
        },
      })
    );
    expect(gapLinesFor(items, 'a.ts', 0)).toHaveLength(20);
    expect(separatorFor(items, 0)).toMatchObject({
      state: 'error',
      context: { startLine: 28, endLine: 44 },
    });
  });

  it('marks expanded gap lines as non-selectable', () => {
    const items = buildItems(
      baseArgs({
        files: [makeFile(largeGapPatch)],
        expanded: { 'a.ts': true },
        expandedContext: {
          'a.ts': {
            0: { status: 'partial', lines: Array.from({ length: 20 }, (_, i) => `gap-line-${i}`) },
          },
        },
      })
    );
    const gapLines = gapLinesFor(items, 'a.ts', 0);
    expect(gapLines.length).toBeGreaterThan(0);
    for (const gapLine of gapLines) {
      expect(gapLine.selectable).toBe(false);
    }
  });

  it('leaves real parsed-hunk lines selectable by default', () => {
    const items = buildItems(
      baseArgs({ files: [makeFile(singleHunkPatch)], expanded: { 'a.ts': true } })
    );
    const lines = diffLines(items).filter(l => l.lineKey.startsWith('line:'));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line.selectable).not.toBe(false);
    }
  });
});

describe('buildItems malformed patch', () => {
  it('routes a non-empty patch that parses to zero hunks through the patch-missing fallback', () => {
    const items = buildItems(
      baseArgs({
        files: [makeFile('this is not a valid patch', 'bad.ts')],
        expanded: { 'bad.ts': true },
      })
    );
    const missing = patchMissingItems(items);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({
      kind: 'file-patch-missing',
      file: { path: 'bad.ts' },
    });
  });
});

describe('buildItems trailing gap totalLines', () => {
  it('uses totalLines to bound the trailing gap once known', () => {
    const items = buildItems(
      baseArgs({
        files: [makeFile(singleHunkPatch)],
        expanded: { 'a.ts': true },
        expandedContext: {
          'a.ts': { 1: { status: 'partial', lines: ['trailing-1'], totalLines: 9 } },
        },
      })
    );
    expect(gapLinesFor(items, 'a.ts', 1)).toHaveLength(1);
    expect(separatorFor(items, 1)).toMatchObject({
      state: 'partial',
      context: { startLine: 9, endLine: 9 },
    });
  });
});

describe('buildFileItems trailing items', () => {
  function fileItemsArgs(files: PrReviewFile[]): DiffFileItemsArgs {
    return {
      files,
      expanded: { 'a.ts': true, 'b.ts': true },
      changedFiles: files.length,
      source: { kind: 'session' },
    };
  }

  it('appends trailing items after the file rows in input order', () => {
    const a = makeFile(singleHunkPatch, 'a.ts');
    const b = makeFile(singleHunkPatch, 'b.ts');
    const trailing: ListItem[] = [
      {
        kind: 'pagination-row',
        key: 'pagination',
        state: 'loading',
        loadedFiles: 2,
        totalFiles: 5,
      },
    ];
    const items = buildFileItems(fileItemsArgs([a, b]), trailing);
    const headers = items.filter(i => i.kind === 'file-header');
    expect(headers.map(h => h.file.path)).toEqual(['a.ts', 'b.ts']);
    expect(items.at(-1)).toBe(trailing[0]);
    expect(buildFileItems(fileItemsArgs([a, b]))).toHaveLength(items.length - 1);
  });

  it('keeps file slice references stable when only trailing items change', () => {
    const a = makeFile(singleHunkPatch, 'a.ts');
    const b = makeFile(singleHunkPatch, 'b.ts');
    const args = fileItemsArgs([a, b]);
    work.language = 0;
    const first = buildFileItems(args, [
      {
        kind: 'pagination-row',
        key: 'pagination',
        state: 'loading',
        loadedFiles: 0,
        totalFiles: null,
      },
    ]);
    expect(work.language).toBe(2);
    work.language = 0;
    const second = buildFileItems(args, [
      {
        kind: 'pagination-row',
        key: 'pagination',
        state: 'all-loaded',
        loadedFiles: 2,
        totalFiles: 2,
      },
    ]);
    expect(work.language).toBe(0);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(second.at(-1)).toMatchObject({ state: 'all-loaded' });
  });
});

describe('buildItems pagination assembly', () => {
  it('includes the pagination row in the builder allocation instead of pushing it later', () => {
    const a = makeFile(singleHunkPatch, 'a.ts');
    const args = baseArgs({
      files: [a],
      expanded: { 'a.ts': true },
      hasNextPage: true,
    });
    buildItems(args);
    const originalPush = Array.prototype.push;
    const paginationPushes: unknown[] = [];
    (Array.prototype as { push: typeof Array.prototype.push }).push = function recordPaginationPush(
      this: unknown[],
      ...items: unknown[]
    ) {
      for (const item of items) {
        if (
          item !== null &&
          typeof item === 'object' &&
          'kind' in item &&
          (item as { kind?: unknown }).kind === 'pagination-row'
        ) {
          paginationPushes[paginationPushes.length] = item;
        }
      }
      return originalPush.apply(this, items);
    } as typeof Array.prototype.push;
    try {
      const items = buildItems(args);
      expect(paginationPushes).toHaveLength(0);
      expect(items.at(-1)?.kind).toBe('pagination-row');
    } finally {
      (Array.prototype as { push: typeof Array.prototype.push }).push = originalPush;
    }
  });
});

describe('buildItems per-file slice caching', () => {
  it('rebuilds only the changed file slice on single-file state updates', () => {
    const a = makeFile(singleHunkPatch, 'a.ts');
    const b = makeFile(singleHunkPatch, 'b.ts');
    work.language = 0;
    const first = buildItems(baseArgs({ files: [a, b], expanded: { 'a.ts': true, 'b.ts': true } }));
    expect(work.language).toBe(2);
    const aHeader = first.find(i => i.kind === 'file-header' && i.file === a);
    const aLine = first.find(i => i.kind === 'diff-line' && i.filePath === 'a.ts');
    work.language = 0;
    const second = buildItems(
      baseArgs({ files: [a, b], expanded: { 'a.ts': true, 'b.ts': false } })
    );
    expect(work.language).toBe(0);
    expect(second.find(i => i.kind === 'file-header' && i.file === a)).toBe(aHeader);
    expect(second.find(i => i.kind === 'diff-line' && i.filePath === 'a.ts')).toBe(aLine);
    expect(second.find(i => i.kind === 'file-header' && i.file === b)).toMatchObject({
      expanded: false,
    });
  });
});
