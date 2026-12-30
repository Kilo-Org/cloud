import type * as FoldForSearchModule from '@/i18n/fold-for-search';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { foldForSearch } from '@/i18n/fold-for-search';
import {
  countNavigatorViewedFiles,
  filterNavigatorFiles,
  filterPreparedNavigatorFiles,
  prepareNavigatorFiles,
} from './navigator-file-filter';
import { type PrReviewFile } from './pr-review-file-types';

vi.mock('@/i18n/fold-for-search', async importOriginal => {
  const actual = await importOriginal<typeof FoldForSearchModule>();
  return { foldForSearch: vi.fn(actual.foldForSearch) };
});

function makeFile(path: string): PrReviewFile {
  return {
    path,
    previousPath: null,
    status: 'modified',
    additions: 0,
    deletions: 0,
    patch: null,
    patchMissing: false,
  };
}

const foldMock = vi.mocked(foldForSearch);

beforeEach(() => {
  foldMock.mockClear();
});

describe('filterNavigatorFiles', () => {
  it('returns the input for an empty query without folding file paths', () => {
    const files = [makeFile('a.ts'), makeFile('b.ts')];
    expect(filterNavigatorFiles(files, '')).toBe(files);
    expect(filterNavigatorFiles(files, '   ')).toBe(files);
    expect(filterNavigatorFiles(files, '\u0301\u0308')).toBe(files);
    expect(foldMock).toHaveBeenCalledTimes(3);
    expect(foldMock.mock.calls.map(([value]) => value)).toEqual(['', '', '\u0301\u0308']);
  });

  it('matches case-insensitively by substring', () => {
    const files = [makeFile('src/App.tsx'), makeFile('src/util.ts')];
    expect(filterNavigatorFiles(files, 'APP')).toEqual([files[0]]);
  });

  it('matches an accented query against an unaccented path', () => {
    const files = [makeFile('src/cafe.ts')];
    expect(filterNavigatorFiles(files, 'src/café')).toEqual(files);
    expect(filterNavigatorFiles(files, 'src/cafe')).toEqual(files);
  });

  it('returns [] when nothing matches', () => {
    const files = [makeFile('a.ts'), makeFile('b.ts')];
    expect(filterNavigatorFiles(files, 'zzz')).toEqual([]);
  });
});

