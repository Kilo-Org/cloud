/* eslint-disable import/max-dependencies, max-classes-per-file, max-lines, require-await, typescript-eslint/require-await, unicorn/no-useless-undefined, vitest/no-conditional-in-test -- Fake browser-tool session returns verbatim responses for assertions, the screenshot probe fakes branch on the probe request kind and model browser globals with classes, and the coverage test inspects every handler family's tool names. */
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { BROWSER_TOOL_CONTRACT } from './browser-tool-contract';
import { INTERACT_BROWSER_TOOL_NAMES } from './browser-tool-interact-actions';
import { PAGE_BROWSER_TOOL_NAMES } from './browser-tool-page-actions';
import { READ_BROWSER_TOOL_NAMES } from './browser-tool-read-actions';
import {
  BROWSER_TOOL_HANDLERS,
  assertBrowserToolHandlerCoverage,
  getBrowserToolHandlerCoverage,
  runKiloBrowserTool,
} from './browser-tool-dispatch';
import type { BrowserToolDispatchSession } from './browser-tool-dispatch';
import { createBrowserToolSession } from './browser-tool-session';
import type { BrowserToolCallResult, BrowserToolCallScope } from './browser-tool-session';
import type { AgentFrameInventory } from './browser-agent-frames';
import type { BrowserScriptingApi, BrowserTabsApi } from './tab-debugger';
import type { BrowserToolPageTabsApi } from './browser-tool-page-actions';
import { AGENT_TAB_OUTSIDE_GROUP_ERROR } from './browser-agent-checks';
import type { IsolatedAgentProbe } from './browser-agent-isolated-probe';

interface FakeSession extends BrowserToolDispatchSession {
  readonly commands: string[];
}

const createFakeSession = (unavailableError?: string): FakeSession => {
  const commands: string[] = [];

  return {
    attach: async () => {},
    backend: 'debugger',
    callTool: async (): Promise<BrowserToolCallResult> => ({ ok: true, value: undefined }),
    captureViewportImage: async () => undefined,
    commands,
    consoleMessages: () => [],
    dispose: async () => {},
    getToolUnavailableError: () => unavailableError,
    networkRequestsSinceLoad: () => [],
    registerRefs: () => {},
    resolveTarget: vi.fn(async () => undefined),
    send: async method => {
      commands.push(method);

      return {};
    },
    takeDialog: () => undefined,
  };
};

interface FakeScriptingSession extends BrowserToolDispatchSession {
  readonly commands: string[];
  readonly scopes: (BrowserToolCallScope | undefined)[];
  readonly toolCalls: { args: Record<string, unknown> | undefined; tool: string }[];
}

/**
 * A session whose factory selected the scripting backend (Firefox): `send`
 * throws the way `browser-tool-session.ts` does without `debuggerApi`, so only
 * `callTool` can run a tool.
 */
const createScriptingFakeSession = (
  callToolResult?: BrowserToolCallResult,
  unavailableError?: string
): FakeScriptingSession => {
  const commands: string[] = [];
  const scopes: (BrowserToolCallScope | undefined)[] = [];
  const toolCalls: { args: Record<string, unknown> | undefined; tool: string }[] = [];

  return {
    attach: async () => {},
    backend: 'scripting',
    callTool: async (tool, args, scope): Promise<BrowserToolCallResult> => {
      scopes.push(scope);
      toolCalls.push({ args, tool });

      return callToolResult ?? { ok: true, value: undefined };
    },
    captureViewportImage: async () => undefined,
    commands,
    consoleMessages: () => [],
    dispose: async () => {},
    getToolUnavailableError: () => unavailableError,
    networkRequestsSinceLoad: () => [],
    registerRefs: () => {},
    resolveTarget: vi.fn(async () => undefined),
    scopes,
    send: async () => {
      commands.push('send');

      throw new Error(
        'send is not available in Firefox: this browser exposes no debugger protocol. Use session.callTool for the browser tools.'
      );
    },
    takeDialog: () => undefined,
    toolCalls,
  };
};

