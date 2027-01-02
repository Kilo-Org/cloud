// oxlint-disable max-lines
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { readToolDiagnostics, readToolPartDiagnostics } from '@kilocode/app-shared/tool-detail';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ToolDiagnostics } from './tool-diagnostics';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/text', async () => {
  const { createContext } = await import('react');
  return {
    Text: 'Text',
    TextClassContext: createContext<string | undefined>(undefined),
  };
});

const DEFAULT_INPUT = { filePath: 'src/a.ts' };

function makePart(
  metadata: Record<string, unknown>,
  input: Record<string, unknown> = DEFAULT_INPUT
): ToolPart {
  return {
    id: 'tool-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool: 'edit',
    state: {
      status: 'completed',
      input,
      output: '',
      title: 'edit',
      metadata,
      time: { start: 0, end: 1 },
    },
  };
}

function findAll(
  node: unknown,
  predicate: (el: React.ReactElement) => boolean
): React.ReactElement[] {
  const matches: React.ReactElement[] = [];
  function walk(value: unknown): void {
    if (value == null || typeof value === 'string' || typeof value === 'number') {
      return;
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        walk(child);
      }
      return;
    }
    if (React.isValidElement(value)) {
      if (predicate(value)) {
        matches.push(value);
      }
      const props = value.props as { children?: unknown };
      if (typeof value.type === 'function') {
        walk((value.type as React.FunctionComponent<unknown>)(props));
      }
      walk(props.children);
    }
  }
  walk(node);
  return matches;
}

function textContent(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(child => textContent(child)).join('');
  }
  if (React.isValidElement(node)) {
    return textContent((node.props as { children?: unknown }).children);
  }
  return '';
}

function findDiagnosticLines(root: React.ReactElement): React.ReactElement[] {
  return findAll(
    root,
    el =>
      el.type === 'Text' &&
      (el.props as { className?: string }).className === 'text-xs text-muted-foreground'
  );
}

