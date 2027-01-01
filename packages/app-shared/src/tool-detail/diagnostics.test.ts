import { describe, expect, it } from 'vitest';

import type { ToolPart } from '../opencode';
import {
  MAX_TOOL_DIAGNOSTIC_MESSAGE_LENGTH,
  MAX_TOOL_DIAGNOSTICS,
  readFileToolPartContext,
  readToolDiagnostics,
  readToolPartDiagnostics,
} from './diagnostics';

function makePart(
  metadata: Record<string, unknown>,
  input: Record<string, unknown> = { filePath: 'src/a.ts' }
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

describe('readToolDiagnostics', () => {
  it('keeps plain severity-1 entries with own fields and drops invalid ranges', () => {
    const diagnostics = readToolDiagnostics(
      {
        'src/a.ts': [
          null,
          { severity: 2, message: 'warning' },
          { severity: '1', message: 'wrong severity type' },
          { severity: 1, message: 42 },
          { severity: 1, message: '  ' },
          { severity: 1, message: '  first  ', range: { start: { line: 1, character: 2 } } },
          { severity: 1, message: 'second', range: { start: { line: -1, character: 2 } } },
          { severity: 1, message: 'third', range: 'nope' },
          { severity: 1, message: 'fourth' },
        ],
      },
      'src/a.ts'
    );

    expect(diagnostics).toHaveLength(MAX_TOOL_DIAGNOSTICS);
    expect(diagnostics).toEqual([
      { severity: 1, message: 'first', range: { start: { line: 1, character: 2 } } },
      { severity: 1, message: 'second' },
      { severity: 1, message: 'third' },
    ]);
  });

  it('truncates messages by code units with one ellipsis', () => {
    const long = readToolDiagnostics(
      {
        'src/a.ts': [{ severity: 1, message: 'x'.repeat(MAX_TOOL_DIAGNOSTIC_MESSAGE_LENGTH + 1) }],
      },
      'src/a.ts'
    );
    expect(long).toEqual([
      { severity: 1, message: `${'x'.repeat(MAX_TOOL_DIAGNOSTIC_MESSAGE_LENGTH)}…` },
    ]);

    const emoji = readToolDiagnostics(
      { 'src/a.ts': [{ severity: 1, message: `${'😀'.repeat(200)}ab` }] },
      'src/a.ts'
    );
    expect(emoji).toEqual([{ severity: 1, message: `${'😀'.repeat(200)}…` }]);

    const splitSurrogate = readToolDiagnostics(
      { 'src/a.ts': [{ severity: 1, message: `a${'😀'.repeat(200)}` }] },
      'src/a.ts'
    );
    expect(splitSurrogate).toEqual([{ severity: 1, message: `a${'😀'.repeat(199)}…` }]);
  });

  it('accepts only plain or null-prototype records, entries, and ranges', () => {
    const filePath = 'src/a.ts';
    const own = { [filePath]: [{ severity: 1, message: 'ok' }] };
    expect(readToolDiagnostics(null, filePath)).toEqual([]);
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

    class DiagnosticEntry {
      severity = 1;
      message = 'class instance';
    }
    expect(readToolDiagnostics({ [filePath]: [new DiagnosticEntry()] }, filePath)).toEqual([]);

    const inheritedEntry = Object.create({ severity: 1, message: 'inherited' }) as unknown;
    expect(readToolDiagnostics({ [filePath]: [inheritedEntry] }, filePath)).toEqual([]);

    const inheritedRange = Object.create({ line: 1, character: 2 }) as unknown;
    expect(
      readToolDiagnostics(
        {
          [filePath]: [{ severity: 1, message: 'range', range: { start: inheritedRange } }],
        },
        filePath
      )
    ).toEqual([{ severity: 1, message: 'range' }]);
  });

  it('ignores inherited keys and falls back to a slash-normalized path', () => {
    expect(readToolDiagnostics({}, 'toString')).toEqual([]);
    expect(readToolDiagnostics({}, 'constructor')).toEqual([]);
    expect(readToolDiagnostics({ toString: [] }, 'toString')).toEqual([]);

    expect(
      readToolDiagnostics(
        {
          [String.raw`src\a.ts`]: [{ severity: 1, message: 'exact' }],
          'src/a.ts': [{ severity: 1, message: 'normalized' }],
        },
        String.raw`src\a.ts`
      )
    ).toEqual([{ severity: 1, message: 'exact' }]);
    expect(
      readToolDiagnostics(
        { 'src/a.ts': [{ severity: 1, message: 'normalized' }] },
        String.raw`src\a.ts`
      )
    ).toEqual([{ severity: 1, message: 'normalized' }]);
  });
});

describe('readFileToolPartContext', () => {
  it('prefers a usable filediff.file over input.filePath and falls back to input', () => {
    const part = makePart(
      { filediff: { file: 'src/from-metadata.ts' } },
      { filePath: 'src/from-input.ts' }
    );
    expect(readFileToolPartContext(part)).toEqual({
      metadata: { filediff: { file: 'src/from-metadata.ts' } },
      filePath: 'src/from-metadata.ts',
    });

    for (const filediff of [undefined, { file: '   ' }, { file: '.' }]) {
      const fallbackPart = makePart({ filediff }, { filePath: 'src/from-input.ts' });
      expect(readFileToolPartContext(fallbackPart).filePath).toBe('src/from-input.ts');
    }
  });

  it('suppresses state metadata on pending parts but still resolves input.filePath', () => {
    const metadata = {
      filediff: { file: 'src/from-metadata.ts' },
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

    expect(readFileToolPartContext(pending)).toEqual({
      metadata: undefined,
      filePath: 'src/a.ts',
    });
    expect(readToolPartDiagnostics(pending)).toEqual([]);
  });
});

describe('readToolPartDiagnostics', () => {
  it('reads diagnostics using the resolved target path', () => {
    const metadataPart = makePart(
      {
        filediff: { file: 'src/from-metadata.ts' },
        diagnostics: {
          'src/from-metadata.ts': [{ severity: 1, message: 'metadata error' }],
          'src/from-input.ts': [{ severity: 1, message: 'input error' }],
        },
      },
      { filePath: 'src/from-input.ts' }
    );
    expect(readToolPartDiagnostics(metadataPart)).toEqual([
      { severity: 1, message: 'metadata error' },
    ]);

    const inputPart = makePart(
      {
        filediff: { file: '.' },
        diagnostics: { 'src/from-input.ts': [{ severity: 1, message: 'input error' }] },
      },
      { filePath: 'src/from-input.ts' }
    );
    expect(readToolPartDiagnostics(inputPart)).toEqual([{ severity: 1, message: 'input error' }]);
  });
});
