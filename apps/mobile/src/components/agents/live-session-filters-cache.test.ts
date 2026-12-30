import type * as GitUrlProjectModule from '@kilocode/app-shared/git-url-project';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import {
  buildLiveFilterOptions,
  clearLiveSessionFilterCache,
  filterLiveSessions,
  type LiveSessionQuery,
} from './live-session-filters';
import { clearProjectOptionCache } from './session-list-helpers';

const fold = vi.hoisted(() => ({ calls: 0 }));
const format = vi.hoisted(() => ({ calls: 0 }));

vi.mock('@kilocode/app-shared/git-url-project', async importOriginal => {
  const actual = await importOriginal<typeof GitUrlProjectModule>();
  return {
    ...actual,
    formatGitUrlProject: (gitUrl: string) => {
      format.calls += 1;
      return actual.formatGitUrlProject(gitUrl);
    },
  };
});

vi.mock('@/i18n/fold-for-search', async importOriginal => {
  const actual = await importOriginal<{ foldForSearch: (value: string) => string }>();
  return {
    foldForSearch: (value: string) => {
      fold.calls += 1;
      return actual.foldForSearch(value);
    },
  };
});

beforeEach(() => {
  clearLiveSessionFilterCache();
  clearProjectOptionCache();
  fold.calls = 0;
  format.calls = 0;
});

afterEach(async () => {
  clearLiveSessionFilterCache();
  clearProjectOptionCache();
  vi.restoreAllMocks();
  if (i18n.language !== 'en') {
    await i18n.changeLanguage('en');
  }
});

const CLOUD = {
  id: 'cloud',
  title: 'Fix the login redirect',
  gitUrl: 'https://github.com/kilo/cloud.git',
  createdOnPlatform: 'cloud-agent-web',
};

const query = (over: Partial<LiveSessionQuery> = {}): LiveSessionQuery => ({
  platformFilter: [],
  projectFilter: [],
  searchQuery: '',
  ...over,
});
const search = (searchQuery: string) => query({ searchQuery });

