import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearDiffFileSliceCache,
  DIFF_FILE_SLICE_CACHE_MAX_CHARACTERS,
  DIFF_FILE_SLICE_CACHE_MAX_ENTRIES,
  DIFF_FILE_SLICE_CACHE_MAX_ITEMS,
  DIFF_FILE_SLICE_CACHE_TTL_MS,
  diffFileSliceCacheStatsForTests,
  getOrBuildDiffFileSlice,
} from '@/lib/pr-review/diff/pr-diff-file-slice-cache';
import { buildItems } from '@/lib/pr-review/diff/pr-diff-list-builder';
import {
  type BuildItemsArgs,
  type ExpandSeparatorState,
  type ListItem,
} from '@/lib/pr-review/diff/pr-diff-list-items';
import { type PrReviewFile } from '@/lib/pr-review/diff/pr-review-file-types';

function makeFile(path: string): PrReviewFile {
  return {
    path,
    previousPath: null,
    status: 'modified',
    additions: 1,
    deletions: 1,
    patch: null,
    patchMissing: true,
  };
}

function fileWithPatchLength(path: string, length: number): PrReviewFile {
  return {
    ...makeFile(path),
    patch: 'x'.repeat(length),
    patchMissing: false,
  };
}

function headerItem(file: PrReviewFile): ListItem {
  return {
    kind: 'file-header',
    key: `file-header:${file.path}`,
    file,
    expanded: false,
    hasDiff: !file.patchMissing,
  };
}

function cachedSlice(args: {
  file: PrReviewFile;
  now: number;
  buildCount: { count: number };
  itemCount?: number;
}): readonly ListItem[] {
  return getOrBuildDiffFileSlice({
    file: args.file,
    expanded: false,
    viewMode: 'unified',
    source: { kind: 'session' },
    now: args.now,
    build: () => {
      args.buildCount.count += 1;
      const items: ListItem[] = [];
      items.length = args.itemCount ?? 1;
      items.fill(headerItem(args.file));
      return items;
    },
  });
}

beforeEach(() => {
  clearDiffFileSliceCache();
});