describe('browser tool dispatch coverage', () => {
  it('covers every contract entry with a handler and no handler without a contract entry', () => {
    expect(BROWSER_TOOL_CONTRACT).toHaveLength(26);
    expect(Object.keys(BROWSER_TOOL_HANDLERS)).toHaveLength(BROWSER_TOOL_CONTRACT.length);

    const coverage = getBrowserToolHandlerCoverage();

    expect(coverage.contractToolsWithoutHandler).toStrictEqual([]);
    expect(coverage.handlersWithoutContract).toStrictEqual([]);

    expect(() => {
      assertBrowserToolHandlerCoverage();
    }).not.toThrow();
  });

  it('keeps the read, interact, and page tool families pairwise disjoint', () => {
    const families = [
      READ_BROWSER_TOOL_NAMES,
      INTERACT_BROWSER_TOOL_NAMES,
      PAGE_BROWSER_TOOL_NAMES,
    ];
    const combined = families.flat();

    expect(new Set(combined).size).toBe(combined.length);
    expect(combined).toHaveLength(BROWSER_TOOL_CONTRACT.length);
    const readOnlyContractNames = BROWSER_TOOL_CONTRACT.filter(entry => entry.readOnly).map(
      entry => entry.name
    );
    expect([...READ_BROWSER_TOOL_NAMES, 'browser_webmcp_list'].toSorted()).toStrictEqual(
      readOnlyContractNames.toSorted()
    );
    expect(READ_BROWSER_TOOL_NAMES).not.toContain('browser_webmcp_list');
    expect(PAGE_BROWSER_TOOL_NAMES).toContain('browser_webmcp_list');
  });

  it('dispatches browser_webmcp_list through the origin-scoped page handler', async () => {
    const session = createFakeSession();
    const webMcpDiscover = vi.fn(async () => ({
      documentId: 'document-1',
      tools: [
        {
          description: 'Visible',
          inputSchema: { properties: {}, type: 'object' },
          name: 'visible',
          origin: 'https://example.com',
          title: 'Visible',
        },
        {
          description: 'Hidden',
          inputSchema: { properties: {}, type: 'object' },
          name: 'hidden',
          origin: 'https://bank.example.com',
          title: 'Hidden',
        },
      ],
    }));

    const result = await runKiloBrowserTool({
      arguments: {},
      options: {
        agentScope: { readableOrigins: ['https://example.com'] },
        tabId: 1,
        webMcpDiscover,
      },
      session,
      toolName: 'kilo_browser_webmcp_list',
    });

    expect(webMcpDiscover).toHaveBeenCalledWith(1);
    expect(result).toStrictEqual({
      ok: true,
      value: {
        tools: [
          {
            description: 'Visible',
            inputSchema: { properties: {}, type: 'object' },
            name: 'visible',
            origin: 'https://example.com',
            title: 'Visible',
          },
        ],
      },
    });
  });
});

describe('runKiloBrowserTool dispatch', () => {
  it('runs a happy call through the family handler with the model-facing kilo_ name', async () => {
    const session = createFakeSession();

    await expect(
      runKiloBrowserTool({
        arguments: { height: 600, width: 800 },
        session,
        toolName: 'kilo_browser_resize',
      })
    ).resolves.toStrictEqual({ ok: true, value: { height: 600, width: 800 } });
    expect(session.commands).toStrictEqual(['Emulation.setDeviceMetricsOverride']);
  });

  it('accepts the upstream browser_ name too', async () => {
    const session = createFakeSession();

    await expect(
      runKiloBrowserTool({
        arguments: { height: 100, width: 200 },
        session,
        toolName: 'browser_resize',
      })
    ).resolves.toStrictEqual({ ok: true, value: { height: 100, width: 200 } });
  });
});

