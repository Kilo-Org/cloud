/* eslint-disable max-lines -- route, cache, and signature invariants share the descriptor fixtures in this test file */
import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_GATEWAY_TOOL_NAMES } from './agent-conversation';
import type {
  BrowserScriptingApi,
  BrowserScriptingInjectionResult,
  WebMcpToolDescriptor,
} from './tab-debugger';
import {
  buildWebMcpDefinitionSignature,
  buildWebMcpToolDefinitions,
  createWebMcpDiscoveryCache,
  resolveWebMcpToolRoute,
} from './web-mcp-tools';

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

describe('web mcp route resolution', () => {
  const routeOf = (tools: WebMcpToolDescriptor[], name: string, tabOrigin: string | undefined) =>
    resolveWebMcpToolRoute({
      documentId: 'doc-1',
      name,
      tabId: 1,
      tabOrigin,
      tools,
    });

  it('matches full definition building for duplicate and invalid descriptors', () => {
    const cases: WebMcpToolDescriptor[][] = [
      [createTool({ title: 'First' }), createTool({ title: 'Second' })],
      [
        createTool({ inputSchema: 'not valid json', title: 'Invalid first' }),
        createTool({ title: 'Valid second' }),
      ],
      [
        createTool({ name: 'mcp_shadow' }),
        createTool({ name: 'run_workflow' }),
        createTool({ name: 'bad name!' }),
        createTool({ origin: '' }),
        createTool({ origin: 'https://bank.example.com' }),
        createTool(),
      ],
    ];

    for (const tools of cases) {
      for (const name of ['search_page', 'mcp_shadow', 'run_workflow', 'bind_origin']) {
        expect(routeOf(tools, name, 'https://example.com')).toStrictEqual(
          build(tools).routes.get(name)
        );
      }
    }
  });

  it('enforces the tool-count boundary', () => {
    const atLimit = Array.from({ length: 128 }, (_unused, index) =>
      createTool({ name: `tool_${index}` })
    );
    const overLimit = [...atLimit, createTool({ name: 'extra' })];

    expect(routeOf(atLimit, 'tool_127', 'https://example.com')).toStrictEqual(
      build(atLimit).routes.get('tool_127')
    );
    expect(routeOf(overLimit, 'tool_127', 'https://example.com')).toBeUndefined();
    expect(build(overLimit).routes.get('tool_127')).toBeUndefined();
  });

  it('fails closed for an unreadable tab origin', () => {
    for (const tabOrigin of [undefined, '', 'about:blank', 'chrome://settings']) {
      expect(routeOf([createTool()], 'search_page', tabOrigin)).toBeUndefined();
    }
  });

  it('does not read schemas of unrelated descriptors', () => {
    let unrelatedSchemaReads = 0;
    const unrelated = Array.from({ length: 127 }, (_unused, index) => ({
      description: 'Unrelated',
      get inputSchema(): unknown {
        unrelatedSchemaReads += 1;

        throw new Error('unrelated schema inspected');
      },
      name: `other_${index}`,
      origin: 'https://example.com',
      title: 'Other',
    }));
    const tools: WebMcpToolDescriptor[] = [...unrelated, createTool()];

    expect(routeOf(tools, 'search_page', 'https://example.com')).toStrictEqual(
      build([createTool()]).routes.get('search_page')
    );
    expect(unrelatedSchemaReads).toBe(0);
  });
});

