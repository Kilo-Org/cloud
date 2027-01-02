import { describe, expect, it, vi } from 'vitest';

import { parsePatch } from '@/lib/pr-review/diff/parse-patch';
import {
  selectThreadDiffSnippet,
  THREAD_SNIPPET_MAX_LINES,
  type ThreadDiffSnippetInput,
} from './thread-diff-snippet';

function expectedLines(diffHunk: string) {
  return parsePatch(diffHunk)
    .hunks.flatMap(h => h.lines)
    .slice(-THREAD_SNIPPET_MAX_LINES);
}

function expectedTotal(diffHunk: string) {
  return parsePatch(diffHunk).hunks.reduce((total, h) => total + h.lines.length, 0);
}

const SIMPLE_HUNK = [
  '@@ -10,4 +10,5 @@ function greet() {',
  '   const name = "world";',
  '-  console.log(name);',
  '+  console.log("hello " + name);',
  '+  return name;',
  ' }',
].join('\n');

function baseThread(overrides: Partial<ThreadDiffSnippetInput> = {}): ThreadDiffSnippetInput {
  return {
    diffHunk: SIMPLE_HUNK,
    subjectType: 'LINE',
    path: 'src/greet.ts',
    ...overrides,
  };
}

describe('selectThreadDiffSnippet', () => {
  it('returns null for a null diffHunk', () => {
    expect(selectThreadDiffSnippet(baseThread({ diffHunk: null }))).toBeNull();
  });

  it('returns null for an empty diffHunk', () => {
    expect(selectThreadDiffSnippet(baseThread({ diffHunk: '' }))).toBeNull();
  });

  it('returns null for FILE subject even when a hunk is present', () => {
    expect(
      selectThreadDiffSnippet(baseThread({ subjectType: 'FILE', diffHunk: SIMPLE_HUNK }))
    ).toBeNull();
  });

  it('parses a valid hunk into add/del/context lines with line numbers', () => {
    const snippet = selectThreadDiffSnippet(baseThread());
    expect(snippet).not.toBeNull();
    expect(snippet?.totalLineCount).toBe(5);
    expect(snippet?.lines).toEqual([
      {
        type: 'context',
        oldLine: 10,
        newLine: 10,
        text: '  const name = "world";',
        noNewlineAtEndOfFile: false,
      },
      {
        type: 'del',
        oldLine: 11,
        text: '  console.log(name);',
        noNewlineAtEndOfFile: false,
      },
      {
        type: 'add',
        newLine: 11,
        text: '  console.log("hello " + name);',
        noNewlineAtEndOfFile: false,
      },
      {
        type: 'add',
        newLine: 12,
        text: '  return name;',
        noNewlineAtEndOfFile: false,
      },
      {
        type: 'context',
        oldLine: 12,
        newLine: 13,
        text: '}',
        noNewlineAtEndOfFile: false,
      },
    ]);
  });

  it('parses a multi-line-range hunk (start/end span in header)', () => {
    const hunk = [
      '@@ -18,6 +18,8 @@ export function sum(a: number, b: number) {',
      '   // helpers',
      '   const left = a;',
      '-  return a + b;',
      '+  const right = b;',
      '+  const total = left + right;',
      '+  return total;',
      ' }',
    ].join('\n');
    const snippet = selectThreadDiffSnippet(baseThread({ diffHunk: hunk, path: 'src/math.ts' }));
    expect(snippet).not.toBeNull();
    expect(snippet?.totalLineCount).toBe(7);
    expect(snippet?.lines.filter(l => l.type === 'add')).toHaveLength(3);
    expect(snippet?.lines.filter(l => l.type === 'del')).toHaveLength(1);
    expect(snippet?.lines[0]?.oldLine).toBe(18);
    expect(snippet?.lines[0]?.newLine).toBe(18);
  });

  it('treats an outdated-style hunk the same as any other (no special casing)', () => {
    // Outdated threads still carry the original hunk string; selector
    // path is identical to a live LINE thread.
    const snippet = selectThreadDiffSnippet(
      baseThread({
        diffHunk: SIMPLE_HUNK,
        subjectType: 'LINE',
        path: 'src/alpha.ts',
      })
    );
    expect(snippet).not.toBeNull();
    expect(snippet?.lines).toHaveLength(5);
    expect(snippet?.language).toBe('typescript');
  });

  it('returns null for a garbage / unparseable string', () => {
    expect(selectThreadDiffSnippet(baseThread({ diffHunk: 'not a diff at all' }))).toBeNull();
    expect(selectThreadDiffSnippet(baseThread({ diffHunk: '@@ broken header' }))).toBeNull();
  });

  it('maps a .ts path to typescript', () => {
    const snippet = selectThreadDiffSnippet(baseThread({ path: 'apps/web/src/foo.ts' }));
    expect(snippet?.language).toBe('typescript');
  });

  it('returns language null when path is null', () => {
    const snippet = selectThreadDiffSnippet(baseThread({ path: null }));
    expect(snippet).not.toBeNull();
    expect(snippet?.language).toBeNull();
  });

  it(`caps lines at ${THREAD_SNIPPET_MAX_LINES} keeping the tail (anchored line)`, () => {
    const bodyLines: string[] = [];
    // 40 context lines after the header — well over the cap.
    for (let i = 0; i < 40; i += 1) {
      bodyLines.push(` line ${i}`);
    }
    const hunk = [`@@ -1,40 +1,40 @@`, ...bodyLines].join('\n');
    const snippet = selectThreadDiffSnippet(baseThread({ diffHunk: hunk }));
    expect(snippet).not.toBeNull();
    expect(snippet?.totalLineCount).toBe(40);
    expect(snippet?.lines).toHaveLength(THREAD_SNIPPET_MAX_LINES);
    // Head dropped; last 30 kept so the anchored (final) line survives.
    expect(snippet?.lines[0]?.text).toBe('line 10');
    expect(snippet?.lines[THREAD_SNIPPET_MAX_LINES - 1]?.text).toBe('line 39');
  });

  it('parses a bare @@ fragment without a diff --git header', () => {
    // GitHub comment.diffHunk is often just the @@ hunk, no file header.
    const snippet = selectThreadDiffSnippet(baseThread({ diffHunk: SIMPLE_HUNK }));
    expect(snippet).not.toBeNull();
    expect(snippet?.lines.length).toBeGreaterThan(0);
  });

  it('keeps the exact tail order across ring-buffer wrap-around and multiple hunks', () => {
    const firstBody: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      if (i % 3 === 0) {
        firstBody.push(`+added ${i}`);
      } else if (i % 3 === 1) {
        firstBody.push(`-removed ${i}`);
      } else {
        firstBody.push(` context ${i}`);
      }
    }
    const secondBody: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      secondBody.push(i % 2 === 0 ? `+second ${i}` : ` context ${i}`);
    }
    const diffHunk = [
      '@@ -1,25 +1,25 @@ first',
      ...firstBody,
      '@@ -100,20 +100,20 @@ second',
      ...secondBody,
    ].join('\n');

    const snippet = selectThreadDiffSnippet(baseThread({ diffHunk }));
    expect(snippet?.totalLineCount).toBe(45);
    expect(snippet?.lines).toEqual(expectedLines(diffHunk));
    expect(snippet?.lines).toHaveLength(THREAD_SNIPPET_MAX_LINES);
    expect(snippet?.lines[0]?.text).toBe('added 15');
    expect(snippet?.lines[THREAD_SNIPPET_MAX_LINES - 1]?.text).toBe('context 19');
  });

  it('attaches the no-newline marker to the preceding body line within its hunk', () => {
    const diffHunk = [
      '@@ -1,3 +1,3 @@ first',
      ' context one',
      '+added one',
      '\\ No newline at end of file',
      'unrecognized line',
      '-removed one',
      '\\ No newline at end of file',
      '@@ -10,2 +10,2 @@ second',
      ' context two',
      '\\ No newline at end of file',
      'diff --git a/x b/x',
      '\\ No newline at end of file',
    ].join('\n');

    const snippet = selectThreadDiffSnippet(baseThread({ diffHunk }));
    expect(snippet?.totalLineCount).toBe(expectedTotal(diffHunk));
    expect(snippet?.lines).toEqual(expectedLines(diffHunk));
    expect(snippet?.lines[1]?.noNewlineAtEndOfFile).toBe(true);
    expect(snippet?.lines[2]?.noNewlineAtEndOfFile).toBe(true);
    expect(snippet?.lines[3]?.noNewlineAtEndOfFile).toBe(true);
  });

  it('matches parsePatch for CRLF endings and preserves lone carriage returns', () => {
    const diffHunk = [
      '@@ -1,3 +1,3 @@',
      ' context\r',
      '+added\r',
      '\\ No newline at end of file\r',
      '-removed',
    ].join('\n');

    const snippet = selectThreadDiffSnippet(baseThread({ diffHunk }));
    expect(snippet?.totalLineCount).toBe(expectedTotal(diffHunk));
    expect(snippet?.lines).toEqual(expectedLines(diffHunk));

    const crlfHunk = ['@@ -1,3 +1,3 @@', ' context', '+added', '\\ No newline at end of file'].join(
      '\r\n'
    );
    const crlfSnippet = selectThreadDiffSnippet(baseThread({ diffHunk: crlfHunk }));
    expect(crlfSnippet?.totalLineCount).toBe(expectedTotal(crlfHunk));
    expect(crlfSnippet?.lines).toEqual(expectedLines(crlfHunk));
    expect(crlfSnippet?.lines[1]?.noNewlineAtEndOfFile).toBe(true);

    const loneCrHunk = '@@ -1,2 +1,2 @@\n context\n+added\r';
    const loneCrSnippet = selectThreadDiffSnippet(baseThread({ diffHunk: loneCrHunk }));
    expect(loneCrSnippet?.totalLineCount).toBe(expectedTotal(loneCrHunk));
    expect(loneCrSnippet?.lines).toEqual(expectedLines(loneCrHunk));
    expect(loneCrSnippet?.lines[1]?.text).toBe('added\r');
  });

  it('aborts on a malformed @@ header while preserving earlier valid hunk lines', () => {
    const diffHunk = [
      '@@ -1,2 +1,2 @@',
      ' kept one',
      '+kept two',
      '@@ malformed',
      '+ignored after abort',
    ].join('\n');

    const snippet = selectThreadDiffSnippet(baseThread({ diffHunk }));
    expect(snippet?.totalLineCount).toBe(2);
    expect(snippet?.lines).toEqual(expectedLines(diffHunk));
    expect(snippet?.lines.map(line => line.text)).toEqual(['kept one', 'kept two']);
  });

  it('scans a high-line-count hunk and keeps only the trailing cap', () => {
    const count = 120_000;
    const body = Array.from({ length: count }, (_, i) => ` line ${i}`);
    const diffHunk = [`@@ -1,${count} +1,${count} @@`, ...body].join('\n');

    const splitSpy = vi.spyOn(String.prototype, 'split');
    const sliceSpy = vi.spyOn(String.prototype, 'slice');
    let snippet: ReturnType<typeof selectThreadDiffSnippet> = null;
    let splitCalls = 0;
    let sliceCalls = 0;
    try {
      snippet = selectThreadDiffSnippet(baseThread({ diffHunk }));
      splitCalls = splitSpy.mock.calls.length;
      sliceCalls = sliceSpy.mock.calls.length;
    } finally {
      splitSpy.mockRestore();
      sliceSpy.mockRestore();
    }

    expect(splitCalls).toBe(0);
    expect(sliceCalls).toBeLessThanOrEqual(THREAD_SNIPPET_MAX_LINES * 2);
    expect(snippet?.totalLineCount).toBe(count);
    expect(snippet?.lines).toHaveLength(THREAD_SNIPPET_MAX_LINES);
    expect(snippet?.lines[0]?.text).toBe(`line ${count - THREAD_SNIPPET_MAX_LINES}`);
    expect(snippet?.lines[0]?.oldLine).toBe(count - THREAD_SNIPPET_MAX_LINES + 1);
    expect(snippet?.lines[THREAD_SNIPPET_MAX_LINES - 1]?.text).toBe(`line ${count - 1}`);
    expect(snippet?.lines[THREAD_SNIPPET_MAX_LINES - 1]?.oldLine).toBe(count);
  });
});
