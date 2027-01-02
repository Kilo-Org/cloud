import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as HighlightModule from '@/lib/pr-review/diff/highlight';

import {
  chunkCodeLines,
  chunkCodeLinesForMount,
  chunkTokenLines,
  clearFenceWalkCacheForTests,
  fenceWalkCacheStatsForTests,
  releaseFenceChunkWalk,
  retainFenceChunkWalk,
} from './code-block-fence-walk';
import {
  CODE_CHUNK_MOUNT_BATCH,
  CODE_FIRST_PAINT_CHUNKS,
  tokenizeCodeLines,
} from './code-block-model';
import { createTailOpenerIndex, findCloserOpenerToken } from './code-block-tail-openers';

// Wrap the real per-line highlighter so the tests can count how many source
// lines a fence's mount batches actually tokenize.
const highlightCalls = vi.hoisted(() => ({
  lines: [] as string[],
  cache: [] as (boolean | undefined)[],
}));

vi.mock('@/lib/pr-review/diff/highlight', async importOriginal => {
  const actual = await importOriginal<typeof HighlightModule>();
  return {
    ...actual,
    highlightLine: (
      text: string,
      language: string | null,
      options?: HighlightModule.HighlightLineOptions
    ) => {
      highlightCalls.lines.push(text);
      highlightCalls.cache.push(options?.cache);
      return actual.highlightLine(text, language, options);
    },
  };
});

const LINE_COUNT = 5000;
const SOURCE = Array.from(
  { length: LINE_COUNT },
  (_, index) => `const value${index} = ${index};`
).join('\n');

beforeEach(() => {
  highlightCalls.lines = [];
  highlightCalls.cache = [];
  clearFenceWalkCacheForTests();
});

describe('chunkCodeLines lazy highlighting', () => {
  it('highlights only the lines the first paint mounts', () => {
    const page = chunkCodeLines(SOURCE, 'typescript', CODE_FIRST_PAINT_CHUNKS);

    expect(page.chunks).toHaveLength(CODE_FIRST_PAINT_CHUNKS);
    expect(page.hasMore).toBe(true);
    expect(highlightCalls.lines.length).toBeGreaterThan(0);
    // The whole fence is 5,000 lines; a first paint is a bounded front of it.
    expect(highlightCalls.lines.length).toBeLessThanOrEqual(200);
    expect(highlightCalls.lines.length).toBeLessThan(LINE_COUNT);
  });

  it('does not re-highlight the prefix on a later mount batch', () => {
    // Regression: the lazy chunker restarted its line index at zero on every
    // mount batch, so a 5,000-line fence re-highlighted the whole prefix up to
    // the mounted front each time — quadratic in the fence's line count.
    let mounted = CODE_FIRST_PAINT_CHUNKS;
    for (;;) {
      const page = chunkCodeLines(SOURCE, 'typescript', mounted);
      if (!page.hasMore) {
        break;
      }
      mounted += CODE_CHUNK_MOUNT_BATCH;
    }

    // Across the whole batch progression each source line is highlighted once.
    expect(highlightCalls.lines.length).toBe(LINE_COUNT);
  });

  it('resumes a fence larger than the walk-cache budget instead of re-walking it', () => {
    // Regression: the walk key holds the whole source, so at 10x the audit's
    // 200 KB fence the key alone is over 2,000,000 characters — heavier than
    // the whole walk cache. evictFenceWalks then deleted the walk the instant
    // it was inserted, so every mount batch rebuilt it from line 0 and
    // re-highlighted the entire prefix (quadratic in the line count). The
    // newest walk has to survive its own insertion.
    const lineCount = 3200;
    const source = Array.from(
      { length: lineCount },
      (_, index) => `const value${index} = ${'x'.repeat(700)};`
    ).join('\n');
    expect(source.length).toBeGreaterThan(2_000_000);

    let mounted = CODE_FIRST_PAINT_CHUNKS;
    for (;;) {
      const page = chunkCodeLines(source, null, mounted);
      if (!page.hasMore) {
        break;
      }
      mounted += CODE_CHUNK_MOUNT_BATCH;
    }

    // Each source line is highlighted exactly once across the progression.
    expect(highlightCalls.lines.length).toBe(lineCount);
  });

  it('matches the whole-fence chunk boundaries across the batch progression', () => {
    const code = `a\n\nb\n${'x'.repeat(2000)}`;
    const expected = chunkTokenLines(tokenizeCodeLines(code, null));

    let mounted = CODE_FIRST_PAINT_CHUNKS;
    let page = chunkCodeLines(code, null, mounted);
    while (page.hasMore) {
      mounted += CODE_CHUNK_MOUNT_BATCH;
      page = chunkCodeLines(code, null, mounted);
    }

    expect(page.chunks).toEqual(expected);
  });

  it('drops the released walk instead of the cached neighbour', async () => {
    // Regression: releasing a walk re-inserted it as the newest entry, which
    // eviction never drops, so it pushed out a cached walk that was still worth
    // keeping and then deleted itself on the next task anyway.
    const held = Array.from({ length: 400 }, (_, index) => `const held${index} = ${index};`).join(
      '\n'
    );
    const cached = Array.from(
      { length: 3200 },
      (_, index) => `const big${index} = ${'x'.repeat(700)};`
    ).join('\n');

    chunkCodeLines(held, 'typescript', CODE_FIRST_PAINT_CHUNKS);
    retainFenceChunkWalk(held, 'typescript');
    chunkCodeLines(cached, null, CODE_FIRST_PAINT_CHUNKS);
    expect(fenceWalkCacheStatsForTests().held).toBe(1);

    releaseFenceChunkWalk(held, 'typescript');
    await Promise.resolve();

    // The released entry is gone and the cached one kept its place.
    expect(fenceWalkCacheStatsForTests()).toMatchObject({ entries: 1, held: 0 });
    // The neighbour still resumes: asking for what it already painted highlights
    // nothing, where a dropped walk would re-highlight from line 0.
    highlightCalls.lines = [];
    chunkCodeLines(cached, null, CODE_FIRST_PAINT_CHUNKS);
    expect(highlightCalls.lines).toEqual([]);
  });

  it('keeps a retained fence walk when another fence exceeds the budget', () => {
    // Regression: the holder count lived in a map beside the cache and eviction
    // never consulted it, so another fence's `set` evicted the walk a mounted
    // block still held. Its next batch then re-walked from line 0 and
    // re-highlighted the prefix it had already placed.
    const held = Array.from({ length: 400 }, (_, index) => `const held${index} = ${index};`).join(
      '\n'
    );
    chunkCodeLines(held, 'typescript', CODE_FIRST_PAINT_CHUNKS);
    retainFenceChunkWalk(held, 'typescript');
    const highlightedPrefix = [...highlightCalls.lines];
    expect(highlightedPrefix.length).toBeGreaterThan(0);

    const overBudget = Array.from(
      { length: 3200 },
      (_, index) => `const big${index} = ${'x'.repeat(700)};`
    ).join('\n');
    expect(overBudget.length).toBeGreaterThan(2_000_000);
    chunkCodeLines(overBudget, null, CODE_FIRST_PAINT_CHUNKS);

    highlightCalls.lines = [];
    const mounted = CODE_FIRST_PAINT_CHUNKS + CODE_CHUNK_MOUNT_BATCH;
    const page = chunkCodeLines(held, 'typescript', mounted);
    expect(page.chunks.length).toBeGreaterThan(CODE_FIRST_PAINT_CHUNKS);

    // The batch continues past the prefix instead of repeating it.
    const newlyHighlighted = highlightCalls.lines;
    expect(newlyHighlighted.length).toBeGreaterThan(0);
    const alreadyHighlighted = new Set(highlightedPrefix);
    expect(newlyHighlighted.filter(line => alreadyHighlighted.has(line))).toEqual([]);
    expect(newlyHighlighted).toEqual(
      held
        .split('\n')
        .slice(highlightedPrefix.length, highlightedPrefix.length + newlyHighlighted.length)
    );
    // The pinned walk is the one entry the budget may not drop.
    expect(fenceWalkCacheStatsForTests().held).toBe(1);
  });
});