describe('runKiloBrowserTool on the scripting backend', () => {
  it('routes the validated arguments through session.callTool instead of the debugger family handler', async () => {
    const session = createScriptingFakeSession({ ok: true, value: 'Clicked "e1".' });

    await expect(
      runKiloBrowserTool({
        arguments: { target: 'e1' },
        session,
        toolName: 'kilo_browser_click',
      })
    ).resolves.toStrictEqual({ ok: true, value: 'Clicked "e1".' });

    // The family handler's `send` throws on the scripting backend, so it must not run; callTool is the reachable path.
    expect(session.commands).toStrictEqual([]);
    expect(session.toolCalls).toStrictEqual([
      { args: { target: 'e1' }, tool: 'kilo_browser_click' },
    ]);
  });

  it('returns a scripting callTool error verbatim', async () => {
    const session = createScriptingFakeSession({ error: 'The target ref is stale.', ok: false });

    await expect(
      runKiloBrowserTool({ arguments: { target: 'e9' }, session, toolName: 'kilo_browser_click' })
    ).resolves.toStrictEqual({ error: 'The target ref is stale.', ok: false });
    expect(session.commands).toStrictEqual([]);
  });

  it('still validates arguments against the contract before reaching callTool', async () => {
    const session = createScriptingFakeSession({ ok: true, value: 'x' });

    await expect(
      runKiloBrowserTool({
        arguments: { bogus: true },
        session,
        toolName: 'kilo_browser_snapshot',
      })
    ).resolves.toStrictEqual({
      error: 'Invalid arguments for kilo_browser_snapshot: unknown argument "bogus".',
      ok: false,
    });
    expect(session.toolCalls).toStrictEqual([]);
  });

  it('returns the platform gate without touching callTool for a tool Firefox cannot express', async () => {
    const session = createScriptingFakeSession(
      { ok: true, value: 'x' },
      'kilo_browser_console_messages is not available in Firefox: this browser exposes no debugger protocol.'
    );

    await expect(
      runKiloBrowserTool({
        arguments: { level: 'info' },
        session,
        toolName: 'kilo_browser_console_messages',
      })
    ).resolves.toStrictEqual({
      error:
        'kilo_browser_console_messages is not available in Firefox: this browser exposes no debugger protocol.',
      ok: false,
    });
    expect(session.toolCalls).toStrictEqual([]);
  });

  it('passes the agent’s navigate grants into the scripting call scope', async () => {
    const session = createScriptingFakeSession({ ok: true, value: 'Navigated.' });

    await expect(
      runKiloBrowserTool({
        arguments: { url: 'file:///tmp/page.html' },
        options: {
          agentAccess: {
            actOrigins: [],
            navigateOrigins: ['file://'],
            readableOrigins: [],
          },
          agentScope: { readableOrigins: [] },
        },
        session,
        toolName: 'browser_navigate',
      })
    ).resolves.toStrictEqual({ ok: true, value: 'Navigated.' });
    expect(session.scopes[0]?.navigateOrigins).toStrictEqual(['file://']);
  });
});

/** The agent session's own tab (1) and the user's tab (2) behind it in browser order, with every tabs call recorded. */
const createAgentTabs = () => {
  const tabs = [
    { id: 1, title: 'Agent', url: 'https://agent.example.com/' },
    { id: 2, title: 'Bank', url: 'https://bank.example.com/' },
  ];
  const removed: number[] = [];
  const activated: number[] = [];
  const tabsApi: BrowserToolPageTabsApi = {
    get: async tabId => tabs.find(tab => tab.id === tabId) ?? {},
    query: async () => [...tabs],
    remove: async tabId => {
      removed.push(tabId);
    },
    update: async (tabId, properties) => {
      if (properties.active === true) {
        activated.push(tabId);
      }

      return tabs.find(tab => tab.id === tabId) ?? {};
    },
  };
  const options = {
    agentAccess: {
      actOrigins: [],
      groupTabs: [1],
      navigateOrigins: [],
      readableOrigins: ['https://agent.example.com'],
    },
    tabId: 1,
    tabsApi,
  };

  return { activated, options, removed };
};

