/* eslint-disable max-lines, vitest/max-expects -- page title and search contract coverage share the memory fixtures, and the token cache test asserts cache hits and invalidations in sequence. */
import { describe, expect, it, vi } from 'vitest';
import {
  MEMORY_INDEX_ENTRY_COUNT,
  MEMORY_SEARCH_RESULT_COUNT,
  MEMORY_SEARCH_TOKENS_CACHE_MAX_SIZE,
  MEMORY_SEARCH_TOKENS_CACHE_TTL_MS,
  MAX_MEMORY_PAGE_TITLE_LENGTH,
  MAX_MEMORY_TEXT_LENGTH,
  buildPendingMemoryDraft,
  extractMemorySearchTokens,
  formatAgentMemoryIndex,
  invalidateMemorySearchTokenCache,
  memoryTokensMatchSearchTokens,
  parseMemorySearchTokens,
  sanitizeMemoryPageTitle,
  searchAgentMemories,
  toAgentMemorySnippet,
} from './agent-memories';
import type { AgentMemory } from './agent-memories';

const memory = (
  overrides: Partial<AgentMemory> & Pick<AgentMemory, 'id' | 'text'>
): AgentMemory => ({
  createdAt: 1_700_000_000_000,
  pageTitle: 'Example',
  pageUrl: 'https://example.com/path',
  ...overrides,
});

describe('pending memory draft builder', () => {
  it('returns undefined for empty or whitespace selections', () => {
    expect(
      buildPendingMemoryDraft({
        now: 100,
        pageTitle: 'Title',
        pageUrl: 'https://example.com',
        selectionText: '',
      })
    ).toBeUndefined();
    expect(
      buildPendingMemoryDraft({
        now: 100,
        pageTitle: 'Title',
        pageUrl: 'https://example.com',
        selectionText: '   \n\t  ',
      })
    ).toBeUndefined();
    expect(
      buildPendingMemoryDraft({
        now: 100,
        pageTitle: 'Title',
        pageUrl: 'https://example.com',
        selectionText: undefined,
      })
    ).toBeUndefined();
  });

  it('trims text, sanitizes URL, stamps createdAt, and flags truncation', () => {
    const long = `${'a'.repeat(MAX_MEMORY_TEXT_LENGTH)}EXTRA`;
    expect(
      buildPendingMemoryDraft({
        now: 42,
        pageTitle: 'Docs',
        pageUrl: 'https://example.com/path?q=1#hash',
        selectionText: `  ${long}  `,
      })
    ).toStrictEqual({
      createdAt: 42,
      pageTitle: 'Docs',
      pageUrl: 'https://example.com/path',
      text: 'a'.repeat(MAX_MEMORY_TEXT_LENGTH),
      truncated: true,
    });
  });

  it('keeps empty pageUrl as empty and maps invalid URLs to the sanitizer fallback', () => {
    expect(
      buildPendingMemoryDraft({
        now: 1,
        pageTitle: 'T',
        pageUrl: '',
        selectionText: 'hello',
      })
    ).toMatchObject({ pageUrl: '', text: 'hello' });
    expect(
      buildPendingMemoryDraft({
        now: 1,
        pageTitle: 'T',
        pageUrl: 'not-a-url',
        selectionText: 'hello',
      })
    ).toMatchObject({ pageUrl: '[invalid URL]', text: 'hello' });
  });

  it('omits truncated when under the cap', () => {
    expect(
      buildPendingMemoryDraft({
        now: 9,
        pageTitle: 'T',
        pageUrl: 'https://example.com',
        selectionText: 'short',
      })
    ).toStrictEqual({
      createdAt: 9,
      pageTitle: 'T',
      pageUrl: 'https://example.com/',
      text: 'short',
    });
  });

  it('sanitizes and bounds untrusted page titles', () => {
    const rawTitle = `  Evil\u202E\u0007\nTitle  ${'z'.repeat(300)}  `;
    const draft = buildPendingMemoryDraft({
      now: 10,
      pageTitle: rawTitle,
      pageUrl: 'https://example.com',
      selectionText: 'selection',
    });

    expect(draft?.pageTitle).toBe(sanitizeMemoryPageTitle(rawTitle));
    expect(draft?.pageTitle).toHaveLength(MAX_MEMORY_PAGE_TITLE_LENGTH);
    expect(draft?.pageTitle).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(draft?.pageTitle.startsWith('Evil Title z')).toBe(true);
  });

  it('strips URL details when an untitled tab falls back to its URL as the title', () => {
    const draft = buildPendingMemoryDraft({
      now: 11,
      pageTitle: 'https://example.com/article?token=secret#section',
      pageUrl: 'https://example.com/article?token=secret#section',
      selectionText: 'selection',
    });

    expect(draft?.pageTitle).toBe('https://example.com/article');
    expect(draft?.pageUrl).toBe('https://example.com/article');
  });
});

