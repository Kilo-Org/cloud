import type * as FoldForSearchModule from '@/i18n/fold-for-search';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { foldForSearch } from '@/i18n/fold-for-search';
import {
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
});