describe('runKiloBrowserTool tab actions on the scripting backend', () => {
  it('refuses the browser index of the user’s tab for an agent', async () => {
    const session = createScriptingFakeSession();
    const tabs = createAgentTabs();

    // The agent list holds one tab, so index 1 is past it and, in browser order, names the user's first tab.
    await expect(
      runKiloBrowserTool({
        arguments: { action: 'select', index: 1 },
        options: tabs.options,
        session,
        toolName: 'browser_tabs',
      })
    ).resolves.toStrictEqual({ error: AGENT_TAB_OUTSIDE_GROUP_ERROR, ok: false });
    expect(tabs.activated).toStrictEqual([]);
    expect(session.toolCalls).toStrictEqual([]);
  });

  it('refuses the browser index of the user’s tab for close', async () => {
    const session = createScriptingFakeSession();
    const tabs = createAgentTabs();

    await expect(
      runKiloBrowserTool({
        arguments: { action: 'close', index: 1 },
        options: tabs.options,
        session,
        toolName: 'browser_tabs',
      })
    ).resolves.toStrictEqual({ error: AGENT_TAB_OUTSIDE_GROUP_ERROR, ok: false });
    expect(tabs.removed).toStrictEqual([]);
  });

  it('lists only the agent’s own tabs, with no user-tab entries', async () => {
    const session = createScriptingFakeSession();
    const tabs = createAgentTabs();

    await expect(
      runKiloBrowserTool({
        arguments: { action: 'list' },
        options: tabs.options,
        session,
        toolName: 'browser_tabs',
      })
    ).resolves.toStrictEqual({
      ok: true,
      value: '- 0: (current) [Agent](https://agent.example.com/)',
    });
  });

  it('closes only the agent’s own tab for browser_close', async () => {
    const session = createScriptingFakeSession();
    const tabs = createAgentTabs();

    await expect(
      runKiloBrowserTool({
        arguments: {},
        options: tabs.options,
        session,
        toolName: 'browser_close',
      })
    ).resolves.toStrictEqual({ ok: true, value: 'Closed the tab.' });
    expect(tabs.removed).toStrictEqual([1]);
    expect(session.toolCalls).toStrictEqual([]);
  });
});

