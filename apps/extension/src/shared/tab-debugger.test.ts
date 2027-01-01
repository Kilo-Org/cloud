// @vitest-environment jsdom
/* eslint-disable max-lines */
import { describe, expect, it, vi } from 'vitest';
import {
  BROWSER_TOOL_MESSAGE,
  CLAIM_TAB_MESSAGE,
  TAB_NOT_INSPECTABLE_ERROR,
  WEB_MCP_DISCOVER_MESSAGE,
  WEB_MCP_EXECUTE_MESSAGE,
  discoverWebMcpToolsInTab,
  evalInTabWithScripting,
  evaluateTabCode,
  executeWebMcpToolInTab,
  getInspectableTab,
  getViewportScreenshotWithTabsApi,
  isInspectablePageUrl,
  isTabDebuggerRequest,
  isTabDebuggerResponse,
  listInspectableTabs,
  listInspectableTabsWithTabsApi,
} from './tab-debugger';
import type {
  BrowserScriptingApi,
  BrowserTabActivatedInfo,
  BrowserTabsApi,
  ChromeDebuggerApi,
  ChromeDebuggerTargetInfo,
  TabEvalSend,
  TabIsolatedWorldCache,
} from './tab-debugger';

const createEvalSend = ({
  createWorld = () => ({ executionContextId: 17 }),
  evaluate,
}: {
  readonly createWorld?: () => Record<string, unknown>;
  readonly evaluate: Record<string, unknown>;
}): TabEvalSend['send'] => {
  const responses = new Map<string, Record<string, unknown>>([
    ['Page.getFrameTree', { frameTree: { frame: { id: 'main' } } }],
    ['Runtime.evaluate', evaluate],
  ]);

  return method =>
    Promise.resolve(method === 'Page.createIsolatedWorld' ? createWorld() : responses.get(method));
};

const createDebuggerApi = ({
  sendCommand,
  targets,
}: {
  sendCommand?: ChromeDebuggerApi['sendCommand'];
  targets?: ChromeDebuggerTargetInfo[];
} = {}): ChromeDebuggerApi & { calls: string[] } => {
  const calls: string[] = [];

  return {
    attach: target => {
      calls.push(`attach:${target.tabId}`);
    },
    calls,
    detach: target => {
      calls.push(`detach:${target.tabId}`);
    },
    getTargets: () =>
      targets ?? [
        { tabId: 1, title: 'Kilo', type: 'page', url: 'https://app.kilo.ai/' },
        { tabId: 2, title: 'Chrome settings', type: 'page', url: 'chrome://settings' },
        { title: 'Extension worker', type: 'service_worker', url: 'chrome-extension://id/bg.js' },
        { tabId: 3, title: 'Local app', type: 'page', url: 'http://localhost:3001/' },
        { tabId: 4, title: 'Local image', type: 'page', url: 'file:///tmp/kilo-image.png' },
      ],
    onDetach: { addListener: () => {}, removeListener: () => {} },
    onEvent: { addListener: () => {}, removeListener: () => {} },
    sendCommand:
      sendCommand ??
      ((_target, _method, _params) => {
        calls.push('sendCommand');
        return { result: { type: 'number', value: 42 } };
      }),
  };
};

const restoreFailingPngDataUrl =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

// Activating the target tab (7) succeeds; restoring the previous tab (1) throws. Tracks the active tab so the capture-time re-verification sees the requested tab.
const createRestoreFailingTabsApi = (): BrowserTabsApi => {
  let activeTabId = 1;

  return {
    captureVisibleTab: () => restoreFailingPngDataUrl,
    get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/', windowId: 3 }),
    query: () => [{ id: activeTabId, title: 'Previous', url: 'https://kilo.ai/', windowId: 3 }],
    update: tabId => {
      if (tabId === 1) {
        throw new Error('No tab with id: 1');
      }

      activeTabId = tabId;

      return { id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 };
    },
  };
};

const setModelContext = (value: unknown): void => {
  (document as Document & { modelContext?: unknown }).modelContext = value;
};

// A thenable fake: the code under test awaits it, so a dropped `await` fails the test.
// eslint-disable-next-line promise/prefer-await-to-then -- a resolved fake, not a `.then()` chain
const resolved = <Value>(value: Value): Promise<Value> => Promise.resolve(value);

const createWebMcpScriptingApi = ({
  documentId,
}: { documentId?: string } = {}): BrowserScriptingApi => ({
  executeScript: async details => [
    {
      ...(documentId === undefined ? {} : { documentId }),
      result: await details.func(...details.args),
    },
  ],
});

// Rebuild the definition signature exactly as the injected executor does, so tests pass a matching signature without hardcoding JSON.
const webMcpDefinitionSignature = (tool: {
  readonly description: string;
  readonly inputSchema: unknown;
  readonly name: string;
  readonly origin: string;
  readonly title: string;
}): string => {
  let schema = tool.inputSchema;
  if (typeof schema === 'string') {
    try {
      schema = JSON.parse(schema) as unknown;
    } catch {
      schema = undefined;
    }
  }
  const normalized =
    typeof schema === 'object' && schema !== null && !Array.isArray(schema) ? schema : undefined;
  const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(entry => canonicalize(entry));
    }
    if (value === null || typeof value !== 'object') {
      return value;
    }
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => (left < right ? -1 : Number(left > right)))
        .map(([key, entry]) => [key, canonicalize(entry)])
    );
  };

  return JSON.stringify(
    canonicalize([tool.name, tool.title, tool.description, tool.origin, normalized])
  );
};

