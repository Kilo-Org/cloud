/* eslint-disable max-lines -- cohesive unit suite for read-tool-markdown pure functions */
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import {
  balanceCodeFences,
  buildMarkdownBody,
  buildReadCodeBody,
  invalidateReadDisplayCache,
  isMarkdownPath,
  parseReadFileDisplay,
  parseReadOutputFallback,
  READ_DISPLAY_CACHE_MAX_ENTRIES,
  READ_DISPLAY_CACHE_TTL_MS,
  resolveReadFileDisplay,
} from './read-tool-markdown';

// F1 complete 3-line read (note the trailing space on line 2)
const COMPLETE =
  '<path>/repo/README.md</path>\n<type>file</type>\n<content>\n' +
  '1: # Title\n2: \n3: - item\n\n(End of file - total 3 lines)\n</content>';

// F2 windowed read
const WINDOWED =
  '<path>/repo/BIG.md</path>\n<type>file</type>\n<content>\n' +
  '201: ## Middle\n202: text\n\n(Showing lines 201-202 of 1450. Use offset=203 to continue.)\n</content>';

// F3 byte-capped read (no total available)
const CAPPED =
  '<path>/repo/BIG.md</path>\n<type>file</type>\n<content>\n' +
  '1: a\n2: b\n\n(Output capped at 50.0KB. Showing lines 1-2. Use offset=3 to continue.)\n</content>';

// F4 empty file
const EMPTY =
  '<path>/repo/EMPTY.md</path>\n<type>file</type>\n<content>\n' +
  '\n\n(End of file - total 0 lines)\n</content>';

// F5 complete read followed by a system-reminder block
const WITH_REMINDER = `${COMPLETE}\n\n<system-reminder>\nbe careful\n</system-reminder>`;

// F6 a content line that itself contains ": "
const COLON_IN_TEXT =
  '<path>/repo/N.md</path>\n<type>file</type>\n<content>\n' +
  '1: key: value\n\n(End of file - total 1 lines)\n</content>';

function makeCompletedPart(overrides: {
  filePath?: string;
  output?: string;
  metadata?: Record<string, unknown>;
}): ToolPart {
  return {
    id: 'part-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool: 'read',
    state: {
      status: 'completed',
      input: { filePath: overrides.filePath ?? '/repo/README.md' },
      output: overrides.output ?? '',
      title: 'read',
      metadata: overrides.metadata ?? {},
      time: { start: 0, end: 1 },
    },
  };
}

function requireDisplay(part: ToolPart) {
  const display = resolveReadFileDisplay(part);
  if (!display) {
    throw new Error('display not found');
  }
  return display;
}

describe('isMarkdownPath', () => {
  it('accepts .md and .mdx case-insensitively', () => {
    expect(isMarkdownPath('a.md')).toBe(true);
    expect(isMarkdownPath('a.mdx')).toBe(true);
    expect(isMarkdownPath('A.MD')).toBe(true);
  });

  it('rejects non-markdown paths', () => {
    expect(isMarkdownPath('a.ts')).toBe(false);
    expect(isMarkdownPath('a.markdown')).toBe(false);
    expect(isMarkdownPath('md')).toBe(false);
    expect(isMarkdownPath('')).toBe(false);
  });
});

