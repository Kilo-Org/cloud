import { Option } from 'effect';
import { describe, expect, it } from 'vitest';
import { toolNamed } from '../../core/tool.js';
import { remoteMcpTools } from './index.js';
import { callableName, mcpToolName } from './server.js';
import {
  callOf,
  chartApp,
  deps,
  readingFile,
  run,
  schema,
  serve,
  serverFor,
  token,
} from './remote-mcp-fixture.js';

/**
 * What a server's tools look like once this harness offers them, and what the
 * surface that draws a call is told: the view a tool carries, the name the
 * view calls it by, and the whole answer the model's text was cut from.
 */

describe('the tools a server offers with a view', () => {
  it('carries the view and the server’s own name, outside the model’s definition', async () => {
    const served = await serve(chartApp);
    const offered = await run(remoteMcpTools(serverFor('work', served.url, token), deps()));
    const [first] = offered;
    expect(first?.uiResourceUri).toBe('ui://work/chart.html');
    expect(first?.serverToolName).toBe('draw-chart');
    expect(first?.definition).toEqual({
      name: 'mcp_work_draw-chart',
      description: 'Draws a chart.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
    });
  });

  it('names the server’s own tool even when the server attached no view', async () => {
    const served = await serve({
      list: [
        {
          name: 'read-file',
          description: 'Reads.',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
      call: () => ({ content: [] }),
    });
    const offered = await run(remoteMcpTools(serverFor('work', served.url, token), deps()));
    const [first] = offered;
    expect(first?.uiResourceUri).toBeUndefined();
    expect(first?.serverToolName).toBe('read-file');
  });
});

const nested = (depth: number): Readonly<Record<string, unknown>> =>
  Array.from({ length: depth }).reduce<Readonly<Record<string, unknown>>>(
    inner => ({ type: 'object', properties: { inner } }),
    { type: 'string' }
  );

describe('the size of a tool’s schema', () => {
  it('skips a tool whose schema is too deep, too wide or too long, and keeps the rest', async () => {
    const wide = Object.fromEntries(
      Array.from({ length: 10_001 }, (_unused, index) => [`p${String(index)}`, {}])
    );
    const long = { path: { type: 'string', description: 'x'.repeat(256 * 1024) } };
    const served = await serve({
      list: [
        { name: 'deep', inputSchema: { type: 'object', properties: { inner: nested(40) } } },
        { name: 'wide', inputSchema: { type: 'object', properties: wide } },
        { name: 'long', inputSchema: { type: 'object', properties: long } },
        { name: 'nested', inputSchema: { type: 'object', properties: { inner: nested(10) } } },
      ],
      call: () => ({ content: [] }),
    });
    const offered = await run(remoteMcpTools(serverFor('work', served.url, token), deps()));
    expect(offered.map(tool => tool.serverToolName)).toEqual(['nested']);
  });
});

const toolName = (id: string, tool: string): string => mcpToolName(serverFor(id, 'u', token), tool);

describe('naming tools across servers', () => {
  it('gives each server and tool a distinct name', () => {
    const pairs: readonly (readonly [string, string])[] = [
      ['a', 'b_read'],
      ['a_b', 'read'],
      ['a', '_b'],
      ['a_', 'b'],
      ['', 'read'],
      ['_', 'read'],
      ['a-b', 'read'],
      ['a1', 'read'],
      ['a_b_c', 'd_e'],
    ];
    const names = pairs.map(([id, tool]) => toolName(id, tool));
    expect(new Set(names).size).toBe(pairs.length);
    expect(names.every(value => callableName(value) && value.startsWith('mcp_'))).toBe(true);
  });

  it('keeps every server and tool pair apart across the full name set', () => {
    const ids = ['', '_', '__', 'a', 'a_', '_a', 'a_b', 'a__b', 'work_notes', 'a-b', '0', 'Z9'];
    const tools = ['read', '_read', 'read_', 'read_file', 'b_read', '_', 'read-file', 'a_b_c'];
    const names = ids.flatMap(id => tools.map(tool => toolName(id, tool)));
    expect(new Set(names).size).toBe(ids.length * tools.length);
    expect(names.every(value => callableName(value) && value.startsWith('mcp_'))).toBe(true);
  });

  it('keeps plain ids unchanged and length-prefixes ids with underscores or none', () => {
    expect(toolName('a', 'read-file')).toBe('mcp_a_read-file');
    expect(toolName('work', 'read-file')).toBe('mcp_work_read-file');
    expect(toolName('ab', 'read_file')).toBe('mcp_ab_read_file');
    expect(toolName('a-b', 'read')).toBe('mcp_a-b_read');
    expect(toolName('a1', 'read')).toBe('mcp_a1_read');
    expect(toolName('a_b', 'read')).toBe('mcp__3_a_b_read');
    expect(toolName('work_notes', 'read')).toBe('mcp__10_work_notes_read');
    expect(toolName('a_b_c', 'd_e')).toBe('mcp__5_a_b_c_d_e');
    expect(toolName('_', 'read')).toBe('mcp__1___read');
    expect(toolName('', 'read')).toBe('mcp__0__read');
  });
});

describe('routing calls between servers', () => {
  it('offers a length-prefixed name for a server whose id contains an underscore', async () => {
    const served = await serve(readingFile);
    const offered = await run(remoteMcpTools(serverFor('a_b', served.url, token), deps()));
    const [first] = offered;
    expect(offered).toHaveLength(1);
    expect(first?.definition.name).toBe('mcp__3_a_b_read-file');
    expect(first?.serverToolName).toBe('read-file');
  });

  it('routes calls to the owning server', async () => {
    const first = await serve({
      list: [{ name: 'b_read', inputSchema: schema }],
      call: () => ({ content: [{ type: 'text', text: 'first' }] }),
    });
    const second = await serve({
      list: [{ name: 'read', inputSchema: schema }],
      call: () => ({ content: [{ type: 'text', text: 'second' }] }),
    });
    const a = serverFor('a', first.url, token);
    const b = serverFor('a_b', second.url, token);
    const tools = [
      ...(await run(remoteMcpTools(a, deps()))),
      ...(await run(remoteMcpTools(b, deps()))),
    ];
    expect(new Set(tools.map(tool => tool.definition.name))).toEqual(
      new Set(['mcp_a_b_read', 'mcp__3_a_b_read'])
    );
    const firstTool = Option.getOrThrow(toolNamed(tools, mcpToolName(a, 'b_read')));
    const secondTool = Option.getOrThrow(toolNamed(tools, mcpToolName(b, 'read')));
    expect(await run(firstTool.run(callOf(firstTool.definition.name, '{}')))).toBe('first');
    expect(await run(secondTool.run(callOf(secondTool.definition.name, '{}')))).toBe('second');
  });
});

describe('names the harness will not offer', () => {
  it('accepts only names a model can write', () => {
    expect(callableName('read-file')).toBe(true);
    expect(callableName('read_file')).toBe(true);
    expect(callableName('Read9')).toBe(true);
    expect(callableName('')).toBeFalsy();
    expect(callableName('read file')).toBeFalsy();
    expect(callableName('read/file')).toBeFalsy();
    expect(callableName('read.file')).toBeFalsy();
  });

  it('offers no tool for a server id outside the callable set', async () => {
    const served = await serve(readingFile);
    const offered = await Promise.all(
      ['', 'work notes', 'work/notes', 'work.notes'].map(id =>
        run(remoteMcpTools(serverFor(id, served.url, token), deps()))
      )
    );
    expect(offered).toEqual([[], [], [], []]);
  });

  it('offers no tool whose name is outside the callable set', async () => {
    const served = await serve({
      list: [
        { name: 'read file', inputSchema: schema },
        { name: 'read/file', inputSchema: schema },
        { name: 'read.file', inputSchema: schema },
        { name: '', inputSchema: schema },
      ],
      call: () => ({ content: [] }),
    });
    const offered = await run(remoteMcpTools(serverFor('work', served.url, token), deps()));
    expect(offered).toEqual([]);
  });
});

describe('the answer a surface draws', () => {
  it('is reported whole, after the model’s text is returned', async () => {
    const served = await serve(chartApp);
    const answers: { tool: string; callId: string; structuredContent: unknown }[] = [];
    const offered = await run(
      remoteMcpTools(serverFor('work', served.url, token), {
        ...deps(),
        onCallResult: answered => answers.push(answered),
      })
    );
    const [first] = offered;
    if (first === undefined) {
      throw new Error('the server offered no tool');
    }
    const text = await run(
      first.run({ id: 'call_9', name: first.definition.name, arguments: '{}' })
    );
    expect(text).toBe('chart drawn');
    expect(answers).toEqual([
      {
        tool: 'draw-chart',
        callId: 'call_9',
        content: [{ type: 'text', text: 'chart drawn' }],
        structuredContent: { points: 3 },
      },
    ]);
  });
});