describe('runKiloBrowserTool screenshots on the scripting backend', () => {
  const capture = {
    ok: true,
    value: { dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGQAAABk', width: 100 },
  } as const;
  const framedProbe: IsolatedAgentProbe = request =>
    Promise.resolve(
      request.kind === 'frame'
        ? [
            {
              frameId: 0,
              result: JSON.stringify({
                origin: 'https://shop.example.com',
                parentFrameId: null,
                url: 'https://shop.example.com/',
              }),
            },
            {
              frameId: 12,
              result: JSON.stringify({
                origin: 'https://pay.example.com',
                parentFrameId: 0,
                url: 'https://pay.example.com/',
              }),
            },
          ]
        : []
    );

  it('hands a panel caller the capture as taken', async () => {
    const session = { ...createScriptingFakeSession(capture), isolatedProbe: framedProbe };

    await expect(
      runKiloBrowserTool({
        arguments: { scale: 'css' },
        session,
        toolName: 'browser_take_screenshot',
      })
    ).resolves.toStrictEqual(capture);
  });

  it('never hands an agent a capture it could not mask', async () => {
    const session = { ...createScriptingFakeSession(capture), isolatedProbe: framedProbe };

    await expect(
      runKiloBrowserTool({
        arguments: { scale: 'css' },
        options: { agentScope: { readableOrigins: [] } },
        session,
        toolName: 'browser_take_screenshot',
      })
    ).resolves.toMatchObject({ ok: false });
  });

  it('reports a masker failure as a tool error instead of rejecting', async () => {
    const throwingCapture: BrowserToolCallResult = {
      ok: true,
      get value(): never {
        throw new Error('masker failed');
      },
    };
    const session = {
      ...createScriptingFakeSession(throwingCapture),
      isolatedProbe: framedProbe,
    };

    await expect(
      runKiloBrowserTool({
        arguments: { scale: 'css' },
        options: { agentScope: { readableOrigins: ['https://shop.example.com'] } },
        session,
        toolName: 'browser_take_screenshot',
      })
    ).resolves.toStrictEqual({ error: 'masker failed', ok: false });
  });

  const SHOP = 'https://shop.example.com';
  const PAY = 'https://pay.example.com';
  const EVIL = 'https://evil.example.com';
  const framePayload = (
    origin: string,
    options: { readonly owners?: readonly number[]; readonly parentFrameId?: number | null } = {}
  ) =>
    JSON.stringify({
      origin,
      owners: options.owners ?? [],
      parentFrameId: options.parentFrameId ?? null,
      url: `${origin}/`,
    });
  const ownerBox = { height: 50, left: 10, top: 10, width: 100 };
  const owner = (frameId: number) => ({
    box: ownerBox,
    contentBox: ownerBox,
    frameId,
    transformed: false,
  });
  const viewport = { height: 100, width: 100 };
  const boxesPayload = (owners: readonly ReturnType<typeof owner>[]) =>
    JSON.stringify({ fields: [], owners, viewport });
  const installMaskGlobals = () => {
    const fillRect = vi.fn();
    const bitmap = { close: vi.fn(), height: 100, width: 100 };
    class FakeOffscreenCanvas {
      readonly height: number;
      readonly width: number;

      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }

      getContext = () => ({ drawImage: vi.fn(), fillRect, fillStyle: '' });
      convertToBlob = () => Promise.resolve(new Blob([new Uint8Array([1])], { type: 'image/png' }));
    }
    class FakeFileReader {
      error: Error | null = null;
      result: string | null = null;
      readonly listeners: Record<string, (() => void)[]> = { abort: [], error: [], load: [] };

      addEventListener(type: string, listener: () => void) {
        this.listeners[type]!.push(listener);
      }

      readAsDataURL() {
        queueMicrotask(() => {
          this.result = 'data:image/png;base64,bWFza2Vk';
          for (const listener of this.listeners['load']!) {
            listener();
          }
        });
      }
    }
    vi.stubGlobal('FileReader', FakeFileReader);
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => Promise.resolve(bitmap))
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({ blob: () => Promise.resolve(new Blob([], { type: 'image/png' })) })
      )
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });

    return fillRect;
  };
  const staleInventory = (withReadableChild = true) =>
    vi.fn(async (): Promise<AgentFrameInventory> => ({
      childSessions: new Map(),
      complete: true,
      frames: withReadableChild
        ? [
            { id: '0', origin: SHOP, url: `${SHOP}/` },
            { id: '12', origin: SHOP, parentId: '0', url: `${SHOP}/frame` },
          ]
        : [{ id: '0', origin: SHOP, url: `${SHOP}/` }],
    }));

  it('starts a fresh frame probe before a pending screenshot capture settles and masks its withheld iframe', async () => {
    const fillRect = installMaskGlobals();
    const call = Promise.withResolvers<BrowserToolCallResult>();
    const frameReadStarted = Promise.withResolvers<void>();
    let framesRead = 0;
    const probe: IsolatedAgentProbe = request => {
      if (request.kind === 'frame') {
        framesRead += 1;

        if (framesRead === 1) {
          frameReadStarted.resolve();
        }

        return Promise.resolve([
          { frameId: 0, result: framePayload(SHOP, { owners: [12] }) },
          { frameId: 12, result: framePayload(EVIL, { parentFrameId: 0 }) },
        ]);
      }

      if (request.kind === 'boxes') {
        return Promise.resolve([
          { frameId: 0, result: boxesPayload([owner(12)]) },
          { frameId: 12, result: boxesPayload([]) },
        ]);
      }

      return Promise.resolve([]);
    };
    const readFrames = staleInventory();
    const session = {
      ...createScriptingFakeSession(),
      callTool: () => call.promise,
      isolatedProbe: probe,
    };
    const pending = runKiloBrowserTool({
      arguments: { scale: 'css' },
      options: { agentScope: { readableOrigins: [SHOP] }, readFrames },
      session,
      toolName: 'browser_take_screenshot',
    });

    await frameReadStarted.promise;
    expect(framesRead).toBe(1);
    call.resolve(capture);
    const result = await pending;

    expect(readFrames).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true });
    expect(fillRect).toHaveBeenCalledWith(10, 10, 100, 50);
  });

  it('ignores a stale shared inventory when an iframe navigates cross-origin to a withheld origin', async () => {
    const fillRect = installMaskGlobals();
    const probe: IsolatedAgentProbe = request => {
      if (request.kind === 'frame') {
        return Promise.resolve([
          { frameId: 0, result: framePayload(SHOP, { owners: [12] }) },
          { frameId: 12, result: framePayload(EVIL, { parentFrameId: 0 }) },
        ]);
      }

      if (request.kind === 'boxes') {
        return Promise.resolve([
          { frameId: 0, result: boxesPayload([owner(12)]) },
          { frameId: 12, result: boxesPayload([]) },
        ]);
      }

      return Promise.resolve([]);
    };
    const staleReadFrames = staleInventory();
    const session = {
      ...createScriptingFakeSession(capture),
      isolatedProbe: probe,
    };

    const result = await runKiloBrowserTool({
      arguments: { scale: 'css' },
      options: { agentScope: { readableOrigins: [SHOP] }, readFrames: staleReadFrames },
      session,
      toolName: 'browser_take_screenshot',
    });

    expect(staleReadFrames).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true });
    expect(fillRect).toHaveBeenCalledWith(10, 10, 100, 50);
  });

  it('masks an iframe attached while the capture is in flight by merging pre- and post-capture probes', async () => {
    const fillRect = installMaskGlobals();
    const call = Promise.withResolvers<BrowserToolCallResult>();
    const preProbeDone = Promise.withResolvers<void>();
    let frameReads = 0;
    let boxReads = 0;
    const probe: IsolatedAgentProbe = request => {
      if (request.kind === 'frame') {
        frameReads += 1;

        return Promise.resolve(
          frameReads === 1
            ? [{ frameId: 0, result: framePayload(SHOP) }]
            : [
                { frameId: 0, result: framePayload(SHOP, { owners: [13] }) },
                { frameId: 13, result: framePayload(PAY, { parentFrameId: 0 }) },
              ]
        );
      }

      if (request.kind === 'boxes') {
        boxReads += 1;

        if (boxReads === 1) {
          preProbeDone.resolve();

          return Promise.resolve([{ frameId: 0, result: boxesPayload([]) }]);
        }

        return Promise.resolve([{ frameId: 0, result: boxesPayload([owner(13)]) }]);
      }

      return Promise.resolve([]);
    };
    const staleReadFrames = staleInventory(false);
    const session = {
      ...createScriptingFakeSession(),
      callTool: () => call.promise,
      isolatedProbe: probe,
    };
    const pending = runKiloBrowserTool({
      arguments: { scale: 'css' },
      options: { agentScope: { readableOrigins: [SHOP] }, readFrames: staleReadFrames },
      session,
      toolName: 'browser_take_screenshot',
    });

    await preProbeDone.promise;
    call.resolve(capture);
    const result = await pending;

    expect(staleReadFrames).not.toHaveBeenCalled();
    expect(frameReads).toBeGreaterThanOrEqual(2);
    expect(boxReads).toBeGreaterThanOrEqual(2);
    expect(result).toMatchObject({ ok: true });
    expect(fillRect).toHaveBeenCalledWith(10, 10, 100, 50);
  });

  it('keeps a caller-supplied frame reader for non-screenshot scripting tools', async () => {
    const session = createScriptingFakeSession({ ok: true, value: 'snapshot' });
    const readFrames = staleInventory();
    const run = runKiloBrowserTool({
      arguments: {},
      options: { agentScope: { readableOrigins: [SHOP] }, readFrames },
      session,
      toolName: 'browser_snapshot',
    });

    await run;

    expect(session.scopes[0]?.readFrames).toBe(readFrames);
  });
});

