import { describe, expect, it } from 'vitest';
import {
  readApplyPatchFileHeader,
  readApplyPatchMoveHeader,
  readApplyPatchPaths,
  readToolDetailMarker,
  TOOL_DETAIL_MARKER_FIELD,
  TOOL_DISPLAY_PROJECTION_VERSION,
  toolDetailMarkerSchema,
} from '@kilocode/session-ingest-contracts';
import {
  projectKilo2MessageForDisplay,
  projectKilocodeEventForDisplay,
  projectToolPartForDisplay,
  TOOL_FIELD_PREVIEW_BYTES,
  TOOL_OUTPUT_PREVIEW_BYTES,
  utf8Preview,
  type ToolDetailMarker,
} from './tool-display-projection.js';

const encoder = new TextEncoder();
const bytes = (value: unknown) =>
  encoder.encode(typeof value === 'string' ? value : JSON.stringify(value)).byteLength;

function toolPart(input: {
  id?: string;
  tool?: string;
  status?: 'pending' | 'running' | 'completed' | 'error';
  output?: string;
  toolInput?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}) {
  const status = input.status ?? 'completed';
  return {
    id: input.id ?? 'prt_1',
    messageID: 'msg_1',
    sessionID: 'ses_1',
    type: 'tool',
    callID: 'call_1',
    tool: input.tool ?? 'bash',
    state: {
      status,
      input: input.toolInput ?? { command: 'ls' },
      ...(status === 'completed' ? { output: input.output ?? '', title: 'ls' } : {}),
      ...(status === 'error' ? { error: input.output ?? 'failed' } : {}),
      metadata: input.metadata ?? {},
      time: { start: 1, end: 2 },
    },
  };
}

function markerOf(value: unknown): ToolDetailMarker | undefined {
  return (value as { cloudDetail?: ToolDetailMarker }).cloudDetail;
}

describe('utf8Preview', () => {
  it('keeps strings that fit', () => {
    expect(utf8Preview('hello', 5)).toBeUndefined();
    expect(utf8Preview('é'.repeat(10), 20)).toBeUndefined();
  });

  it('cuts on code point boundaries', () => {
    expect(utf8Preview('aé', 2)).toBe('a');
    expect(utf8Preview('a😀b', 4)).toBe('a');
    expect(utf8Preview('a😀b', 5)).toBe('a😀');
    const preview = utf8Preview('你好'.repeat(2000), 1001);
    expect(preview).toBeDefined();
    expect(bytes(preview)).toBeLessThanOrEqual(1001);
    expect(bytes(preview)).toBeGreaterThan(997);
  });

  it('handles empty strings and non-positive limits', () => {
    expect(utf8Preview('', 0)).toBeUndefined();
    expect(utf8Preview('', -5)).toBeUndefined();
    expect(utf8Preview('abc', 0)).toBe('');
    expect(utf8Preview('abc', -10)).toBe('');
  });

  it('never splits multi-byte characters or surrogate pairs', () => {
    expect(utf8Preview('é', 1)).toBe('');
    expect(utf8Preview('é', 2)).toBeUndefined();
    expect(utf8Preview('你', 2)).toBe('');
    expect(utf8Preview('你', 3)).toBeUndefined();
    expect(utf8Preview('😀', 3)).toBe('');
    expect(utf8Preview('😀', 4)).toBeUndefined();
    expect(utf8Preview('a😀', 4)).toBe('a');
    expect(utf8Preview('a😀', 5)).toBeUndefined();
  });

  it('counts lone surrogates as three UTF-8 bytes', () => {
    expect(utf8Preview('\ud800', 2)).toBe('');
    expect(utf8Preview('\ud800', 3)).toBeUndefined();
    expect(utf8Preview('\udc00x', 3)).toBe('\udc00');
    expect(utf8Preview('\udc00x', 4)).toBeUndefined();
    expect(utf8Preview('a\ud800', 3)).toBe('a');
    expect(utf8Preview('a\ud800', 4)).toBeUndefined();
  });

  it('avoids extra scans and slices on non-ASCII input', () => {
    const byteLength = Buffer.byteLength;
    let byteLengthCalls = 0;
    let preview: string | undefined;
    Buffer.byteLength = function (this: unknown, ...args: Parameters<typeof Buffer.byteLength>) {
      byteLengthCalls++;
      return byteLength.apply(this, args);
    } as typeof Buffer.byteLength;
    try {
      preview = utf8Preview('a'.repeat(100) + 'é'.repeat(100), 150);
    } finally {
      Buffer.byteLength = byteLength;
    }
    expect(preview).toBe('a'.repeat(100) + 'é'.repeat(25));
    expect(byteLengthCalls).toBe(0);

    const slice = String.prototype.slice;
    let sliceCalls = 0;
    let wholeFits: string | undefined;
    let asciiPreview: string | undefined;
    String.prototype.slice = function (this: string, start?: number, end?: number) {
      sliceCalls++;
      return slice.call(this, start, end);
    } as typeof String.prototype.slice;
    let wholeFitsCalls = 0;
    try {
      wholeFits = utf8Preview('a'.repeat(500), 1024);
      wholeFitsCalls = sliceCalls;
      asciiPreview = utf8Preview('a'.repeat(500), 100);
    } finally {
      String.prototype.slice = slice;
    }
    expect(wholeFits).toBeUndefined();
    expect(wholeFitsCalls).toBe(0);
    expect(asciiPreview).toBe('a'.repeat(100));
    expect(sliceCalls).toBe(1);
  });

  it('measures UTF-8 without invoking TextEncoder', () => {
    const encode = TextEncoder.prototype.encode;
    const encodeInto = TextEncoder.prototype.encodeInto;
    TextEncoder.prototype.encode = () => {
      throw new Error('unexpected TextEncoder.encode');
    };
    TextEncoder.prototype.encodeInto = () => {
      throw new Error('unexpected TextEncoder.encodeInto');
    };
    try {
      expect(utf8Preview('a😀', 4)).toBe('a');
      const projected = projectToolPartForDisplay(toolPart({ output: '😀'.repeat(300) }), 1);
      expect(markerOf(projected)?.omittedBytes).toBe(1200);
    } finally {
      TextEncoder.prototype.encode = encode;
      TextEncoder.prototype.encodeInto = encodeInto;
    }
  });
});

