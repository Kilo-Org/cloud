import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as FoldForSearch from '@/i18n/fold-for-search';

import { type RepoOption } from './picker-bridge';
import { filterRepoPickerOptions, prepareRepoPickerOptions } from './repo-picker-filter';

const workCount = vi.hoisted(() => ({ fold: 0 }));

vi.mock('@/i18n/fold-for-search', async importOriginal => {
  const actual = await importOriginal<typeof FoldForSearch>();
  return {
    ...actual,
    foldForSearch: (value: string) => {
      workCount.fold += 1;
      return actual.foldForSearch(value);
    },
  };
});

beforeEach(() => {
  workCount.fold = 0;
});

const repositories: RepoOption[] = [
  { fullName: 'Kilo-Org/cloud', isPrivate: true, platform: 'github' },
  { fullName: 'octocat/Hello-World', isPrivate: false, platform: 'github' },
  { fullName: 'acme/widgets', isPrivate: true, platform: 'github' },
];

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

describe('prepared repository search', () => {
  const catalog: RepoOption[] = Array.from({ length: 40 }, (_, index) => ({
    fullName: `Kilo-Org/rëpo-${index}`,
    isPrivate: index % 2 === 0,
    platform: 'github',
  }));

  it('folds each repository name once and only folds each query while searching', () => {
    workCount.fold = 0;
    const prepared = prepareRepoPickerOptions(catalog);
    expect(workCount.fold).toBe(catalog.length);

    workCount.fold = 0;
    expect(
      filterRepoPickerOptions({ repositories: prepared, search: 'rëpo-7' }).map(
        repo => repo.fullName
      )
    ).toEqual(['Kilo-Org/rëpo-7']);
    filterRepoPickerOptions({ repositories: prepared, search: 'kilo-org' });
    filterRepoPickerOptions({ repositories: prepared, search: 'missing' });
    expect(workCount.fold).toBe(3);
  });

  it('skips folding entirely for blank queries and preserves the prepared rows', () => {
    const prepared = prepareRepoPickerOptions(catalog);
    workCount.fold = 0;
    expect(filterRepoPickerOptions({ repositories: prepared, search: '' })).toBe(prepared);
    expect(filterRepoPickerOptions({ repositories: prepared, search: '   ' })).toBe(prepared);
    expect(workCount.fold).toBe(0);
  });

  it('preserves duplicate occurrences, order, and Unicode folding from prepared rows', () => {
    const duplicate: RepoOption = {
      fullName: 'acme/Café',
      isPrivate: false,
      platform: 'github',
    };
    const prepared = prepareRepoPickerOptions([duplicate, catalog[0] ?? duplicate, duplicate]);
    expect(filterRepoPickerOptions({ repositories: prepared, search: 'cafe' })).toEqual([
      prepared[0],
      prepared[2],
    ]);
    expect(filterRepoPickerOptions({ repositories: prepared, search: 'CAFÉ' })).toEqual([
      prepared[0],
      prepared[2],
    ]);
  });
});