describe('diff file slice cache', () => {
  it('reuses a slice until its fixed TTL expires', () => {
    const file = makeFile('a.ts');
    const buildCount = { count: 0 };
    const now = 1_000_000;
    const first = cachedSlice({ file, now, buildCount });
    expect(cachedSlice({ file, now: now + DIFF_FILE_SLICE_CACHE_TTL_MS - 1, buildCount })).toBe(
      first
    );
    expect(buildCount.count).toBe(1);
    const rebuilt = cachedSlice({ file, now: now + DIFF_FILE_SLICE_CACHE_TTL_MS, buildCount });
    expect(rebuilt).not.toBe(first);
    expect(buildCount.count).toBe(2);
  });

  it('evicts the least recently used entry at the entry cap', () => {
    const now = 1_000_000;
    const buildCount = { count: 0 };
    const files = Array.from({ length: DIFF_FILE_SLICE_CACHE_MAX_ENTRIES }, (_, index) =>
      makeFile(`file-${index}.ts`)
    );
    for (const file of files) {
      cachedSlice({ file, now, buildCount });
    }
    const firstFile = files[0];
    const secondFile = files[1];
    if (!firstFile || !secondFile) {
      throw new Error('Expected cached files');
    }
    expect(diffFileSliceCacheStatsForTests().entries).toBe(DIFF_FILE_SLICE_CACHE_MAX_ENTRIES);
    cachedSlice({ file: firstFile, now, buildCount });
    cachedSlice({ file: makeFile('new-file.ts'), now, buildCount });
    expect(diffFileSliceCacheStatsForTests().entries).toBe(DIFF_FILE_SLICE_CACHE_MAX_ENTRIES);

    const before = buildCount.count;
    cachedSlice({ file: secondFile, now, buildCount });
    expect(buildCount.count).toBe(before + 1);
    cachedSlice({ file: firstFile, now, buildCount });
    expect(buildCount.count).toBe(before + 1);
  });

  it('bounds retained items and keeps oversized single slices out of the cache', () => {
    const now = 1_000_000;
    const buildCount = { count: 0 };
    cachedSlice({ file: makeFile('large.ts'), now, buildCount, itemCount: 60_000 });
    cachedSlice({ file: makeFile('medium.ts'), now, buildCount, itemCount: 50_000 });
    expect(diffFileSliceCacheStatsForTests()).toEqual({ entries: 1, items: 50_000 });

    const oversized = cachedSlice({
      file: makeFile('huge.ts'),
      now,
      buildCount,
      itemCount: DIFF_FILE_SLICE_CACHE_MAX_ITEMS + 1,
    });
    expect(oversized).toHaveLength(DIFF_FILE_SLICE_CACHE_MAX_ITEMS + 1);
    expect(diffFileSliceCacheStatsForTests()).toEqual({ entries: 1, items: 50_000 });
  });

  it('prunes expired entries even when the requested entry is still live', () => {
    const now = 1_000_000;
    const buildCount = { count: 0 };
    const expiredFile = makeFile('expired.ts');
    const liveFile = makeFile('live.ts');
    cachedSlice({ file: expiredFile, now, buildCount });
    const liveAt = now + DIFF_FILE_SLICE_CACHE_TTL_MS - 1;
    cachedSlice({ file: liveFile, now: liveAt, buildCount });
    expect(diffFileSliceCacheStatsForTests()).toEqual({ entries: 2, items: 2 });

    cachedSlice({ file: liveFile, now: liveAt + 1, buildCount });
    expect(buildCount.count).toBe(2);
    expect(diffFileSliceCacheStatsForTests()).toEqual({ entries: 1, items: 1 });
  });

  it('bounds retained characters and keeps oversized single slices out of the cache', () => {
    const now = 1_000_000;
    const buildCount = { count: 0 };
    const half = Math.floor(DIFF_FILE_SLICE_CACHE_MAX_CHARACTERS / 2) + 100;
    const first = fileWithPatchLength('first.ts', half);
    const second = fileWithPatchLength('second.ts', half);
    cachedSlice({ file: first, now, buildCount });
    expect(diffFileSliceCacheStatsForTests()).toEqual({ entries: 1, items: 1 });
    cachedSlice({ file: second, now, buildCount });
    expect(diffFileSliceCacheStatsForTests()).toEqual({ entries: 1, items: 1 });

    const before = buildCount.count;
    cachedSlice({ file: first, now, buildCount });
    expect(buildCount.count).toBe(before + 1);

    const oversized = fileWithPatchLength('oversized.ts', DIFF_FILE_SLICE_CACHE_MAX_CHARACTERS + 1);
    expect(cachedSlice({ file: oversized, now, buildCount })).toHaveLength(1);
    expect(diffFileSliceCacheStatsForTests()).toEqual({ entries: 1, items: 1 });
  });

  it('clears all entries and retained item counts', () => {
    cachedSlice({ file: makeFile('a.ts'), now: 1_000_000, buildCount: { count: 0 } });
    expect(diffFileSliceCacheStatsForTests().entries).toBe(1);
    clearDiffFileSliceCache();
    expect(diffFileSliceCacheStatsForTests()).toEqual({ entries: 0, items: 0 });
  });

  it('reuses collapsed slices across view-mode and source changes', () => {
    const file = makeFile('a.ts');
    const now = 1_000_000;
    const buildCount = { count: 0 };
    const first = getOrBuildDiffFileSlice({
      file,
      expanded: false,
      viewMode: 'unified',
      source: { kind: 'session' },
      now,
      build: () => {
        buildCount.count += 1;
        return [headerItem(file)];
      },
    });
    const second = getOrBuildDiffFileSlice({
      file,
      expanded: false,
      viewMode: 'side-by-side',
      source: {
        kind: 'pr',
        owner: 'owner',
        repo: 'repo',
        number: 2,
        headSha: 'def',
        expandedContext: { 'a.ts': {} },
      },
      now: now + 1,
      build: () => {
        buildCount.count += 1;
        return [headerItem(file)];
      },
    });
    expect(second).toBe(first);
    expect(buildCount.count).toBe(1);
    expect(diffFileSliceCacheStatsForTests()).toEqual({ entries: 1, items: 1 });
  });

  it('serves repeated hits without rebuilding or retaining extra entries', () => {
    const file = makeFile('a.ts');
    const now = 1_000_000;
    const buildCount = { count: 0 };
    const first = cachedSlice({ file, now, buildCount });
    for (let index = 0; index < 1_000; index += 1) {
      expect(cachedSlice({ file, now: now + index, buildCount })).toBe(first);
    }
    expect(buildCount.count).toBe(1);
    expect(diffFileSliceCacheStatsForTests()).toEqual({ entries: 1, items: 1 });
  });

  it('refreshes recency on cache hits without mutating the cache Map', () => {
    const file = makeFile('a.ts');
    const now = 1_000_000;
    const buildCount = { count: 0 };
    const first = cachedSlice({ file, now, buildCount });
    const setSpy = vi.spyOn(Map.prototype, 'set');
    const deleteSpy = vi.spyOn(Map.prototype, 'delete');
    let second: readonly ListItem[] | undefined = undefined;
    let mapWrites = -1;
    try {
      second = cachedSlice({ file, now, buildCount });
      mapWrites = setSpy.mock.calls.length + deleteSpy.mock.calls.length;
    } finally {
      setSpy.mockRestore();
      deleteSpy.mockRestore();
    }
    expect(second).toBe(first);
    expect(buildCount.count).toBe(1);
    expect(mapWrites).toBe(0);
  });
});