describe('parseReadFileDisplay', () => {
  const validDisplay = {
    type: 'file',
    path: '/repo/README.md',
    text: '# Title',
    lineStart: 1,
    lineEnd: 1,
    totalLines: 1,
  };

  it('parses a valid file display', () => {
    expect(parseReadFileDisplay({ display: validDisplay })).toEqual({
      path: '/repo/README.md',
      text: '# Title',
      lineStart: 1,
      lineEnd: 1,
      totalLines: 1,
      truncated: false,
    });
  });

  it('returns undefined when text is missing', () => {
    const { text: _text, ...rest } = validDisplay;
    expect(parseReadFileDisplay({ display: rest })).toBeUndefined();
  });

  it('returns undefined for directory display', () => {
    expect(
      parseReadFileDisplay({
        display: { ...validDisplay, type: 'directory' },
      })
    ).toBeUndefined();
  });

  it('returns undefined when totalLines is non-numeric', () => {
    expect(
      parseReadFileDisplay({
        display: { ...validDisplay, totalLines: '3' },
      })
    ).toBeUndefined();
  });

  it('returns undefined for non-object metadata', () => {
    expect(parseReadFileDisplay(undefined)).toBeUndefined();
    expect(parseReadFileDisplay(null)).toBeUndefined();
    expect(parseReadFileDisplay('string')).toBeUndefined();
  });

  it('defaults truncated to false unless exactly true', () => {
    expect(parseReadFileDisplay({ display: validDisplay })?.truncated).toBe(false);
    expect(parseReadFileDisplay({ display: { ...validDisplay, truncated: true } })?.truncated).toBe(
      true
    );
    expect(
      parseReadFileDisplay({ display: { ...validDisplay, truncated: false } })?.truncated
    ).toBe(false);
  });
});

describe('parseReadOutputFallback', () => {
  it('parses a complete 3-line read including a blank line', () => {
    expect(parseReadOutputFallback(COMPLETE)).toEqual({
      path: '/repo/README.md',
      text: '# Title\n\n- item',
      lineStart: 1,
      lineEnd: 3,
      totalLines: 3,
      truncated: false,
    });
  });

  it('parses a windowed read', () => {
    expect(parseReadOutputFallback(WINDOWED)).toEqual({
      path: '/repo/BIG.md',
      text: '## Middle\ntext',
      lineStart: 201,
      lineEnd: 202,
      totalLines: 1450,
      truncated: true,
    });
  });

  it('parses a byte-capped read with totalLines === lineEnd', () => {
    const result = parseReadOutputFallback(CAPPED);
    expect(result).toMatchObject({
      path: '/repo/BIG.md',
      text: 'a\nb',
      lineStart: 1,
      lineEnd: 2,
      truncated: true,
    });
    expect(result?.totalLines).toBe(result?.lineEnd);
  });

  it('strips a trailing system-reminder block', () => {
    const result = parseReadOutputFallback(WITH_REMINDER);
    expect(result?.text).toBe('# Title\n\n- item');
    expect(result?.text).not.toContain('system-reminder');
    expect(result?.text).not.toContain('be careful');
  });

  it('parses an empty file', () => {
    expect(parseReadOutputFallback(EMPTY)).toEqual({
      path: '/repo/EMPTY.md',
      text: '',
      lineStart: 1,
      lineEnd: 0,
      totalLines: 0,
      truncated: false,
    });
  });

  it('strips the line prefix exactly once when content contains ": "', () => {
    expect(parseReadOutputFallback(COLON_IN_TEXT)).toEqual({
      path: '/repo/N.md',
      text: 'key: value',
      lineStart: 1,
      lineEnd: 1,
      totalLines: 1,
      truncated: false,
    });
  });

  it('returns undefined without a <content> marker', () => {
    expect(parseReadOutputFallback('no content here')).toBeUndefined();
  });

  it('returns undefined when the first body line lacks an N: prefix', () => {
    const bad =
      '<path>/repo/X.md</path>\n<type>file</type>\n<content>\n' +
      'not numbered\n\n(End of file - total 1 lines)\n</content>';
    expect(parseReadOutputFallback(bad)).toBeUndefined();
  });

  it('strips only the final trailer when trailer-like prefixes repeat', () => {
    const repeated =
      '<path>/repo/R.md</path>\n<type>file</type>\n<content>\n' +
      '1: alpha\n\n(End of file prefix\n2: beta\n\n(End of file - total 2 lines)\n</content>';
    expect(parseReadOutputFallback(repeated)).toEqual({
      path: '/repo/R.md',
      text: 'alpha\n\n(End of file prefix\nbeta',
      lineStart: 1,
      lineEnd: 2,
      totalLines: 2,
      truncated: false,
    });
  });

  it('does not strip a trailer prefix spanning multiple lines', () => {
    const multiLine =
      '<path>/repo/M.md</path>\n<type>file</type>\n<content>\n' +
      '1: a\n\n(End of file\n2: b)\n</content>';
    expect(parseReadOutputFallback(multiLine)).toEqual({
      path: '/repo/M.md',
      text: 'a\n\n(End of file\nb)',
      lineStart: 1,
      lineEnd: 2,
      totalLines: 2,
      truncated: false,
    });
  });

  it('does not strip an oversized trailer beyond the bounded tail', () => {
    const oversized =
      '<path>/repo/O.md</path>\n<type>file</type>\n<content>\n' +
      `1: a\n\n(End of file - total 1 lines${' '.repeat(600)})\n</content>`;
    const result = parseReadOutputFallback(oversized);
    expect(result?.text).toContain('(End of file - total 1 lines');
    expect(result?.totalLines).toBe(1);
    expect(result?.truncated).toBe(false);
  });

  it('handles repeated unterminated trailer prefixes without stripping content', () => {
    const unterminated =
      '<path>/repo/U.md</path>\n<type>file</type>\n<content>\n' +
      '1: a\n\n(End of file\n\n(Showing lines\n\n(Output capped\n2: b\n</content>';
    expect(parseReadOutputFallback(unterminated)).toEqual({
      path: '/repo/U.md',
      text: 'a\n\n(End of file\n\n(Showing lines\n\n(Output capped\nb',
      lineStart: 1,
      lineEnd: 2,
      totalLines: 2,
      truncated: false,
    });
  });
});