describe('tab debugger helpers', () => {
  it('lists only normal inspectable page tabs', async () => {
    await expect(listInspectableTabs(createDebuggerApi())).resolves.toStrictEqual([
      { id: 1, title: 'Kilo', url: 'https://app.kilo.ai/' },
      { id: 3, title: 'Local app', url: 'http://localhost:3001/' },
      { id: 4, title: 'Local image', url: 'file:///tmp/kilo-image.png' },
    ]);
  });

  it('evaluates dangerous-mode code through the tab session send in an isolated world', async () => {
    const calls: unknown[] = [];
    const baseSend = createEvalSend({
      evaluate: { result: { type: 'number', value: 12_345 } },
    });
    const send = (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      return baseSend(method, params);
    };

    await expect(
      evaluateTabCode({
        code: 'return document.documentElement.outerHTML.length;',
        send,
      })
    ).resolves.toStrictEqual({ ok: true, value: 12_345 });
    expect(calls).toStrictEqual([
      { method: 'Page.getFrameTree', params: undefined },
      {
        method: 'Page.createIsolatedWorld',
        params: { frameId: 'main', grantUniveralAccess: false, worldName: 'kilo-page-eval' },
      },
      {
        method: 'Runtime.evaluate',
        params: {
          awaitPromise: true,
          contextId: 17,
          expression: '(async () => { return document.documentElement.outerHTML.length; })()',
          returnByValue: true,
          timeout: 5000,
        },
      },
    ]);
  });

  it('reuses the isolated world for the same document and creates a new one after invalidation', async () => {
    const methods: string[] = [];
    const contextIds: unknown[] = [];
    let nextContextId = 16;
    const baseSend = createEvalSend({
      createWorld: () => {
        nextContextId += 1;
        return { executionContextId: nextContextId };
      },
      evaluate: { result: { type: 'number', value: 42 } },
    });
    const send = (method: string, params?: Record<string, unknown>) => {
      methods.push(method);
      contextIds.push(params?.['contextId']);
      return baseSend(method, params);
    };
    const isolatedWorld: TabIsolatedWorldCache = { executionContextId: undefined };

    await expect(
      evaluateTabCode({ code: 'return 1;', isolatedWorld, send })
    ).resolves.toStrictEqual({ ok: true, value: 42 });
    await expect(
      evaluateTabCode({ code: 'return 2;', isolatedWorld, send })
    ).resolves.toStrictEqual({ ok: true, value: 42 });
    expect({
      contextIds: [...contextIds],
      creates: methods.filter(method => method === 'Page.createIsolatedWorld').length,
    }).toStrictEqual({
      contextIds: [undefined, undefined, 17, 17],
      creates: 1,
    });

    isolatedWorld.executionContextId = undefined;
    await expect(
      evaluateTabCode({ code: 'return 3;', isolatedWorld, send })
    ).resolves.toStrictEqual({ ok: true, value: 42 });
    expect({
      contextIds: [...contextIds],
      creates: methods.filter(method => method === 'Page.createIsolatedWorld').length,
    }).toStrictEqual({
      contextIds: [undefined, undefined, 17, 17, undefined, undefined, 18],
      creates: 2,
    });
  });

  it('runs Chrome eval in the main world only when explicitly requested', async () => {
    const calls: {
      readonly method: string;
      readonly params: Record<string, unknown> | undefined;
    }[] = [];
    const send = (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      return Promise.resolve({ result: { type: 'number', value: 42 } });
    };

    await expect(
      evaluateTabCode({ code: 'return 42;', send, world: 'MAIN' })
    ).resolves.toStrictEqual({ ok: true, value: 42 });
    expect(calls).toStrictEqual([
      {
        method: 'Runtime.evaluate',
        params: {
          awaitPromise: true,
          expression: '(async () => { return 42; })()',
          returnByValue: true,
          timeout: 5000,
        },
      },
    ]);
  });

  it('verifies the frame origin before creating an isolated world when an expected origin is given', async () => {
    const calls: string[] = [];
    const responses = new Map<string, Record<string, unknown>>([
      [
        'Page.getFrameTree',
        { frameTree: { frame: { id: 'main', url: 'https://other.example/' } } },
      ],
      ['Runtime.evaluate', { result: { type: 'number', value: 7 } }],
    ]);
    const send = (method: string) => {
      calls.push(method);

      return Promise.resolve(responses.get(method));
    };

    await expect(
      evaluateTabCode({ code: 'return 7;', expectedOrigin: 'https://example.com', send })
    ).resolves.toStrictEqual({
      error: 'Origin mismatch: expected https://example.com, got https://other.example.',
      ok: false,
    });
    expect(calls).toStrictEqual(['Page.getFrameTree']);
  });

  it('guards Chrome eval with a live location origin check when an expected origin is given', async () => {
    const calls: {
      readonly method: string;
      readonly params: Record<string, unknown> | undefined;
    }[] = [];
    const responses = new Map<string, Record<string, unknown>>([
      ['Page.createIsolatedWorld', { executionContextId: 17 }],
      [
        'Page.getFrameTree',
        { frameTree: { frame: { id: 'main', url: 'https://example.com/page' } } },
      ],
      ['Runtime.evaluate', { result: { type: 'number', value: 7 } }],
    ]);
    const send = (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });

      return Promise.resolve(responses.get(method));
    };

    await expect(
      evaluateTabCode({ code: 'return 7;', expectedOrigin: 'https://example.com/', send })
    ).resolves.toStrictEqual({ ok: true, value: 7 });
    const evaluateCall = calls.find(call => call.method === 'Runtime.evaluate');
    const expression = evaluateCall?.params?.['expression'];

    expect(expression).toBeTypeOf('string');
    expect(expression).toContain('location.origin');
    expect(expression).toContain('return await (async () => { return 7; })();');
  });

  it('fails closed when the top-level frame cannot be resolved', async () => {
    const methods: string[] = [];
    const send = (method: string) => {
      methods.push(method);
      return Promise.resolve({});
    };

    await expect(evaluateTabCode({ code: 'return 42;', send })).resolves.toStrictEqual({
      error: 'Debugger returned an invalid frame tree for page evaluation.',
      ok: false,
    });
    expect(methods).toStrictEqual(['Page.getFrameTree']);
  });

  it('fails closed when the isolated world cannot be created', async () => {
    const methods: string[] = [];
    const baseSend = createEvalSend({
      createWorld: () => ({ executionContextId: 'invalid' }),
      evaluate: {},
    });
    const send = (method: string) => {
      methods.push(method);
      return baseSend(method);
    };

    await expect(evaluateTabCode({ code: 'return 42;', send })).resolves.toStrictEqual({
      error: 'Failed to create an isolated world for page evaluation.',
      ok: false,
    });
    expect(methods).toStrictEqual(['Page.getFrameTree', 'Page.createIsolatedWorld']);
  });

  it('returns eval errors without detaching the shared attachment', async () => {
    const send = createEvalSend({
      evaluate: {
        exceptionDetails: { text: 'ReferenceError: missingValue is not defined' },
        result: { type: 'object' },
      },
    });

    await expect(
      evaluateTabCode({
        code: 'return missingValue;',
        send,
      })
    ).resolves.toStrictEqual({
      error: 'Page evaluation failed: ReferenceError: missingValue is not defined',
      ok: false,
    });
  });

  it('reports a session send failure as an eval error', async () => {
    const send = (): Promise<Record<string, unknown>> =>
      Promise.reject(new Error('The debugger detached from the tab.'));

    await expect(evaluateTabCode({ code: 'return 42;', send })).resolves.toStrictEqual({
      error: 'The debugger detached from the tab.',
      ok: false,
    });
  });

  it('summarizes huge eval string results', async () => {
    const hugeValue = 'x'.repeat(8001);
    const send = createEvalSend({
      evaluate: { result: { type: 'string', value: hugeValue } },
    });

    await expect(
      evaluateTabCode({
        code: 'return document.documentElement.outerHTML;',
        send,
      })
    ).resolves.toStrictEqual({
      ok: true,
      value: {
        originalLength: 8001,
        truncated: true,
        type: 'string',
        value: 'x'.repeat(8000),
      },
    });
  });

  it('lists normal page tabs through Firefox tabs API', async () => {
    const tabsApi: BrowserTabsApi = {
      query: () => [
        { id: 1, title: 'Kilo', url: 'https://app.kilo.ai/' },
        { id: 2, title: 'Firefox settings', url: 'about:preferences' },
        { id: 3, title: '', url: 'http://localhost:3001/' },
        { id: 4, title: 'Local image', url: 'file:///tmp/kilo-image.png' },
      ],
    };

    await expect(listInspectableTabsWithTabsApi(tabsApi)).resolves.toStrictEqual([
      { id: 1, title: 'Kilo', url: 'https://app.kilo.ai/' },
      { id: 3, title: 'http://localhost:3001/', url: 'http://localhost:3001/' },
      { id: 4, title: 'Local image', url: 'file:///tmp/kilo-image.png' },
    ]);
  });

  it('evaluates dangerous-mode code through Firefox scripting API', async () => {
    const calls: Parameters<BrowserScriptingApi['executeScript']>[0][] = [];
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async details => {
        calls.push(details);
        return [{ result: await Promise.resolve(details.func(details.args.join(''))) }];
      },
    };

    await expect(
      evalInTabWithScripting({
        code: 'return await Promise.resolve(12_345);',
        scriptingApi,
        tabId: 7,
      })
    ).resolves.toStrictEqual({ ok: true, value: 12_345 });
    expect(calls[0]?.func).toBeTypeOf('function');
    expect(
      calls.map(call => ({
        args: call.args,
        target: call.target,
        world: call.world,
      }))
    ).toStrictEqual([
      {
        args: ['return await Promise.resolve(12_345);'],
        target: { tabId: 7 },
        world: 'ISOLATED',
      },
    ]);
  });

  it('runs Firefox scripting eval in the main world only when explicitly requested', async () => {
    const worlds: ('ISOLATED' | 'MAIN')[] = [];
    const scriptingApi: BrowserScriptingApi = {
      executeScript: details => {
        worlds.push(details.world);
        return [{ result: 42 }];
      },
    };

    await expect(
      evalInTabWithScripting({ code: 'return 42;', scriptingApi, tabId: 7, world: 'MAIN' })
    ).resolves.toStrictEqual({ ok: true, value: 42 });
    expect(worlds).toStrictEqual(['MAIN']);
  });

  it('times out Firefox scripting eval requests', async () => {
    const scriptingApi: BrowserScriptingApi = {
      // eslint-disable-next-line promise/prefer-await-to-then
      executeScript: () => Promise.race([]),
    };

    await expect(
      evalInTabWithScripting({
        code: 'return await new Promise(() => {});',
        scriptingApi,
        tabId: 7,
        timeoutMs: 1,
      })
    ).resolves.toStrictEqual({ error: 'Page evaluation timed out.', ok: false });
  });

  it('reports Firefox scripting eval errors instead of a phantom success', async () => {
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => [{ error: { message: 'missingValue is not defined' } }],
    };

    await expect(
      evalInTabWithScripting({
        code: 'return missingValue;',
        scriptingApi,
        tabId: 7,
      })
    ).resolves.toStrictEqual({
      error: 'Page evaluation failed: missingValue is not defined',
      ok: false,
    });
  });

  it('fails a guarded scripting eval closed when the page origin does not match', async () => {
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- the test reads a page global by name
    const scope = globalThis as unknown as Record<string, unknown>;
    scope['__kiloOriginMismatchExecuted'] = false;
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async details => [{ result: await details.func(...details.args) }],
    };

    await expect(
      evalInTabWithScripting({
        code: 'globalThis.__kiloOriginMismatchExecuted = true; return 1;',
        expectedOrigin: 'https://expected.example',
        scriptingApi,
        tabId: 7,
      })
    ).resolves.toMatchObject({
      error: expect.stringContaining('Origin mismatch') as unknown,
      ok: false,
    });
    expect(scope['__kiloOriginMismatchExecuted']).toBe(false);
  });

  it('runs a guarded scripting eval when the document origin matches', async () => {
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async details => [{ result: await details.func(...details.args) }],
    };

    await expect(
      evalInTabWithScripting({
        code: 'return 42;',
        expectedOrigin: document.location.origin,
        scriptingApi,
        tabId: 7,
      })
    ).resolves.toStrictEqual({ ok: true, value: 42 });
  });

  it('fails a guarded scripting eval closed when the page script returns no result', async () => {
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => [{ result: undefined }],
    };

    await expect(
      evalInTabWithScripting({
        code: 'return 42;',
        expectedOrigin: 'https://example.com',
        scriptingApi,
        tabId: 7,
      })
    ).resolves.toStrictEqual({
      error: 'Page evaluation failed: the page returned no result.',
      ok: false,
    });
  });

  it('rejects BigInt scripting eval results without calling JSON.stringify', async () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => [{ result: 1n }],
    };
    let result: Awaited<ReturnType<typeof evalInTabWithScripting>> | null = null;
    let stringifyCalls = 0;

    try {
      result = await evalInTabWithScripting({
        code: 'return 1n;',
        scriptingApi,
        tabId: 7,
      });
      stringifyCalls = stringifySpy.mock.calls.length;
    } finally {
      stringifySpy.mockRestore();
    }

    expect(result).toStrictEqual({
      error: 'Eval result was not JSON-serializable.',
      ok: false,
    });
    expect(stringifyCalls).toBe(0);
  });

  it('checks object serializability for scripting evals by default', async () => {
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => [{ result: { nested: { value: 1n } } }],
    };

    await expect(
      evalInTabWithScripting({
        code: 'return { nested: { value: 1n } };',
        scriptingApi,
        tabId: 7,
      })
    ).resolves.toStrictEqual({
      error: 'Eval result was not JSON-serializable.',
      ok: false,
    });
  });

  it('skips JSON.stringify when requested for scripting eval results', async () => {
    const value = { lines: ['- button "Go" [ref=e1]'], refs: [{ ref: 'e1' }] };
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => [{ result: value }],
    };
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    let result: Awaited<ReturnType<typeof evalInTabWithScripting>> | null = null;
    let stringifyCalls = 0;

    try {
      result = await evalInTabWithScripting({
        code: 'return output;',
        scriptingApi,
        skipSerializabilityCheck: true,
        tabId: 7,
      });
      stringifyCalls = stringifySpy.mock.calls.length;
    } finally {
      stringifySpy.mockRestore();
    }

    expect(result).toStrictEqual({ ok: true, value });
    expect(stringifyCalls).toBe(0);
  });

  it('does not JSON.stringify primitives or oversized strings in eval results', async () => {
    const hugeValue = 'x'.repeat(8001);
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const send = (value: unknown) =>
      createEvalSend({ evaluate: { result: { type: 'string', value } } });
    let numberResult: Awaited<ReturnType<typeof evaluateTabCode>> | null = null;
    let hugeResult: Awaited<ReturnType<typeof evaluateTabCode>> | null = null;
    let stringifyCalls = 0;

    try {
      numberResult = await evaluateTabCode({ code: 'return 42;', send: send(42) });
      hugeResult = await evaluateTabCode({
        code: 'return document.documentElement.outerHTML;',
        send: send(hugeValue),
      });
      stringifyCalls = stringifySpy.mock.calls.length;
    } finally {
      stringifySpy.mockRestore();
    }

    expect(numberResult).toStrictEqual({ ok: true, value: 42 });
    expect(hugeResult).toStrictEqual({
      ok: true,
      value: {
        originalLength: 8001,
        truncated: true,
        type: 'string',
        value: 'x'.repeat(8000),
      },
    });
    expect(stringifyCalls).toBe(0);
  });

  it('skips JSON.stringify for CDP returnByValue eval objects', async () => {
    const value = { lines: ['- button "Go" [ref=e1]'], refs: [{ ref: 'e1' }] };
    const send = createEvalSend({
      evaluate: { result: { type: 'object', value } },
    });
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    let result: Awaited<ReturnType<typeof evaluateTabCode>> | null = null;
    let stringifyCalls = 0;

    try {
      result = await evaluateTabCode({ code: 'return value;', send });
      stringifyCalls = stringifySpy.mock.calls.length;
    } finally {
      stringifySpy.mockRestore();
    }

    expect(result).toStrictEqual({ ok: true, value });
    expect(stringifyCalls).toBe(0);
  });

  it('rejects non-serializable Firefox scripting eval results', async () => {
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => {
        const value: { self?: unknown } = {};
        value.self = value;

        return [{ result: value }];
      },
    };

    await expect(
      evalInTabWithScripting({
        code: 'const value = {}; value.self = value; return value;',
        scriptingApi,
        tabId: 7,
      })
    ).resolves.toStrictEqual({
      error: 'Eval result was not JSON-serializable.',
      ok: false,
    });
  });

  it('captures a viewport screenshot for the selected tab and restores the active tab', async () => {
    const calls: unknown[] = [];
    const pngDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
    let activeTabId = 1;
    const tabsApi: BrowserTabsApi = {
      captureVisibleTab: (windowId, options) => {
        calls.push({ name: 'captureVisibleTab', options, windowId });
        return pngDataUrl;
      },
      get: tabId => {
        calls.push({ name: 'get', tabId });
        return { id: tabId, title: 'Target', url: 'https://example.com/', windowId: 3 };
      },
      query: queryInfo => {
        calls.push({ name: 'query', queryInfo });
        return [{ id: activeTabId, title: 'Active', url: 'https://kilo.ai/', windowId: 3 }];
      },
      update: (tabId, updateProperties) => {
        calls.push({ name: 'update', tabId, updateProperties });
        activeTabId = tabId;
        return { id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 };
      },
    };

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).resolves.toStrictEqual({
      ok: true,
      value: {
        dataUrl: pngDataUrl,
        devicePixelRatio: 1,
        height: 1,
        mediaType: 'image/png',
        width: 1,
      },
    });
    expect(calls).toStrictEqual([
      { name: 'get', tabId: 7 },
      { name: 'query', queryInfo: { active: true, windowId: 3 } },
      { name: 'update', tabId: 7, updateProperties: { active: true } },
      { name: 'query', queryInfo: { active: true, windowId: 3 } },
      { name: 'captureVisibleTab', options: { format: 'png' }, windowId: 3 },
      { name: 'query', queryInfo: { active: true, windowId: 3 } },
      { name: 'update', tabId: 1, updateProperties: { active: true } },
    ]);
  });

  it('decodes only the PNG header when reading viewport screenshot dimensions', async () => {
    const header = new Uint8Array(24);

    header.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
    new DataView(header.buffer).setUint32(16, 1280);
    new DataView(header.buffer).setUint32(20, 720);
    const headerBase64 = btoa(String.fromCodePoint(...header));
    const pngDataUrl = `data:image/png;base64,${headerBase64}${'A'.repeat(500_000)}`;
    const atobSpy = vi.spyOn(globalThis, 'atob');
    const tabsApi: BrowserTabsApi = {
      captureTab: () => pngDataUrl,
      query: () => [],
    };

    let result: Awaited<ReturnType<typeof getViewportScreenshotWithTabsApi>> | null = null;
    let atobInputs: string[] = [];

    try {
      result = await getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi });
      atobInputs = atobSpy.mock.calls.map(([input]) => input);
    } finally {
      atobSpy.mockRestore();
    }

    expect(result).toMatchObject({
      ok: true,
      value: { height: 720, width: 1280 },
    });
    expect(atobInputs).toStrictEqual([headerBase64]);
    expect(atobInputs[0]?.length).toBeLessThanOrEqual(32);
  });

  it('handles inline whitespace in the PNG data URL', async () => {
    const header = new Uint8Array(24);

    header.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
    new DataView(header.buffer).setUint32(16, 64);
    new DataView(header.buffer).setUint32(20, 32);
    const headerBase64 = btoa(String.fromCodePoint(...header));
    const pngDataUrl = `data:image/png;base64,${headerBase64.slice(0, 8)} \n${headerBase64.slice(8)}`;
    const tabsApi: BrowserTabsApi = {
      captureTab: () => pngDataUrl,
      query: () => [],
    };

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).resolves.toMatchObject({
      ok: true,
      value: { height: 32, width: 64 },
    });
  });

  it('falls back to zero dimensions when the PNG header is missing, truncated, or invalid', async () => {
    const invalidHeader = btoa('not a png header at all!');
    const dataUrls = [
      'data:image/png;base64,AAAA',
      `data:image/png;base64,${invalidHeader}`,
      `data:image/png;base64,${'!'.repeat(32)}`,
    ];

    await Promise.all(
      dataUrls.map(dataUrl => {
        const tabsApi: BrowserTabsApi = {
          captureTab: () => dataUrl,
          query: () => [],
        };

        return expect(
          getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })
        ).resolves.toMatchObject({
          ok: true,
          value: { height: 0, width: 0 },
        });
      })
    );
  });

  it('captures the tab itself when the browser can, without activating any tab', async () => {
    const calls: unknown[] = [];
    const pngDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
    const tabsApi: BrowserTabsApi = {
      captureTab: (tabId, options) => {
        calls.push({ name: 'captureTab', options, tabId });
        return pngDataUrl;
      },
      captureVisibleTab: () => {
        calls.push({ name: 'captureVisibleTab' });
        return pngDataUrl;
      },
      get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/', windowId: 3 }),
      query: () => [{ id: 1, title: 'Active', url: 'https://kilo.ai/', windowId: 3 }],
      update: tabId => {
        calls.push({ name: 'update', tabId });
        return { id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 };
      },
    };

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).resolves.toStrictEqual({
      ok: true,
      value: {
        dataUrl: pngDataUrl,
        devicePixelRatio: 1,
        height: 1,
        mediaType: 'image/png',
        width: 1,
      },
    });
    expect(calls).toStrictEqual([
      { name: 'captureTab', options: { format: 'png', scale: 1 }, tabId: 7 },
    ]);
  });

  it('refuses to capture when another tab is active at capture time', async () => {
    const tabsApi: BrowserTabsApi = {
      captureVisibleTab: () => restoreFailingPngDataUrl,
      get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/', windowId: 3 }),
      // A competing switch keeps tab 9 active; the requested tab 7 never becomes active.
      query: () => [{ id: 9, title: 'Intruder', url: 'https://evil.example/', windowId: 3 }],
      update: tabId => ({ id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 }),
    };

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).resolves.toStrictEqual({
      error: 'The selected tab was not active at capture time.',
      ok: false,
    });
  });

  it('refuses to capture when the active tab changes during capture', async () => {
    let activeTabId = 1;
    const tabsApi: BrowserTabsApi = {
      captureVisibleTab: () => {
        activeTabId = 9;
        return restoreFailingPngDataUrl;
      },
      get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/', windowId: 3 }),
      query: () => [{ id: activeTabId, title: 'Active', url: 'https://kilo.ai/', windowId: 3 }],
      update: tabId => {
        activeTabId = tabId;
        return { id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 };
      },
    };

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).resolves.toStrictEqual({
      error: 'The selected tab was not active at capture time.',
      ok: false,
    });
  });

  it('refuses to capture when another tab activates and returns to the target during capture', async () => {
    let activeTabId = 1;
    let listener: ((activeInfo: BrowserTabActivatedInfo) => void) | null = null;
    let listenerRemoved = false;
    const activated = {
      addListener(next: (activeInfo: BrowserTabActivatedInfo) => void) {
        expect(this).toBe(activated);
        listener = next;
      },
      removeListener(next: (activeInfo: BrowserTabActivatedInfo) => void) {
        expect(this).toBe(activated);
        expect(next).toBe(listener);
        listenerRemoved = true;
      },
    };
    const tabsApi: BrowserTabsApi = {
      captureVisibleTab: () => {
        listener?.({ tabId: 9, windowId: 3 });
        listener?.({ tabId: 7, windowId: 3 });
        return restoreFailingPngDataUrl;
      },
      get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/', windowId: 3 }),
      onActivated: activated,
      query: () => [{ id: activeTabId, title: 'Active', url: 'https://kilo.ai/', windowId: 3 }],
      update: tabId => {
        activeTabId = tabId;
        return { id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 };
      },
    };

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).resolves.toStrictEqual({
      error: 'The selected tab was not active at capture time.',
      ok: false,
    });
    expect(listenerRemoved).toBe(true);
  });

  it('ignores activations in unrelated windows during capture', async () => {
    let activeTabId = 1;
    let listener: ((activeInfo: BrowserTabActivatedInfo) => void) | null = null;
    let listenerRemoved = false;
    const tabsApi: BrowserTabsApi = {
      captureVisibleTab: () => {
        listener?.({ tabId: 9, windowId: 4 });
        return restoreFailingPngDataUrl;
      },
      get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/', windowId: 3 }),
      onActivated: {
        addListener: next => {
          listener = next;
        },
        removeListener: () => {
          listenerRemoved = true;
        },
      },
      query: () => [{ id: activeTabId, title: 'Active', url: 'https://kilo.ai/', windowId: 3 }],
      update: tabId => {
        activeTabId = tabId;
        return { id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 };
      },
    };

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).resolves.toMatchObject({
      ok: true,
      value: { dataUrl: restoreFailingPngDataUrl },
    });
    expect(listenerRemoved).toBe(true);
  });

  it('ignores activations in unrelated windows when get omits windowId', async () => {
    let activeTabId = 1;
    let listener: ((activeInfo: BrowserTabActivatedInfo) => void) | null = null;
    let listenerRemoved = false;
    const tabsApi: BrowserTabsApi = {
      captureVisibleTab: () => {
        listener?.({ tabId: 9, windowId: 4 });
        return restoreFailingPngDataUrl;
      },
      get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/' }),
      onActivated: {
        addListener: next => {
          listener = next;
        },
        removeListener: () => {
          listenerRemoved = true;
        },
      },
      query: () => [{ id: activeTabId, title: 'Active', url: 'https://kilo.ai/', windowId: 3 }],
      update: tabId => {
        activeTabId = tabId;
        return { id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 };
      },
    };

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).resolves.toMatchObject({
      ok: true,
      value: { dataUrl: restoreFailingPngDataUrl },
    });
    expect(listenerRemoved).toBe(true);
  });

  it('ignores activations in unrelated windows before the first active-tab lookup', async () => {
    let activeTabId = 1;
    let listener: ((activeInfo: BrowserTabActivatedInfo) => void) | null = null;
    let listenerRemoved = false;
    const tabsApi: BrowserTabsApi = {
      captureVisibleTab: () => restoreFailingPngDataUrl,
      get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/', windowId: 3 }),
      onActivated: {
        addListener: next => {
          listener = next;
        },
        removeListener: () => {
          listenerRemoved = true;
        },
      },
      query: () => {
        listener?.({ tabId: 9, windowId: 4 });
        return [{ id: activeTabId, title: 'Active', url: 'https://kilo.ai/', windowId: 3 }];
      },
      update: tabId => {
        activeTabId = tabId;
        return { id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 };
      },
    };

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).resolves.toMatchObject({
      ok: true,
      value: { dataUrl: restoreFailingPngDataUrl },
    });
    expect(listenerRemoved).toBe(true);
  });

  it('ignores activation of the target tab during capture', async () => {
    let activeTabId = 1;
    let listener: ((activeInfo: BrowserTabActivatedInfo) => void) | null = null;
    let listenerRemoved = false;
    const tabsApi: BrowserTabsApi = {
      captureVisibleTab: () => {
        listener?.({ tabId: 7, windowId: 3 });
        return restoreFailingPngDataUrl;
      },
      get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/', windowId: 3 }),
      onActivated: {
        addListener: next => {
          listener = next;
        },
        removeListener: () => {
          listenerRemoved = true;
        },
      },
      query: () => [{ id: activeTabId, title: 'Active', url: 'https://kilo.ai/', windowId: 3 }],
      update: tabId => {
        activeTabId = tabId;
        return { id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 };
      },
    };

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).resolves.toMatchObject({
      ok: true,
      value: { dataUrl: restoreFailingPngDataUrl },
    });
    expect(listenerRemoved).toBe(true);
  });

  it('does not remove the activated listener when activating the target tab fails', async () => {
    let removeCalls = 0;
    const tabsApi: BrowserTabsApi = {
      captureVisibleTab: () => restoreFailingPngDataUrl,
      get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/', windowId: 3 }),
      onActivated: {
        addListener: () => {},
        removeListener: () => {
          removeCalls += 1;
        },
      },
      query: () => [{ id: 1, title: 'Active', url: 'https://kilo.ai/', windowId: 3 }],
      update: () => {
        throw new Error('activation failed');
      },
    };

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).rejects.toThrow(
      'activation failed'
    );
    expect(removeCalls).toBe(0);
  });

  it('removes the activated listener when capture rejects', async () => {
    let listener: ((activeInfo: BrowserTabActivatedInfo) => void) | null = null;
    let listenerRemoved = false;
    const tabsApi: BrowserTabsApi = {
      captureVisibleTab: () => Promise.reject(new Error('capture failed')),
      get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/', windowId: 3 }),
      onActivated: {
        addListener: next => {
          listener = next;
        },
        removeListener: next => {
          expect(next).toBe(listener);
          listenerRemoved = true;
        },
      },
      query: () => [{ id: 7, title: 'Active', url: 'https://kilo.ai/', windowId: 3 }],
      update: tabId => ({ id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 }),
    };

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).rejects.toThrow(
      'capture failed'
    );
    expect(listenerRemoved).toBe(true);
  });

  it('pins capture and verification to the active tab window when get omits windowId', async () => {
    let activeTabId = 1;
    const captureWindowIds: (number | undefined)[] = [];
    const queryInfos: unknown[] = [];
    const tabsApi: BrowserTabsApi = {
      captureVisibleTab: windowId => {
        captureWindowIds.push(windowId);
        return restoreFailingPngDataUrl;
      },
      get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/' }),
      query: queryInfo => {
        queryInfos.push(queryInfo);
        return [{ id: activeTabId, title: 'Active', url: 'https://kilo.ai/', windowId: 3 }];
      },
      update: tabId => {
        activeTabId = tabId;
        return { id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 };
      },
    };

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).resolves.toMatchObject({
      ok: true,
      value: { dataUrl: restoreFailingPngDataUrl },
    });
    expect(captureWindowIds).toStrictEqual([3]);
    expect(queryInfos).toStrictEqual([
      { active: true, currentWindow: true },
      { active: true, currentWindow: true },
      { active: true, windowId: 3 },
    ]);
  });

  it('returns the screenshot even when restoring the previous tab fails', async () => {
    const tabsApi = createRestoreFailingTabsApi();

    await expect(getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi })).resolves.toStrictEqual({
      ok: true,
      value: {
        dataUrl: restoreFailingPngDataUrl,
        devicePixelRatio: 1,
        height: 1,
        mediaType: 'image/png',
        width: 1,
      },
    });
  });

  it('serializes concurrent captures so they cannot interleave', async () => {
    const events: string[] = [];
    const captureStarted = Promise.withResolvers<void>();
    const firstCaptureReleased = Promise.withResolvers<void>();
    const createApi = (label: string, onCapture?: () => Promise<void>): BrowserTabsApi => {
      let activeTabId = 1;

      return {
        captureVisibleTab: async () => {
          events.push(`capture:${label}`);
          await onCapture?.();
          return restoreFailingPngDataUrl;
        },
        get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/', windowId: 3 }),
        query: () => [{ id: activeTabId, title: 'Active', url: 'https://kilo.ai/', windowId: 3 }],
        update: tabId => {
          events.push(`update:${label}:${tabId}`);
          activeTabId = tabId;
          return { id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 };
        },
      };
    };

    const first = getViewportScreenshotWithTabsApi({
      tabId: 7,
      tabsApi: createApi('A', async () => {
        captureStarted.resolve();
        await firstCaptureReleased.promise;
      }),
    });
    const second = getViewportScreenshotWithTabsApi({ tabId: 8, tabsApi: createApi('B') });

    await captureStarted.promise;
    expect(events).toStrictEqual(['update:A:7', 'capture:A']);

    firstCaptureReleased.resolve();
    await Promise.all([first, second]);

    // A fully finishes (capture + restore) before B touches its tab.
    expect(events).toStrictEqual([
      'update:A:7',
      'capture:A',
      'update:A:1',
      'update:B:8',
      'capture:B',
      'update:B:1',
    ]);
  });

  it('does not poison queued captures after a capture fails', async () => {
    let activeTabId = 1;
    const captureVisibleTab = vi
      .fn()
      .mockRejectedValueOnce(new Error('capture failed'))
      .mockResolvedValueOnce(restoreFailingPngDataUrl);
    const tabsApi: BrowserTabsApi = {
      captureVisibleTab,
      get: tabId => ({ id: tabId, title: 'Target', url: 'https://example.com/', windowId: 3 }),
      query: () => [{ id: activeTabId, title: 'Active', url: 'https://kilo.ai/', windowId: 3 }],
      update: tabId => {
        activeTabId = tabId;
        return { id: tabId, title: 'Tab', url: 'https://example.com/', windowId: 3 };
      },
    };

    const first = getViewportScreenshotWithTabsApi({ tabId: 7, tabsApi });
    const second = getViewportScreenshotWithTabsApi({ tabId: 8, tabsApi });

    await expect(first).rejects.toThrow('capture failed');
    await expect(second).resolves.toMatchObject({
      ok: true,
      value: { dataUrl: restoreFailingPngDataUrl },
    });
    expect(captureVisibleTab).toHaveBeenCalledTimes(2);
  });

  it('returns an empty tool list when the WebMCP API is absent', async () => {
    setModelContext(undefined);

    await expect(
      discoverWebMcpToolsInTab({
        scriptingApi: createWebMcpScriptingApi({ documentId: 'doc-1' }),
        tabId: 7,
      })
    ).resolves.toStrictEqual({ ok: true, value: { documentId: 'doc-1', tools: [] } });
  });

  it('reports an invalid result when the page returns a malformed tool descriptor array', async () => {
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => [
        {
          documentId: 'doc-1',
          result: [{ description: 'D', name: 42, origin: 'https://example.com' }],
        },
      ],
    };

    await expect(
      discoverWebMcpToolsInTab({
        scriptingApi,
        tabId: 7,
      })
    ).resolves.toStrictEqual({
      error: 'WebMCP discovery returned an invalid result.',
      ok: false,
    });
  });

  it('returns an empty tool list when the browser reports no document ID', async () => {
    setModelContext({
      getTools: () =>
        resolved([
          {
            description: 'D',
            inputSchema: '{}',
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ]),
    });

    await expect(
      discoverWebMcpToolsInTab({ scriptingApi: createWebMcpScriptingApi(), tabId: 7 })
    ).resolves.toStrictEqual({ ok: true, value: { documentId: '', tools: [] } });
  });

  it('reports the verified tab origin when it is stable across discovery', async () => {
    setModelContext({
      getTools: () =>
        resolved([
          {
            description: 'Double',
            inputSchema: '{}',
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ]),
    });
    const { origin } = document.location;
    const tabsApi: BrowserTabsApi = {
      get: tabId => ({ id: tabId, title: 'Example', url: `${origin}/page` }),
      query: () => [],
    };

    await expect(
      discoverWebMcpToolsInTab({
        scriptingApi: createWebMcpScriptingApi({ documentId: 'doc-1' }),
        tabId: 7,
        tabsApi,
      })
    ).resolves.toMatchObject({ ok: true, value: { tabOrigin: origin } });
  });

  it('omits the tab origin when the injected document origin differs from the tab URL', async () => {
    setModelContext({
      getTools: () =>
        resolved([
          {
            description: 'Double',
            inputSchema: '{}',
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ]),
    });
    const tabsApi: BrowserTabsApi = {
      get: tabId => ({
        id: tabId,
        title: 'Navigation',
        url: 'https://bank.example.com/account',
      }),
      query: () => [],
    };

    await expect(
      discoverWebMcpToolsInTab({
        scriptingApi: createWebMcpScriptingApi({ documentId: 'doc-1' }),
        tabId: 7,
        tabsApi,
      })
    ).resolves.toStrictEqual({
      ok: true,
      value: {
        documentId: 'doc-1',
        tools: [
          {
            description: 'Double',
            inputSchema: '{}',
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ],
      },
    });
  });

  it('omits the tab origin when a document says another origin under an unchanged tab URL', async () => {
    const tabsApi: BrowserTabsApi = {
      get: tabId => ({ id: tabId, title: 'Example', url: 'https://example.com/page' }),
      query: () => [],
    };
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => [
        {
          documentId: 'doc-1',
          result: { origin: 'https://bank.example.com', tools: [] },
        },
      ],
    };

    await expect(
      discoverWebMcpToolsInTab({
        scriptingApi,
        tabId: 7,
        tabsApi,
      })
    ).resolves.toStrictEqual({
      ok: true,
      value: { documentId: 'doc-1', tools: [] },
    });
  });

  it('omits the tab origin when the injected document reports an opaque origin', async () => {
    const tabsApi: BrowserTabsApi = {
      get: tabId => ({ id: tabId, title: 'Example', url: 'https://example.com/page' }),
      query: () => [],
    };
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => [
        {
          documentId: 'doc-1',
          result: { origin: 'null', tools: [] },
        },
      ],
    };

    await expect(
      discoverWebMcpToolsInTab({
        scriptingApi,
        tabId: 7,
        tabsApi,
      })
    ).resolves.toStrictEqual({
      ok: true,
      value: { documentId: 'doc-1', tools: [] },
    });
  });

  it('copies only name, title, description, origin, and inputSchema from each tool', async () => {
    setModelContext({
      getTools: () =>
        resolved([
          {
            description: 'Doubles a number',
            extra: 'ignored',
            inputSchema: '{"type":"object"}',
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
            window: { id: 'w-1' },
          },
        ]),
    });

    await expect(
      discoverWebMcpToolsInTab({
        scriptingApi: createWebMcpScriptingApi({ documentId: 'doc-1' }),
        tabId: 7,
      })
    ).resolves.toStrictEqual({
      ok: true,
      value: {
        documentId: 'doc-1',
        tools: [
          {
            description: 'Doubles a number',
            inputSchema: '{"type":"object"}',
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ],
      },
    });
  });

  it('passes a JSON schema string and a structured schema object through verbatim', async () => {
    const structuredSchema = { properties: { value: { type: 'number' } }, type: 'object' };
    setModelContext({
      getTools: () =>
        resolved([
          {
            description: 'String schema',
            inputSchema: '{"type":"object"}',
            name: 'stringSchema',
            origin: 'https://a.example',
            title: 'String',
          },
          {
            description: 'Object schema',
            inputSchema: structuredSchema,
            name: 'objectSchema',
            origin: 'https://b.example',
            title: 'Object',
          },
        ]),
    });

    await expect(
      discoverWebMcpToolsInTab({
        scriptingApi: createWebMcpScriptingApi({ documentId: 'doc-1' }),
        tabId: 7,
      })
    ).resolves.toStrictEqual({
      ok: true,
      value: {
        documentId: 'doc-1',
        tools: [
          {
            description: 'String schema',
            inputSchema: '{"type":"object"}',
            name: 'stringSchema',
            origin: 'https://a.example',
            title: 'String',
          },
          {
            description: 'Object schema',
            inputSchema: structuredSchema,
            name: 'objectSchema',
            origin: 'https://b.example',
            title: 'Object',
          },
        ],
      },
    });
  });

  it('executes a tool and returns its JSON string result', async () => {
    const executeTool = (tool: unknown, args: unknown): Promise<string> => {
      expect(tool).toMatchObject({ name: 'double' });
      // Chromium 158 requires executeTool's second parameter to be an object;
      // The injected function parses the JSON arguments text before the call.
      expect(args).toStrictEqual({ value: 21 });
      return resolved('{"doubled":42}');
    };
    setModelContext({
      executeTool,
      getTools: () =>
        resolved([
          {
            description: 'D',
            inputSchema: '{}',
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ]),
    });

    await expect(
      executeWebMcpToolInTab({
        arguments: '{"value":21}',
        definitionSignature: webMcpDefinitionSignature({
          description: 'D',
          inputSchema: '{}',
          name: 'double',
          origin: 'https://example.com',
          title: 'Double',
        }),
        documentId: 'doc-1',
        scriptingApi: createWebMcpScriptingApi(),
        tabId: 7,
        toolName: 'double',
      })
    ).resolves.toStrictEqual({ ok: true, value: '{"doubled":42}' });
  });

  it('executes a tool in the MAIN world targeting the reported document', async () => {
    const calls: Parameters<BrowserScriptingApi['executeScript']>[0][] = [];
    setModelContext({
      executeTool: () => resolved('{"ok":true}'),
      getTools: () =>
        resolved([
          {
            description: 'D',
            inputSchema: '{}',
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ]),
    });
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async details => {
        calls.push(details);
        return [{ result: await details.func(...details.args) }];
      },
    };

    await expect(
      executeWebMcpToolInTab({
        arguments: '{}',
        definitionSignature: webMcpDefinitionSignature({
          description: 'D',
          inputSchema: '{}',
          name: 'double',
          origin: 'https://example.com',
          title: 'Double',
        }),
        documentId: 'doc-1',
        scriptingApi,
        tabId: 7,
        toolName: 'double',
      })
    ).resolves.toStrictEqual({ ok: true, value: '{"ok":true}' });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.world).toBe('MAIN');
    expect(calls[0]?.target).toStrictEqual({ documentIds: ['doc-1'], tabId: 7 });
  });

  it('returns a null execution result as a success', async () => {
    setModelContext({
      executeTool: () => resolved(null),
      getTools: () =>
        resolved([
          {
            description: 'N',
            inputSchema: '{}',
            name: 'navigate',
            origin: 'https://example.com',
            title: 'Navigate',
          },
        ]),
    });

    await expect(
      executeWebMcpToolInTab({
        arguments: '{}',
        definitionSignature: webMcpDefinitionSignature({
          description: 'N',
          inputSchema: '{}',
          name: 'navigate',
          origin: 'https://example.com',
          title: 'Navigate',
        }),
        documentId: 'doc-1',
        scriptingApi: createWebMcpScriptingApi(),
        tabId: 7,
        toolName: 'navigate',
      })
    ).resolves.toStrictEqual({ ok: true, value: null });
  });

  it('returns a browser rejection as an error result', async () => {
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => [{ error: { message: 'Tool not found' } }],
    };

    await expect(
      executeWebMcpToolInTab({
        arguments: '{}',
        definitionSignature: 'stale',
        documentId: 'doc-1',
        scriptingApi,
        tabId: 7,
        toolName: 'missing',
      })
    ).resolves.toStrictEqual({ error: 'WebMCP tool execution failed: Tool not found', ok: false });
  });

  it('requires a non-empty expectedOrigin on eval tab requests', () => {
    const base = {
      caller: { kind: 'workflow', runId: 'run-1' },
      code: 'return 1;',
      tabId: 7,
      type: 'kilo.tabs.eval',
    };

    expect(isTabDebuggerRequest({ ...base, expectedOrigin: 'https://example.com' })).toBe(true);
    expect(isTabDebuggerRequest(base)).toBe(false);
    expect(isTabDebuggerRequest({ ...base, expectedOrigin: '' })).toBe(false);
  });

  it('accepts the WebMCP discover and execute request shapes', () => {
    expect(isTabDebuggerRequest({ tabId: 7, type: WEB_MCP_DISCOVER_MESSAGE })).toBe(true);
    expect(
      isTabDebuggerRequest({
        arguments: '{}',
        definitionSignature: '["double","Double","D","https://example.com",{}]',
        documentId: 'doc-1',
        tabId: 7,
        toolName: 'double',
        type: WEB_MCP_EXECUTE_MESSAGE,
      })
    ).toBe(true);
  });

  it('accepts the WebMCP discover and execute response shapes', () => {
    expect(
      isTabDebuggerResponse({
        ok: true,
        result: { ok: true, value: { documentId: 'doc-1', tools: [] } },
        type: WEB_MCP_DISCOVER_MESSAGE,
      })
    ).toBe(true);
    expect(
      isTabDebuggerResponse({
        ok: true,
        result: { ok: true, value: '{"doubled":42}' },
        type: WEB_MCP_EXECUTE_MESSAGE,
      })
    ).toBe(true);
  });

  it('accepts the browser tool request and response shapes', () => {
    expect(
      isTabDebuggerRequest({
        arguments: { element: 'e5' },
        caller: { kind: 'workflow', runId: 'run-1' },
        tabId: 7,
        tool: 'kilo_browser_snapshot',
        type: BROWSER_TOOL_MESSAGE,
      })
    ).toBe(true);
    // A panel carries its mode, so a modal state never names a tool safe mode lacks.
    expect(
      isTabDebuggerRequest({
        arguments: { element: 'e5' },
        caller: { conversationId: 'conversation-1', kind: 'panel', panelId: 'panel-1' },
        safeMode: true,
        tabId: 7,
        tool: 'kilo_browser_snapshot',
        type: BROWSER_TOOL_MESSAGE,
      })
    ).toBe(true);
    expect(
      isTabDebuggerResponse({
        ok: true,
        result: { ok: true, value: { snapshot: 'page' } },
        type: BROWSER_TOOL_MESSAGE,
      })
    ).toBe(true);
    expect(
      isTabDebuggerResponse({
        ok: true,
        takeOver: { holderKind: 'agent', sessionTitle: 'Kilo CLI session X', tabId: 7 },
        type: BROWSER_TOOL_MESSAGE,
      })
    ).toBe(true);
    expect(isTabDebuggerResponse({ error: TAB_NOT_INSPECTABLE_ERROR, ok: false })).toBe(true);
  });

  it('accepts browser tool responses with valid optional fields', () => {
    expect(
      isTabDebuggerResponse({
        ok: true,
        permission: { items: [], stepToken: 'step-1' },
        result: { ok: true, value: { snapshot: 'page' } },
        type: BROWSER_TOOL_MESSAGE,
        withheldFrames: ['https://frame.example/'],
      })
    ).toBe(true);
    expect(
      isTabDebuggerResponse({
        ok: true,
        originChanged: { from: 'https://a.example/', to: 'https://b.example/' },
        result: { ok: true, value: { snapshot: 'page' } },
        type: BROWSER_TOOL_MESSAGE,
      })
    ).toBe(true);
  });

  it('rejects browser tool responses with malformed optional fields', () => {
    expect(
      isTabDebuggerResponse({
        ok: true,
        permission: 'admin',
        result: { ok: true, value: null },
        type: BROWSER_TOOL_MESSAGE,
      })
    ).toBe(false);
    expect(
      isTabDebuggerResponse({
        ok: true,
        result: { ok: true, value: null },
        type: BROWSER_TOOL_MESSAGE,
        withheldFrames: 'https://frame.example/',
      })
    ).toBe(false);
  });

  it('rejects a browser tool request without a tool name, arguments or caller', () => {
    expect(
      isTabDebuggerRequest({
        arguments: {},
        caller: { kind: 'workflow', runId: 'run-1' },
        tabId: 7,
        tool: 5,
        type: BROWSER_TOOL_MESSAGE,
      })
    ).toBe(false);
    expect(
      isTabDebuggerRequest({
        arguments: '{}',
        caller: { kind: 'workflow', runId: 'run-1' },
        tabId: 7,
        tool: 'kilo_browser_snapshot',
        type: BROWSER_TOOL_MESSAGE,
      })
    ).toBe(false);
    expect(
      isTabDebuggerRequest({
        arguments: {},
        tabId: 7,
        tool: 'kilo_browser_snapshot',
        type: BROWSER_TOOL_MESSAGE,
      })
    ).toBe(false);
  });

  it('accepts the claim request and response shapes', () => {
    expect(
      isTabDebuggerRequest({
        caller: { kind: 'workflow', runId: 'run-1' },
        from: { conversationId: 'conversation-1', kind: 'panel', panelId: 'panel-1' },
        tabId: 7,
        type: CLAIM_TAB_MESSAGE,
      })
    ).toBe(true);
    // A run started outside a turn hands over nothing.
    expect(
      isTabDebuggerRequest({
        caller: { kind: 'workflow', runId: 'run-1' },
        tabId: 7,
        type: CLAIM_TAB_MESSAGE,
      })
    ).toBe(true);
    expect(isTabDebuggerResponse({ granted: true, ok: true, type: CLAIM_TAB_MESSAGE })).toBe(true);
    // The schema validates caller shape only: which caller may hand a lease over is the runtime's rule.
    expect(
      isTabDebuggerRequest({
        caller: { kind: 'workflow', runId: 'run-1' },
        from: { kind: 'workflow', runId: 'run-2' },
        tabId: 7,
        type: CLAIM_TAB_MESSAGE,
      })
    ).toBe(true);
  });

  it('rejects the removed legacy snapshot and viewport screenshot message shapes', () => {
    expect(isTabDebuggerRequest({ tabId: 7, type: 'kilo.tabs.snapshot' })).toBe(false);
    expect(
      isTabDebuggerRequest({
        query: 'x',
        tabId: 7,
        textStart: 0,
        timeoutMs: 100,
        type: 'kilo.tabs.snapshot',
      })
    ).toBe(false);
    expect(isTabDebuggerRequest({ tabId: 7, type: 'kilo.tabs.viewportScreenshot' })).toBe(false);
    expect(
      isTabDebuggerResponse({
        ok: true,
        result: { ok: true, value: null },
        type: 'kilo.tabs.snapshot',
      })
    ).toBe(false);
    expect(
      isTabDebuggerResponse({
        ok: true,
        result: { ok: true, value: null },
        type: 'kilo.tabs.viewportScreenshot',
      })
    ).toBe(false);
  });

  it('reports a browser-internal tab as not inspectable', async () => {
    const tabsApi: BrowserTabsApi = {
      get: () => ({ id: 2, title: 'Settings', url: 'chrome://settings' }),
      query: () => [],
    };

    await expect(getInspectableTab({ tabId: 2, tabsApi })).resolves.toStrictEqual({
      error: TAB_NOT_INSPECTABLE_ERROR,
      ok: false,
    });
    expect(isInspectablePageUrl('chrome://settings')).toBe(false);
    expect(isInspectablePageUrl('moz-extension://id/panel.html')).toBe(false);
  });

  it('resolves an ordinary page tab as inspectable', async () => {
    const tabsApi: BrowserTabsApi = {
      get: () => ({ id: 7, title: 'Kilo', url: 'https://app.kilo.ai/' }),
      query: () => [],
    };

    await expect(getInspectableTab({ tabId: 7, tabsApi })).resolves.toStrictEqual({
      ok: true,
      tab: { id: 7, title: 'Kilo', url: 'https://app.kilo.ai/' },
    });
    expect(isInspectablePageUrl('https://app.kilo.ai/')).toBe(true);
  });

  it('reports a missing tab as not inspectable', async () => {
    const tabsApi: BrowserTabsApi = {
      get: () => {
        throw new Error('No tab with id: 9');
      },
      query: () => [],
    };

    await expect(getInspectableTab({ tabId: 9, tabsApi })).resolves.toStrictEqual({
      error: TAB_NOT_INSPECTABLE_ERROR,
      ok: false,
    });
  });

  it('passes the definition signature into the injected execute function', async () => {
    const calls: Parameters<BrowserScriptingApi['executeScript']>[0][] = [];
    setModelContext({
      executeTool: () => resolved('{"ok":true}'),
      getTools: () =>
        resolved([
          {
            description: 'D',
            inputSchema: '{}',
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ]),
    });
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async details => {
        calls.push(details);
        return [{ result: await details.func(...details.args) }];
      },
    };
    const signature = webMcpDefinitionSignature({
      description: 'D',
      inputSchema: '{}',
      name: 'double',
      origin: 'https://example.com',
      title: 'Double',
    });

    await expect(
      executeWebMcpToolInTab({
        arguments: '{}',
        definitionSignature: signature,
        documentId: 'doc-1',
        scriptingApi,
        tabId: 7,
        toolName: 'double',
      })
    ).resolves.toStrictEqual({ ok: true, value: '{"ok":true}' });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toStrictEqual(['double', '{}', signature]);
  });

  it('executes a tool when the definition signature matches', async () => {
    setModelContext({
      executeTool: () => resolved('{"doubled":42}'),
      getTools: () =>
        resolved([
          {
            description: 'D',
            inputSchema: '{"type":"object"}',
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ]),
    });

    await expect(
      executeWebMcpToolInTab({
        arguments: '{}',
        definitionSignature: webMcpDefinitionSignature({
          description: 'D',
          inputSchema: '{"type":"object"}',
          name: 'double',
          origin: 'https://example.com',
          title: 'Double',
        }),
        documentId: 'doc-1',
        scriptingApi: createWebMcpScriptingApi(),
        tabId: 7,
        toolName: 'double',
      })
    ).resolves.toStrictEqual({ ok: true, value: '{"doubled":42}' });
  });

  it('returns a stale-tool error when the definition signature changed', async () => {
    setModelContext({
      executeTool: () => resolved('{"ok":true}'),
      getTools: () =>
        resolved([
          {
            description: 'D',
            inputSchema: '{}',
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ]),
    });
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async details => {
        try {
          return [{ result: await details.func(...details.args) }];
        } catch (error) {
          return [{ error }];
        }
      },
    };

    await expect(
      executeWebMcpToolInTab({
        arguments: '{}',
        definitionSignature: '["double","Double","D","https://example.com",{"type":"object"}]',
        documentId: 'doc-1',
        scriptingApi,
        tabId: 7,
        toolName: 'double',
      })
    ).resolves.toStrictEqual({
      error: 'WebMCP tool "double" changed; refresh the page tools.',
      ok: false,
    });
  });

  it('reports an error when the page returns no execution result', async () => {
    // Chrome reports a throw inside injected code as a null result with no error, so a missing envelope must fail.
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => [{ result: null }],
    };

    await expect(
      executeWebMcpToolInTab({
        arguments: '{}',
        definitionSignature: 'sig',
        documentId: 'doc-1',
        scriptingApi,
        tabId: 7,
        toolName: 'double',
      })
    ).resolves.toStrictEqual({
      error: 'WebMCP tool execution failed: the page returned no result.',
      ok: false,
    });
  });

  it('executes a tool whose schema keys arrive in a different order', async () => {
    // Extension messaging reorders object keys, so the page-side rebuild must not depend on JSON key order.
    setModelContext({
      executeTool: () => resolved('{"doubled":42}'),
      getTools: () =>
        resolved([
          {
            description: 'D',
            inputSchema: { properties: { value: { type: 'number' } }, type: 'object' },
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ]),
    });

    await expect(
      executeWebMcpToolInTab({
        arguments: '{}',
        definitionSignature:
          '["double","Double","D","https://example.com",{"properties":{"value":{"type":"number"}},"type":"object"}]',
        documentId: 'doc-1',
        scriptingApi: createWebMcpScriptingApi(),
        tabId: 7,
        toolName: 'double',
      })
    ).resolves.toStrictEqual({ ok: true, value: '{"doubled":42}' });
  });
});