describe('live session filter cache', () => {
  it('reuses the cached repository label and key across filter rebuilds', () => {
    const rows = [
      CLOUD,
      {
        id: 'related',
        title: 'Related row',
        gitUrl: 'https://github.com/kilo/APP.git',
        createdOnPlatform: 'cli',
      },
    ];
    expect(buildLiveFilterOptions(rows).projectOptions).toEqual([
      { gitUrl: 'https://github.com/kilo/APP.git', displayName: 'kilo/APP' },
      { gitUrl: 'https://github.com/kilo/cloud.git', displayName: 'kilo/cloud' },
    ]);
    expect(format.calls).toBe(2);

    // Heartbeat refreshes hand over new array instances with the same URLs.
    expect(buildLiveFilterOptions([...rows]).projectOptions).toHaveLength(2);
    expect(
      filterLiveSessions(
        [...rows],
        query({ projectFilter: [CLOUD.gitUrl], searchQuery: 'LOGIN' })
      ).map(session => session.id)
    ).toEqual(['cloud']);
    expect(format.calls).toBe(2);
  });

  it('expires cached entries after the TTL', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    filterLiveSessions([CLOUD], search('login'));
    fold.calls = 0;
    now.mockReturnValue(1_000_000 + 10 * 60_000);
    expect(filterLiveSessions([CLOUD], search('login')).map(s => s.id)).toEqual(['cloud']);
    expect(fold.calls).toBeGreaterThan(1);
  });

  it('caches the supported live-set size across keystrokes', () => {
    // The server can return up to 500 cloud-agent candidates plus live CLI
    // rows; a cache smaller than that misses every row on every keystroke.
    const live = Array.from({ length: 500 }, (_, index) => ({
      id: `session-${index}`,
      title: `Title ${index}`,
      gitUrl: null,
      createdOnPlatform: 'cli',
    }));
    expect(filterLiveSessions(live, search('title'))).toHaveLength(500);
    fold.calls = 0;
    expect(filterLiveSessions(live, search('title'))).toHaveLength(500);
    expect(fold.calls).toBe(1);
  });

  it('does not evict cached entries when a list exceeds the cache size', () => {
    const oversized = Array.from({ length: 1_100 }, (_, index) => ({
      id: `oversized-${index}`,
      title: `Oversized ${index}`,
      gitUrl: null,
      createdOnPlatform: 'cli',
    }));
    filterLiveSessions([CLOUD], search('login'));
    expect(filterLiveSessions(oversized, search('oversized'))).toHaveLength(1_100);
    fold.calls = 0;
    expect(filterLiveSessions([CLOUD], search('login')).map(s => s.id)).toEqual(['cloud']);
    // The oversized pass bypassed the cache instead of cycling entries out.
    expect(fold.calls).toBe(1);
  });

  it('sweeps expired entries before capacity eviction so live rows stay cached', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const session = (id: string) => ({
      id,
      title: `Title ${id}`,
      gitUrl: null,
      createdOnPlatform: 'cli',
    });
    filterLiveSessions([session('a')], search('title'));
    now.mockReturnValue(200_000);
    filterLiveSessions([session('b')], search('title'));
    // Move A to the most-recently-used end while it is still live.
    now.mockReturnValue(250_000);
    filterLiveSessions([session('a')], search('title'));

    // At 310_000ms A is expired and B is still live. The opportunistic sweep
    // drops A before the fillers reach capacity, so B keeps its slot.
    now.mockReturnValue(310_000);
    const fillers = Array.from({ length: 999 }, (_, index) => session(`fill-${index}`));
    filterLiveSessions(fillers, search('title'));
    fold.calls = 0;
    expect(filterLiveSessions([session('b')], search('title')).map(s => s.id)).toEqual(['b']);
    expect(fold.calls).toBe(1);
  });

  it('keeps a recently used entry while evicting the least recently used', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const session = (id: string) => ({
      id,
      title: `Title ${id}`,
      gitUrl: null,
      createdOnPlatform: 'cli',
    });
    const older = Array.from({ length: 600 }, (_, index) => session(`older-${index}`));
    const newer = Array.from({ length: 600 }, (_, index) => session(`newer-${index}`));
    const survivor = session('older-200');
    const victim = session('older-201');
    filterLiveSessions(older, search('title'));
    // Filling past the bound evicts the 200 least-recently-used entries.
    filterLiveSessions(newer, search('title'));
    // Touch the oldest surviving entry so it becomes the most recently used.
    filterLiveSessions([survivor], search('title'));
    // 200 more insertions evict the next 200 oldest entries.
    filterLiveSessions(
      Array.from({ length: 200 }, (_, index) => session(`more-${index}`)),
      search('title')
    );

    fold.calls = 0;
    expect(filterLiveSessions([survivor], search('title')).map(s => s.id)).toEqual(['older-200']);
    expect(fold.calls).toBe(1);

    fold.calls = 0;
    expect(filterLiveSessions([victim], search('title')).map(s => s.id)).toEqual(['older-201']);
    expect(fold.calls).toBeGreaterThan(1);
  });

  it('does not retain rows without an id in the cache', () => {
    const anonymous = { title: 'Anonymous row', gitUrl: null, createdOnPlatform: 'cli' };
    expect(filterLiveSessions([anonymous], search('anonymous'))).toEqual([anonymous]);
    fold.calls = 0;
    expect(filterLiveSessions([anonymous], search('anonymous'))).toEqual([anonymous]);
    // No object-keyed entry is kept, so the row's fields fold again.
    expect(fold.calls).toBeGreaterThan(1);
  });

  it('re-derives cached values when session fields mutate in place', () => {
    const session = { id: 'mutable', title: 'Alpha', gitUrl: null, createdOnPlatform: 'cli' };
    expect(filterLiveSessions([session], search('alpha')).map(s => s.id)).toEqual(['mutable']);

    session.title = 'Beta';
    expect(filterLiveSessions([session], search('alpha'))).toHaveLength(0);
    expect(filterLiveSessions([session], search('beta')).map(s => s.id)).toEqual(['mutable']);
  });

  it('re-derives cached repository keys when the active language changes', async () => {
    const session = {
      id: 'locale',
      title: 'Locale',
      gitUrl: 'https://github.com/kilo/IDEA.git',
      createdOnPlatform: 'cli',
    };
    await i18n.changeLanguage('en');
    expect(
      filterLiveSessions([session], query({ projectFilter: ['https://github.com/kilo/IDEA.git'] }))
    ).toHaveLength(1);
    await i18n.changeLanguage('tr');
    expect(
      filterLiveSessions([session], query({ projectFilter: ['https://github.com/kilo/IDEA.git'] }))
    ).toHaveLength(1);
  });
});