describe('readToolDiagnostics', () => {
  it('filters invalid entries, caps at three, and truncates long messages', () => {
    const diagnostics = readToolDiagnostics(
      {
        '/workspace/src/a.ts': [
          null,
          { severity: 2, message: 'warning' },
          { severity: '1', message: 'wrong severity type' },
          { severity: 1, message: 42 },
          { severity: 1, message: '  ' },
          { severity: 1, message: '  first  ', range: { start: { line: 1, character: 2 } } },
          { severity: 1, message: 'second', range: { start: { line: -1, character: 2 } } },
          { severity: 1, message: 'x'.repeat(401) },
          { severity: 1, message: 'fourth' },
        ],
        '/workspace/src/b.ts': [{ severity: 1, message: 'other file' }],
      },
      '/workspace/src/a.ts'
    );

    expect(diagnostics).toHaveLength(3);
    expect(diagnostics[0]).toEqual({
      severity: 1,
      message: 'first',
      range: { start: { line: 1, character: 2 } },
    });
    expect(diagnostics[1]).toEqual({ severity: 1, message: 'second' });
    expect(diagnostics[2]).toEqual({
      severity: 1,
      message: `${'x'.repeat(400)}…`,
    });
  });

  it('drops invalid ranges without discarding the diagnostic', () => {
    const diagnostics = readToolDiagnostics(
      {
        'src/a.ts': [
          {
            severity: 1,
            message: 'negative character',
            range: { start: { line: 0, character: -1 } },
          },
          {
            severity: 1,
            message: 'fractional line',
            range: { start: { line: 1.5, character: 0 } },
          },
          { severity: 1, message: 'bad range', range: 'nope' },
        ],
      },
      'src/a.ts'
    );

    expect(diagnostics.map(diagnostic => diagnostic.message)).toEqual([
      'negative character',
      'fractional line',
      'bad range',
    ]);
    expect(diagnostics.every(diagnostic => diagnostic.range === undefined)).toBe(true);
  });

  it('keeps grapheme clusters whole when truncating at 400 code units', () => {
    const message = `${'a'.repeat(399)}\u{1F600}tail`;
    const diagnostics = readToolDiagnostics({ 'src/a.ts': [{ severity: 1, message }] }, 'src/a.ts');

    expect(diagnostics).toEqual([{ severity: 1, message: `${'a'.repeat(399)}\u2026` }]);
  });

  it('keeps grapheme clusters whole without Intl.Segmenter', async () => {
    const nativeSegmenter = Intl.Segmenter;
    Reflect.deleteProperty(Intl, 'Segmenter');
    try {
      vi.resetModules();
      const fresh = await import('@kilocode/app-shared/tool-detail');
      const truncate = (message: string) =>
        fresh.readToolDiagnostics({ 'src/a.ts': [{ severity: 1, message }] }, 'src/a.ts')[0]
          ?.message;

      expect(truncate(`${'a'.repeat(399)}e\u0301`)).toBe(`${'a'.repeat(399)}\u2026`);
      expect(truncate(`${'a'.repeat(399)}\u0E01\u0E31${'b'.repeat(10)}`)).toBe(
        `${'a'.repeat(399)}\u2026`
      );
      expect(truncate(`${'a'.repeat(398)}\u0E01\u0E33${'b'.repeat(10)}`)).toBe(
        `${'a'.repeat(398)}\u0E01\u0E33\u2026`
      );
      expect(truncate(`${'a'.repeat(398)}\u0645\u064E${'b'.repeat(10)}`)).toBe(
        `${'a'.repeat(398)}\u0645\u064E\u2026`
      );
      expect(truncate(`${'a'.repeat(399)}\u102B\u102C${'b'.repeat(10)}`)).toBe(
        `${'a'.repeat(398)}\u2026`
      );
      expect(truncate(`${'a'.repeat(399)}\u1038${'b'.repeat(10)}`)).toBe(
        `${'a'.repeat(399)}\u1038\u2026`
      );
      expect(truncate(`${'a'.repeat(399)}\u1A61${'b'.repeat(10)}`)).toBe(
        `${'a'.repeat(399)}\u1A61\u2026`
      );
      expect(truncate(`${'a'.repeat(399)}\uAA7B${'b'.repeat(10)}`)).toBe(
        `${'a'.repeat(399)}\uAA7B\u2026`
      );
      expect(truncate(`${'a'.repeat(398)}e\u0301${'b'.repeat(100)}`)).toBe(
        `${'a'.repeat(398)}e\u0301\u2026`
      );
      expect(truncate(`${'a'.repeat(397)}\u{1F468}\u200D\u{1F469}`)).toBe(
        `${'a'.repeat(397)}\u2026`
      );
      expect(truncate(`${'a'.repeat(399)}\uDC00${'b'.repeat(10)}`)).toBe(
        `${'a'.repeat(399)}\uDC00\u2026`
      );
      expect(truncate(`${'a'.repeat(398)}\u{1F1E9}\u{1F1EA}${'b'.repeat(10)}`)).toBe(
        `${'a'.repeat(398)}\u2026`
      );
      expect(truncate(`${'a'.repeat(398)}\u{1F44D}\u{1F3FD}${'b'.repeat(10)}`)).toBe(
        `${'a'.repeat(398)}\u2026`
      );
      expect(truncate(`${'a'.repeat(398)}\u{1F3FD}${'b'.repeat(10)}`)).toBe(
        `${'a'.repeat(398)}\u{1F3FD}\u2026`
      );
    } finally {
      Object.defineProperty(Intl, 'Segmenter', {
        configurable: true,
        value: nativeSegmenter,
        writable: true,
      });
      vi.resetModules();
    }
  });

  it('rejects non-plain diagnostic entries and range objects', () => {
    const nonPlainEntry = Object.assign(new Map(), { severity: 1, message: 'not plain' });
    const nonPlainRange = Object.assign(new Map(), { start: { line: 0, character: 0 } });
    const entries = [nonPlainEntry, { severity: 1, message: 'bad range', range: nonPlainRange }];
    const diagnostics = readToolDiagnostics({ 'src/a.ts': entries }, 'src/a.ts');

    expect(diagnostics).toEqual([{ severity: 1, message: 'bad range' }]);
  });

  it('accepts only plain and null-prototype diagnostic records', () => {
    const filePath = '/workspace/src/a.ts';
    const own = { [filePath]: [{ severity: 1, message: 'ok' }] };
    expect(readToolDiagnostics(null, filePath)).toEqual([]);
    expect(readToolDiagnostics([], filePath)).toEqual([]);
    expect(readToolDiagnostics('invalid', filePath)).toEqual([]);
    expect(readToolDiagnostics(42, filePath)).toEqual([]);
    expect(readToolDiagnostics(new Date(), filePath)).toEqual([]);
    expect(readToolDiagnostics(new Map(), filePath)).toEqual([]);
    expect(
      readToolDiagnostics(
        Object.assign(new Map(), { [filePath]: [{ severity: 1, message: 'not plain' }] }),
        filePath
      )
    ).toEqual([]);
    expect(readToolDiagnostics(own, filePath)).toEqual([{ severity: 1, message: 'ok' }]);

    const nullPrototype = Object.assign(Object.create(null) as Record<string, unknown>, own);
    expect(readToolDiagnostics(nullPrototype, filePath)).toEqual([{ severity: 1, message: 'ok' }]);
  });

  it('uses prototype-safe lookup and ignores inherited diagnostics', () => {
    expect(readToolDiagnostics({}, 'toString')).toEqual([]);
    expect(readToolDiagnostics({}, 'constructor')).toEqual([]);
    expect(readToolDiagnostics({ toString: [] }, 'toString')).toEqual([]);

    const filePath = 'inherited-diagnostics';
    // oxlint-disable-next-line no-extend-native -- exercises prototype-safe lookup on a plain object
    Object.defineProperty(Object.prototype, filePath, {
      configurable: true,
      value: [{ severity: 1, message: 'inherited' }],
    });
    try {
      expect(readToolDiagnostics({}, filePath)).toEqual([]);
    } finally {
      Reflect.deleteProperty(Object.prototype, filePath);
    }
  });

  it('resolves the exact path first and falls back to a normalized path', () => {
    expect(
      readToolDiagnostics(
        {
          'src/a.ts': [{ severity: 1, message: 'normalized' }],
        },
        String.raw`src\a.ts`
      )
    ).toEqual([{ severity: 1, message: 'normalized' }]);
    expect(
      readToolDiagnostics(
        {
          [String.raw`src\a.ts`]: [{ severity: 1, message: 'exact' }],
          'src/a.ts': [{ severity: 1, message: 'normalized' }],
        },
        String.raw`src\a.ts`
      )
    ).toEqual([{ severity: 1, message: 'exact' }]);
  });

  it('does not enumerate diagnostic record keys', () => {
    let ownKeysCalls = 0;
    const target = { 'src/a.ts': [{ severity: 1, message: 'ok' }] };
    const records = new Proxy(target, {
      ownKeys(current) {
        ownKeysCalls += 1;
        return Reflect.ownKeys(current);
      },
    });

    expect(readToolDiagnostics(records, 'src/a.ts')).toEqual([{ severity: 1, message: 'ok' }]);
    expect(ownKeysCalls).toBe(0);
  });
});

