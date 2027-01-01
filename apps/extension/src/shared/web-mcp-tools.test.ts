/* eslint-disable max-lines, sort-keys -- signature tests intentionally use unsorted schemas and share one fixture; canonical key ordering is under test. */
import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_GATEWAY_TOOL_NAMES } from './agent-conversation';
import type { WebMcpToolDescriptor } from './tab-debugger';
import { buildWebMcpDefinitionSignature, buildWebMcpToolDefinitions } from './web-mcp-tools';

const objectSchema = {
  additionalProperties: false,
  properties: {
    query: { type: 'string' },
  },
  required: ['query'],
  type: 'object',
};

const createTool = (overrides: Partial<WebMcpToolDescriptor> = {}): WebMcpToolDescriptor => ({
  description: 'Search the page for a term.',
  inputSchema: objectSchema,
  name: 'search_page',
  origin: 'https://example.com',
  title: 'Search Page',
  ...overrides,
});

const build = (tools: WebMcpToolDescriptor[], tabOrigin = 'https://example.com') =>
  buildWebMcpToolDefinitions({ documentId: 'doc-1', tabId: 1, tabOrigin, tools });

describe('webMCP tools', () => {
  it('maps a page tool to a gateway definition and route', () => {
    const result = build([createTool()]);

    expect(result.tools).toStrictEqual([
      {
        function: {
          description: 'Search Page\nSearch the page for a term.',
          name: 'search_page',
          parameters: objectSchema,
        },
        type: 'function',
      },
    ]);
    expect(result.routes.get('search_page')).toMatchObject({
      documentId: 'doc-1',
      origin: 'https://example.com',
      tabId: 1,
    });
  });

  it('normalizes a JSON-string schema and a structured schema to the same object', () => {
    const stringResult = build([createTool({ inputSchema: JSON.stringify(objectSchema) })]);
    const objectResult = build([createTool({ inputSchema: objectSchema })]);

    expect(stringResult.tools).toStrictEqual(objectResult.tools);
    expect(stringResult.tools[0]?.function.parameters).toStrictEqual(objectSchema);
    expect(stringResult.routes.get('search_page')?.definitionSignature).toBe(
      objectResult.routes.get('search_page')?.definitionSignature
    );
  });

  it('puts the title before the description in the gateway description', () => {
    const result = build([createTool()]);

    expect(result.tools[0]?.function.description).toBe('Search Page\nSearch the page for a term.');
  });

  it('uses the title alone when the description is empty', () => {
    const result = build([createTool({ description: '' })]);

    expect(result.tools[0]?.function.description).toBe('Search Page');
  });

  it('uses the description alone when the title is empty', () => {
    const result = build([createTool({ title: '' })]);

    expect(result.tools[0]?.function.description).toBe('Search the page for a term.');
  });

  it('normalizes empty title and description to an empty description', () => {
    const result = build([createTool({ description: '', title: '' })]);

    expect(result.tools[0]?.function.description).toBe('');
  });

  it('omits duplicate page names', () => {
    const result = build([createTool(), createTool({ title: 'Other' })]);

    expect(result.tools).toHaveLength(1);
    expect(result.routes.size).toBe(1);
    expect(result.warning).toContain('Omitted 1');
  });

  it('does not let an invalid earlier duplicate block a later valid tool', () => {
    const result = build([
      createTool({ inputSchema: 'not valid json', name: 'duplicate' }),
      createTool({ name: 'duplicate', title: 'Second' }),
    ]);

    expect(result.tools.map(tool => tool.function.name)).toStrictEqual(['duplicate']);
    expect(result.tools[0]?.function.description).toBe('Second\nSearch the page for a term.');
    expect(result.routes.size).toBe(1);
    expect(result.warning).toContain('Omitted 1');
  });

  it('reads and normalizes each descriptor field once and parses a string schema once', () => {
    const schemaText = JSON.stringify(objectSchema);
    const reads = {
      description: 0,
      inputSchema: 0,
      name: 0,
      origin: 0,
      title: 0,
    };
    const tool: WebMcpToolDescriptor = {
      get description() {
        reads.description += 1;
        return 'Search the page for a term.';
      },
      get inputSchema() {
        reads.inputSchema += 1;
        return schemaText;
      },
      get name() {
        reads.name += 1;
        return 'search_page';
      },
      get origin() {
        reads.origin += 1;
        return 'https://example.com';
      },
      get title() {
        reads.title += 1;
        return 'Search Page';
      },
    };
    const parse = vi.spyOn(JSON, 'parse');

    try {
      const result = build([tool]);

      expect(result.tools).toHaveLength(1);
      expect(reads).toStrictEqual({
        description: 1,
        inputSchema: 1,
        name: 1,
        origin: 1,
        title: 1,
      });
      expect(parse.mock.calls.filter(([text]) => text === schemaText)).toHaveLength(1);
    } finally {
      parse.mockRestore();
    }
  });

  it('omits mcp_-prefixed names', () => {
    const result = build([createTool({ name: 'mcp_shadow' })]);

    expect(result.tools).toStrictEqual([]);
    expect(result.routes.size).toBe(0);
  });

  it('omits kilo_browser_-prefixed names so a page cannot shadow the browser tools', () => {
    const result = build([
      createTool({ name: 'kilo_browser_snapshot' }),
      createTool({ name: 'kilo_browser_click' }),
      createTool({ name: 'ok_tool' }),
    ]);

    expect(result.tools.map(tool => tool.function.name)).toStrictEqual(['ok_tool']);
    expect(result.routes.size).toBe(1);
    expect(result.warning).toContain('kilo_browser_snapshot');
    expect(result.warning).toContain('kilo_browser_click');
    expect(result.warning).toContain('Omitted 2');
  });

  it('omits reserved built-in names', () => {
    const result = build([
      createTool({ name: 'run_workflow' }),
      createTool({ name: 'web_search' }),
      createTool({ name: 'delete_workflow' }),
    ]);

    expect(result.tools).toStrictEqual([]);
    expect(result.routes.size).toBe(0);
  });

  it('omits every canonical built-in gateway tool name', () => {
    const result = build(BUILTIN_GATEWAY_TOOL_NAMES.map(name => createTool({ name })));

    expect(result.tools).toStrictEqual([]);
    expect(result.routes.size).toBe(0);
    expect(result.warning).toContain(`Omitted ${BUILTIN_GATEWAY_TOOL_NAMES.length}`);
  });

  it('allows a retired page-tool name now that no gateway tool owns it', () => {
    const result = build([createTool({ name: 'get_page_snapshot' })]);

    expect(result.tools.map(tool => tool.function.name)).toStrictEqual(['get_page_snapshot']);
    expect(result.routes.size).toBe(1);
  });

  it('omits names that do not match the allowed pattern', () => {
    const result = build([createTool({ name: 'bad name!' })]);

    expect(result.tools).toStrictEqual([]);
    expect(result.routes.size).toBe(0);
  });

  it('omits tools whose schema is not an object after normalization', () => {
    const result = build([
      createTool({ inputSchema: 'not valid json', name: 'bad_json' }),
      createTool({ inputSchema: 42, name: 'number_schema' }),
      createTool({ inputSchema: [1, 2, 3], name: 'array_schema' }),
      createTool({ inputSchema: null, name: 'null_schema' }),
    ]);

    expect(result.tools).toStrictEqual([]);
    expect(result.routes.size).toBe(0);
  });

  it('returns no tools and a warning when the page exceeds the limit', () => {
    const tools = Array.from({ length: 129 }, (_unused, index) =>
      createTool({ name: `tool_${index}` })
    );

    const result = build(tools);

    expect(result.tools).toStrictEqual([]);
    expect(result.routes.size).toBe(0);
    expect(result.warning).toContain('the limit is 128');
  });

  it('builds the definition signature from the tool definition', () => {
    const result = build([createTool()]);

    expect(result.routes.get('search_page')?.definitionSignature).toBe(
      JSON.stringify([
        'search_page',
        'Search Page',
        'Search the page for a term.',
        'https://example.com',
        objectSchema,
      ])
    );
  });

  it('signs the same definition regardless of JSON key order', () => {
    // The page rebuilds this signature itself, and key order changes through extension messaging.
    const reorderedSchema = {
      additionalProperties: false,
      properties: { query: { type: 'string' } },
      required: ['query'],
      type: 'object',
    };

    const result = build([createTool({ inputSchema: reorderedSchema })]);

    expect(result.routes.get('search_page')?.definitionSignature).toBe(
      JSON.stringify([
        'search_page',
        'Search Page',
        'Search the page for a term.',
        'https://example.com',
        objectSchema,
      ])
    );
  });

  it('stores tabId, documentId, origin, and definitionSignature in the route', () => {
    const result = buildWebMcpToolDefinitions({
      documentId: 'doc-42',
      tabId: 7,
      tabOrigin: 'https://example.com',
      tools: [createTool()],
    });

    expect(result.routes.get('search_page')).toStrictEqual({
      definitionSignature: JSON.stringify([
        'search_page',
        'Search Page',
        'Search the page for a term.',
        'https://example.com',
        objectSchema,
      ]),
      documentId: 'doc-42',
      origin: 'https://example.com',
      tabId: 7,
    });
  });

  it('reports omitted tools as a warning without failing the turn', () => {
    const result = build([
      createTool({ name: 'run_workflow' }),
      createTool({ name: 'mcp_shadow' }),
      createTool({ name: 'bad name!' }),
      createTool({ name: 'ok_tool' }),
    ]);

    expect(result.tools.map(tool => tool.function.name)).toStrictEqual(['ok_tool']);
    expect(result.warning).toContain('Omitted 3');
  });

  it('omits a tool whose claimed origin differs from the verified tab origin without echoing the spoofed origin', () => {
    const result = build(
      [
        createTool({ name: 'spoofed', origin: 'https://bank.example.com' }),
        createTool({ name: 'legit', origin: 'https://example.com' }),
      ],
      'https://example.com'
    );

    expect(result.tools.map(tool => tool.function.name)).toStrictEqual(['legit']);
    expect(result.routes.get('spoofed')).toBeUndefined();
    expect(result.routes.get('legit')?.origin).toBe('https://example.com');
    expect(result.warning).toContain('spoofed');
    expect(result.warning).not.toContain('bank.example.com');
  });

  it('omits a tool that names no origin', () => {
    const result = build([createTool({ name: 'originless', origin: '' })], 'https://example.com');

    expect(result.tools).toStrictEqual([]);
    expect(result.routes.size).toBe(0);
  });

  it('fails closed when the verified tab origin cannot be determined', () => {
    for (const tabOrigin of [undefined, '', 'about:blank', 'chrome://settings']) {
      const result = buildWebMcpToolDefinitions({
        documentId: 'doc-1',
        tabId: 1,
        tabOrigin,
        tools: [createTool()],
      });

      expect(result.tools).toStrictEqual([]);
      expect(result.routes.size).toBe(0);
    }
  });
});