describe('web mcp discovery cache', () => {
  const createDiscoveryApi = () => {
    const calls: Parameters<BrowserScriptingApi['executeScript']>[0][] = [];
    const api: BrowserScriptingApi = {
      executeScript: details => {
        calls.push(details);

        return [
          {
            documentId: 'doc-1',
            result: { origin: 'https://example.com', tools: [createTool()] },
          },
        ];
      },
    };

    return { api, calls };
  };

  it('serves cached discovery within the TTL and rediscovers after expiry', async () => {
    let currentTime = 1000;
    const { api, calls } = createDiscoveryApi();
    const cache = createWebMcpDiscoveryCache({
      now: () => currentTime,
      scriptingApi: api,
      ttlMs: 1000,
    });

    const first = await cache.discover(1);
    const second = await cache.discover(1);

    expect(second).toStrictEqual(first);
    expect(calls).toHaveLength(1);

    currentTime = 2000;

    await cache.discover(1);
    expect(calls).toHaveLength(2);
  });

  it('bounds the cache by entry count', async () => {
    const { api, calls } = createDiscoveryApi();
    const cache = createWebMcpDiscoveryCache({ maxEntries: 2, scriptingApi: api });

    await cache.discover(1);
    await cache.discover(2);
    await cache.discover(3);
    await cache.discover(3);
    await cache.discover(1);

    expect(calls.map(call => call.target.tabId)).toStrictEqual([1, 2, 3, 1]);
  });

  it('does not cache failed or document-less discovery', async () => {
    const executeScript = vi
      .fn<BrowserScriptingApi['executeScript']>()
      .mockImplementationOnce(() => {
        throw new Error('page unavailable');
      })
      .mockReturnValueOnce([{ result: { origin: 'https://example.com', tools: [createTool()] } }])
      .mockReturnValue([
        {
          documentId: 'doc-1',
          result: { origin: 'https://example.com', tools: [createTool()] },
        },
      ]);
    const cache = createWebMcpDiscoveryCache({ scriptingApi: { executeScript } });

    await expect(cache.discover(1)).resolves.toBeUndefined();
    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: '' });
    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-1' });
    await cache.discover(1);

    expect(executeScript).toHaveBeenCalledTimes(3);
  });

  it('invalidates on stale signatures and document execution failures but not ordinary failures', async () => {
    const { api, calls } = createDiscoveryApi();
    const cache = createWebMcpDiscoveryCache({ scriptingApi: api });

    await cache.discover(1);
    cache.invalidateOnExecutionFailure(
      1,
      'doc-1',
      'WebMCP tool "search_page" changed; refresh the page tools.'
    );
    await cache.discover(1);
    expect(calls).toHaveLength(2);

    cache.invalidateOnExecutionFailure(1, 'doc-1', 'the tool itself failed');
    await cache.discover(1);
    expect(calls).toHaveLength(2);

    cache.invalidateOnExecutionFailure(
      1,
      'doc-1',
      'WebMCP tool execution failed: the page returned no result.'
    );
    await cache.discover(1);
    expect(calls).toHaveLength(3);
  });

  it('invalidates navigation, disposal, and only the matching document', async () => {
    const { api, calls } = createDiscoveryApi();
    const cache = createWebMcpDiscoveryCache({ scriptingApi: api });

    await cache.discover(1);
    cache.invalidateDocument(1, 'other-doc');
    await cache.discover(1);
    expect(calls).toHaveLength(1);

    cache.invalidateDocument(1, 'doc-1');
    await cache.discover(1);
    expect(calls).toHaveLength(2);

    cache.invalidateTab(1);
    await cache.discover(1);
    expect(calls).toHaveLength(3);
  });

  it('shares an in-flight discovery and prevents an invalidated discovery from repopulating', async () => {
    const firstGate = Promise.withResolvers<BrowserScriptingInjectionResult[]>();
    const discoveryResult: BrowserScriptingInjectionResult[] = [
      {
        documentId: 'doc-1',
        result: { origin: 'https://example.com', tools: [createTool()] },
      },
    ];
    const executeScript = vi
      .fn<BrowserScriptingApi['executeScript']>()
      .mockReturnValueOnce(firstGate.promise)
      .mockReturnValue(discoveryResult);
    const cache = createWebMcpDiscoveryCache({ scriptingApi: { executeScript } });

    const first = cache.discover(1);
    const joined = cache.discover(1);

    // eslint-disable-next-line vitest/prefer-called-once -- the second caller shares the in-flight discovery
    expect(executeScript).toHaveBeenCalledTimes(1);
    firstGate.resolve(discoveryResult);
    await expect(Promise.all([first, joined])).resolves.toHaveLength(2);

    const sharedApiCalls = executeScript.mock.calls.length;
    await cache.discover(1);
    expect(executeScript).toHaveBeenCalledTimes(sharedApiCalls);

    const secondGate = Promise.withResolvers<BrowserScriptingInjectionResult[]>();
    const racingExecuteScript = vi
      .fn<BrowserScriptingApi['executeScript']>()
      .mockReturnValueOnce(secondGate.promise)
      .mockReturnValue(discoveryResult);
    const racingCache = createWebMcpDiscoveryCache({
      scriptingApi: { executeScript: racingExecuteScript },
    });
    const racing = racingCache.discover(2);

    racingCache.invalidateTab(2);
    secondGate.resolve(discoveryResult);
    await racing;
    await racingCache.discover(2);

    expect(racingExecuteScript).toHaveBeenCalledTimes(2);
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
});