describe('readToolPartDiagnostics', () => {
  it('prefers a usable filediff.file over input.filePath', () => {
    const part = makePart(
      {
        filediff: { file: 'src/from-metadata.ts' },
        diagnostics: {
          'src/from-metadata.ts': [{ severity: 1, message: 'metadata error' }],
          'src/from-input.ts': [{ severity: 1, message: 'input error' }],
        },
      },
      { filePath: 'src/from-input.ts' }
    );

    expect(readToolPartDiagnostics(part)).toEqual([{ severity: 1, message: 'metadata error' }]);
  });

  it('falls back to input.filePath when filediff.file is absent or dot', () => {
    for (const filediff of [undefined, { file: '   ' }, { file: '.' }]) {
      const part = makePart(
        {
          filediff,
          diagnostics: {
            'src/from-input.ts': [{ severity: 1, message: 'input error' }],
          },
        },
        { filePath: 'src/from-input.ts' }
      );

      expect(readToolPartDiagnostics(part)).toEqual([{ severity: 1, message: 'input error' }]);
    }
  });

  it('ignores inherited diagnostics on metadata', () => {
    // oxlint-disable-next-line no-extend-native -- exercises prototype-safe metadata lookup on a plain object
    Object.defineProperty(Object.prototype, 'diagnostics', {
      configurable: true,
      value: { 'src/a.ts': [{ severity: 1, message: 'inherited' }] },
    });
    try {
      expect(readToolPartDiagnostics(makePart({}))).toEqual([]);
    } finally {
      Reflect.deleteProperty(Object.prototype, 'diagnostics');
    }
  });

  it('ignores state metadata on pending parts', () => {
    const metadata = {
      filediff: { file: 'src/a.ts' },
      diagnostics: { 'src/a.ts': [{ severity: 1, message: 'stale' }] },
    };
    const part = makePart(metadata);
    const pending: ToolPart = {
      ...part,
      state: {
        status: 'pending',
        input: { filePath: 'src/a.ts' },
        raw: '',
        metadata,
      } as unknown as ToolPart['state'],
    };

    expect(readToolPartDiagnostics(pending)).toEqual([]);
  });
});