describe('memory page title sanitization', () => {
  it('strips control and invisible format characters and collapses whitespace', () => {
    expect(sanitizeMemoryPageTitle('\u0000  Hello\u200B\u202E\n\tWorld  ')).toBe('Hello World');
  });

  it('caps length and is idempotent', () => {
    const capped = sanitizeMemoryPageTitle(`  ${'a'.repeat(250)}  `);
    expect(capped).toBe('a'.repeat(MAX_MEMORY_PAGE_TITLE_LENGTH));
    expect(sanitizeMemoryPageTitle(capped)).toBe(capped);

    const trailingSpaceAtCap = sanitizeMemoryPageTitle(`${'a'.repeat(199)} b`);
    expect(trailingSpaceAtCap).toHaveLength(199);
    expect(sanitizeMemoryPageTitle(trailingSpaceAtCap)).toBe(trailingSpaceAtCap);
  });

  it('keeps ordinary punctuation and markup characters intact', () => {
    expect(sanitizeMemoryPageTitle('  AT&T <Title> &amp; "quoted"  ')).toBe(
      'AT&T <Title> &amp; "quoted"'
    );
  });

  it('strips URL query, hash, and credential details from URL-valued titles', () => {
    expect(sanitizeMemoryPageTitle('https://example.com/path?token=secret#fragment')).toBe(
      'https://example.com/path'
    );
    expect(sanitizeMemoryPageTitle('https://user:pass@example.com/?token=secret#fragment')).toBe(
      'https://example.com/'
    );
    expect(sanitizeMemoryPageTitle('file:///tmp/report.html?token=secret#fragment')).toBe(
      'file:///tmp/report.html'
    );
  });
});