describe('projectToolPartForDisplay', () => {
  it('leaves small completed tools untouched', () => {
    const part = toolPart({ output: 'small output' });
    expect(projectToolPartForDisplay(part, 7)).toBe(part);
  });

  it('leaves running, pending, failed and non-tool parts untouched', () => {
    const large = 'x'.repeat(TOOL_OUTPUT_PREVIEW_BYTES * 4);
    for (const status of ['pending', 'running', 'error'] as const) {
      const part = toolPart({ status, output: large, toolInput: { command: large } });
      expect(projectToolPartForDisplay(part, 1)).toBe(part);
    }
    const text = { id: 'prt_t', type: 'text', text: large };
    expect(projectToolPartForDisplay(text, 1)).toBe(text);
  });

  it('bounds output, input and metadata strings and marks every omission', () => {
    const output = 'line\n'.repeat(10_000);
    const content = 'c'.repeat(TOOL_FIELD_PREVIEW_BYTES + 1);
    const part = toolPart({
      tool: 'write',
      output,
      toolInput: { filePath: '/repo/a.ts', content, todos: [{ content: 'keep' }] },
      metadata: { sessionId: 'ses_child', filediff: { patch: content, additions: 3 } },
    });
    const projected = projectToolPartForDisplay(part, 42) as ReturnType<typeof toolPart>;
    expect(bytes(projected.state.output)).toBeLessThanOrEqual(TOOL_OUTPUT_PREVIEW_BYTES);
    expect(output.startsWith(projected.state.output ?? '')).toBe(true);
    expect(projected.state.input.filePath).toBe('/repo/a.ts');
    expect(projected.state.input.todos).toBe(part.state.input.todos);
    expect(bytes(projected.state.input.content)).toBe(TOOL_FIELD_PREVIEW_BYTES);
    expect(projected.state.metadata).toMatchObject({
      sessionId: 'ses_child',
      filediff: { additions: 3 },
    });
    expect(markerOf(projected)).toEqual({
      version: 1,
      revision: 42,
      omitted: ['output', 'input.content', 'metadata.filediff.patch'],
      omittedCount: 3,
      omittedBytes: bytes(output) + bytes(content) * 2,
    });
    // The stored part is not mutated.
    expect(part.state.output).toBe(output);
  });

  it('keeps apply_patch file paths for collapsed rows', () => {
    const body = '+'.repeat(TOOL_FIELD_PREVIEW_BYTES);
    const patchText = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      body,
      '*** Add File: src/b.ts',
      body,
      '*** Delete File: src/c.ts',
      '*** End Patch',
    ].join('\n');
    const projected = projectToolPartForDisplay(
      toolPart({ tool: 'apply_patch', toolInput: { patchText }, output: 'Done' }),
      3
    );
    expect(markerOf(projected)?.summary).toEqual({ paths: ['src/a.ts', 'src/b.ts', 'src/c.ts'] });
  });

  it('skips overlong apply_patch paths without consuming the summary limit', () => {
    const overlong = `src/${'x'.repeat(512)}.ts`;
    const headers = [
      ...Array.from({ length: 199 }, (_, i) => `*** Update File: src/f${i}.ts`),
      `*** Update File: ${overlong}`,
      '*** Update File: src/last.ts',
      '*** Update File: src/overflow.ts',
    ];
    const patchText = ['*** Begin Patch', ...headers, '*** End Patch'].join('\n');
    const projected = projectToolPartForDisplay(
      toolPart({
        tool: 'apply_patch',
        toolInput: { patchText },
        output: 'Done',
      }),
      1
    );
    const paths = markerOf(projected)?.summary?.paths;
    expect(paths).toHaveLength(200);
    expect(paths?.[199]).toBe('src/last.ts');
    expect(paths).not.toContain(overlong);
  });

  it('stops reading apply_patch headers once the limit is reached', () => {
    const paths = Array.from({ length: 500 }, (_, i) => `src/f${i}.ts`);
    let headersRead = 0;
    const patchText = {
      matchAll() {
        let index = 0;
        return (function* () {
          while (index < paths.length) {
            const path = paths[index++]!;
            headersRead++;
            yield ['', path] as unknown as RegExpMatchArray;
          }
        })();
      },
    } as unknown as string;

    expect(readApplyPatchPaths(patchText, { limit: 200 })).toEqual(paths.slice(0, 200));
    expect(headersRead).toBe(200);
  });

  it('ignores envelope markers when the envelope is not required', () => {
    const patchText = [
      '*** Begin Patch',
      '*** Add File: src/a.ts',
      '*** End Patch',
      '*** Add File: src/b.ts',
    ].join('\n');
    expect(readApplyPatchPaths(patchText)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('only splits apply_patch headers on newline characters', () => {
    const patchText = [
      '*** Begin Patch',
      '*** Add File: src/a.ts',
      '+content\u2028*** Add File: src/separator.ts',
      '+content\r*** Add File: src/carriage.ts',
      '*** End Patch',
    ].join('\n');
    expect(readApplyPatchPaths(patchText, { requireEnvelope: true })).toEqual(['src/a.ts']);
    expect(
      readApplyPatchPaths(
        '\u2028*** Begin Patch\u2028\n*** Add File: src/b.ts\n\u2029*** End Patch\u2029',
        {
          requireEnvelope: true,
        }
      )
    ).toEqual(['src/b.ts']);
  });

  it('accepts padded envelope markers and move-to lines while rejecting indented headers', () => {
    const patchText = [
      '  *** Begin Patch  ',
      '*** Add File: src/a.ts',
      '*** Update File: src/b.ts',
      '*** Move to: src/c.ts',
      '  *** End Patch  ',
    ].join('\n');
    expect(readApplyPatchPaths(patchText)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(readApplyPatchPaths(patchText, { requireEnvelope: true, includeMoveTo: false })).toEqual(
      ['src/a.ts', 'src/b.ts']
    );
    expect(readApplyPatchPaths('  *** Add File: src/d.ts')).toEqual([]);
    expect(
      readApplyPatchPaths(
        '*** Begin Patch\n*** Update File: src/a.ts\n *** Add File: src/fake.ts\n*** End Patch',
        { requireEnvelope: true }
      )
    ).toEqual(['src/a.ts']);
    expect(readApplyPatchPaths('  *** Move to: src/e.ts')).toEqual([]);
    expect(readApplyPatchPaths('*** Move to:   ')).toEqual([]);
    expect(readApplyPatchPaths('*** Move to:')).toEqual([]);
  });

  it('keeps single-line header helpers aligned with the shared path grammar', () => {
    expect(readApplyPatchFileHeader('*** Add File: src/a.ts')).toEqual({
      operation: 'add',
      path: 'src/a.ts',
    });
    expect(readApplyPatchFileHeader('*** Add File: a\u2028b')).toBeNull();
    expect(readApplyPatchFileHeader('*** Add File: a\rb')).toBeNull();
    expect(readApplyPatchMoveHeader('*** Move to: src/b.ts')).toBe('src/b.ts');
    expect(readApplyPatchMoveHeader('*** Move to: src/b.ts\r')).toBe('src/b.ts');
    expect(readApplyPatchMoveHeader('*** Move to:src/b.ts')).toBeNull();
    expect(readApplyPatchMoveHeader('*** Move to:   ')).toBeNull();
    expect(readApplyPatchMoveHeader('*** Move to: a\u2029b')).toBeNull();
  });

  it('caps apply_patch summary paths at the summary limit', () => {
    const patchText = [
      '*** Begin Patch',
      ...Array.from({ length: 500 }, (_, i) => `*** Update File: src/f${i}.ts`),
      '*** End Patch',
    ].join('\n');
    const projected = projectToolPartForDisplay(
      toolPart({ tool: 'apply_patch', toolInput: { patchText }, output: 'Done' }),
      1
    );
    expect(markerOf(projected)?.summary).toEqual({
      paths: Array.from({ length: 200 }, (_, i) => `src/f${i}.ts`),
    });
  });

  it('bounds the omitted path list', () => {
    const large = 'x'.repeat(TOOL_FIELD_PREVIEW_BYTES + 1);
    const toolInput = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, large]));
    const marker = markerOf(projectToolPartForDisplay(toolPart({ toolInput }), 1));
    expect(marker?.omitted).toHaveLength(32);
    expect(marker?.omittedCount).toBe(40);
  });

  it('measures surrogate pairs and lone surrogates like TextEncoder', () => {
    const pairs = '😀'.repeat(300);
    const pairProjected = projectToolPartForDisplay(toolPart({ output: pairs }), 1) as ReturnType<
      typeof toolPart
    >;
    expect(pairProjected.state.output).toBe('😀'.repeat(256));
    expect(markerOf(pairProjected)?.omittedBytes).toBe(bytes(pairs));

    const lone = '\ud800'.repeat(400);
    const loneProjected = projectToolPartForDisplay(toolPart({ output: lone }), 1) as ReturnType<
      typeof toolPart
    >;
    expect(loneProjected.state.output).toBe('\ud800'.repeat(341));
    expect(markerOf(loneProjected)?.omittedBytes).toBe(bytes(lone));
  });

  it('keeps unchanged nested references when a sibling is truncated', () => {
    const large = 'x'.repeat(TOOL_FIELD_PREVIEW_BYTES + 1);
    const list = ['a', 'b'];
    const nested = { keep: true };
    const input = { content: large, list, nested };
    const part = toolPart({ toolInput: input, metadata: { keep: { deep: 1 } } });
    const projected = projectToolPartForDisplay(part, 1) as ReturnType<typeof toolPart>;
    expect(projected.state.input).not.toBe(input);
    expect(projected.state.input.list).toBe(list);
    expect(projected.state.input.nested).toBe(nested);
    expect(projected.state.metadata).toBe(part.state.metadata);
    expect(part.state.input.content).toBe(large);
  });
});