/*
 * The real session module factory selects the scripting backend when
 * `debuggerApi` is absent. These fakes stand in for `browser.scripting` and
 * `browser.tabs` so the dispatch is exercised end to end over that backend,
 * not just over the hand-built session doubles above.
 */
const createScriptingApi = (value: unknown): BrowserScriptingApi => ({
  executeScript: () => [
    { documentId: 'doc-1', result: { ok: true, value: { done: true, result: value } } },
  ],
});

const createTabsApi = (): BrowserTabsApi => ({
  get: async tabId => ({ id: tabId, title: 'Example', url: 'https://example.com/' }),
  onRemoved: { addListener: () => {}, removeListener: () => {} },
  query: async () => [],
});

describe('runKiloBrowserTool over the session factory scripting backend', () => {
  it('runs an expressible tool through callTool instead of failing on the missing debugger protocol', async () => {
    const session = createBrowserToolSession({
      scriptingApi: createScriptingApi('Clicked #submit with the left button.'),
      tabId: 7,
      tabsApi: createTabsApi(),
    });

    expect(session.backend).toBe('scripting');

    await expect(
      runKiloBrowserTool({
        arguments: { target: '#submit' },
        session,
        toolName: 'kilo_browser_click',
      })
    ).resolves.toStrictEqual({ ok: true, value: 'Clicked #submit with the left button.' });
  });

  it('still refuses a debugger-only tool by name on the scripting backend', async () => {
    const session = createBrowserToolSession({
      scriptingApi: createScriptingApi('unused'),
      tabId: 7,
      tabsApi: createTabsApi(),
    });

    await expect(
      runKiloBrowserTool({
        arguments: {},
        session,
        toolName: 'kilo_browser_network_requests',
      })
    ).resolves.toStrictEqual({
      error:
        'kilo_browser_network_requests is not available in Firefox: this browser exposes no debugger protocol.',
      ok: false,
    });
  });

  it('allows a granted file navigation through the scripting session', async () => {
    type Updated = (tabId: number, changeInfo: { readonly status?: string }) => void;
    const listeners: Updated[] = [];
    const updates: unknown[] = [];
    let shown = { title: 'Example', url: 'https://example.com/' };
    const tabsApi: BrowserTabsApi = {
      get: async tabId => ({ id: tabId, ...shown }),
      onRemoved: { addListener: () => {}, removeListener: () => {} },
      onUpdated: {
        addListener: listener => {
          listeners.push(listener);
        },
        removeListener: () => {
          listeners.length = 0;
        },
      },
      query: async () => [],
      update: (tabId, properties) => {
        updates.push(properties);
        shown = { title: 'Local', url: 'file:///tmp/page.html' };

        return { id: tabId };
      },
    };
    const session = createBrowserToolSession({
      scriptingApi: createScriptingApi('unused'),
      tabId: 7,
      tabsApi,
    });
    const navigated = runKiloBrowserTool({
      arguments: { url: 'file:///tmp/page.html' },
      options: {
        agentAccess: {
          actOrigins: [],
          navigateOrigins: ['file://'],
          readableOrigins: [],
        },
        agentScope: { readableOrigins: [] },
      },
      session,
      toolName: 'browser_navigate',
    });

    await vi.waitFor(() => {
      expect(updates).toStrictEqual([{ url: 'file:///tmp/page.html' }]);
    });
    for (const listener of listeners) {
      listener(7, { status: 'loading' });
      listener(7, { status: 'complete' });
    }

    await expect(navigated).resolves.toStrictEqual({
      ok: true,
      value: { title: 'Local', url: 'file:///tmp/page.html' },
    });
  });
});