describe('balanceCodeFences', () => {
  it('leaves even fence counts unchanged', () => {
    const text = '```ts\nconst x = 1;\n```';
    expect(balanceCodeFences(text)).toBe(text);
  });

  it('appends a closing fence when the count is odd', () => {
    const text = '```ts\nconst x = 1;';
    expect(balanceCodeFences(text)).toBe('```ts\nconst x = 1;\n```');
  });

  it('leaves zero fences unchanged', () => {
    expect(balanceCodeFences('plain')).toBe('plain');
  });

  it('counts indented fences', () => {
    const text = '  ```\ncode';
    expect(balanceCodeFences(text)).toBe('  ```\ncode\n```');
  });

  it('handles tabs, CRLF, first-line fences, and missing trailing newlines', () => {
    expect(balanceCodeFences('\t```ts\r\ncode')).toBe('\t```ts\r\ncode\n```');
    expect(balanceCodeFences('```ts\ncode\n```\r\n')).toBe('```ts\ncode\n```\r\n');
    expect(balanceCodeFences('```ts\ncode\n```')).toBe('```ts\ncode\n```');
    expect(balanceCodeFences('```ts\r\ncode\r\n```')).toBe('```ts\r\ncode\r\n```');
  });

  it('treats only newline as a line boundary for fence matching', () => {
    expect(balanceCodeFences('```\r```')).toBe('```\r```\n```');
    expect(balanceCodeFences('foo\r```')).toBe('foo\r```');
    expect(balanceCodeFences('```\u2028```')).toBe('```\u2028```\n```');
    expect(balanceCodeFences('foo\u2028```')).toBe('foo\u2028```');
  });

  it('leaves the empty string unchanged', () => {
    expect(balanceCodeFences('')).toBe('');
  });

  it('ignores backticks after non-whitespace content and counts a line once', () => {
    expect(balanceCodeFences('text ```\nmore ```')).toBe('text ```\nmore ```');
    expect(balanceCodeFences('````js\ncode')).toBe('````js\ncode\n```');
    expect(balanceCodeFences('   \n```')).toBe('   \n```\n```');
  });

  it('does not allocate split or filtered line arrays on large inputs', () => {
    const text = `${Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n')}\n\`\`\`js`;
    const splitSpy = vi.spyOn(String.prototype, 'split');
    const filterSpy = vi.spyOn(Array.prototype, 'filter');
    let result = '';
    let splitCalls = 0;
    let filterCalls = 0;
    try {
      result = balanceCodeFences(text);
    } finally {
      splitCalls = splitSpy.mock.calls.length;
      filterCalls = filterSpy.mock.calls.length;
      splitSpy.mockRestore();
      filterSpy.mockRestore();
    }
    expect(splitCalls).toBe(0);
    expect(filterCalls).toBe(0);
    expect(result).toBe(`${text}\n\`\`\``);
  });
});