describe('canonical tool detail marker contract', () => {
  it('projects markers that parse through the shared schema', () => {
    const large = 'x'.repeat(TOOL_OUTPUT_PREVIEW_BYTES + 1);
    const v1 = projectToolPartForDisplay(toolPart({ output: large }), 5);
    const v2 = projectKilo2MessageForDisplay(
      {
        id: 'msg_1',
        type: 'assistant',
        time: { created: 1 },
        content: [
          {
            type: 'tool',
            id: 'call_1',
            name: 'shell',
            state: { status: 'completed', input: { command: large }, content: [] },
          },
        ],
      },
      5
    ) as { content: unknown[] };
    const event = projectKilocodeEventForDisplay(
      { event: 'message.part.updated', properties: { part: toolPart({ output: large }) } },
      5
    ) as { properties: { part: unknown } };

    for (const projected of [v1, v2.content[0], event.properties.part]) {
      const raw = Reflect.get(projected as object, TOOL_DETAIL_MARKER_FIELD);
      expect(toolDetailMarkerSchema.safeParse(raw).success).toBe(true);
      expect(readToolDetailMarker(projected)).toEqual(raw);
      expect((raw as { version: number }).version).toBe(TOOL_DISPLAY_PROJECTION_VERSION);
    }
  });
});