describe('runKiloBrowserTool argument validation', () => {
  it('rejects missing required arguments, naming the tool and the field', async () => {
    const session = createFakeSession();

    await expect(
      runKiloBrowserTool({ arguments: {}, session, toolName: 'kilo_browser_resize' })
    ).resolves.toStrictEqual({
      error:
        'Invalid arguments for kilo_browser_resize: missing required argument "width"; missing required argument "height".',
      ok: false,
    });
    expect(session.commands).toStrictEqual([]);
  });

  it('rejects unknown arguments the contract schema does not allow', async () => {
    const session = createFakeSession();

    await expect(
      runKiloBrowserTool({
        arguments: { bogus: true, target: 'e1' },
        session,
        toolName: 'kilo_browser_click',
      })
    ).resolves.toStrictEqual({
      error: 'Invalid arguments for kilo_browser_click: unknown argument "bogus".',
      ok: false,
    });
    expect(session.commands).toStrictEqual([]);
    expect(session.resolveTarget).not.toHaveBeenCalled();
  });

  it('rejects a prototype property name the contract schema does not declare', async () => {
    const session = createFakeSession();

    await expect(
      runKiloBrowserTool({
        arguments: { target: 'e1', toString: 'x' },
        session,
        toolName: 'kilo_browser_click',
      })
    ).resolves.toStrictEqual({
      error: 'Invalid arguments for kilo_browser_click: unknown argument "toString".',
      ok: false,
    });
    expect(session.resolveTarget).not.toHaveBeenCalled();
  });

  it('rejects arguments that are not an object', async () => {
    const session = createFakeSession();

    await expect(
      runKiloBrowserTool({
        arguments: ['not', 'an', 'object'],
        session,
        toolName: 'kilo_browser_snapshot',
      })
    ).resolves.toStrictEqual({
      error: 'Invalid arguments for kilo_browser_snapshot: arguments must be an object.',
      ok: false,
    });
  });

  it('treats absent arguments as empty', async () => {
    const session = createFakeSession();

    // The snapshot tool has no required fields, so absent arguments pass validation.
    await runKiloBrowserTool({ arguments: undefined, session, toolName: 'kilo_browser_snapshot' });

    expect(session.commands.length).toBeGreaterThan(0);
  });
});