describe('buildMarkdownBody', () => {
  it('prefers display text over output when both exist', () => {
    const part = makeCompletedPart({
      output: COMPLETE,
      metadata: {
        display: {
          type: 'file',
          path: '/repo/README.md',
          text: '# From display',
          lineStart: 1,
          lineEnd: 1,
          totalLines: 1,
        },
      },
    });
    const body = buildMarkdownBody(requireDisplay(part));
    expect(body.text).toBe('# From display');
    expect(body.text).not.toMatch(/^\d+: /m);
    expect(body.text).not.toContain('1: ');
  });

  it('falls back to output when display.text is absent', () => {
    const part = makeCompletedPart({
      output: COMPLETE,
      metadata: {},
    });
    const body = buildMarkdownBody(requireDisplay(part));
    expect(body.text).toBe('# Title\n\n- item');
  });

  it('returns the raw display text unflagged for balancing on the capped visible text', () => {
    const text = `\`\`\`ts\n${'const x = 1;\n'.repeat(1000)}`;
    const part = makeCompletedPart({
      metadata: {
        display: {
          type: 'file',
          path: '/repo/README.md',
          text,
          lineStart: 1,
          lineEnd: 1001,
          totalLines: 1001,
        },
      },
    });
    const body = buildMarkdownBody(requireDisplay(part));
    expect(body.text).toBe(text);
    expect(body.balanceFences).toBe(true);
    expect(body.text).not.toBe(balanceCodeFences(text));
  });

  it('builds markdown and code bodies from one resolved display', () => {
    const part = makeCompletedPart({ output: COMPLETE, metadata: {} });
    const display = resolveReadFileDisplay(part);
    expect(display).toBeDefined();
    if (!display) {
      throw new Error('display not found');
    }
    expect(buildMarkdownBody(display)).toMatchObject({
      text: '# Title\n\n- item',
      balanceFences: true,
    });
    expect(buildReadCodeBody(display)).toEqual({
      text: '# Title\n\n- item',
      path: '/repo/README.md',
      footer: undefined,
    });
  });

  it('returns undefined for a non-completed state', () => {
    const part: ToolPart = {
      id: 'part-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'read',
      state: {
        status: 'running',
        input: { filePath: '/repo/README.md' },
        time: { start: 0 },
      },
    };
    expect(resolveReadFileDisplay(part)).toBeUndefined();
  });

  it('omits the footer for a complete untruncated read', () => {
    const part = makeCompletedPart({
      metadata: {
        display: {
          type: 'file',
          path: '/repo/README.md',
          text: '# Title',
          lineStart: 1,
          lineEnd: 3,
          totalLines: 3,
          truncated: false,
        },
      },
    });
    expect(buildMarkdownBody(requireDisplay(part)).footer).toBeUndefined();
  });

  it('formats a windowed footer with en dash and thousands separator', () => {
    const part = makeCompletedPart({
      filePath: '/repo/BIG.md',
      metadata: {
        display: {
          type: 'file',
          path: '/repo/BIG.md',
          text: '## Middle',
          lineStart: 201,
          lineEnd: 400,
          totalLines: 1450,
          truncated: true,
        },
      },
    });
    expect(buildMarkdownBody(requireDisplay(part)).footer).toBe(
      i18n.t('agentChat.readToolMarkdown.linesOf', { start: '201', end: '400', total: '1,450' })
    );
  });

  it('formats a byte-capped footer ending with (truncated)', () => {
    const part = makeCompletedPart({
      output: CAPPED,
      metadata: {},
    });
    const footer = buildMarkdownBody(requireDisplay(part)).footer;
    expect(footer).toBe(
      i18n.t('agentChat.readToolMarkdown.linesTruncated', { start: '1', end: '2' })
    );
  });

  it('keeps the full markdown over 2000 chars without truncation', () => {
    const longText = `${'a'.repeat(100)}\n`.repeat(30);
    expect(longText.length).toBeGreaterThan(2000);
    const part = makeCompletedPart({
      metadata: {
        display: {
          type: 'file',
          path: '/repo/LONG.md',
          text: longText,
          lineStart: 1,
          lineEnd: 30,
          totalLines: 30,
        },
      },
    });
    const body = buildMarkdownBody(requireDisplay(part));
    expect(body.text).toBe(balanceCodeFences(longText));
  });

  it('returns empty text for an empty file display', () => {
    const part = makeCompletedPart({
      filePath: '/repo/EMPTY.md',
      metadata: {
        display: {
          type: 'file',
          path: '/repo/EMPTY.md',
          text: '',
          lineStart: 1,
          lineEnd: 0,
          totalLines: 0,
        },
      },
    });
    const body = buildMarkdownBody(requireDisplay(part));
    expect(body.text).toBe('');
    expect(body.footer).toBeUndefined();
  });
});