describe('projectKilo2MessageForDisplay', () => {
  it('shares the output budget across text entries and marks the tool entry', () => {
    const first = 'a'.repeat(TOOL_OUTPUT_PREVIEW_BYTES - 100);
    const second = 'b'.repeat(TOOL_OUTPUT_PREVIEW_BYTES);
    const message = {
      id: 'msg_1',
      type: 'assistant',
      time: { created: 1 },
      content: [
        { type: 'text', text: 'x'.repeat(TOOL_OUTPUT_PREVIEW_BYTES * 2) },
        {
          type: 'tool',
          id: 'call_1',
          name: 'shell',
          state: {
            status: 'completed',
            input: { command: 'ls' },
            content: [
              { type: 'text', text: first },
              { type: 'file', uri: 'media:x', mime: 'image/png' },
              { type: 'text', text: second },
            ],
          },
        },
        {
          type: 'tool',
          id: 'call_2',
          name: 'shell',
          state: { status: 'running', input: { command: 'x'.repeat(10_000) } },
        },
      ],
    };
    const projected = projectKilo2MessageForDisplay(message, 9) as typeof message;
    // Assistant text is never shortened.
    expect(projected.content[0]).toBe(message.content[0]);
    expect(projected.content[2]).toBe(message.content[2]);
    const tool = projected.content[1] as (typeof message.content)[1] & {
      state: { content: Array<{ text?: string }> };
    };
    expect(tool.state.content[0]?.text).toBe(first);
    expect(tool.state.content[1]).toBe(message.content[1]?.state?.content?.[1]);
    expect(bytes(tool.state.content[2]?.text)).toBe(100);
    expect(markerOf(tool)).toMatchObject({ revision: 9, omitted: ['content.2.text'] });
  });

  it('returns the same message when nothing is shortened', () => {
    const message = { id: 'msg_1', type: 'assistant', time: { created: 1 }, content: [] };
    expect(projectKilo2MessageForDisplay(message, 1)).toBe(message);
    const content = [{ type: 'text', text: 'short' }];
    const withTool = {
      id: 'msg_2',
      type: 'assistant',
      time: { created: 1 },
      content: [
        {
          type: 'tool',
          id: 'call_1',
          name: 'shell',
          state: { status: 'completed', input: { command: 'ls' }, content },
        },
      ],
    };
    expect(projectKilo2MessageForDisplay(withTool, 1)).toBe(withTool);
    expect(withTool.content[0]?.state.content).toBe(content);
  });

  it('keeps the content array reference when only input is truncated', () => {
    const content = [{ type: 'text', text: 'short' }];
    const state = {
      status: 'completed',
      input: { command: 'x'.repeat(TOOL_FIELD_PREVIEW_BYTES + 1) },
      content,
    };
    const message = {
      id: 'msg_1',
      type: 'assistant',
      time: { created: 1 },
      content: [{ type: 'tool', id: 'call_1', name: 'shell', state }],
    };
    const projected = projectKilo2MessageForDisplay(message, 2) as typeof message;
    expect(projected.content).not.toBe(message.content);
    const tool = projected.content[0] as unknown as { state: { content: unknown[] } };
    expect(tool.state.content).toBe(content);
    expect(tool.state.content[0]).toBe(content[0]);
    expect(state.content).toBe(content);
  });
});