const singleHunkPatch = [
  'diff --git a/a.ts b/a.ts',
  '@@ -5,3 +5,3 @@',
  ' context line 5',
  '-old line 6',
  '+new line 6',
  ' context line 7',
].join('\n');

function patchFile(path: string): PrReviewFile {
  return {
    path,
    previousPath: null,
    status: 'modified',
    additions: 1,
    deletions: 1,
    patch: singleHunkPatch,
    patchMissing: false,
  };
}

function buildArgs(overrides: Partial<BuildItemsArgs>): BuildItemsArgs {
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

function itemFor(items: ListItem[], predicate: (item: ListItem) => boolean): ListItem | undefined {
  return items.find(item => predicate(item));
}

describe('buildItems slice cache invalidation', () => {
  it('rebuilds only the file whose expanded context changed', () => {
    const a = patchFile('a.ts');
    const b = patchFile('b.ts');
    const expanded = { 'a.ts': true, 'b.ts': true };
    const aContext: Record<number, ExpandSeparatorState> = {};
    const bContext: Record<number, ExpandSeparatorState> = {};
    const expandedContext = { 'a.ts': aContext, 'b.ts': bContext };
    const first = buildItems(buildArgs({ files: [a, b], expanded, expandedContext }));
    const firstAHeader = itemFor(first, i => i.kind === 'file-header' && i.file === a);
    const firstBHeader = itemFor(first, i => i.kind === 'file-header' && i.file === b);
    const firstBLine = itemFor(first, i => i.kind === 'diff-line' && i.filePath === 'b.ts');

    const contextItems = buildItems(
      buildArgs({
        files: [a, b],
        expanded,
        expandedContext: { 'a.ts': { ...aContext }, 'b.ts': bContext },
      })
    );
    const contextAHeader = itemFor(contextItems, i => i.kind === 'file-header' && i.file === a);
    expect(contextAHeader).not.toBe(firstAHeader);
    expect(itemFor(contextItems, i => i.kind === 'file-header' && i.file === b)).toBe(firstBHeader);
    expect(itemFor(contextItems, i => i.kind === 'diff-line' && i.filePath === 'b.ts')).toBe(
      firstBLine
    );
  });

  it('rebuilds expanded slices when view mode, source fields, or file identity change', () => {
    const a = patchFile('a.ts');
    const expanded = { 'a.ts': true };
    const first = buildItems(buildArgs({ files: [a], expanded }));
    const firstHeader = itemFor(first, i => i.kind === 'file-header' && i.file === a);
    const sideBySide = buildItems(buildArgs({ files: [a], expanded, viewMode: 'side-by-side' }));
    expect(itemFor(sideBySide, i => i.kind === 'file-header' && i.file === a)).not.toBe(
      firstHeader
    );
    const nextHead = buildItems(buildArgs({ files: [a], expanded, headSha: 'def' }));
    expect(itemFor(nextHead, i => i.kind === 'file-header' && i.file === a)).not.toBe(firstHeader);
    const otherOwner = buildItems(buildArgs({ files: [a], expanded, owner: 'other' }));
    expect(itemFor(otherOwner, i => i.kind === 'file-header' && i.file === a)).not.toBe(
      firstHeader
    );
    const otherRepo = buildItems(buildArgs({ files: [a], expanded, repo: 'other' }));
    expect(itemFor(otherRepo, i => i.kind === 'file-header' && i.file === a)).not.toBe(firstHeader);
    const otherNumber = buildItems(buildArgs({ files: [a], expanded, number: 2 }));
    expect(itemFor(otherNumber, i => i.kind === 'file-header' && i.file === a)).not.toBe(
      firstHeader
    );
    const replaced = patchFile('a.ts');
    const replacedItems = buildItems(buildArgs({ files: [replaced], expanded }));
    expect(itemFor(replacedItems, i => i.kind === 'file-header' && i.file === replaced)).not.toBe(
      firstHeader
    );
  });

  it('accepts a legacy viewed override without rebuilding slices', () => {
    const a = patchFile('a.ts');
    const expanded = { 'a.ts': true };
    const first = buildItems(buildArgs({ files: [a], expanded }));
    const firstHeader = itemFor(first, i => i.kind === 'file-header' && i.file === a);
    const legacy = buildItems(buildArgs({ files: [a], expanded, viewed: () => true }));
    expect(itemFor(legacy, i => i.kind === 'file-header' && i.file === a)).toBe(firstHeader);
  });
});