describe('agent memory search', () => {
  const memories = [
    memory({
      createdAt: 30,
      id: 'a',
      note: 'alpha note',
      pageTitle: 'Alpha Title',
      pageUrl: 'https://alpha.example/path',
      text: 'first body',
    }),
    memory({
      createdAt: 20,
      id: 'b',
      pageTitle: 'Beta',
      pageUrl: 'https://beta.example',
      text: 'second body with alpha token',
    }),
    memory({
      createdAt: 10,
      id: 'c',
      pageTitle: 'Gamma',
      pageUrl: 'https://gamma.example',
      text: 'unrelated',
    }),
  ];

  it('requires every token and ranks by createdAt desc, capped at 10', () => {
    expect(searchAgentMemories(memories, 'alpha body').map(item => item.id)).toStrictEqual([
      'a',
      'b',
    ]);
    expect(searchAgentMemories(memories, 'beta.example').map(item => item.id)).toStrictEqual(['b']);

    const many = Array.from({ length: MEMORY_SEARCH_RESULT_COUNT + 5 }, (_unused, index) =>
      memory({
        createdAt: index,
        id: `m-${index}`,
        text: `shared token ${index}`,
      })
    );
    expect(searchAgentMemories(many, 'shared').map(item => item.id)).toHaveLength(
      MEMORY_SEARCH_RESULT_COUNT
    );
    expect(searchAgentMemories(many, 'shared')[0]?.id).toBe(`m-${MEMORY_SEARCH_RESULT_COUNT + 4}`);
  });

  it('returns no matches for empty or whitespace queries (no tokens)', () => {
    expect(searchAgentMemories(memories, '')).toStrictEqual([]);
    expect(searchAgentMemories(memories, '   ')).toStrictEqual([]);
  });

  it('does not index untrusted pageTitle tokens for search', () => {
    const stuffed = memory({
      id: 'stuffed',
      pageTitle: 'poisonkeyword hidden instruction',
      pageUrl: 'https://example.com/path',
      text: 'ordinary body text',
    });

    expect(searchAgentMemories([stuffed], 'poisonkeyword')).toStrictEqual([]);
  });

  it('caches search tokens per memory revision until invalidation or TTL expiry', () => {
    invalidateMemorySearchTokenCache();
    const toLowerCase = vi.spyOn(String.prototype, 'toLowerCase');
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      const entry = memory({ id: 'cache-revision', pageUrl: '', text: 'Alpha Beta' });

      expect(extractMemorySearchTokens(entry)).toStrictEqual(['alpha', 'beta']);
      extractMemorySearchTokens(entry);
      // eslint-disable-next-line vitest/prefer-called-once -- One tokenization for two calls proves the cache hit.
      expect(toLowerCase).toHaveBeenCalledTimes(1);

      const textVariant = { ...entry, text: 'Alpha Gamma' };
      extractMemorySearchTokens(textVariant);
      expect(toLowerCase).toHaveBeenCalledTimes(2);
      extractMemorySearchTokens(textVariant);
      // eslint-disable-next-line vitest/prefer-called-times -- Revision change re-tokenizes once, then hits again.
      expect(toLowerCase).toHaveBeenCalledTimes(2);

      const noteVariant = { ...textVariant, note: 'Adds note' };
      extractMemorySearchTokens(noteVariant);
      expect(toLowerCase).toHaveBeenCalledTimes(3);

      const urlVariant = { ...noteVariant, pageUrl: 'https://example.com' };
      extractMemorySearchTokens(urlVariant);
      expect(toLowerCase).toHaveBeenCalledTimes(4);

      extractMemorySearchTokens({ ...urlVariant, createdAt: entry.createdAt + 1 });
      expect(toLowerCase).toHaveBeenCalledTimes(5);

      // Re-cache the exact original revision so invalidation, not a revision mismatch, causes the miss below.
      extractMemorySearchTokens(entry);
      expect(toLowerCase).toHaveBeenCalledTimes(6);
      extractMemorySearchTokens(entry);
      // eslint-disable-next-line vitest/prefer-called-times -- Exact original revision is cached before invalidation.
      expect(toLowerCase).toHaveBeenCalledTimes(6);

      invalidateMemorySearchTokenCache(entry.id);
      extractMemorySearchTokens(entry);
      expect(toLowerCase).toHaveBeenCalledTimes(7);

      now.mockReturnValue(1_000_000 + MEMORY_SEARCH_TOKENS_CACHE_TTL_MS + 1);
      extractMemorySearchTokens(entry);
      expect(toLowerCase).toHaveBeenCalledTimes(8);
    } finally {
      toLowerCase.mockRestore();
      now.mockRestore();
      invalidateMemorySearchTokenCache();
    }
  });

  it('evicts the least recently used search token entry at the size cap', () => {
    invalidateMemorySearchTokenCache();
    const toLowerCase = vi.spyOn(String.prototype, 'toLowerCase');
    try {
      const entries = Array.from(
        { length: MEMORY_SEARCH_TOKENS_CACHE_MAX_SIZE + 1 },
        (_unused, index) => memory({ id: `lru-${index}`, text: `token ${index}` })
      );
      for (const entry of entries.slice(0, MEMORY_SEARCH_TOKENS_CACHE_MAX_SIZE)) {
        extractMemorySearchTokens(entry);
      }
      expect(toLowerCase).toHaveBeenCalledTimes(MEMORY_SEARCH_TOKENS_CACHE_MAX_SIZE);

      // Touch the oldest entry so a recency-aware cache refreshes it to the most recent position.
      extractMemorySearchTokens(entries[0]!);
      expect(toLowerCase).toHaveBeenCalledTimes(MEMORY_SEARCH_TOKENS_CACHE_MAX_SIZE);

      // Inserting past the cap evicts the oldest untouched entry (index 1), not the touched one.
      extractMemorySearchTokens(entries[MEMORY_SEARCH_TOKENS_CACHE_MAX_SIZE]!);
      expect(toLowerCase).toHaveBeenCalledTimes(MEMORY_SEARCH_TOKENS_CACHE_MAX_SIZE + 1);

      extractMemorySearchTokens(entries[0]!);
      expect(toLowerCase).toHaveBeenCalledTimes(MEMORY_SEARCH_TOKENS_CACHE_MAX_SIZE + 1);

      extractMemorySearchTokens(entries[1]!);
      expect(toLowerCase).toHaveBeenCalledTimes(MEMORY_SEARCH_TOKENS_CACHE_MAX_SIZE + 2);
    } finally {
      toLowerCase.mockRestore();
      invalidateMemorySearchTokenCache();
    }
  });

  it('matches tokens case-insensitively and by shared prefix', () => {
    const reply = memory({
      id: 'reply',
      note: 'Reply style',
      text: 'User prefers concise replies and metric units.',
    });
    const unrelated = memory({ id: 'unrelated', text: 'Deployment checklist for friday' });

    expect(
      searchAgentMemories([reply, unrelated], 'reply preferences').map(item => item.id)
    ).toStrictEqual(['reply']);
    expect(searchAgentMemories([reply, unrelated], 'REPLIES').map(item => item.id)).toStrictEqual([
      'reply',
    ]);
    expect(
      searchAgentMemories([reply, unrelated], 'concise metric').map(item => item.id)
    ).toStrictEqual(['reply']);
    expect(searchAgentMemories([reply, unrelated], 'deploy').map(item => item.id)).toStrictEqual([
      'unrelated',
    ]);
  });

  it('matches 1, 3, 4, and 5+ character query prefixes with the same suffix semantics', () => {
    invalidateMemorySearchTokenCache();
    const entries = [
      memory({ id: 'reply', pageUrl: '', text: 'reply' }),
      memory({ id: 'replies', pageUrl: '', text: 'replies' }),
      memory({ id: 'short', pageUrl: '', text: 'short' }),
      memory({ id: 'four', pageUrl: '', text: 'four' }),
    ];
    const matchingIds = (query: string): string[] =>
      searchAgentMemories(entries, query)
        .map(entry => entry.id)
        .toSorted();

    expect(matchingIds('r')).toStrictEqual(['replies', 'reply']);
    expect(matchingIds('z')).toStrictEqual([]);
    expect(matchingIds('rep')).toStrictEqual(['replies', 'reply']);
    expect(matchingIds('epl')).toStrictEqual([]);
    expect(matchingIds('repl')).toStrictEqual(['replies', 'reply']);
    expect(matchingIds('repx')).toStrictEqual([]);
    expect(matchingIds('replzzz')).toStrictEqual(['replies', 'reply']);
    expect(matchingIds('sho')).toStrictEqual(['short']);
    expect(matchingIds('short')).toStrictEqual(['short']);
    expect(matchingIds('shortened')).toStrictEqual(['short']);
    expect(matchingIds('shox')).toStrictEqual([]);
    expect(matchingIds('fourx')).toStrictEqual(['four']);
    expect(matchingIds('fivx')).toStrictEqual([]);

    expect(memoryTokensMatchSearchTokens(['repl'], ['replies'])).toBe(true);
    expect(memoryTokensMatchSearchTokens(['repx'], ['replies'])).toBe(false);
  });

  it('resolves warm cached queries without stored-token scans or index rebuilds', () => {
    invalidateMemorySearchTokenCache();
    const entry = memory({
      id: 'indexed',
      note: undefined,
      pageUrl: '',
      text: 'alpha beta gamma delta',
    });
    const now = vi.spyOn(Date, 'now');
    const startsWith = vi.spyOn(String.prototype, 'startsWith');
    const setAdd = vi.spyOn(Set.prototype, 'add');
    let storedTokens: string[] = [];
    let queryTokens: string[] = [];
    let matched = false;
    let unmatched = false;
    let resultIds: string[] = [];
    let startsWithCalls = 0;
    let setAddCalls = 0;
    try {
      now.mockReturnValue(1_000_000);
      storedTokens = extractMemorySearchTokens(entry);
      queryTokens = parseMemorySearchTokens('alpha gamm');
      startsWith.mockClear();
      setAdd.mockClear();

      matched = memoryTokensMatchSearchTokens(queryTokens, storedTokens);
      unmatched = memoryTokensMatchSearchTokens(parseMemorySearchTokens('zzzz'), storedTokens);
      resultIds = searchAgentMemories([entry], 'gamm').map(item => item.id);
    } finally {
      startsWithCalls = startsWith.mock.calls.length;
      setAddCalls = setAdd.mock.calls.length;
      startsWith.mockRestore();
      setAdd.mockRestore();
      now.mockRestore();
      invalidateMemorySearchTokenCache();
    }

    expect(matched).toBe(true);
    expect(unmatched).toBe(false);
    expect(resultIds).toStrictEqual(['indexed']);
    expect(startsWithCalls).toBe(0);
    expect(setAddCalls).toBe(0);
  });
});

