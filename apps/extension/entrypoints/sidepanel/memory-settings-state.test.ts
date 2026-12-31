/* eslint-disable max-lines -- Memory settings selection and prepared-entry parity coverage share fixtures. */
import { describe, expect, it, vi } from 'vitest';
import type { AgentMemory } from '@/src/shared/agent-memories';
import { formatLocalListDate } from './format-local-date';
import {
  deriveMemoriesSettingsView,
  deriveMemoriesSettingsViewFromPrepared,
  formatMemorySourceDomain,
  prepareMemorySettingsEntries,
  toMemorySettingsListItem,
} from './memory-settings-state';
import type { MemorySettingsListItem, MemoriesSettingsView } from './memory-settings-state';

const memory = (overrides: Partial<AgentMemory> = {}): AgentMemory => ({
  createdAt: 1_700_000_000_000,
  id: 'mem-1',
  pageTitle: 'Example',
  pageUrl: 'https://example.com/path',
  text: 'Stored text about widgets',
  ...overrides,
});

describe('memory source domain formatting', () => {
  it('returns hostname for http(s) URLs', () => {
    expect(formatMemorySourceDomain('https://docs.example.com/a?q=1')).toBe('docs.example.com');
  });

  it('omits empty, invalid, and file URLs', () => {
    expect(formatMemorySourceDomain('')).toBeUndefined();
    expect(formatMemorySourceDomain('[invalid URL]')).toBeUndefined();
    expect(formatMemorySourceDomain('not a url')).toBeUndefined();
    expect(formatMemorySourceDomain('file:///tmp/x')).toBeUndefined();
  });
});

describe('memory list date formatting', () => {
  it('formats the local calendar date, not the UTC date', () => {
    expect(formatLocalListDate(new Date(2024, 0, 15, 0, 30).getTime())).toBe('2024-01-15');
    expect(formatLocalListDate(new Date(2024, 0, 15, 23, 30).getTime())).toBe('2024-01-15');
  });
});

describe('memory settings list item mapping', () => {
  it('prefers note for preview and builds a unique delete label', () => {
    const item = toMemorySettingsListItem(
      memory({ note: 'Remember this', text: 'Longer body text' })
    );
    expect(item.preview).toBe('Remember this');
    expect(item.deleteAriaLabel).toBe('Delete memory "Remember this"');
    expect(item.domain).toBe('example.com');
  });

  it('falls back to text when note is absent', () => {
    expect(toMemorySettingsListItem(memory()).preview).toBe('Stored text about widgets');
  });
});

describe('memories settings view selection', () => {
  it('shows loading while not loaded', () => {
    expect(
      deriveMemoriesSettingsView({
        isLoaded: false,
        loadError: false,
        memories: [memory()],
        query: '',
      })
    ).toStrictEqual({ kind: 'loading' });
  });

  it('shows load error after load fails', () => {
    expect(
      deriveMemoriesSettingsView({
        isLoaded: true,
        loadError: true,
        memories: [],
        query: '',
      })
    ).toStrictEqual({ kind: 'loadError' });
  });

  it('shows empty when loaded with zero memories', () => {
    expect(
      deriveMemoriesSettingsView({
        isLoaded: true,
        loadError: false,
        memories: [],
        query: '',
      })
    ).toStrictEqual({ kind: 'empty' });
  });

  it('lists memories newest-first', () => {
    const older = memory({ createdAt: 100, id: 'old', text: 'Older' });
    const newer = memory({ createdAt: 200, id: 'new', text: 'Newer' });
    const view = deriveMemoriesSettingsView({
      isLoaded: true,
      loadError: false,
      memories: [older, newer],
      query: '',
    });

    expect(view).toStrictEqual({
      items: [
        {
          dateLabel: formatLocalListDate(200),
          deleteAriaLabel: 'Delete memory "Newer"',
          domain: 'example.com',
          id: 'new',
          pageTitle: 'Example',
          preview: 'Newer',
        },
        {
          dateLabel: formatLocalListDate(100),
          deleteAriaLabel: 'Delete memory "Older"',
          domain: 'example.com',
          id: 'old',
          pageTitle: 'Example',
          preview: 'Older',
        },
      ],
      kind: 'list',
    });
  });

  it('does not flash empty during loadError when prior memories exist', () => {
    // LoadError wins after isLoaded — list is not shown until reload succeeds.
    expect(
      deriveMemoriesSettingsView({
        isLoaded: true,
        loadError: true,
        memories: [memory()],
        query: '',
      })
    ).toStrictEqual({ kind: 'loadError' });
  });

  it('exposes a sanitized page title on each list item and excludes it from filtering', () => {
    const injected = memory({
      id: 'injected',
      pageTitle: '  Poison\u202E\u0007\nKeyword  ',
      text: 'Ordinary stored text',
    });

    expect(toMemorySettingsListItem(injected).pageTitle).toBe('Poison Keyword');
    expect(
      deriveMemoriesSettingsView({
        isLoaded: true,
        loadError: false,
        memories: [injected],
        query: 'Poison',
      })
    ).toStrictEqual({ kind: 'noMatches' });
  });

  it('filters the list by token with case-insensitive prefixes', () => {
    const reply = memory({
      createdAt: 300,
      id: 'reply',
      note: 'Reply style',
      pageUrl: 'https://example.com/chat',
      text: 'User prefers concise replies and metric units.',
    });
    const other = memory({ createdAt: 200, id: 'other', text: 'Unrelated note about widgets' });

    expect(
      deriveMemoriesSettingsView({
        isLoaded: true,
        loadError: false,
        memories: [reply, other],
        query: 'REPLY preferences',
      })
    ).toStrictEqual({
      items: [toMemorySettingsListItem(reply)],
      kind: 'list',
    });

    expect(
      deriveMemoriesSettingsView({
        isLoaded: true,
        loadError: false,
        memories: [reply, other],
        query: 'widgets',
      })
    ).toStrictEqual({
      items: [toMemorySettingsListItem(other)],
      kind: 'list',
    });
  });

  it('matches short and four-character prefixes and rejects longer query tokens', () => {
    const entry = memory({ id: 'prefixes', pageUrl: '', text: 'replies metric prefers abc' });

    expect(listIdsForQuery(entry, 're')).toStrictEqual(['prefixes']);
    expect(listIdsForQuery(entry, 'reple')).toStrictEqual(['prefixes']);
    expect(listIdsForQuery(entry, 'preferences')).toStrictEqual(['prefixes']);
    expect(listIdsForQuery(entry, 'abcd')).toStrictEqual([]);
  });

  it('filters warm prepared entries with one prefix probe per query token', () => {
    const prepared = prepareMemorySettingsEntries([
      memory({ id: 'reply', pageUrl: '', text: 'User prefers concise replies' }),
    ]);
    let startsWithCalls = 0;
    let hasCalls = 0;
    // eslint-disable-next-line typescript/unbound-method -- Wrapped below to count prototype calls.
    const originalStartsWith = String.prototype.startsWith;
    // eslint-disable-next-line typescript/unbound-method -- Wrapped below to count prototype calls.
    const originalHas = Set.prototype.has;
    const startsWith = vi
      .spyOn(String.prototype, 'startsWith')
      .mockImplementation(function countStartsWith(
        this: string,
        ...args: Parameters<string['startsWith']>
      ) {
        startsWithCalls += 1;
        return originalStartsWith.apply(this, args);
      });
    const has = vi.spyOn(Set.prototype, 'has').mockImplementation(function countHas(
      this: Set<unknown>,
      value: unknown
    ) {
      hasCalls += 1;
      return originalHas.call(this, value);
    });
    let view: MemoriesSettingsView = { kind: 'loading' };
    try {
      view = deriveMemoriesSettingsViewFromPrepared({
        entries: prepared,
        isLoaded: true,
        loadError: false,
        query: 'reply preferences',
      });
    } finally {
      has.mockRestore();
      startsWith.mockRestore();
    }
    const ids = requireListItems(view).map(item => item.id);
    expect(startsWithCalls).toBe(0);
    expect(hasCalls).toBe(2);
    expect(ids).toStrictEqual(['reply']);
  });

  it('reports no matches when the filter excludes every memory', () => {
    expect(
      deriveMemoriesSettingsView({
        isLoaded: true,
        loadError: false,
        memories: [memory()],
        query: 'zzzz',
      })
    ).toStrictEqual({ kind: 'noMatches' });
  });
});

