import { describe, expect, test } from 'vitest';
import { compileGlob } from './glob';

/**
 * Reference matcher transcribed straight from the glob contract (`**` spans
 * separators, `*`/`?` stay inside a segment, anchored at both ends), used as an
 * oracle for the tiny inputs below.
 */
function referenceMatch(pattern: string, path: string): boolean {
  const glob = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  const walk = (globIndex: number, pathIndex: number): boolean => {
    if (globIndex === glob.length) return pathIndex === path.length;
    const char = glob[globIndex];
    if (char === '*' && glob[globIndex + 1] === '*') {
      if (glob[globIndex + 2] === '/') {
        // `(?:.*/)?`: empty, or any prefix ending in `/`.
        if (walk(globIndex + 3, pathIndex)) return true;
        for (let end = pathIndex + 1; end <= path.length; end += 1) {
          if (path[end - 1] === '/' && walk(globIndex + 3, end)) return true;
        }
        return false;
      }
      for (let end = pathIndex; end <= path.length; end += 1) {
        if (walk(globIndex + 2, end)) return true;
      }
      return false;
    }
    if (char === '*') {
      for (let end = pathIndex; end <= path.length; end += 1) {
        if (end > pathIndex && path[end - 1] === '/') break;
        if (walk(globIndex + 1, end)) return true;
      }
      return false;
    }
    if (char === '?') {
      return (
        pathIndex < path.length && path[pathIndex] !== '/' && walk(globIndex + 1, pathIndex + 1)
      );
    }
    return (
      pathIndex < path.length && path[pathIndex] === char && walk(globIndex + 1, pathIndex + 1)
    );
  };
  return walk(0, 0);
}

const REGEXP_SPECIAL: Record<string, true> = {
  '\\': true,
  '^': true,
  $: true,
  '.': true,
  '|': true,
  '+': true,
  '(': true,
  ')': true,
  '[': true,
  ']': true,
  '{': true,
  '}': true,
};

/** Regex translation of a glob, used as a second oracle. */
function legacyRegExp(pattern: string): RegExp {
  const glob = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  let source = '^';
  let index = 0;
  while (index < glob.length) {
    const char = glob[index];
    if (char === '*' && glob[index + 1] === '*') {
      if (glob[index + 2] === '/') {
        source += '(?:.*/)?';
        index += 3;
      } else {
        source += '.*';
        index += 2;
      }
      continue;
    }
    if (char === '*') {
      source += '[^/]*';
      index += 1;
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      index += 1;
      continue;
    }
    source += REGEXP_SPECIAL[char] === true ? `\\${char}` : char;
    index += 1;
  }
  return new RegExp(`${source}$`);
}

const PATTERN_ALPHABET = ['a', '/', '*', '?'];
const PATH_ALPHABET = ['a', 'b', '/'];

function buildStrings(alphabet: string[], maxLength: number): string[] {
  let level = [''];
  const all = [''];
  for (let length = 1; length <= maxLength; length += 1) {
    const nextLevel: string[] = [];
    for (const prefix of level) {
      for (const char of alphabet) nextLevel.push(prefix + char);
    }
    level = nextLevel;
    all.push(...level);
  }
  return all;
}