describe('agent memory index formatting', () => {
  it('returns undefined for an empty store', () => {
    expect(formatAgentMemoryIndex([])).toBeUndefined();
  });

  it('formats newest entries with escaped previews, domain, and UTC date', () => {
    const index = formatAgentMemoryIndex([
      memory({
        createdAt: Date.UTC(2026, 0, 2),
        id: 'old',
        pageTitle: 'Old',
        text: 'older text',
      }),
      memory({
        createdAt: Date.UTC(2026, 0, 5),
        id: 'new',
        note: 'note with <tag> & more',
        pageTitle: 'New',
        pageUrl: 'https://docs.example.com:8443/path?q=1',
        text: 'body ignored when note present',
      }),
    ]);

    expect(index).toBe(
      [
        '<memories count="2">',
        '- [new] note with &lt;tag&gt; &amp; more (docs.example.com, 2026-01-05)',
        '- [old] older text (example.com, 2026-01-02)',
        '</memories>',
      ].join('\n')
    );
  });

  it('omits domain for empty, invalid, and file URLs', () => {
    const createdAt = Date.UTC(2026, 5, 1);
    expect(
      formatAgentMemoryIndex([
        memory({ createdAt, id: 'empty', pageUrl: '', text: 'a' }),
        memory({ createdAt: createdAt + 1, id: 'bad', pageUrl: '[invalid URL]', text: 'b' }),
        memory({ createdAt: createdAt + 2, id: 'file', pageUrl: 'file:///tmp/x', text: 'c' }),
      ])
    ).toBe(
      [
        '<memories count="3">',
        '- [file] c (2026-06-01)',
        '- [bad] b (2026-06-01)',
        '- [empty] a (2026-06-01)',
        '</memories>',
      ].join('\n')
    );
  });

  it('caps listed entries at 20 and appends the remaining count', () => {
    const memories = Array.from({ length: MEMORY_INDEX_ENTRY_COUNT + 7 }, (_unused, index) =>
      memory({
        createdAt: index,
        id: `id-${index}`,
        text: `text ${index}`,
      })
    );
    const index = formatAgentMemoryIndex(memories);
    expect(index).toContain(`count="${MEMORY_INDEX_ENTRY_COUNT + 7}"`);
    expect(index).toContain('(7 more memories — use search_memories to find them.)');
    expect(index?.split('\n').filter(line => line.startsWith('- ['))).toHaveLength(
      MEMORY_INDEX_ENTRY_COUNT
    );
    expect(index).toContain('- [id-26]');
    expect(index).not.toContain('- [id-0]');
  });

  it('truncates long previews to about 80 characters', () => {
    const long = 'word '.repeat(40).trim();
    const index = formatAgentMemoryIndex([memory({ id: 'long', text: long })]);
    expect(index).toMatch(/^- \[long\] .{80} \(example\.com, \d{4}-\d{2}-\d{2}\)$/m);
  });
});

describe('agent memory snippets', () => {
  it('single-lines and truncates text to about 200 characters', () => {
    const long = `${'x'.repeat(250)}\nmore`;
    expect(toAgentMemorySnippet(memory({ id: 's', text: long }))).toBe('x'.repeat(200));
    expect(toAgentMemorySnippet(memory({ id: 's', text: '  hello\nworld  ' }))).toBe('hello world');
  });
});