describe('buildReadCodeBody', () => {
  it('returns raw text with code fences untouched', () => {
    const part = makeCompletedPart({
      filePath: '/repo/notes.ts',
      metadata: {
        display: {
          type: 'file',
          path: '/repo/notes.ts',
          text: '```ts\nconst x = 1;\n```',
          lineStart: 1,
          lineEnd: 3,
          totalLines: 3,
        },
      },
    });
    expect(buildReadCodeBody(requireDisplay(part))).toEqual({
      text: '```ts\nconst x = 1;\n```',
      path: '/repo/notes.ts',
      footer: undefined,
    });
  });

  it('carries the resolved path from the metadata display object', () => {
    const part = makeCompletedPart({
      filePath: 'input-path.ts',
      metadata: {
        display: {
          type: 'file',
          path: '/repo/actual.ts',
          text: 'const x = 1;',
          lineStart: 1,
          lineEnd: 1,
          totalLines: 1,
        },
      },
    });
    expect(buildReadCodeBody(requireDisplay(part)).path).toBe('/repo/actual.ts');
  });

  it('carries the footer for a windowed read', () => {
    const part = makeCompletedPart({
      metadata: {
        display: {
          type: 'file',
          path: '/repo/BIG.ts',
          text: 'const x = 1;',
          lineStart: 201,
          lineEnd: 400,
          totalLines: 1450,
          truncated: true,
        },
      },
    });
    expect(buildReadCodeBody(requireDisplay(part)).footer).toBe(
      i18n.t('agentChat.readToolMarkdown.linesOf', { start: '201', end: '400', total: '1,450' })
    );
  });

  it('falls back to the output envelope when the display is absent', () => {
    const part = makeCompletedPart({ output: COMPLETE, metadata: {} });
    const body = buildReadCodeBody(requireDisplay(part));
    expect(body.text).toBe('# Title\n\n- item');
    expect(body.path).toBe('/repo/README.md');
  });

  it('is undefined for a non-completed status', () => {
    const part: ToolPart = {
      id: 'part-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'read',
      state: {
        status: 'running',
        input: { filePath: '/repo/foo.ts' },
        time: { start: 0 },
      },
    };
    expect(resolveReadFileDisplay(part)).toBeUndefined();
  });

  it('is undefined when no display parses', () => {
    const part = makeCompletedPart({ output: 'no content here', metadata: {} });
    expect(resolveReadFileDisplay(part)).toBeUndefined();
  });
});

const validDisplay = {
  type: 'file',
  path: '/repo/README.md',
  text: '# Title',
  lineStart: 1,
  lineEnd: 1,
  totalLines: 1,
};

function makeCountingPart(
  reads: { count: number },
  display?: typeof validDisplay,
  output?: string
): ToolPart {
  const metadata = {
    get display() {
      reads.count += 1;
      return display;
    },
  };
  return makeCompletedPart({ metadata, output });
}