describe('ToolDiagnostics', () => {
  it('renders ranged and un-ranged severity-1 errors with an accessible label', () => {
    const part = makePart({
      filediff: { file: 'src/a.ts' },
      diagnostics: {
        'src/a.ts': [
          { severity: 1, message: 'first', range: { start: { line: 1, character: 2 } } },
          { severity: 1, message: 'second' },
          { severity: 2, message: 'warning' },
        ],
      },
    });
    const root = React.createElement(ToolDiagnostics, { part });
    const views = findAll(root, el => el.type === 'View');
    expect(views).toHaveLength(1);
    const view = views[0];
    if (!view) {
      throw new Error('view not found');
    }
    expect((view.props as { accessible?: boolean }).accessible).toBe(true);
    expect((view.props as { accessibilityLabel?: string }).accessibilityLabel).toBe(
      'File diagnostics\nError [2:3] first\nError second'
    );

    const lines = findDiagnosticLines(root);
    expect(lines.map(line => textContent(line))).toEqual([
      'Error [2:3] \u2068first\u2069',
      'Error \u2068second\u2069',
    ]);
    const labels = findAll(
      root,
      el =>
        el.type === 'Text' &&
        (el.props as { className?: string }).className === 'text-xs text-destructive'
    );
    expect(labels).toHaveLength(2);
    const ranges = findAll(
      root,
      el =>
        el.type === 'Text' && (el.props as { className?: string }).className === 'font-mono text-xs'
    );
    expect(ranges.map(range => textContent(range))).toEqual([' [2:3]']);
    const messages = findAll(
      root,
      el =>
        el.type === 'Text' &&
        (el.props as { className?: string }).className ===
          'text-xs font-medium text-muted-foreground'
    );
    expect(messages.map(message => textContent(message))).toEqual([
      '\u2068first\u2069',
      '\u2068second\u2069',
    ]);
    expect(
      ranges.every(
        range => (range.props as { style?: { direction?: string } }).style?.direction === 'ltr'
      )
    ).toBe(true);
    expect(
      messages.every(
        message =>
          (message.props as { style?: { direction?: string } }).style?.direction === undefined
      )
    ).toBe(true);
  });

  it('renders nothing without valid severity-1 diagnostics', () => {
    const part = makePart({
      filediff: { file: 'src/a.ts' },
      diagnostics: { 'src/a.ts': [{ severity: 2, message: 'warning' }] },
    });
    const root = React.createElement(ToolDiagnostics, { part });

    expect(findAll(root, el => el.type === 'View')).toHaveLength(0);
  });
});