describe('runKiloBrowserTool error paths', () => {
  it('reports an unknown tool by name', async () => {
    const session = createFakeSession();

    await expect(
      runKiloBrowserTool({ arguments: {}, session, toolName: 'kilo_browser_not_a_tool' })
    ).resolves.toStrictEqual({
      error: 'Unknown browser tool: kilo_browser_not_a_tool.',
      ok: false,
    });
    expect(session.commands).toStrictEqual([]);
  });

  it('turns a thrown handler error into a tool error', async () => {
    const session = createFakeSession();
    const handlerSpy = vi
      .spyOn(BROWSER_TOOL_HANDLERS, 'browser_resize')
      .mockRejectedValue(new Error('boom'));

    try {
      await expect(
        runKiloBrowserTool({
          arguments: { height: 1, width: 1 },
          session,
          toolName: 'kilo_browser_resize',
        })
      ).resolves.toStrictEqual({ error: 'boom', ok: false });
    } finally {
      handlerSpy.mockRestore();
    }
  });

  it('returns the session platform gate before running a tool the backend cannot express', async () => {
    const session = createFakeSession(
      'kilo_browser_console_messages is not available in Firefox: this browser exposes no debugger protocol.'
    );

    await expect(
      runKiloBrowserTool({
        arguments: { level: 'info' },
        session,
        toolName: 'kilo_browser_console_messages',
      })
    ).resolves.toStrictEqual({
      error:
        'kilo_browser_console_messages is not available in Firefox: this browser exposes no debugger protocol.',
      ok: false,
    });
    expect(session.commands).toStrictEqual([]);
  });
});
