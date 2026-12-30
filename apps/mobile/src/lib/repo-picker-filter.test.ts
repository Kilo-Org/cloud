import { describe, expect, it, vi } from 'vitest';

import { foldForSearch } from '@/i18n/fold-for-search';

import { type RepoOption } from './picker-bridge';
import { filterRepoPickerOptions, prefoldRepoPickerOptions } from './repo-picker-filter';

vi.mock('@/i18n/fold-for-search', async importOriginal => {
  const actual = await importOriginal<{ foldForSearch: typeof foldForSearch }>();
  return {
    ...actual,
    foldForSearch: vi.fn(actual.foldForSearch),
  };
});

const foldForSearchSpy = vi.mocked(foldForSearch);

const repositories: RepoOption[] = [
  { fullName: 'Kilo-Org/cloud', isPrivate: true, platform: 'github' },
  { fullName: 'octocat/Hello-World', isPrivate: false, platform: 'github' },
  { fullName: 'acme/widgets', isPrivate: true, platform: 'github' },
];

describe('prefoldRepoPickerOptions', () => {
  it('folds each row once, copies the rows, and preserves caller order', () => {
    const rows = [
      { id: 'b', fullName: 'Acme/Widgets' },
      { id: 'a', fullName: 'Kilo-Org/Cloud' },
    ];
    foldForSearchSpy.mockClear();

    const prefolded = prefoldRepoPickerOptions(rows);

    expect(foldForSearchSpy).toHaveBeenCalledTimes(2);
    expect(foldForSearchSpy).toHaveBeenNthCalledWith(1, 'Acme/Widgets');
    expect(foldForSearchSpy).toHaveBeenNthCalledWith(2, 'Kilo-Org/Cloud');
    expect(prefolded).toEqual([
      { id: 'b', fullName: 'Acme/Widgets', foldedFullName: 'acme/widgets' },
      { id: 'a', fullName: 'Kilo-Org/Cloud', foldedFullName: 'kilo-org/cloud' },
    ]);
    expect(prefolded[0]).not.toBe(rows[0]);
    expect(prefolded[1]).not.toBe(rows[1]);
    expect(rows[0]).toEqual({ id: 'b', fullName: 'Acme/Widgets' });
  });

  it('keeps an existing folded name instead of folding that row again', () => {
    const rows = [
      { fullName: 'acme/repo-1', foldedFullName: 'acme/repo-1-precomputed' },
      { fullName: 'Acme/Widgets' },
    ];
    foldForSearchSpy.mockClear();

    const prefolded = prefoldRepoPickerOptions(rows);

    expect(foldForSearchSpy).toHaveBeenCalledTimes(1);
    expect(foldForSearchSpy).toHaveBeenCalledWith('Acme/Widgets');
    expect(prefolded.map(row => row.foldedFullName)).toEqual([
      'acme/repo-1-precomputed',
      'acme/widgets',
    ]);
  });

  it('folds only the query when filtering a prefolded snapshot', () => {
    const rows = [{ fullName: 'acme/répo-1' }, { fullName: 'acme/widgets' }];
    const prefolded = prefoldRepoPickerOptions(rows);
    foldForSearchSpy.mockClear();

    expect(filterRepoPickerOptions({ repositories: prefolded, search: 'RËPO' })).toEqual([
      prefolded[0],
    ]);
    expect(foldForSearchSpy).toHaveBeenCalledTimes(1);
    expect(foldForSearchSpy).toHaveBeenCalledWith('RËPO');
  });
});

describe('filterRepoPickerOptions', () => {
  it('returns all repositories in backend order when search is empty', () => {
    expect(filterRepoPickerOptions({ repositories, search: '' })).toEqual(repositories);
    expect(filterRepoPickerOptions({ repositories, search: '   ' })).toEqual(repositories);
  });

  it('filters repositories by full name case-insensitively', () => {
    expect(filterRepoPickerOptions({ repositories, search: 'hello' })).toEqual([repositories[1]]);
    expect(filterRepoPickerOptions({ repositories, search: 'KILO-ORG/CLOUD' })).toEqual([
      repositories[0],
    ]);
  });

  it('matches the owner half of the full name too', () => {
    expect(
      filterRepoPickerOptions({ repositories, search: 'acme' }).map(repo => repo.fullName)
    ).toEqual(['acme/widgets']);
  });

  it('ignores whitespace around a typed query', () => {
    expect(
      filterRepoPickerOptions({ repositories, search: '  widgets  ' }).map(repo => repo.fullName)
    ).toEqual(['acme/widgets']);
  });

  it('keeps the caller order of the rows that match', () => {
    const rows = [
      { id: 'b', fullName: 'acme/cloud-tools' },
      { id: 'a', fullName: 'Kilo-Org/cloud' },
    ];
    expect(filterRepoPickerOptions({ repositories: rows, search: 'cloud' })).toEqual(rows);
  });

  it('matches an accented query against an unaccented full name', () => {
    const rows = [{ fullName: 'acme/repo-1' }];
    expect(filterRepoPickerOptions({ repositories: rows, search: 'rëpo' })).toEqual(rows);
    expect(filterRepoPickerOptions({ repositories: rows, search: 'repo' })).toEqual(rows);
  });

  it('matches nothing when no full name contains the query', () => {
    expect(filterRepoPickerOptions({ repositories, search: 'missing' })).toEqual([]);
  });
});