const requireListItems = (view: MemoriesSettingsView): readonly MemorySettingsListItem[] => {
  if (view.kind !== 'list') {
    throw new Error(`Expected a list view, received ${view.kind}`);
  }

  return view.items;
};

const listIdsForQuery = (entry: AgentMemory, query: string): string[] => {
  const view = deriveMemoriesSettingsView({
    isLoaded: true,
    loadError: false,
    memories: [entry],
    query,
  });
  return view.kind === 'list' ? view.items.map(item => item.id) : [];
};

describe('prepared memories settings view parity', () => {
  const memories = [
    memory({
      createdAt: 300,
      id: 'reply',
      note: 'Reply style',
      pageUrl: 'https://example.com/chat',
      text: 'User prefers concise replies and metric units.',
    }),
    memory({ createdAt: 100, id: 'old', text: 'Older note about widgets' }),
    memory({ createdAt: 200, id: 'mid', text: 'Middle note about plans' }),
  ];

  it('matches deriveMemoriesSettingsView for loading, errors, empty, and every query', () => {
    const prepared = prepareMemorySettingsEntries(memories);
    const queries = ['', 'NEWER', 'widgets', 'zzzz', 'REPLY preferences'];
    expect(
      queries.map(query =>
        deriveMemoriesSettingsViewFromPrepared({
          entries: prepared,
          isLoaded: true,
          loadError: false,
          query,
        })
      )
    ).toStrictEqual(
      queries.map(query =>
        deriveMemoriesSettingsView({ isLoaded: true, loadError: false, memories, query })
      )
    );

    const states = [
      { isLoaded: false, loadError: false },
      { isLoaded: true, loadError: true },
    ];
    expect(
      states.map(state =>
        deriveMemoriesSettingsViewFromPrepared({
          entries: prepared,
          isLoaded: state.isLoaded,
          loadError: state.loadError,
          query: '',
        })
      )
    ).toStrictEqual(
      states.map(state =>
        deriveMemoriesSettingsView({
          isLoaded: state.isLoaded,
          loadError: state.loadError,
          memories,
          query: '',
        })
      )
    );

    const empty = prepareMemorySettingsEntries([]);
    expect(
      deriveMemoriesSettingsViewFromPrepared({
        entries: empty,
        isLoaded: true,
        loadError: false,
        query: '',
      })
    ).toStrictEqual({ kind: 'empty' });
  });

  it('keeps entries newest-first and reuses the same prepared items', () => {
    const prepared = prepareMemorySettingsEntries(memories);
    expect(prepared.map(entry => entry.item.id)).toStrictEqual(['reply', 'mid', 'old']);
    const view = deriveMemoriesSettingsViewFromPrepared({
      entries: prepared,
      isLoaded: true,
      loadError: false,
      query: '',
    });
    expect(view).toStrictEqual({
      items: prepared.map(entry => entry.item),
      kind: 'list',
    });
    const items = requireListItems(view);
    expect(items).toHaveLength(prepared.length);
    expect(items.every((item, index) => item === prepared[index]?.item)).toBe(true);
  });
});