describe('compileGlob', () => {
  test('matches ** across directories and * within a segment', () => {
    expect(compileGlob('**/*.md').matches('AGENTS.md')).toBe(true);
    expect(compileGlob('**/*.md').matches('docs/style.md')).toBe(true);
    expect(compileGlob('**/*.md').matches('docs/style.txt')).toBe(false);
    expect(compileGlob('instructions/*.md').matches('instructions/style.md')).toBe(true);
    expect(compileGlob('instructions/*.md').matches('instructions/sub/style.md')).toBe(false);
    expect(compileGlob('agent/**').matches('agent/team/a.md')).toBe(true);
  });

  test('escapes regex metacharacters and supports ?', () => {
    expect(compileGlob('.cursor/rules/*.md').matches('.cursor/rules/style.md')).toBe(true);
    expect(compileGlob('.cursor/rules/*.md').matches('xcursor/rules/style.md')).toBe(false);
    expect(compileGlob('rules/a?c.md').matches('rules/abc.md')).toBe(true);
    expect(compileGlob('rules/a?c.md').matches('rules/ac.md')).toBe(false);
  });

  test('collapses consecutive stars without changing the matched set', () => {
    expect(compileGlob('**/**/*.md').matches('AGENTS.md')).toBe(true);
    expect(compileGlob('**/**/*.md').matches('docs/deep/style.md')).toBe(true);
    expect(compileGlob('**/**/*.md').matches('docs/deep/style.txt')).toBe(false);
    expect(compileGlob('docs/**/a.md').matches('docs/a.md')).toBe(true);
    expect(compileGlob('docs/**/a.md').matches('docs/x/y/a.md')).toBe(true);
    expect(compileGlob('a/**b/c').matches('a/x/yb/c')).toBe(true);
    expect(compileGlob('a/**b/c').matches('a/yb/z')).toBe(false);
    expect(compileGlob('*').tokenCount).toBe(1);
  });

  test('extends a directory wildcard forward from a reached path position', () => {
    // `**/` is optional, and when it consumes anything it consumes forward from
    // a reached position, so a separator before that position opens nothing.
    expect(compileGlob('a/a**/a').matches('a/a')).toBe(false);
    expect(compileGlob('a/a**/a').matches('a/a/a')).toBe(true);
    expect(compileGlob('a/a**/a').matches('a/a/a/a')).toBe(true);
    // Its empty alternative keeps the surrounding literals adjacent.
    expect(compileGlob('a**/a').matches('aa')).toBe(true);
    expect(compileGlob('a**/a').matches('a/a')).toBe(true);
    expect(compileGlob('a**/a').matches('a/xa')).toBe(false);
  });

  test('matches the same set as the previous translation', () => {
    const paths = buildStrings(PATH_ALPHABET, 4);
    for (const pattern of buildStrings(PATTERN_ALPHABET, 4)) {
      const { matches } = compileGlob(pattern);
      const legacy = legacyRegExp(pattern);
      for (const path of paths) {
        const expected = referenceMatch(pattern, path);
        expect(legacy.test(path), `legacy ${JSON.stringify(pattern)} ${JSON.stringify(path)}`).toBe(
          expected
        );
        expect(matches(path), `${JSON.stringify(pattern)} ${JSON.stringify(path)}`).toBe(expected);
      }
    }
  });

  // The time budgets below keep their original quantities and limits, but are
  // measured as CPU time (`process.cpuUsage` delta, minimum of 3 repetitions
  // of the whole measured block) instead of wall-clock time: CPU time does
  // not grow when other processes take the cores, and the minimum removes
  // scheduler and GC outliers, so load cannot move the measured quantity.
  // The repetitions do consume wall-clock time, though: each budget test
  // carries an explicit 60 s timeout as a pure hang guard so the default
  // test timeout cannot fire first on a slow runner. The CPU budget stays
  // the assertion. tokenCount and the path-read counters stay as
  // deterministic additions: the import budget multiplies tokenCount by
  // candidate path bytes, which is valid only while one token costs one
  // linear pass.
  const cpuMs = (block: () => void): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let rep = 0; rep < 3; rep++) {
      const started = process.cpuUsage();
      block();
      const elapsed = process.cpuUsage(started);
      best = Math.min(best, (elapsed.user + elapsed.system) / 1000);
    }
    return best;
  };

  test('does not match a literal the path lacks, however many directories it spans', () => {
    const deepPath = `${Array.from({ length: 60 }, (_, index) => `d${index}`).join('/')}/other.md`;
    const budgetMs = 500;
    for (const groups of [8, 12, 32, 128]) {
      const glob = compileGlob(`${'**/'.repeat(groups)}NEVER-EXIST.md`);
      // Repeated `**/` groups collapse to one token however many the pattern
      // spells out, so pattern size cannot multiply the passes.
      expect(glob.tokenCount).toBe(2);
      expect(glob.matches(deepPath)).toBe(false);
      expect(
        cpuMs(() => {
          glob.matches(deepPath);
        })
      ).toBeLessThan(budgetMs);
    }
  }, 60_000);

  test('matches a path several levels deep', () => {
    const deepPath = Array.from({ length: 200 }, (_, index) => `d${index}`).join('/');
    const glob = compileGlob(`${'**/'.repeat(32)}${deepPath}.md`);
    expect(glob.tokenCount).toBe(2);
    expect(glob.matches(`${deepPath}.md`)).toBe(true);
    expect(
      cpuMs(() => {
        glob.matches(`${deepPath}.md`);
      })
    ).toBeLessThan(500);
  }, 60_000);

  test('matches a long file name', () => {
    const glob = compileGlob(`${'*a'.repeat(16)}*x.md`);
    const path = `${'a'.repeat(4000)}x.md`;
    // 34 tokens over a 4004-character path bound one match to 34 position passes.
    expect(glob.tokenCount).toBe(34);
    expect(glob.matches(path)).toBe(true);
    // 1000 matches of a 4004-character path by a 34-token glob, in CPU time.
    expect(
      cpuMs(() => {
        for (let index = 0; index < 1000; index += 1) glob.matches(path);
      })
    ).toBeLessThan(5000);
    // tokenCount is fixed at compile time, so also count the reads of the
    // path itself: every branch reads the path through `charCodeAt` (one
    // pass per token at most) and the segment-star branch finds segment ends
    // with `indexOf` (once per segment per token). A star that rescans its
    // segment from every reachable position multiplies the `indexOf` count
    // quadratically. The counts ride on the string object, whose own methods
    // shadow the prototype in any realm. They cover reads of the path only;
    // work that never touches the path (such as filling the position buffer)
    // is bounded by the CPU-time budget above, not by these counters.
    const counted = new String(path);
    let charCodeAtCalls = 0;
    let indexOfCalls = 0;
    Object.defineProperty(counted, 'charCodeAt', {
      value: (index: number) => {
        charCodeAtCalls += 1;
        return String.prototype.charCodeAt.call(counted, index);
      },
    });
    Object.defineProperty(counted, 'indexOf', {
      value: (search: string, position?: number) => {
        indexOfCalls += 1;
        return String.prototype.indexOf.call(counted, search, position);
      },
    });
    expect(glob.matches(counted as unknown as string)).toBe(true);
    const segments = path.split('/').length;
    expect(charCodeAtCalls).toBeLessThanOrEqual(glob.tokenCount * path.length);
    expect(indexOfCalls).toBeLessThanOrEqual(glob.tokenCount * segments);
  }, 60_000);

  test('reuses its matcher across paths of different lengths without crossing segments', () => {
    const { matches } = compileGlob('*a/*b');
    const long = 'x'.repeat(500);
    expect(matches(`${long}a/${long}b`)).toBe(true);
    expect(matches(`${long}a/${long}c`)).toBe(false);
    expect(matches(`${long}a/${long}b/extra`)).toBe(false);
    expect(matches('a/b')).toBe(true);
    expect(matches('a/xb')).toBe(true);
    expect(matches('a/b/c')).toBe(false);
  });
});