describe('projectKilocodeEventForDisplay', () => {
  it('projects part and native message events only', () => {
    const large = 'x'.repeat(TOOL_OUTPUT_PREVIEW_BYTES * 2);
    const partEvent = {
      type: 'message.part.updated',
      event: 'message.part.updated',
      properties: { part: toolPart({ output: large }) },
    };
    const projected = projectKilocodeEventForDisplay(partEvent, 5) as typeof partEvent;
    expect(markerOf(projected.properties.part)?.revision).toBe(5);
    const other = { type: 'session.updated', properties: { info: { title: large } } };
    expect(projectKilocodeEventForDisplay(other, 5)).toBe(other);
  });
});

/**
 * Payload-budget regression over representative fixtures. Byte totals are
 * logged with `TOOL_PAYLOAD_REPORT=1` for the measurement record.
 */
describe('tool display payload budget', () => {
  const page = (parts: unknown[]) => ({ messages: [{ info: { id: 'msg_1' }, parts }] });
  const project = (parts: unknown[]) => parts.map(part => projectToolPartForDisplay(part, 1));
  const fixtures: Record<string, unknown[]> = {
    'text only (20 x 1.5 KiB)': Array.from({ length: 20 }, (_, i) => ({
      id: `prt_${i}`,
      type: 'text',
      text: 'word '.repeat(300),
    })),
    'many small tools (60 x 400 B)': Array.from({ length: 60 }, (_, i) =>
      toolPart({ id: `prt_${i}`, output: 'o'.repeat(400) })
    ),
    'large reads (20 x 50 KiB)': Array.from({ length: 20 }, (_, i) =>
      toolPart({
        id: `prt_${i}`,
        tool: 'read',
        toolInput: { filePath: `/repo/file-${i}.ts` },
        output: `${i}: const value = compute();\n`.repeat(1800),
      })
    ),
    'large commands and patches (10 x 30 KiB out, 20 KiB patch)': Array.from(
      { length: 10 },
      (_, i) =>
        toolPart({
          id: `prt_${i}`,
          tool: 'apply_patch',
          toolInput: { patchText: `*** Update File: f${i}.ts\n${'+line\n'.repeat(3400)}` },
          output: 'test output line\n'.repeat(1800),
        })
    ),
  };

  it('keeps small payloads byte-identical and bounds large tool payloads', () => {
    const rows = Object.entries(fixtures).map(([name, parts]) => {
      const full = bytes(page(parts));
      const preview = bytes(page(project(parts)));
      return { name, full, preview, ratio: Number((preview / full).toFixed(3)) };
    });
    if (process.env.TOOL_PAYLOAD_REPORT === '1')
      process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    const [text, small, reads, patches] = rows;
    expect(text?.preview).toBe(text?.full);
    expect(small?.preview).toBe(small?.full);
    // Each large completed tool costs at most its previews plus a small marker.
    expect(reads?.preview).toBeLessThan(20 * (TOOL_OUTPUT_PREVIEW_BYTES + 1024));
    expect(patches?.preview).toBeLessThan(
      10 * (TOOL_OUTPUT_PREVIEW_BYTES + TOOL_FIELD_PREVIEW_BYTES + 1536)
    );
  });

  it('loads five times as many large tool messages with less payload than twenty complete calls', () => {
    const parts = Array.from({ length: 100 }, (_, index) =>
      toolPart({
        id: `prt_${index}`,
        tool: 'read',
        toolInput: { filePath: `/repo/file-${index}.ts` },
        output: 'synthetic output line\n'.repeat(2500),
      })
    );
    const messages = (items: unknown[]) =>
      items.map((part, index) => ({ info: { id: `msg_${index}` }, parts: [part] }));
    const previewBytes = bytes({ messages: messages(project(parts)) });
    const fullBytes = bytes({ messages: messages(parts.slice(0, 20)) });
    expect(previewBytes).toBeLessThan(fullBytes / 5);
  });
});