describe('prepareNavigatorFiles / filterPreparedNavigatorFiles', () => {
  it('retains the original files array reference and folds each path once', () => {
    const files = [makeFile('src/a.ts'), makeFile('src/b.ts')];
    const prepared = prepareNavigatorFiles(files);

    expect(prepared.files).toBe(files);
    expect(foldMock).toHaveBeenCalledTimes(2);
    expect(foldMock.mock.calls.map(([value]) => value)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('returns the original files reference for empty, whitespace, and diacritic-only queries', () => {
    const files = [makeFile('src/a.ts')];
    const prepared = prepareNavigatorFiles(files);
    foldMock.mockClear();

    expect(filterPreparedNavigatorFiles(prepared, '')).toBe(files);
    expect(filterPreparedNavigatorFiles(prepared, '   ')).toBe(files);
    expect(filterPreparedNavigatorFiles(prepared, '\u0301\u0308')).toBe(files);
    expect(foldMock).toHaveBeenCalledTimes(3);
  });

  it('matches case-, diacritic-, and compatibility-insensitively in original order', () => {
    const files = [
      makeFile('src/Café/App.tsx'),
      makeFile('src/other.ts'),
      makeFile('src/cafeteria.ts'),
      makeFile('src/ﬁle.ts'),
    ];
    const prepared = prepareNavigatorFiles(files);

    expect(filterPreparedNavigatorFiles(prepared, 'CAFE')).toEqual([files[0], files[2]]);
    expect(filterPreparedNavigatorFiles(prepared, '  src/café/app  ')).toEqual([files[0]]);
    expect(filterPreparedNavigatorFiles(prepared, 'file')).toEqual([files[3]]);
    expect(filterPreparedNavigatorFiles(prepared, 'missing')).toEqual([]);
  });

  it('does not re-fold file paths across repeated queries', () => {
    const files = [makeFile('src/a.ts'), makeFile('src/b.ts'), makeFile('src/c.ts')];
    const prepared = prepareNavigatorFiles(files);
    foldMock.mockClear();

    filterPreparedNavigatorFiles(prepared, 'a');
    filterPreparedNavigatorFiles(prepared, 'b');
    filterPreparedNavigatorFiles(prepared, 'src/c');

    expect(foldMock).toHaveBeenCalledTimes(3);
    expect(foldMock.mock.calls.map(([value]) => value)).toEqual(['a', 'b', 'src/c']);
  });

  it('folds only newly appended files when pages share prior file objects', () => {
    const firstPage = [makeFile('src/a.ts'), makeFile('src/b.ts')];
    const secondPage = [makeFile('src/c.ts'), makeFile('src/d.ts')];
    const firstPrepared = prepareNavigatorFiles(firstPage);
    expect(foldMock.mock.calls.map(([value]) => value)).toEqual(['src/a.ts', 'src/b.ts']);

    foldMock.mockClear();
    const cumulative = [...firstPage, ...secondPage];
    const secondPrepared = prepareNavigatorFiles(cumulative);

    expect(secondPrepared.files).toBe(cumulative);
    expect(foldMock.mock.calls.map(([value]) => value)).toEqual(['src/c.ts', 'src/d.ts']);
    expect(secondPrepared.entries.map(entry => entry.file)).toEqual(cumulative);
    expect(filterPreparedNavigatorFiles(secondPrepared, 'src/c')).toEqual([secondPage[0]]);
    expect(filterPreparedNavigatorFiles(firstPrepared, 'src/b')).toEqual([firstPage[1]]);
  });

  it('folds a replacement object for the same path freshly', () => {
    const original = makeFile('src/a.ts');
    expect(prepareNavigatorFiles([original]).entries[0]?.foldedPath).toBe('src/a.ts');

    foldMock.mockClear();
    const replacement = makeFile('src/a.ts');
    const prepared = prepareNavigatorFiles([replacement]);

    expect(foldMock.mock.calls.map(([value]) => value)).toEqual(['src/a.ts']);
    expect(prepared.entries[0]?.file).toBe(replacement);
    expect(prepared.entries[0]?.foldedPath).toBe('src/a.ts');
  });

  it('reuses prior entry objects for an appended page and folds only the suffix', () => {
    const first = [makeFile('src/a.ts'), makeFile('src/b.ts')];
    const appended = [makeFile('src/c.ts'), makeFile('src/d.ts')];
    const firstPrepared = prepareNavigatorFiles(first);
    foldMock.mockClear();

    const cumulative = [...first, ...appended];
    const secondPrepared = prepareNavigatorFiles(cumulative, firstPrepared);

    expect(secondPrepared.files).toBe(cumulative);
    expect(secondPrepared.entries[0]).toBe(firstPrepared.entries[0]);
    expect(secondPrepared.entries[1]).toBe(firstPrepared.entries[1]);
    expect(secondPrepared.entries.slice(2).map(entry => entry.file)).toEqual(appended);
    expect(foldMock.mock.calls.map(([value]) => value)).toEqual(['src/c.ts', 'src/d.ts']);
  });

  it('rebuilds every entry when the list is replaced, reordered, or reset', () => {
    const a = makeFile('src/a.ts');
    const b = makeFile('src/b.ts');
    const c = makeFile('src/c.ts');
    const prepared = prepareNavigatorFiles([a, b, c]);

    const previousEntries = new Set(prepared.entries);

    const replacement = makeFile('src/b.ts');
    const replaced = prepareNavigatorFiles([a, replacement, c], prepared);
    expect(replaced.entries.some(entry => previousEntries.has(entry))).toBe(false);
    expect(replaced.entries[1]?.file).toBe(replacement);

    const reordered = prepareNavigatorFiles([b, a, c], prepared);
    expect(reordered.entries.some(entry => previousEntries.has(entry))).toBe(false);
    expect(reordered.entries[0]).not.toBe(prepared.entries[1]);
    expect(reordered.entries[0]?.file).toBe(b);

    const reset = prepareNavigatorFiles([a], prepared);
    expect(reset.entries).toHaveLength(1);
    expect(reset.entries.some(entry => previousEntries.has(entry))).toBe(false);
  });
});

describe('countNavigatorViewedFiles', () => {
  it('scans only the appended suffix when the viewed predicate is unchanged', () => {
    const first = [makeFile('src/a.ts'), makeFile('src/b.ts')];
    const viewed = new Set(['src/a.ts', 'src/c.ts']);
    const isViewed = vi.fn((path: string) => viewed.has(path));

    const firstState = countNavigatorViewedFiles(null, first, isViewed);
    expect(firstState.count).toBe(1);
    expect(isViewed.mock.calls.map(([path]) => path)).toEqual(['src/a.ts', 'src/b.ts']);

    isViewed.mockClear();
    const appended = [makeFile('src/c.ts'), makeFile('src/d.ts')];
    const cumulative = [...first, ...appended];
    const secondState = countNavigatorViewedFiles(firstState, cumulative, isViewed);

    expect(secondState.count).toBe(2);
    expect(isViewed.mock.calls.map(([path]) => path)).toEqual(['src/c.ts', 'src/d.ts']);
  });

  it('recounts every loaded file when the viewed-set predicate changes identity', () => {
    const first = [makeFile('src/a.ts'), makeFile('src/b.ts')];
    const cumulative = [...first, makeFile('src/c.ts')];
    const firstState = countNavigatorViewedFiles(null, first, () => false);

    const flipped = new Set(['src/a.ts', 'src/c.ts']);
    const nextIsViewed = vi.fn((path: string) => flipped.has(path));
    const secondState = countNavigatorViewedFiles(firstState, cumulative, nextIsViewed);

    expect(secondState.count).toBe(2);
    expect(nextIsViewed.mock.calls.map(([path]) => path)).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
    ]);
  });

  it('recounts every loaded file when the list is not an append of the same prefix', () => {
    const first = [makeFile('src/a.ts'), makeFile('src/b.ts')];
    const isViewed = vi.fn((path: string) => path.endsWith('a.ts'));
    const firstState = countNavigatorViewedFiles(null, first, isViewed);

    isViewed.mockClear();
    const reordered = first.toReversed();
    const secondState = countNavigatorViewedFiles(firstState, reordered, isViewed);

    expect(secondState.count).toBe(1);
    expect(isViewed.mock.calls.map(([path]) => path)).toEqual(['src/b.ts', 'src/a.ts']);
  });
});