describe('completed read display cache', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    invalidateReadDisplayCache();
  });

  it('parses completed metadata once across repeated markdown and code resolutions', () => {
    const reads = { count: 0 };
    const part = makeCountingPart(reads, validDisplay);

    expect(buildMarkdownBody(requireDisplay(part)).text).toBe('# Title');
    const readsAfterFirst = reads.count;
    expect(readsAfterFirst).toBeGreaterThan(0);

    expect(buildReadCodeBody(requireDisplay(part))).toEqual({
      text: '# Title',
      path: '/repo/README.md',
      footer: undefined,
    });
    resolveReadFileDisplay(part);
    resolveReadFileDisplay(part);

    expect(reads.count).toBe(readsAfterFirst);
  });

  it('runs the output fallback once across repeated resolutions', () => {
    const reads = { count: 0 };
    const part = makeCountingPart(reads, undefined, COMPLETE);

    expect(buildReadCodeBody(requireDisplay(part)).text).toBe('# Title\n\n- item');
    const readsAfterFirst = reads.count;
    expect(readsAfterFirst).toBeGreaterThan(0);

    expect(buildMarkdownBody(requireDisplay(part)).text).toBe('# Title\n\n- item');
    resolveReadFileDisplay(part);

    expect(reads.count).toBe(readsAfterFirst);
  });

  it('reparses a distinct part object with identical state', () => {
    const reads = { count: 0 };
    const first = makeCountingPart(reads, validDisplay);
    const second = makeCountingPart(reads, validDisplay);

    resolveReadFileDisplay(first);
    const readsAfterFirst = reads.count;
    resolveReadFileDisplay(second);

    expect(reads.count).toBeGreaterThan(readsAfterFirst);
  });

  it('evicts the oldest entry once the capacity is reached', () => {
    const reads = { count: 0 };
    const parts = Array.from({ length: READ_DISPLAY_CACHE_MAX_ENTRIES + 1 }, () =>
      makeCountingPart(reads, validDisplay)
    );
    const oldest = parts[0];
    const newest = parts.at(-1);
    if (!oldest || !newest) {
      throw new Error('expected cache capacity parts');
    }

    for (const part of parts.slice(0, READ_DISPLAY_CACHE_MAX_ENTRIES)) {
      resolveReadFileDisplay(part);
    }
    resolveReadFileDisplay(newest);

    const readsBefore = reads.count;
    resolveReadFileDisplay(oldest);
    expect(reads.count).toBeGreaterThan(readsBefore);

    const cachedBefore = reads.count;
    resolveReadFileDisplay(newest);
    expect(reads.count).toBe(cachedBefore);
  });

  it('prunes expired cache entries when caching a distinct part', () => {
    const reads = { count: 0 };
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const parts = Array.from({ length: READ_DISPLAY_CACHE_MAX_ENTRIES }, () =>
      makeCountingPart(reads, validDisplay)
    );
    for (const part of parts) {
      resolveReadFileDisplay(part);
    }

    now.mockReturnValue(1_000 + READ_DISPLAY_CACHE_TTL_MS);
    const deleteSpy = vi.spyOn(WeakMap.prototype, 'delete');
    const fresh = makeCountingPart(reads, validDisplay);
    expect(buildReadCodeBody(requireDisplay(fresh)).text).toBe('# Title');
    expect(deleteSpy.mock.calls.length).toBeGreaterThanOrEqual(READ_DISPLAY_CACHE_MAX_ENTRIES);
  });

  it('expires an entry after the TTL', () => {
    const reads = { count: 0 };
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const part = makeCountingPart(reads, validDisplay);

    resolveReadFileDisplay(part);
    const readsAfterFirst = reads.count;
    now.mockReturnValue(1_000 + READ_DISPLAY_CACHE_TTL_MS);
    resolveReadFileDisplay(part);

    expect(reads.count).toBeGreaterThan(readsAfterFirst);
  });

  it('reparses after explicit invalidation', () => {
    const reads = { count: 0 };
    const part = makeCountingPart(reads, validDisplay);

    resolveReadFileDisplay(part);
    const readsAfterFirst = reads.count;
    invalidateReadDisplayCache();
    resolveReadFileDisplay(part);

    expect(reads.count).toBeGreaterThan(readsAfterFirst);
  });
});