describe('chunkCodeLines streamed fence extension', () => {
  const SOURCE_LINES = SOURCE.split('\n');
  const textOf = (lineCount: number) => SOURCE_LINES.slice(0, lineCount).join('\n');

  it('does not continue a replacement fence from another extension of a shared prefix', () => {
    const prefix = textOf(800);
    chunkCodeLinesForMount(prefix, 'typescript', { chunks: CODE_FIRST_PAINT_CHUNKS });
    const prefixMounted = chunkCodeLinesForMount(prefix, 'typescript', {
      chunks: 12,
      mountedSource: prefix,
      mountedLanguage: 'typescript',
    });
    expect(prefixMounted.continued).toBe(true);

    const left = `${prefix}\nconst left = 1;`;
    const leftMounted = chunkCodeLinesForMount(left, 'typescript', {
      chunks: 12,
      mountedSource: prefix,
      mountedLanguage: 'typescript',
    });
    expect(leftMounted.continued).toBe(true);
    expect(leftMounted.chunks).toHaveLength(12);
    // Each exact source has its own walk identity, even when it extends the
    // same cached prefix.
    expect(leftMounted.generation).not.toBe(prefixMounted.generation);

    const right = `${prefix}\nconst right = 2;`;
    const rightMounted = chunkCodeLinesForMount(right, 'typescript', {
      chunks: 12,
      mountedSource: left,
      mountedLanguage: 'typescript',
    });
    expect(rightMounted.continued).toBe(false);
    expect(rightMounted.chunks).toHaveLength(CODE_FIRST_PAINT_CHUNKS);
    expect(rightMounted.generation).not.toBe(leftMounted.generation);
  });

  it('does not continue a source in a different language', () => {
    const prefix = textOf(800);
    chunkCodeLinesForMount(prefix, 'typescript', { chunks: CODE_FIRST_PAINT_CHUNKS });
    const extended = `${prefix}\nconst shared = true;`;
    const changed = chunkCodeLinesForMount(extended, 'javascript', {
      chunks: 12,
      mountedSource: prefix,
      mountedLanguage: 'typescript',
    });
    expect(changed.continued).toBe(false);
    expect(changed.chunks).toHaveLength(CODE_FIRST_PAINT_CHUNKS);
  });

  it('continues a second mount sharing the source when a sibling extension is cached', () => {
    const prefix = textOf(800);
    const first = chunkCodeLinesForMount(prefix, 'typescript', {
      chunks: CODE_FIRST_PAINT_CHUNKS,
    });
    const second = chunkCodeLinesForMount(prefix, 'typescript', {
      chunks: CODE_FIRST_PAINT_CHUNKS,
    });
    expect(second.generation).toBe(first.generation);

    const extended = `${prefix}\nconst shared = true;`;
    const firstAppend = chunkCodeLinesForMount(extended, 'typescript', {
      chunks: 12,
      mountedSource: prefix,
      mountedLanguage: 'typescript',
    });
    expect(firstAppend.continued).toBe(true);
    expect(firstAppend.chunks).toHaveLength(12);

    const secondAppend = chunkCodeLinesForMount(extended, 'typescript', {
      chunks: 12,
      mountedSource: prefix,
      mountedLanguage: 'typescript',
    });
    expect(secondAppend.continued).toBe(true);
    expect(secondAppend.chunks).toHaveLength(12);
    expect(secondAppend.generation).toBe(firstAppend.generation);
  });

  it('continues when a longer cached prefix walk is selected over the mounted source', () => {
    const prefix = textOf(800);
    const sibling = `${prefix}\nconst sibling = true;`;
    chunkCodeLinesForMount(prefix, 'typescript', { chunks: CODE_FIRST_PAINT_CHUNKS });
    chunkCodeLinesForMount(sibling, 'typescript', {
      chunks: 12,
      mountedSource: prefix,
      mountedLanguage: 'typescript',
    });

    const extended = `${sibling}\nconst shared = true;`;
    const appended = chunkCodeLinesForMount(extended, 'typescript', {
      chunks: 12,
      mountedSource: prefix,
      mountedLanguage: 'typescript',
    });
    expect(appended.continued).toBe(true);
    expect(appended.chunks).toHaveLength(12);
  });

  it('continues a streamed append after its mounted walk was evicted', () => {
    const prefix = textOf(800);
    chunkCodeLinesForMount(prefix, 'typescript', { chunks: CODE_FIRST_PAINT_CHUNKS });
    const extended = `${prefix}\nconst shared = true;`;
    chunkCodeLinesForMount(extended, 'typescript', {
      chunks: 12,
      mountedSource: prefix,
      mountedLanguage: 'typescript',
    });

    const overBudget = Array.from(
      { length: 3200 },
      (_, index) => `const big${index} = ${'x'.repeat(700)};`
    ).join('\n');
    expect(overBudget.length).toBeGreaterThan(2_000_000);
    chunkCodeLines(overBudget, null, CODE_FIRST_PAINT_CHUNKS);

    const next = `${extended}\nconst more = true;`;
    const resumed = chunkCodeLinesForMount(next, 'typescript', {
      chunks: 12,
      mountedSource: prefix,
      mountedLanguage: 'typescript',
    });
    expect(resumed.continued).toBe(true);
    expect(resumed.chunks).toHaveLength(12);
  });

  it('highlights only the appended lines when a stream extends the fence', () => {
    // Regression: a streamed fence published under a new key on every append,
    // so the publish found no cached walk for it and started a fresh walk at
    // line 0 — re-highlighting the whole prefix up to the mounted front on
    // each append, quadratic in the streamed length and the very work the
    // resumable walk exists to avoid. The walk now resumes from the cached
    // prefix: only the appended lines and its one provisional tail line are
    // highlighted again.
    const appends = [300, 300, 300, 300, 460];
    const lineCount = appends.reduce((total, appended) => total + appended, 40);
    const finalText = textOf(lineCount);
    const finalChunkCount = chunkTokenLines(tokenizeCodeLines(finalText, 'typescript')).length;

    const allCalls: string[] = [];
    const seen = new Set<string>();
    const publish = (text: string, mounted: number) => {
      highlightCalls.lines = [];
      const page = chunkCodeLines(text, 'typescript', mounted);
      const calls = [...highlightCalls.lines];
      allCalls.push(...calls);
      return { page, calls };
    };

    let streamed = 40;
    const first = publish(textOf(streamed), CODE_FIRST_PAINT_CHUNKS);
    expect(first.page.hasMore).toBe(false);
    for (const line of first.calls) {
      seen.add(line);
    }

    let mounted = CODE_FIRST_PAINT_CHUNKS;
    let lastPage = first.page;
    for (const [round, appended] of appends.entries()) {
      streamed += appended;
      const last = round === appends.length - 1;
      // Each publish mounts one more bounded batch; the last mounts the whole
      // final fence, so every line of it is walked by the end.
      mounted = last ? finalChunkCount : mounted + CODE_CHUNK_MOUNT_BATCH;
      const { page, calls } = publish(textOf(streamed), mounted);
      lastPage = page;

      expect(page.chunks).toHaveLength(mounted);
      // The resumed walk pulls the appended lines past the old tail, so an
      // intermediate batch still fronts on more lines further down.
      expect(page.hasMore).toBe(!last);
      // At most one line per publish repeats: the first line the resumed walk
      // pulls may be the previous walk's provisional tail (when that walk had
      // reached its own source's end and rewound to it) — or, when it stopped
      // at a mount front, the next appended line. Every line after it is new.
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.slice(1).filter(line => seen.has(line))).toEqual([]);
      for (const line of calls) {
        seen.add(line);
      }
    }

    const counts = new Map<string, number>();
    for (const line of allCalls) {
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    const finalLines = finalText.split('\n');
    const publishCount = 1 + appends.length;
    // Every line of the final fence was highlighted, and none more than twice:
    // once when it was appended, plus the single provisional tail repeat when
    // the next append rewound it.
    expect(counts.size).toBe(finalLines.length);
    expect(Math.max(...counts.values())).toBeLessThanOrEqual(2);
    // A fresh walk per publish is quadratic — the whole prefix re-highlighted
    // up to the mounted front on every append. Resuming costs one call per
    // appended line plus the one tail repeat.
    expect(allCalls.length).toBeLessThan(finalLines.length + 2 * publishCount);
    expect(allCalls.length).toBeLessThan(4 * finalLines.length);
    // The resumed walk's output is the whole fence's, not an approximation:
    // the appended text's chunk boundaries match a fresh walk of it.
    expect(lastPage.chunks).toEqual(chunkTokenLines(tokenizeCodeLines(finalText, 'typescript')));
  });

  it('keeps the resumed walk identical when the tail line grows mid-line', () => {
    // A streamed fence's last line grows a token at a time. The resumed walk
    // rewinds exactly that line and re-highlights only its mutable suffix, so
    // the tokens still produce the chunks a fresh walk of the final source
    // produces without ever sending the whole growing line back through the
    // highlighter.
    const head = 'const a = 1;\nconst b = 2;';
    const growth = ['const x = ', 'const x = 1', 'const x = 1 + ', 'const x = 1 + 2 + 3;'];

    let highlightCacheTouches = 0;
    const publish = (text: string) => {
      highlightCalls.lines = [];
      highlightCalls.cache = [];
      const page = chunkCodeLines(text, 'typescript', CODE_FIRST_PAINT_CHUNKS);
      const calls = [...highlightCalls.lines];
      const cacheFlags = [...highlightCalls.cache];
      for (const flag of cacheFlags) {
        if (flag !== false) {
          highlightCacheTouches += 1;
        }
      }
      return { page, calls, cacheFlags };
    };

    const pages = growth.map(tail => publish(`${head}\n${tail}`));

    expect(pages[0]?.calls).toEqual(['const a = 1;', 'const b = 2;', growth[0]]);
    for (let index = 1; index < growth.length; index += 1) {
      const tail = growth[index] ?? '';
      const published = pages[index];
      expect(published?.calls).toHaveLength(1);
      const highlighted = published?.calls[0] ?? '';
      // The tail line's stable prefix is reused; only a suffix is highlighted.
      expect(tail.endsWith(highlighted)).toBe(true);
      expect(highlighted.length).toBeLessThan(tail.length);
      expect(published?.cacheFlags).toEqual([false]);
    }
    for (const [index, published] of pages.entries()) {
      expect(published.page.chunks).toEqual(
        chunkTokenLines(tokenizeCodeLines(`${head}\n${growth[index]}`, 'typescript'))
      );
    }

    const allCalls = pages.flatMap(published => published.calls);
    expect(allCalls.filter(call => call === 'const a = 1;')).toHaveLength(1);
    expect(allCalls.filter(call => call === 'const b = 2;')).toHaveLength(1);
    // The terminating head lines are the only cached highlights; provisional
    // tail fragments never touch the shared cache.
    expect(highlightCacheTouches).toBe(2);
  });

  it('matches a fresh walk while streaming characters into many token shapes', () => {
    const dense = `const dense = ${Array.from(
      { length: 140 },
      (_, index) => `value${index} + ${index}`
    ).join(' + ')};`;
    const cases: { language: string | null; source: string }[] = [
      { language: 'typescript', source: 'const alphaBetaGamma = valueAlphaBetaGamma;' },
      { language: 'typescript', source: 'const n = 123456789 + 0xabcdef;' },
      { language: 'typescript', source: 'const s = "hello \\"streamed\\" world";' },
      { language: 'typescript', source: 'const t = `template $'.concat('{value} grows`;') },
      { language: 'typescript', source: '// a streamed comment keeps growing' },
      { language: 'typescript', source: dense },
      { language: 'typescript', source: 'const last = 1;\n' },
      { language: null, source: 'plain text grows across several words' },
      { language: 'not-a-real-language', source: 'unknown language fallback grows' },
    ];

    for (const { language, source } of cases) {
      const cuts: number[] = [];
      const step = source.length <= 72 ? 1 : 7;
      for (let length = 1; length < source.length; length += step) {
        cuts.push(length);
      }
      cuts.push(source.length);

      for (const cut of cuts) {
        const text = source.slice(0, cut);
        const page = chunkCodeLines(text, language, Number.POSITIVE_INFINITY);
        expect(page.chunks).toEqual(chunkTokenLines(tokenizeCodeLines(text, language)));
        expect(page.hasMore).toBe(false);
      }
    }
  });

  it('re-highlights tokens that can absorb appended characters', () => {
    const sources = [
      'const n = 1e5;',
      'const n = 1e-5;',
      'const n = 1.5;',
      'const n = 0xab;',
      'const n = 1 + 2;',
      '// trailing comment',
      'const r = /foo bar/;',
      'const r = /foo + bar/;',
      'const r = /foo 1 + 2 + 3 + 4 + 5 + 6 + 7/;',
    ];

    for (const source of sources) {
      for (let length = 1; length <= source.length; length += 1) {
        const text = source.slice(0, length);
        const page = chunkCodeLines(text, 'typescript', Number.POSITIVE_INFINITY);
        expect(page.chunks).toEqual(chunkTokenLines(tokenizeCodeLines(text, 'typescript')));
      }
    }
  });

  it('matches a fresh highlight when a markdown link closes outside the reuse window', () => {
    const sources = [
      '[a **b** c](/x)',
      '[a **b** c][ref]',
      '![alt](https://example.test/x)',
      '[a ] **b** c](/x)',
      '[a \\] **b** c](/x)',
      '[a **b** **c** **d** **e** **f**[g](/x)',
      `[${'a'.repeat(300)}](/x)`,
      `[${'a'.repeat(300)} ] **b** c](/x)`,
      `[${'a'.repeat(300)} \\] **b** c](/x)`,
      `[${'a'.repeat(300)} **b**](/foo[bar)`,
      `[x](/x) [${'a'.repeat(300)} **b**](/foo[bar)`,
    ];

    for (const source of sources) {
      for (let length = 1; length <= source.length; length += 1) {
        const text = source.slice(0, length);
        const page = chunkCodeLines(text, 'markdown', Number.POSITIVE_INFINITY);
        expect(page.chunks).toEqual(chunkTokenLines(tokenizeCodeLines(text, 'markdown')));
      }
    }
  });

  it('re-highlights a long nested link label from its outer opener', () => {
    const source = `[a **b** **c** **d** **e** **f**[g${'x'.repeat(300)}](/x)`;
    let text = '';
    for (const char of source) {
      text += char;
      highlightCalls.lines = [];
      const page = chunkCodeLines(text, 'markdown', CODE_FIRST_PAINT_CHUNKS);
      expect(page.chunks).toEqual(chunkTokenLines(tokenizeCodeLines(text, 'markdown')));
      if (text === source) {
        // A far closing paren resolves the label's outer opener immediately
        // instead of retrying reuse windows from the nested inner opener.
        expect(highlightCalls.lines.length).toBeGreaterThan(0);
        expect(highlightCalls.lines.length).toBeLessThanOrEqual(2);
        expect(highlightCalls.lines.every(line => line === source)).toBe(true);
      }
    }
  });

  it('re-arms far link fallback after a later markdown opener arrives', () => {
    const label = 'a'.repeat(300);
    const source = `[${label}](/x) [${label}](/y)`;

    for (let length = 1; length <= source.length; length += 1) {
      const text = source.slice(0, length);
      const page = chunkCodeLines(text, 'markdown', Number.POSITIVE_INFINITY);
      expect(page.chunks).toEqual(chunkTokenLines(tokenizeCodeLines(text, 'markdown')));
    }
  });

  it('caches a far square opener across repeated appended closers', () => {
    const label = 'a'.repeat(2000);
    const base = `[${label}](/x)`;
    let text = base;
    let openers = createTailOpenerIndex(base);
    const reads: number[] = [];
    for (let step = 0; step < 4; step += 1) {
      const nextText = `${text})`;
      let readCount = 0;
      const countedText = new Proxy(
        { length: nextText.length },
        {
          get(_target, property) {
            if (property === 'length') {
              return nextText.length;
            }
            if (typeof property === 'string') {
              const index = Number(property);
              if (Number.isInteger(index) && index >= 0) {
                readCount += 1;
                return nextText[index];
              }
            }
            return undefined;
          },
        }
      ) as unknown as string;
      const found = findCloserOpenerToken([], countedText, {
        previousLength: text.length,
        openers,
      });
      reads.push(readCount);
      openers = found.openers;
      text = nextText;
    }
    expect(reads[0]).toBeGreaterThan(label.length);
    for (const count of reads.slice(1)) {
      expect(count).toBeLessThan(label.length / 2);
    }
  });

  it('bounds far link fallback for repeated long-label links', () => {
    const label = 'a'.repeat(300);
    let text = '';
    let longestCloseFragment = 0;
    for (let index = 0; index < 4; index += 1) {
      for (const part of [`[${label}`, `](/x${index})`]) {
        text += part;
        highlightCalls.lines = [];
        const page = chunkCodeLines(text, 'markdown', CODE_FIRST_PAINT_CHUNKS);
        if (part.startsWith('](')) {
          for (const line of highlightCalls.lines) {
            longestCloseFragment = Math.max(longestCloseFragment, line.length);
          }
          expect(page.chunks).toEqual(
            chunkTokenLines(tokenizeCodeLines(text, 'markdown')).slice(0, CODE_FIRST_PAINT_CHUNKS)
          );
        }
      }
    }
    // Each link resolves its own opener token instead of the first opener in
    // the line, so closing link after link re-highlights a bounded tail
    // rather than the growing whole line.
    expect(longestCloseFragment).toBeLessThan(700);
  });

  it('bounds repeated far fallbacks for a run of openers', () => {
    // A far-back run of N openers must not grant N far resolutions: each
    // appended closer would otherwise re-highlight the whole line from that
    // run, making total work quadratic in the line length.
    const spans = Array.from({ length: 100 }, (_, index) => `\`v${index}\``).join(' ');
    let text = `${'('.repeat(1000)} ${spans}`;
    chunkCodeLines(text, 'markdown', CODE_FIRST_PAINT_CHUNKS);
    let totalHighlightedCharacters = 0;
    let longestHighlightedFragment = 0;
    for (let index = 0; index < 80; index += 1) {
      text += ')';
      highlightCalls.lines = [];
      chunkCodeLines(text, 'markdown', CODE_FIRST_PAINT_CHUNKS);
      for (const line of highlightCalls.lines) {
        totalHighlightedCharacters += line.length;
        if (index > 0) {
          longestHighlightedFragment = Math.max(longestHighlightedFragment, line.length);
        }
      }
    }
    expect(longestHighlightedFragment).toBeLessThan(512);
    expect(totalHighlightedCharacters).toBeLessThan(text.length * 8);
  });

  it('does not rescan the whole line for every appended closer', () => {
    let text = `const value = ${Array.from({ length: 400 }, (_, index) => `${index}`).join('+')}`;
    chunkCodeLines(text, 'typescript', CODE_FIRST_PAINT_CHUNKS);
    highlightCalls.lines = [];

    const originalLastIndexOf = (value: string, search: string, position?: number) =>
      value.lastIndexOf(search, position);
    let longScans = 0;
    const lastIndexOf = vi
      .spyOn(String.prototype, 'lastIndexOf')
      .mockImplementation(function countLongScans(this: string, search: string, position?: number) {
        if (this.length > 1000) {
          longScans += 1;
        }
        return originalLastIndexOf(this, search, position);
      });
    let longestHighlightedFragment = 0;
    try {
      for (let index = 0; index < 80; index += 1) {
        text += '>';
        highlightCalls.lines = [];
        chunkCodeLines(text, 'typescript', CODE_FIRST_PAINT_CHUNKS);
        for (const line of highlightCalls.lines) {
          longestHighlightedFragment = Math.max(longestHighlightedFragment, line.length);
        }
      }
      expect(longScans).toBe(0);
      expect(longestHighlightedFragment).toBeLessThan(512);
    } finally {
      lastIndexOf.mockRestore();
    }
  });

  it('bounds repeated closer fallbacks for far-back openers', () => {
    const spans = Array.from({ length: 600 }, (_, index) => `\`v${index}\``).join(' ');
    const terms = Array.from({ length: 300 }, (_, index) => `${index}`).join('+');
    const cases: { language: string; source: string; closer: string }[] = [
      { language: 'markdown', source: `[${spans}`, closer: ']' },
      { language: 'typescript', source: `const x = a <${terms}`, closer: '>' },
    ];

    for (const { language, source, closer } of cases) {
      let text = source;
      chunkCodeLines(text, language, CODE_FIRST_PAINT_CHUNKS);
      let totalHighlightedCharacters = 0;
      let longestHighlightedFragment = 0;
      for (let index = 0; index < 80; index += 1) {
        text += closer;
        highlightCalls.lines = [];
        chunkCodeLines(text, language, CODE_FIRST_PAINT_CHUNKS);
        for (const line of highlightCalls.lines) {
          totalHighlightedCharacters += line.length;
          if (index > 0) {
            longestHighlightedFragment = Math.max(longestHighlightedFragment, line.length);
          }
        }
      }
      // The first closer may expand back to the far opener once; repeating the
      // same closer without a new opener must not re-highlight the whole line.
      expect(longestHighlightedFragment).toBeLessThan(256);
      expect(totalHighlightedCharacters).toBeLessThan(text.length * 8);
    }
  });

  it('reuses the tail prefix for a quote-rich minified line', () => {
    const stream = Array.from(
      { length: 120 },
      (_, index) => `${index === 0 ? '' : ','}"k${index}":"v${index}"`
    ).join('');
    let text = '{';
    let totalHighlightedCharacters = 0;
    let longestHighlightedFragment = 0;
    const published: { text: string; chunks: HighlightModule.HighlightToken[][][] }[] = [];
    const publish = () => {
      highlightCalls.lines = [];
      const page = chunkCodeLines(text, 'json', CODE_FIRST_PAINT_CHUNKS);
      for (const line of highlightCalls.lines) {
        totalHighlightedCharacters += line.length;
        longestHighlightedFragment = Math.max(longestHighlightedFragment, line.length);
      }
      published.push({ text, chunks: page.chunks });
    };

    publish();
    for (const char of stream) {
      text += char;
      publish();
    }

    expect(longestHighlightedFragment).toBeLessThan(128);
    expect(totalHighlightedCharacters).toBeLessThan(text.length * 32);
    for (const entry of published) {
      expect(entry.chunks).toEqual(chunkTokenLines(tokenizeCodeLines(entry.text, 'json')));
    }
  });

  it('reuses a token prefix when a whitespace-free tail grows', () => {
    const head = 'const a = 1;\nconst b = 2;\n';
    let totalHighlightedCharacters = 0;
    let longestHighlightedFragment = 0;
    const publish = (text: string) => {
      highlightCalls.lines = [];
      const page = chunkCodeLines(text, 'typescript', CODE_FIRST_PAINT_CHUNKS);
      for (const line of highlightCalls.lines) {
        totalHighlightedCharacters += line.length;
        longestHighlightedFragment = Math.max(longestHighlightedFragment, line.length);
      }
      return page;
    };

    let text = `${head}a=1`;
    const published: { text: string; chunks: HighlightModule.HighlightToken[][][] }[] = [
      { text, chunks: publish(text).chunks },
    ];
    for (let index = 2; index <= 200; index += 1) {
      text += `+${index}`;
      published.push({ text, chunks: publish(text).chunks });
    }

    const finalTail = text.slice(head.length);
    expect(longestHighlightedFragment).toBeLessThan(64);
    expect(longestHighlightedFragment).toBeLessThan(finalTail.length);
    expect(totalHighlightedCharacters).toBeLessThan(finalTail.length * 4);
    for (const entry of published) {
      expect(entry.chunks).toEqual(chunkTokenLines(tokenizeCodeLines(entry.text, 'typescript')));
    }
  });

  it('reuses the stable prefix and avoids cache churn as an unterminated tail grows', () => {
    HighlightModule.clearHighlightCacheForTests();
    const head = 'const a = 1;\nconst b = 2;\n';
    const appends = Array.from({ length: 240 }, (_, index) => ` + ${index}`);
    let totalHighlightedCharacters = 0;
    let longestHighlightedFragment = 0;
    const published: { text: string; chunks: HighlightModule.HighlightToken[][][] }[] = [];
    const publish = (text: string) => {
      highlightCalls.lines = [];
      highlightCalls.cache = [];
      const page = chunkCodeLines(text, 'typescript', CODE_FIRST_PAINT_CHUNKS);
      for (const line of highlightCalls.lines) {
        totalHighlightedCharacters += line.length;
        longestHighlightedFragment = Math.max(longestHighlightedFragment, line.length);
      }
      published.push({ text, chunks: page.chunks });
      return page;
    };

    let text = `${head}const total = 0`;
    publish(text);
    const cacheAfterFirst = HighlightModule.highlightCacheStatsForTests();

    for (const append of appends) {
      text += append;
      publish(text);
    }

    // Growing the unterminated tail never inserts a new prefix into the shared
    // highlight cache: only the terminated head lines are cached.
    const cacheAfterGrowth = HighlightModule.highlightCacheStatsForTests();
    expect(cacheAfterGrowth).toEqual(cacheAfterFirst);
    expect(cacheAfterGrowth.entries).toBe(2);

    const finalTail = text.slice(head.length);
    expect(longestHighlightedFragment).toBeLessThan(64);
    expect(longestHighlightedFragment).toBeLessThan(finalTail.length);
    // The sum of highlighted characters tracks the appended suffixes, not the
    // quadratic sum of every growing tail prefix.
    expect(totalHighlightedCharacters).toBeLessThan(finalTail.length * 4);

    for (const entry of published) {
      expect(entry.chunks).toEqual(chunkTokenLines(tokenizeCodeLines(entry.text, 'typescript')));
    }
  });

  it('matches a fresh walk across trailing newlines, dense lines, and shared-prefix edits', () => {
    const dense = Array.from({ length: 700 }, (_, index) => `word${index}`).join(' ');
    const head = 'const a = 1;\nconst b = 2;';
    const sources = [
      '',
      'a',
      'a\n',
      'a\n\nb',
      `${head}\nconst x = 1;`,
      `${head}\nconst x = 2;`,
      `head\n${dense}`,
      `head\n${dense}\n`,
    ];

    for (const source of sources) {
      const expected = chunkTokenLines(tokenizeCodeLines(source, 'typescript'));
      const page = chunkCodeLines(source, 'typescript', CODE_FIRST_PAINT_CHUNKS);
      expect(page.chunks).toEqual(expected.slice(0, CODE_FIRST_PAINT_CHUNKS));
      expect(page.hasMore).toBe(expected.length > page.chunks.length);

      const full = chunkCodeLines(source, 'typescript', Number.POSITIVE_INFINITY);
      expect(full.chunks).toEqual(expected);
      expect(full.hasMore).toBe(false);
    }
  });

  it('does not scan every cached prefix when extending a streamed fence', () => {
    // Regression: a streamed append probed every cached walk in the language
    // with `code.startsWith(walk.source)` before checking lengths, so the
    // number of probes grew quadratically with the streamed length. The head
    // bucket and length-ordered probe check the previous longest prefix first.
    const startsWith = vi.spyOn(String.prototype, 'startsWith');
    try {
      const lines = Array.from({ length: 24 }, (_, index) => `const streamed${index} = ${index};`);
      let text = lines[0] ?? '';
      chunkCodeLines(text, null, CODE_FIRST_PAINT_CHUNKS);
      for (let index = 1; index < lines.length; index += 1) {
        text = `${text}\n${lines[index]}`;
        chunkCodeLines(text, null, CODE_FIRST_PAINT_CHUNKS);
      }
      expect(startsWith.mock.calls.length).toBeLessThan(lines.length * 2);
    } finally {
      startsWith.mockRestore();
    }
  });

  it('clones the extended walk instead of mutating the cached one', () => {
    // Two blocks can render the same fence at different lengths — a streamed
    // append while the shorter text is still on screen. Extending must clone
    // the walk at its restore point, not advance the cached walk: the shorter
    // fence's next publish still yields its own chunks and highlights nothing
    // again.
    const lines = SOURCE.split('\n');
    const prefix = lines.slice(0, 200).join('\n');
    const extended = `${prefix}\n${lines.slice(200, 250).join('\n')}`;
    const prefixChunks = chunkTokenLines(tokenizeCodeLines(prefix, 'typescript'));
    const extendedChunks = chunkTokenLines(tokenizeCodeLines(extended, 'typescript'));
    expect(prefixChunks.length).toBeGreaterThan(CODE_FIRST_PAINT_CHUNKS);

    highlightCalls.lines = [];
    const first = chunkCodeLines(prefix, 'typescript', prefixChunks.length);
    expect(highlightCalls.lines).toEqual(lines.slice(0, 200));
    expect(first.chunks).toEqual(prefixChunks);
    retainFenceChunkWalk(prefix, 'typescript');

    highlightCalls.lines = [];
    const resumed = chunkCodeLines(extended, 'typescript', extendedChunks.length);
    // Only the provisional tail line and the appended text were highlighted.
    expect(highlightCalls.lines).toEqual([lines[199], ...lines.slice(200, 250)]);
    expect(resumed.chunks).toEqual(extendedChunks);
    // The completed chunks are shared by reference; only the tail chunk, whose
    // last line the append changes, is rebuilt.
    const sharedChunks = first.chunks.length - 1;
    for (let index = 0; index < sharedChunks; index += 1) {
      expect(resumed.chunks[index]).toBe(first.chunks[index]);
    }
    expect(resumed.chunks[sharedChunks]).not.toBe(first.chunks[sharedChunks]);

    // The cached shorter walk survived the extension: its next publish
    // highlights nothing and still yields the whole prefix's chunks.
    highlightCalls.lines = [];
    const again = chunkCodeLines(prefix, 'typescript', prefixChunks.length);
    expect(highlightCalls.lines).toEqual([]);
    expect(again.chunks).toEqual(prefixChunks);
  });
});

