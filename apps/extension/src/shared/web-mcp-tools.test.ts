/* eslint-disable max-lines, unicorn/no-await-expression-member, vitest/max-expects, vitest/no-conditional-expect, vitest/no-conditional-in-test -- Discovery cache and route resolution contract tests share fixtures, branch on cache states, and assert cross-call work counts together. */
import { describe, expect, it } from 'vitest';
import { BUILTIN_GATEWAY_TOOL_NAMES } from './agent-conversation';
import type {
  BrowserScriptingApi,
  WebMcpDiscoveryResult,
  WebMcpToolDescriptor,
} from './tab-debugger';
import {
  buildWebMcpDefinitionSignature,
  buildWebMcpToolDefinitions,
  createWebMcpDiscoveryCache,
  MAX_WEB_MCP_CACHED_BYTES,
  MAX_WEB_MCP_DISCOVERY_TABS,
  MAX_WEB_MCP_TOOLS,
  resolveWebMcpToolRoute,
  WEB_MCP_DISCOVERY_TTL_MS,
  webMcpToolResolutionError,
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

describe('resolving one web MCP route', () => {
  const resolve = (
    tools: WebMcpToolDescriptor[],
    name: string,
    tabOrigin: string | null = 'https://example.com'
  ) =>
    resolveWebMcpToolRoute({
      documentId: 'doc-1',
      name,
      tabId: 1,
      tabOrigin: tabOrigin ?? undefined,
      tools,
    });

  it('resolves and signs only the requested descriptor among many unrelated tools', () => {
    let unrelatedSchemaReads = 0;
    let unrelatedTextReads = 0;
    const unrelatedTool = (index: number): WebMcpToolDescriptor => {
      const fields = {
        description: 'Unrelated',
        inputSchema: objectSchema,
        name: `unrelated_${String(index)}`,
        origin: 'https://example.com',
        title: 'Unrelated',
      };

      return {
        get description() {
          unrelatedTextReads += 1;
          return fields.description;
        },
        get inputSchema() {
          unrelatedSchemaReads += 1;
          return fields.inputSchema;
        },
        get name() {
          return fields.name;
        },
        get origin() {
          unrelatedTextReads += 1;
          return fields.origin;
        },
        get title() {
          unrelatedTextReads += 1;
          return fields.title;
        },
      };
    };
    const target = createTool({ name: 'target_tool' });
    const tools = [
      ...Array.from({ length: 120 }, (_unused, index) => unrelatedTool(index)),
      target,
    ];

    const resolution = resolve(tools, 'target_tool');

    expect(resolution.kind).toBe('route');

    if (resolution.kind === 'route') {
      expect(resolution.route.definitionSignature).toBe(buildWebMcpDefinitionSignature(target));
      expect(resolution.route.documentId).toBe('doc-1');
    }

    expect(unrelatedSchemaReads).toBe(0);
    expect(unrelatedTextReads).toBe(0);
  });

  it('keeps the 128-tool limit, reserved-name rule, and duplicate ordering', () => {
    const tooMany = [
      ...Array.from({ length: 128 }, (_unused, index) =>
        createTool({ name: `other_${String(index)}` })
      ),
      createTool({ name: 'target_tool' }),
    ];

    expect(resolve(tooMany, 'target_tool').kind).toBe('missing');
    expect(resolve([createTool({ name: 'run_workflow' })], 'run_workflow').kind).toBe('missing');

    const first = createTool({ name: 'duplicate', title: 'First' });
    const second = createTool({ name: 'duplicate', title: 'Second' });
    const duplicate = resolve([first, second], 'duplicate');

    expect(duplicate.kind).toBe('route');

    if (duplicate.kind === 'route') {
      expect(duplicate.route.definitionSignature).toBe(buildWebMcpDefinitionSignature(first));
    }

    const invalidFirst = createTool({ inputSchema: 'not json', name: 'recovered' });
    const validSecond = createTool({ name: 'recovered', title: 'Valid' });
    const recovered = resolve([invalidFirst, validSecond], 'recovered');

    expect(recovered.kind).toBe('route');

    if (recovered.kind === 'route') {
      expect(recovered.route.definitionSignature).toBe(buildWebMcpDefinitionSignature(validSecond));
    }
  });

  it('reports the same origin refusals and wording for a single route', () => {
    const unnamed = resolve([createTool({ origin: '   ' })], 'search_page');
    expect(unnamed).toStrictEqual({ kind: 'originless', name: 'search_page' });
    expect(webMcpToolResolutionError(unnamed)).toBe(
      'WebMCP tool "search_page" does not name the origin it belongs to, so the call was refused.'
    );

    const unreadable = resolve([createTool()], 'search_page', null);
    expect(unreadable.kind).toBe('unreadable-origin');
    expect(webMcpToolResolutionError(unreadable)).toBe(
      'WebMCP tool "search_page" reports origin https://example.com, but the tab\'s own origin cannot be read, so the call was refused.'
    );

    const mismatch = resolve([createTool()], 'search_page', 'https://bank.example.com');
    expect(mismatch.kind).toBe('origin-mismatch');
    expect(webMcpToolResolutionError(mismatch)).toBe(
      'WebMCP tool "search_page" reports origin https://example.com but runs in the tab\'s own document (https://bank.example.com), so the call was refused.'
    );
  });
});

describe('web mcp discovery cache', () => {
  const discovery = (documentId: string, tools = [createTool()]): WebMcpDiscoveryResult => ({
    documentId,
    tools,
  });
  const createDiscoveryApi = (
    respond: (tabId: number, call: number) => Promise<WebMcpDiscoveryResult> | WebMcpDiscoveryResult
  ): { readonly api: BrowserScriptingApi; readonly calls: () => number } => {
    let calls = 0;

    return {
      api: {
        executeScript: async details => {
          calls += 1;
          const value = await respond(details.target.tabId, calls);

          return [
            {
              documentId: value.documentId,
              result: { origin: 'https://example.com', tools: value.tools },
            },
          ];
        },
      },
      calls: () => calls,
    };
  };

  it('serves an entry for the TTL and discovers again once it expires', async () => {
    let now = 0;
    const { api, calls } = createDiscoveryApi((_tabId, call) => discovery(`doc-${String(call)}`));
    const cache = createWebMcpDiscoveryCache({ now: () => now, scriptingApi: api });

    const first = await cache.discover(1);
    expect(first?.documentId).toBe('doc-1');
    expect(first?.cached).toBeUndefined();

    now += WEB_MCP_DISCOVERY_TTL_MS - 1;
    const cached = await cache.discover(1);
    expect(cached?.cached).toBe(true);
    expect(cached?.documentId).toBe('doc-1');
    expect(calls()).toBe(1);

    now += 1;
    const expired = await cache.discover(1);
    expect(expired?.cached).toBeUndefined();
    expect(expired?.documentId).toBe('doc-2');
    expect(calls()).toBe(2);
  });

  it('keeps at most the configured tabs and evicts the least recently used', async () => {
    const { api, calls } = createDiscoveryApi(tabId => discovery(`doc-${String(tabId)}`));
    const cache = createWebMcpDiscoveryCache({ now: () => 0, scriptingApi: api });

    for (let tabId = 1; tabId <= MAX_WEB_MCP_DISCOVERY_TABS; tabId += 1) {
      // eslint-disable-next-line no-await-in-loop -- fills the cache in tab order to exercise least-recently-used eviction
      await cache.discover(tabId);
    }

    expect(calls()).toBe(MAX_WEB_MCP_DISCOVERY_TABS);
    expect((await cache.discover(1))?.cached).toBe(true);

    await cache.discover(MAX_WEB_MCP_DISCOVERY_TABS + 1);
    expect(calls()).toBe(MAX_WEB_MCP_DISCOVERY_TABS + 1);
    expect((await cache.discover(1))?.cached).toBe(true);
    expect(calls()).toBe(MAX_WEB_MCP_DISCOVERY_TABS + 1);

    // Tab 2 was the least recently used entry after tab 1 was touched.
    expect((await cache.discover(2))?.cached).toBeUndefined();
    expect(calls()).toBe(MAX_WEB_MCP_DISCOVERY_TABS + 2);
  });

  it('does not cache a documentless discovery and keeps only bounded descriptors', async () => {
    const { api, calls } = createDiscoveryApi(tabId =>
      tabId === 1
        ? discovery('')
        : discovery(`doc-${String(tabId)}`, [
            createTool(),
            createTool({ name: 'oversized', title: 'x'.repeat(2000) }),
          ])
    );
    const cache = createWebMcpDiscoveryCache({ now: () => 0, scriptingApi: api });

    expect((await cache.discover(1))?.documentId).toBe('');
    await cache.discover(1);
    expect(calls()).toBe(2);

    const bounded = await cache.discover(2);
    expect(bounded?.tools.map(tool => tool.name)).toStrictEqual(['search_page']);
    expect((await cache.discover(2))?.cached).toBe(true);
    expect(calls()).toBe(3);
  });

  it('does not let an invalidated in-flight discovery repopulate the cache', async () => {
    const deferred = Promise.withResolvers<WebMcpDiscoveryResult>();
    let calls = 0;
    const api: BrowserScriptingApi = {
      executeScript: async () => {
        calls += 1;

        if (calls === 1) {
          const value = await deferred.promise;

          return [
            {
              documentId: value.documentId,
              result: { origin: 'https://example.com', tools: value.tools },
            },
          ];
        }

        return [
          {
            documentId: 'doc-2',
            result: { origin: 'https://example.com', tools: [createTool()] },
          },
        ];
      },
    };
    const cache = createWebMcpDiscoveryCache({ now: () => 0, scriptingApi: api });
    const pending = cache.discover(1);

    cache.invalidate(1);
    deferred.resolve(discovery('doc-1'));
    await expect(pending).resolves.toMatchObject({ documentId: 'doc-1' });

    const next = await cache.discover(1);
    expect(next?.documentId).toBe('doc-2');
    expect(next?.cached).toBeUndefined();
    expect(calls).toBe(2);
  });

  it('refreshing replaces a valid entry with a new discovery', async () => {
    const { api, calls } = createDiscoveryApi((_tabId, call) => discovery(`doc-${String(call)}`));
    const cache = createWebMcpDiscoveryCache({ now: () => 0, scriptingApi: api });

    await cache.discover(1);
    const refreshed = await cache.discover(1, { refresh: true });

    expect(refreshed?.documentId).toBe('doc-2');
    expect(refreshed?.cached).toBeUndefined();
    expect(calls()).toBe(2);
    expect((await cache.discover(1))?.documentId).toBe('doc-2');
  });

  it('does not cache an over-limit discovery and keeps its raw descriptor count', async () => {
    const overLimit = [
      ...Array.from({ length: MAX_WEB_MCP_TOOLS }, (_unused, index) =>
        createTool({ name: `tool_${String(index)}` })
      ),
      createTool({ name: 'oversized', title: 'x'.repeat(2000) }),
    ];
    const { api, calls } = createDiscoveryApi(() => discovery('doc-1', overLimit));
    const cache = createWebMcpDiscoveryCache({ now: () => 0, scriptingApi: api });

    const first = await cache.discover(1);
    expect(first?.tools).toHaveLength(MAX_WEB_MCP_TOOLS + 1);
    expect(first?.cached).toBeUndefined();
    expect(
      resolveWebMcpToolRoute({
        documentId: 'doc-1',
        name: 'tool_0',
        tabId: 1,
        tabOrigin: 'https://example.com',
        tools: first?.tools ?? [],
      }).kind
    ).toBe('missing');

    const second = await cache.discover(1);
    expect(second?.cached).toBeUndefined();
    expect(calls()).toBe(2);
  });

  it('does not retain a discovery whose bounded descriptors exceed the entry byte budget', async () => {
    const toolCount = Math.min(
      MAX_WEB_MCP_TOOLS,
      Math.floor(MAX_WEB_MCP_CACHED_BYTES / 10_000) + 1
    );
    const largeTools = Array.from({ length: toolCount }, (_unused, index) =>
      createTool({ description: 'x'.repeat(10_000), name: `tool_${String(index)}` })
    );
    const { api, calls } = createDiscoveryApi(() => discovery('doc-1', largeTools));
    const cache = createWebMcpDiscoveryCache({ now: () => 0, scriptingApi: api });

    expect((await cache.discover(1))?.tools).toHaveLength(toolCount);
    const second = await cache.discover(1);
    expect(second?.cached).toBeUndefined();
    expect(calls()).toBe(2);
  });

  it('does not count UTF-16 bytes as one byte per code unit', async () => {
    const toolCount = Math.min(
      MAX_WEB_MCP_TOOLS,
      Math.floor(MAX_WEB_MCP_CACHED_BYTES / 20_000) + 1
    );
    const largeTools = Array.from({ length: toolCount }, (_unused, index) =>
      createTool({ description: 'x'.repeat(10_000), name: `tool_${String(index)}` })
    );
    const { api, calls } = createDiscoveryApi(() => discovery('doc-1', largeTools));
    const cache = createWebMcpDiscoveryCache({ now: () => 0, scriptingApi: api });

    expect((await cache.discover(1))?.tools).toHaveLength(toolCount);
    const second = await cache.discover(1);
    expect(second?.cached).toBeUndefined();
    expect(calls()).toBe(2);
  });

  it('caches a padded JSON-string schema as its normalized object rather than retaining the padding', async () => {
    const paddedSchema = `${' '.repeat(49_998)}{}`;
    const tools = Array.from({ length: MAX_WEB_MCP_TOOLS }, (_unused, index) =>
      createTool({ inputSchema: paddedSchema, name: `tool_${String(index)}` })
    );
    const { api, calls } = createDiscoveryApi(() => discovery('doc-1', tools));
    const cache = createWebMcpDiscoveryCache({ now: () => 0, scriptingApi: api });

    const first = await cache.discover(1);
    expect(first?.tools[0]?.inputSchema).toStrictEqual({});
    const second = await cache.discover(1);
    expect(second?.cached).toBe(true);
    expect(second?.tools[0]?.inputSchema).toStrictEqual({});
    expect(calls()).toBe(1);
  });

  it('prunes expired entries before evicting a fresh tab', async () => {
    let now = 0;
    const { api, calls } = createDiscoveryApi(tabId => discovery(`doc-${String(tabId)}`));
    const cache = createWebMcpDiscoveryCache({ now: () => now, scriptingApi: api });

    await cache.discover(1);
    now = 500;
    await cache.discover(2);
    now = 900;
    expect((await cache.discover(1))?.cached).toBe(true);

    for (let tabId = 3; tabId <= MAX_WEB_MCP_DISCOVERY_TABS; tabId += 1) {
      // eslint-disable-next-line no-await-in-loop -- fills the cache in tab order to exercise expiry pruning
      await cache.discover(tabId);
    }

    now = 1001;
    await cache.discover(MAX_WEB_MCP_DISCOVERY_TABS + 1);

    expect((await cache.discover(2))?.cached).toBe(true);
    expect(calls()).toBe(MAX_WEB_MCP_DISCOVERY_TABS + 1);
  });

  it('stops discovering when no scripting API is available', async () => {
    const cache = createWebMcpDiscoveryCache({ scriptingApi: undefined });

    await expect(cache.discover(1)).resolves.toBeUndefined();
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
