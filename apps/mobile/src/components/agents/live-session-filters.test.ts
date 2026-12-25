import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import {
  buildLiveFilterOptions,
  clearLiveSessionFilterCache,
  filterLiveSessions,
  type LiveFilterSession,
  liveSessionPlatformBucket,
  type LiveSessionQuery,
} from './live-session-filters';

const fold = vi.hoisted(() => ({ calls: 0 }));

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
  fold.calls = 0;
});

afterEach(async () => {
  clearLiveSessionFilterCache();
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
const CLI = {
  id: 'cli',
  title: 'Bump deps',
  gitUrl: 'git@github.com:kilo/app.git',
  gitBranch: 'feature/session-search',
  createdOnPlatform: 'cli',
};
const VSCODE = {
  id: 'vscode',
  title: 'Rename the module',
  gitUrl: 'https://github.com/kilo/cloud.git',
  createdOnPlatform: 'vscode',
  associatedPr: { number: 42, title: 'Harden live search' },
};
const BARE = { id: 'bare', title: '', gitUrl: null, createdOnPlatform: 'unknown' };
const PLACEHOLDER = {
  id: 'placeholder',
  title: 'New session - 2026-09-21T15:44:47.176Z',
  gitUrl: null,
  createdOnPlatform: 'cli',
};

const query = (over: Partial<LiveSessionQuery> = {}): LiveSessionQuery => ({
  platformFilter: [],
  projectFilter: [],
  searchQuery: '',
  ...over,
});
const search = (searchQuery: string) => query({ searchQuery });

describe('liveSessionPlatformBucket', () => {
  it('folds platform variants into the filter bucket', () => {
    expect(liveSessionPlatformBucket('cloud-agent-web')).toBe('cloud-agent');
    expect(liveSessionPlatformBucket('agent-manager')).toBe('extension');
    expect(liveSessionPlatformBucket('cli')).toBe('cli');
    expect(liveSessionPlatformBucket('desktop')).toBe('desktop');
  });

  it('buckets an unlisted platform as other and an unknown origin as null', () => {
    expect(liveSessionPlatformBucket('jetbrains')).toBe('other');
    expect(liveSessionPlatformBucket('unknown')).toBeNull();
    expect(liveSessionPlatformBucket(undefined)).toBeNull();
  });
});

describe('buildLiveFilterOptions', () => {
  it('offers each repository once, sorted, and skips rows without one', () => {
    const { projectOptions } = buildLiveFilterOptions([CLOUD, VSCODE, CLI, BARE]);
    expect(projectOptions).toEqual([
      { gitUrl: 'git@github.com:kilo/app.git', displayName: 'kilo/app' },
      { gitUrl: 'https://github.com/kilo/cloud.git', displayName: 'kilo/cloud' },
    ]);
  });

  it('merges repositories that render to one label into a single option', () => {
    const ssh = {
      id: 'ssh',
      title: 'ssh clone',
      gitUrl: 'git@github.com:kilo/cloud.git',
      createdOnPlatform: 'cli',
    };
    const https = {
      id: 'https',
      title: 'https clone',
      gitUrl: 'https://github.com/kilo/cloud.git',
      createdOnPlatform: 'cli',
    };
    // First-seen git URL wins, so the option stays stable across renders.
    expect(buildLiveFilterOptions([ssh, https]).projectOptions).toEqual([
      { gitUrl: 'git@github.com:kilo/cloud.git', displayName: 'kilo/cloud' },
    ]);
  });

  it('offers only the live platform buckets in canonical order and nothing for an empty list', () => {
    expect(buildLiveFilterOptions([CLI, VSCODE, CLOUD, BARE]).platformOptions).toEqual([
      'cloud-agent',
      'extension',
      'cli',
    ]);
    expect(buildLiveFilterOptions([])).toEqual({ projectOptions: [], platformOptions: [] });
  });
});

describe('filterLiveSessions', () => {
  const sessions = [CLOUD, CLI, VSCODE, BARE];
  const ids = (rows: LiveFilterSession[], over: Partial<LiveSessionQuery> = {}) =>
    filterLiveSessions(rows, query(over)).map(s => s.id);

  it('returns the list untouched when nothing narrows it', () => {
    expect(filterLiveSessions(sessions, query())).toBe(sessions);
    expect(filterLiveSessions(sessions, search('   '))).toBe(sessions);
  });

  it('keeps only the selected repository', () => {
    expect(ids(sessions, { projectFilter: ['https://github.com/kilo/cloud.git'] })).toEqual([
      'cloud',
      'vscode',
    ]);
  });

  it('matches a platform bucket across its variants and aliases', () => {
    expect(ids(sessions, { platformFilter: ['cloud-agent'] })).toEqual(['cloud']);
    expect(ids(sessions, { platformFilter: ['extension'] })).toEqual(['vscode']);
    // A legacy record can hold `cloud-agent-web`; the badge and the sheet
    // collapse it to the single `cloud-agent` row, so the list must too.
    expect(ids(sessions, { platformFilter: ['cloud-agent-web'] })).toEqual(['cloud']);
    expect(ids(sessions, { platformFilter: ['agent-manager'] })).toEqual(['vscode']);
  });

  it('matches every alias of a merged repository from one stored URL', () => {
    const aliases = [
      { id: 'ssh', gitUrl: 'git@github.com:kilo/cloud.git', createdOnPlatform: 'cli' },
      { id: 'https', gitUrl: 'https://github.com/kilo/cloud.git', createdOnPlatform: 'cli' },
    ];
    expect(ids(aliases, { projectFilter: ['https://github.com/kilo/cloud.git'] })).toEqual([
      'ssh',
      'https',
    ]);
    expect(ids(aliases, { projectFilter: ['git@github.com:kilo/cloud.git'] })).toEqual([
      'ssh',
      'https',
    ]);
  });

  it('combines every dimension with AND', () => {
    expect(
      ids(sessions, {
        platformFilter: ['cli'],
        projectFilter: ['https://github.com/kilo/cloud.git'],
      })
    ).toHaveLength(0);
    expect(
      ids(sessions, {
        platformFilter: ['cli'],
        projectFilter: ['git@github.com:kilo/app.git'],
      })
    ).toEqual(['cli']);
  });

  it('searches mid-string in the title case-insensitively', () => {
    expect(ids(sessions, { searchQuery: '  LOGIN REDI ' })).toEqual(['cloud']);
  });

  it('matches an accented title and PR title from an unaccented query', () => {
    const accented = {
      id: 'accented',
      title: 'Revisão do fluxo',
      gitUrl: null,
      createdOnPlatform: 'cli',
      associatedPr: { number: 7, title: 'Análise de desempenho' },
    };
    expect(ids([accented], { searchQuery: 'revisao' })).toEqual(['accented']);
    expect(ids([accented], { searchQuery: 'analise DE desempenho' })).toEqual(['accented']);
  });

  it('searches mid-string in other session metadata case-insensitively', () => {
    expect(ids(sessions, { searchQuery: 'SSION-SEA' })).toEqual(['cli']);
    expect(ids(sessions, { searchQuery: 'LIVE SEA' })).toEqual(['vscode']);
  });

  it('searches the repository name too', () => {
    expect(ids(sessions, { searchQuery: 'kilo/app' })).toEqual(['cli']);
  });

  it('searches the decoded branch the row paints, and the stored branch', () => {
    // The row paints `sessionBranchLabel(gitBranch)`, so the visible branch
    // text must find the row even though the stored value is percent-encoded.
    const branchSessions = [
      {
        id: 'encoded',
        title: 'Reissue the invoice export',
        gitBranch: 'fix/%E8%AB%8B%E6%B1%82%E6%9B%B8',
        createdOnPlatform: 'cli',
      },
      {
        id: 'plain',
        title: 'Backfill the retry budget',
        gitBranch: 'fix/checkout-retries',
        createdOnPlatform: 'cli',
      },
    ];
    expect(ids(branchSessions, { searchQuery: '請求書' })).toEqual(['encoded']);
    expect(ids(branchSessions, { searchQuery: 'checkout' })).toEqual(['plain']);
  });

  it('never claims a row with an unknown origin or no repository', () => {
    expect(ids(sessions, { platformFilter: ['other'] })).toHaveLength(0);
    expect(ids([BARE], { projectFilter: ['https://github.com/kilo/cloud.git'] })).toHaveLength(0);
  });

  it('does not index the raw creation-default title', () => {
    // The row paints the generic "Untitled session" label for this title (or
    // whatever the platform default is), so searching for the placeholder's
    // ISO timestamp must never surface the row.
    expect(ids([PLACEHOLDER, CLOUD], { searchQuery: '2026-09-21' })).toHaveLength(0);
    expect(ids([PLACEHOLDER, CLOUD], { searchQuery: 'new session' })).toHaveLength(0);
  });

  it('still indexes the resolved title of a real session alongside a placeholder row', () => {
    expect(ids([PLACEHOLDER, CLOUD], { searchQuery: 'LOGIN REDI' })).toEqual(['cloud']);
  });

  it('does not match search text across adjacent fields', () => {
    const adjacent = { id: 'abc', title: 'def', gitUrl: null, createdOnPlatform: 'cli' };
    expect(ids([adjacent], { searchQuery: 'bcde' })).toHaveLength(0);
  });

  it('skips search folding for rows excluded by platform or repository filters', () => {
    const cliRows = [
      {
        id: 'cli-one',
        title: 'Alpha',
        gitUrl: 'https://github.com/kilo/app.git',
        createdOnPlatform: 'cli',
      },
      { id: 'cli-two', title: 'Beta', gitUrl: null, createdOnPlatform: 'cli' },
    ];
    filterLiveSessions(cliRows, query({ platformFilter: ['cloud-agent'], searchQuery: 'alpha' }));
    // Only the query itself is folded; no excluded row derives or folds fields.
    expect(fold.calls).toBe(1);

    fold.calls = 0;
    filterLiveSessions(
      cliRows.slice(0, 1),
      query({ projectFilter: ['https://github.com/kilo/cloud.git'], searchQuery: 'alpha' })
    );
    expect(fold.calls).toBe(1);
  });

  it('reuses cached search haystacks across keystrokes', () => {
    const rows = [CLOUD, CLI];
    expect(filterLiveSessions(rows, search('alpha'))).toHaveLength(0);
    expect(fold.calls).toBeGreaterThan(1);

    fold.calls = 0;
    expect(filterLiveSessions(rows, search('login')).map(s => s.id)).toEqual(['cloud']);
    // Only the new query folds; both session haystacks came from the cache.
    expect(fold.calls).toBe(1);
  });

  it('expires cached entries after the TTL and evicts least recently used entries', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    filterLiveSessions([CLOUD], search('login'));
    fold.calls = 0;
    now.mockReturnValue(1_000_000 + 10 * 60_000);
    expect(filterLiveSessions([CLOUD], search('login')).map(s => s.id)).toEqual(['cloud']);
    expect(fold.calls).toBeGreaterThan(1);

    vi.restoreAllMocks();
    const many = Array.from({ length: 250 }, (_, index) => ({
      id: `session-${index}`,
      title: `Title ${index}`,
      gitUrl: null,
      createdOnPlatform: 'cli',
    }));
    filterLiveSessions(many, search('title'));
    fold.calls = 0;
    filterLiveSessions(many.slice(0, 1), search('title'));
    // The first session was evicted, so its haystack folds again.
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