describe('fence walk cache accounting', () => {
  it('weighs a walk by the highlighted tokens it retains, not only its source', () => {
    // The walk holds every token it placed, and those token texts are copies of
    // the source. Charging only the key made a warm cache hold several times the
    // budget it claims to keep.
    const code = Array.from({ length: 400 }, (_, index) => `const value${index} = ${index};`).join(
      '\n'
    );
    let mounted = CODE_FIRST_PAINT_CHUNKS;
    for (;;) {
      const page = chunkCodeLines(code, 'typescript', mounted);
      if (!page.hasMore) {
        break;
      }
      mounted += CODE_CHUNK_MOUNT_BATCH;
    }

    const { entries, weight } = fenceWalkCacheStatsForTests();
    expect(entries).toBe(1);
    expect(weight).toBeGreaterThan(code.length);
  });

  it('drops one fence walk when its block releases it', async () => {
    const code = 'const value = 1;';
    chunkCodeLines(code, 'typescript', CODE_FIRST_PAINT_CHUNKS);
    expect(fenceWalkCacheStatsForTests().entries).toBe(1);

    releaseFenceChunkWalk(code, 'typescript');
    // The entry is dropped on the task after the release, so a block mounting
    // the same fence in that commit keeps it.
    await Promise.resolve();
    expect(fenceWalkCacheStatsForTests()).toEqual({ entries: 0, weight: 0, held: 0 });

    // A released fence highlights its lines again, because nothing is retained.
    highlightCalls.lines = [];
    chunkCodeLines(code, 'typescript', CODE_FIRST_PAINT_CHUNKS);
    expect(highlightCalls.lines).toEqual([code]);
  });

  it('keeps the walks of other fences when one is released', async () => {
    chunkCodeLines('const a = 1;', null, CODE_FIRST_PAINT_CHUNKS);
    chunkCodeLines('const b = 2;', null, CODE_FIRST_PAINT_CHUNKS);
    expect(fenceWalkCacheStatsForTests().entries).toBe(2);

    releaseFenceChunkWalk('const a = 1;', null);
    await Promise.resolve();
    expect(fenceWalkCacheStatsForTests().entries).toBe(1);
  });
});
