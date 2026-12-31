/* eslint-disable max-lines, vitest/no-conditional-in-test -- Discovery fixtures branch on the injected call shape and cover cache lifecycle transitions together. */
import { describe, expect, it } from 'vitest';
import { BUILTIN_GATEWAY_TOOL_NAMES, createWebMcpToolCall } from './agent-conversation';
import type {
  BrowserScriptingApi,
  BrowserTabInfo,
  BrowserTabsApi,
  WebMcpToolDescriptor,
} from './tab-debugger';
import {
  buildWebMcpDefinitionSignature,
  buildWebMcpToolDefinitions,
  buildWebMcpToolRoute,
  createWebMcpDiscoveryCache,
  webMcpDispatchHooks,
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

describe('web mcp requested tool route', () => {
  it('resolves a duplicate through the first valid matching descriptor in original order', () => {
    const invalidEarlier = createTool({
      inputSchema: 'not valid json',
      name: 'do_thing',
      title: 'Broken',
    });
    const validEarlier = createTool({ name: 'do_thing', title: 'First' });
    const validLater = createTool({ name: 'do_thing', title: 'Second' });

    const afterInvalid = buildWebMcpToolRoute({
      documentId: 'doc-1',
      name: 'do_thing',
      tabId: 1,
      tabOrigin: 'https://example.com',
      tools: [invalidEarlier, validEarlier, validLater],
    });
    const selectsFirst = buildWebMcpToolRoute({
      documentId: 'doc-1',
      name: 'do_thing',
      tabId: 1,
      tabOrigin: 'https://example.com',
      tools: [validEarlier, validLater],
    });

    expect(afterInvalid?.definitionSignature).toContain('"First"');
    expect(selectsFirst?.definitionSignature).toContain('"First"');
    expect(selectsFirst?.definitionSignature).not.toContain('"Second"');
  });

  it('checks the complete-list limit before filtering to the requested name', () => {
    const tools = Array.from({ length: 129 }, (_unused, index) =>
      createTool({ name: `tool_${index}` })
    );

    expect(
      buildWebMcpToolRoute({
        documentId: 'doc-1',
        name: 'tool_0',
        tabId: 1,
        tabOrigin: 'https://example.com',
        tools,
      })
    ).toBeUndefined();
  });

  it('inspects only the requested descriptor in a full list', () => {
    let schemaReads = 0;
    const tools = Array.from({ length: 128 }, (_unused, index) => {
      const inputSchema = { properties: { query: { type: 'string' } }, type: 'object' };

      return {
        description: 'Search',
        get inputSchema() {
          schemaReads += 1;
          return inputSchema;
        },
        name: `tool_${index}`,
        origin: 'https://example.com',
        title: 'Search',
      } satisfies WebMcpToolDescriptor;
    });

    const route = buildWebMcpToolRoute({
      documentId: 'doc-1',
      name: 'tool_127',
      tabId: 1,
      tabOrigin: 'https://example.com',
      tools,
    });

    expect(route).toBeDefined();
    expect(schemaReads).toBeLessThanOrEqual(4);
  });
});

describe('web mcp discovery cache', () => {
  const createTabsApi = (
    getTab: (tabId: number) => BrowserTabInfo | Promise<BrowserTabInfo> = tabId => ({
      id: tabId,
      title: 'Tab',
      url: 'https://example.com/',
    })
  ): {
    readonly api: BrowserTabsApi;
    readonly emitUpdated: (tabId: number, status: string) => void;
  } => {
    const updatedListeners: ((tabId: number, changeInfo: { readonly status?: string }) => void)[] =
      [];

    return {
      api: {
        get: getTab,
        onRemoved: { addListener: () => {}, removeListener: () => {} },
        onUpdated: {
          addListener: listener => {
            updatedListeners.push(listener);
          },
          removeListener: () => {},
        },
        query: () => [],
      },
      emitUpdated: (tabId, status) => {
        for (const listener of updatedListeners) {
          listener(tabId, { status });
        }
      },
    };
  };
  const createDiscoveryScriptingApi = (
    resultForTab: (
      tabId: number,
      call: number
    ) => { readonly documentId: string; readonly tools: readonly WebMcpToolDescriptor[] },
    options: { readonly delay?: Promise<void> | undefined } = {}
  ): { readonly api: BrowserScriptingApi; readonly discoveries: number[] } => {
    const discoveries: number[] = [];

    return {
      api: {
        executeScript: async details => {
          if (details.args.length > 0) {
            return [{ documentId: 'doc-1', result: { error: 'stale signature', ok: false } }];
          }

          const { tabId } = details.target;
          const call = discoveries.filter(id => id === tabId).length + 1;

          discoveries.push(tabId);

          if (options.delay !== undefined) {
            await options.delay;
          }

          const { documentId, tools } = resultForTab(tabId, call);

          return [
            {
              documentId,
              result: { origin: 'https://example.com', tools },
            },
          ];
        },
      },
      discoveries,
    };
  };

  it('reuses a discovery within the ttl and rediscovers after expiry', async () => {
    let at = 1000;
    const scripting = createDiscoveryScriptingApi(() => ({
      documentId: 'doc-1',
      tools: [createTool()],
    }));
    const tabs = createTabsApi();
    const cache = createWebMcpDiscoveryCache({
      now: () => at,
      scriptingApi: scripting.api,
      tabsApi: tabs.api,
      ttlMs: 100,
    });

    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-1' });
    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-1' });
    expect(scripting.discoveries).toStrictEqual([1]);

    at += 101;
    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-1' });
    expect(scripting.discoveries).toStrictEqual([1, 1]);
  });

  it('keeps entries isolated per tab and does not cache document-id-less answers', async () => {
    const scripting = createDiscoveryScriptingApi((tabId, call) =>
      tabId === 2 && call === 1
        ? { documentId: '', tools: [] }
        : {
            documentId: `doc-${String(tabId)}`,
            tools: [createTool({ title: `Tab ${String(tabId)}` })],
          }
    );
    const tabs = createTabsApi();
    const cache = createWebMcpDiscoveryCache({
      scriptingApi: scripting.api,
      tabsApi: tabs.api,
    });

    const first = await cache.discover(1);
    const tabTwoFirst = await cache.discover(2);
    const tabTwoCached = await cache.discover(2);
    cache.invalidate(1);
    const afterInvalidation = await cache.discover(1);
    const tabTwoAfter = await cache.discover(2);
    const documents = [
      first?.documentId ?? 'missing',
      tabTwoFirst?.documentId ?? 'missing',
      tabTwoCached?.documentId ?? 'missing',
      afterInvalidation?.documentId ?? 'missing',
      tabTwoAfter?.documentId ?? 'missing',
    ];
    expect(documents).toStrictEqual(['doc-1', '', 'doc-2', 'doc-1', 'doc-2']);
    expect(scripting.discoveries).toStrictEqual([1, 2, 2, 1]);
  });

  it('invalidates on navigation and prevents an in-flight discovery from repopulating the cache', async () => {
    const gate = Promise.withResolvers<void>();
    const scripting = createDiscoveryScriptingApi(
      (_tabId, call) => ({
        documentId: `doc-${String(call)}`,
        tools: [createTool({ title: `Doc ${String(call)}` })],
      }),
      { delay: gate.promise }
    );
    const tabs = createTabsApi();
    const cache = createWebMcpDiscoveryCache({
      scriptingApi: scripting.api,
      tabsApi: tabs.api,
    });

    const inFlight = cache.discover(1);
    tabs.emitUpdated(1, 'loading');
    gate.resolve();
    await expect(inFlight).resolves.toMatchObject({ documentId: 'doc-1' });
    // The in-flight answer was invalidated by navigation, so the next request discovers the new document.
    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-2' });
    expect(scripting.discoveries).toStrictEqual([1, 1]);
  });

  it('bypasses the cache when navigation notifications are unavailable', async () => {
    const scripting = createDiscoveryScriptingApi((_tabId, call) => ({
      documentId: `doc-${String(call)}`,
      tools: [createTool({ title: `Doc ${String(call)}` })],
    }));
    const cache = createWebMcpDiscoveryCache({
      cacheable: false,
      scriptingApi: scripting.api,
    });

    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-1' });
    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-2' });
    expect(scripting.discoveries).toStrictEqual([1, 1]);
  });

  it('invalidates the tab entry when execution fails and recovers on a later request', async () => {
    const scripting = createDiscoveryScriptingApi((_tabId, call) => ({
      documentId: `doc-${String(call)}`,
      tools: [createTool()],
    }));
    const tabs = createTabsApi();
    const hooks = webMcpDispatchHooks(scripting.api, { tabsApi: tabs.api });

    await expect(hooks.webMcpDiscover?.(1)).resolves.toMatchObject({ documentId: 'doc-1' });
    await expect(
      hooks.webMcpExecute?.(
        createWebMcpToolCall({
          arguments: {},
          definitionSignature: 'old',
          documentId: 'doc-1',
          name: 'search_page',
          tabId: 1,
          webMcpOrigin: 'https://example.com',
        })
      )
    ).resolves.toMatchObject({ ok: false });
    await expect(hooks.webMcpDiscover?.(1)).resolves.toMatchObject({ documentId: 'doc-2' });
    expect(scripting.discoveries).toStrictEqual([1, 1]);
  });

  it('bypasses the cached entry when refresh is requested', async () => {
    const scripting = createDiscoveryScriptingApi((_tabId, call) => ({
      documentId: `doc-${String(call)}`,
      tools: [createTool()],
    }));
    const tabs = createTabsApi();
    const cache = createWebMcpDiscoveryCache({
      scriptingApi: scripting.api,
      tabsApi: tabs.api,
    });

    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-1' });
    await expect(cache.discover(1, { refresh: true })).resolves.toMatchObject({
      documentId: 'doc-2',
    });
    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-2' });
    expect(scripting.discoveries).toStrictEqual([1, 1]);
  });

  it('evicts the least recently used tab when the entry count limit is reached', async () => {
    const scripting = createDiscoveryScriptingApi(tabId => ({
      documentId: `doc-${String(tabId)}`,
      tools: [createTool()],
    }));
    const tabs = createTabsApi();
    const cache = createWebMcpDiscoveryCache({
      maxEntries: 2,
      scriptingApi: scripting.api,
      tabsApi: tabs.api,
    });

    await cache.discover(1);
    await cache.discover(2);
    await cache.discover(1);
    await cache.discover(3);
    await expect(cache.discover(2)).resolves.toMatchObject({ documentId: 'doc-2' });
    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-1' });
    expect(scripting.discoveries).toStrictEqual([1, 2, 3, 2, 1]);
  });

  it('never stores an entry when the entry count limit is zero', async () => {
    const scripting = createDiscoveryScriptingApi((_tabId, call) => ({
      documentId: `doc-${String(call)}`,
      tools: [createTool()],
    }));
    const cache = createWebMcpDiscoveryCache({
      maxEntries: 0,
      scriptingApi: scripting.api,
      tabsApi: createTabsApi().api,
    });

    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-1' });
    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-2' });
    expect(scripting.discoveries).toStrictEqual([1, 1]);
  });

  it('evicts older entries to stay within the cache byte limit', async () => {
    const probeScripting = createDiscoveryScriptingApi(() => ({
      documentId: 'doc-1',
      tools: [createTool()],
    }));
    const probe = createWebMcpDiscoveryCache({
      scriptingApi: probeScripting.api,
      tabsApi: createTabsApi().api,
    });
    const sample = await probe.discover(1);

    expect(sample).toBeDefined();
    const entryBytes = new TextEncoder().encode(JSON.stringify(sample)).length;
    const scripting = createDiscoveryScriptingApi((tabId, call) => ({
      documentId: `doc-${String(tabId)}-${String(call)}`,
      tools: [createTool()],
    }));
    const cache = createWebMcpDiscoveryCache({
      maxCacheBytes: entryBytes * 2 - 1,
      scriptingApi: scripting.api,
      tabsApi: createTabsApi().api,
    });

    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-1-1' });
    await expect(cache.discover(2)).resolves.toMatchObject({ documentId: 'doc-2-1' });
    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-1-2' });
    expect(scripting.discoveries).toStrictEqual([1, 2, 1]);
  });

  it('measures entry bytes as utf-8 instead of utf-16 code units', async () => {
    const unicodeTool = createTool({ title: '😀'.repeat(100) });
    const probeScripting = createDiscoveryScriptingApi(() => ({
      documentId: 'doc-1',
      tools: [unicodeTool],
    }));
    const probe = createWebMcpDiscoveryCache({
      scriptingApi: probeScripting.api,
      tabsApi: createTabsApi().api,
    });
    const sample = await probe.discover(1);

    expect(sample).toBeDefined();
    const serialized = JSON.stringify(sample);
    const utf16Length = serialized.length;
    const utf8Length = new TextEncoder().encode(serialized).length;

    expect(utf8Length).toBeGreaterThan(utf16Length);
    const scripting = createDiscoveryScriptingApi((_tabId, call) => ({
      documentId: `doc-${String(call)}`,
      tools: [unicodeTool],
    }));
    const cache = createWebMcpDiscoveryCache({
      maxEntryBytes: utf16Length + 1,
      scriptingApi: scripting.api,
      tabsApi: createTabsApi().api,
    });

    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-1' });
    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-2' });
    expect(scripting.discoveries).toStrictEqual([1, 1]);
  });

  it('updates total bytes when an entry is invalidated so other entries remain cached', async () => {
    const probeScripting = createDiscoveryScriptingApi(() => ({
      documentId: 'doc-1',
      tools: [createTool()],
    }));
    const probe = createWebMcpDiscoveryCache({
      scriptingApi: probeScripting.api,
      tabsApi: createTabsApi().api,
    });
    const sample = await probe.discover(1);

    expect(sample).toBeDefined();
    const entryBytes = new TextEncoder().encode(JSON.stringify(sample)).length;
    const scripting = createDiscoveryScriptingApi(tabId => ({
      documentId: `doc-${String(tabId)}`,
      tools: [createTool()],
    }));
    const cache = createWebMcpDiscoveryCache({
      maxCacheBytes: entryBytes * 2,
      scriptingApi: scripting.api,
      tabsApi: createTabsApi().api,
    });

    await cache.discover(1);
    await cache.discover(2);
    cache.invalidate(1);
    await cache.discover(3);
    await expect(cache.discover(2)).resolves.toMatchObject({ documentId: 'doc-2' });
    expect(scripting.discoveries).toStrictEqual([1, 2, 3]);
  });

  it('refuses to cache a discovery while the tab is loading', async () => {
    const scripting = createDiscoveryScriptingApi((_tabId, call) => ({
      documentId: `doc-${String(call)}`,
      tools: [createTool()],
    }));
    const cache = createWebMcpDiscoveryCache({
      scriptingApi: scripting.api,
      tabsApi: createTabsApi(tabId => ({
        id: tabId,
        status: 'loading',
        title: 'Tab',
        url: 'https://example.com/',
      })).api,
    });

    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-1' });
    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-2' });
    expect(scripting.discoveries).toStrictEqual([1, 1]);
  });

  it('invalidates the cached entry when a loading tab completes', async () => {
    const scripting = createDiscoveryScriptingApi((_tabId, call) => ({
      documentId: `doc-${String(call)}`,
      tools: [createTool()],
    }));
    const tabs = createTabsApi();
    const cache = createWebMcpDiscoveryCache({
      scriptingApi: scripting.api,
      tabsApi: tabs.api,
    });

    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-1' });
    tabs.emitUpdated(1, 'complete');
    await expect(cache.discover(1)).resolves.toMatchObject({ documentId: 'doc-2' });
    expect(scripting.discoveries).toStrictEqual([1, 1]);
  });

  it('skips storing and serving results after disposal', async () => {
    const gate = Promise.withResolvers<void>();
    const scripting = createDiscoveryScriptingApi(
      (_tabId, call) => ({
        documentId: `doc-${String(call)}`,
        tools: [createTool()],
      }),
      { delay: gate.promise }
    );
    const cache = createWebMcpDiscoveryCache({
      scriptingApi: scripting.api,
      tabsApi: createTabsApi().api,
    });

    const pending = cache.discover(1);
    cache.dispose();
    gate.resolve();
    await expect(pending).resolves.toBeUndefined();
    await expect(cache.discover(1)).resolves.toBeUndefined();
    expect(scripting.discoveries).toStrictEqual([1]);
  });
});