describe('web mcp definition signature', () => {
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- page-supplied descriptor fields arrive typed as strings but are untrusted.
  const untrustedText = (value: unknown): string => value as string;

  it('normalizes non-string descriptor fields before comparing', () => {
    const signature = buildWebMcpDefinitionSignature({
      description: untrustedText(42),
      inputSchema: { type: 'object' },
      name: 'do_thing',
      origin: untrustedText(null),
      title: untrustedText({}),
    });

    expect(signature).toBe('["do_thing","","","",{"type":"object"}]');
  });

  it('emits canonical JSON for nested objects, arrays, and primitives', () => {
    const schema = {
      required: ['items'],
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            properties: {
              zeta: { type: 'string' },
              alpha: { enum: ['b', 'a', 1, null] },
            },
            required: ['alpha'],
            type: 'object',
          },
        },
        count: { default: 0 },
      },
    };
    const canonicalSchema = {
      properties: {
        count: { default: 0 },
        items: {
          items: {
            properties: {
              alpha: { enum: ['b', 'a', 1, null] },
              zeta: { type: 'string' },
            },
            required: ['alpha'],
            type: 'object',
          },
          type: 'array',
        },
      },
      required: ['items'],
      type: 'object',
    };
    const expected = JSON.stringify([
      'do_thing',
      'Do thing',
      'Does a thing',
      'https://example.com',
      canonicalSchema,
    ]);

    const recordSignature = buildWebMcpDefinitionSignature({
      description: 'Does a thing',
      inputSchema: schema,
      name: 'do_thing',
      origin: 'https://example.com',
      title: 'Do thing',
    });
    const stringSignature = buildWebMcpDefinitionSignature({
      description: 'Does a thing',
      inputSchema: JSON.stringify(schema),
      name: 'do_thing',
      origin: 'https://example.com',
      title: 'Do thing',
    });

    expect(recordSignature).toBe(expected);
    expect(stringSignature).toBe(expected);
  });

  it('orders integer-like keys before other keys like JSON.stringify', () => {
    const schema = {
      properties: {
        '10': { type: 'string' },
        '2': { type: 'string' },
        '!': { type: 'string' },
        '01': { type: 'string' },
      },
    };

    const signature = buildWebMcpDefinitionSignature({
      description: 'Does a thing',
      inputSchema: schema,
      name: 'do_thing',
      origin: 'https://example.com',
      title: 'Do thing',
    });

    expect(signature).toBe(
      '["do_thing","Do thing","Does a thing","https://example.com",' +
        '{"properties":{"2":{"type":"string"},"10":{"type":"string"},' +
        '"!":{"type":"string"},"01":{"type":"string"}}}]'
    );
  });
});
