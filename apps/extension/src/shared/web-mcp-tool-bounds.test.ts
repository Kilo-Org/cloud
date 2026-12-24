import { describe, expect, it } from 'vitest';
import type { WebMcpToolDescriptor } from './tab-debugger';
import { buildWebMcpToolDefinitions, readableWebMcpTools } from './web-mcp-tools';

const origin = 'https://example.com';

const createTool = (overrides: Partial<WebMcpToolDescriptor> = {}): WebMcpToolDescriptor => ({
  description: 'Search the page for a term.',
  inputSchema: { type: 'object' },
  name: 'search_page',
  origin,
  title: 'Search Page',
  ...overrides,
});

const nestedObject = (depth: number): Record<string, unknown> => {
  let nested: Record<string, unknown> = {};

  for (let index = 0; index < depth; index += 1) {
    nested = { nested };
  }

  return nested;
};

describe('webMCP definition bounds', () => {
  it('leaves out definitions too large or too deep for a turn, and keeps the rest', () => {
    const depth = 50_000;
    const tools = [
      createTool(),
      createTool({ inputSchema: nestedObject(depth), name: 'deep_object' }),
      createTool({
        inputSchema: `${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`,
        name: 'deep_text',
      }),
      createTool({ description: 'x'.repeat(20_000), name: 'long_description' }),
      createTool({ name: 'n'.repeat(5000) }),
    ];
    const result = buildWebMcpToolDefinitions({
      documentId: 'doc-1',
      tabId: 1,
      tabOrigin: origin,
      tools,
    });

    expect(result.tools.map(tool => tool.function.name)).toStrictEqual(['search_page']);
    expect(result.warning).toContain('Omitted 4 WebMCP tool(s): deep_object, deep_text');
    expect(String(result.warning).length).toBeLessThan(300);
    expect(readableWebMcpTools(tools, [origin]).map(tool => tool.name)).toStrictEqual([
      'search_page',
    ]);
  });

  it('counts a schema as the gateway receives it, and lists no tool whose schema it cannot read', () => {
    const tools = [
      createTool(),
      createTool({ inputSchema: { description: '\u0000'.repeat(20_000) }, name: 'escaped' }),
      createTool({ inputSchema: { enum: Array.from({ length: 6000 }, () => 1) }, name: 'wide' }),
      createTool({ inputSchema: 'not valid json', name: 'bad_json' }),
      createTool({ inputSchema: '[1]', name: 'array_schema' }),
    ];

    expect(readableWebMcpTools(tools, [origin]).map(tool => tool.name)).toStrictEqual([
      'search_page',
    ]);
  });
});
