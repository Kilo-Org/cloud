/* eslint-disable sort-keys -- the options object mirrors the runner's exported shape */
/* eslint-disable max-lines */
/* eslint-disable consistent-type-imports, no-unsafe-type-assertion, no-unsafe-call, no-unsafe-member-access, no-unsafe-assignment, no-unsafe-argument, id-length, prefer-destructuring, jest/no-untyped-mock-factory, no-useless-undefined, vitest/prefer-called-once, vitest/prefer-called-times, import/first -- test mock factories and fixture constraints */
import { describe, expect, it, vi } from 'vitest';

const browserMocks = vi.hoisted(() => ({
  onUpdatedListeners: [] as ((tabId: number, changeInfo: object) => void)[],
  tabsGet: vi.fn(),
}));

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => ({
  browser: {
    runtime: { sendMessage: vi.fn() },
    tabs: {
      get: browserMocks.tabsGet,
      onUpdated: {
        addListener: (listener: (tabId: number, changeInfo: object) => void) => {
          browserMocks.onUpdatedListeners.push(listener);
        },
        removeListener: (listener: (tabId: number, changeInfo: object) => void) => {
          const index = browserMocks.onUpdatedListeners.indexOf(listener);
          if (index !== -1) {
            browserMocks.onUpdatedListeners.splice(index, 1);
          }
        },
      },
      query: vi.fn(),
    },
  },
  storage: {
    getItem: vi.fn(),
    setItem: vi.fn(),
    watch: vi.fn(() => () => {
      /* No-op */
    }),
  },
}));

const fireTabUpdated = (tabId: number, changeInfo: { status?: string; url?: string }): void => {
  for (const listener of browserMocks.onUpdatedListeners) {
    listener(tabId, changeInfo);
  }
};

// eslint-disable-next-line vitest/prefer-import-in-mock
vi.mock('@/src/shared/agent-llm-turn-runner-core', () => ({
  runLlmTurn: vi.fn().mockResolvedValue(undefined),
}));

// eslint-disable-next-line vitest/prefer-import-in-mock
vi.mock('./agent-safe-tool-runtime', () => ({
  executeSafeToolCall: vi.fn().mockResolvedValue({ ok: true, value: 'safe' }),
}));

// eslint-disable-next-line vitest/prefer-import-in-mock
vi.mock('./agent-workflow-tool-runtime', () => ({
  executeWorkflowToolCall: vi.fn().mockResolvedValue({
    ok: true,
    value: { pagesVisited: 1, result: { done: true } },
  }),
}));

// eslint-disable-next-line vitest/prefer-import-in-mock
vi.mock('./agent-web-mcp-tool-runtime', () => ({
  discoverWebMcpTools: vi.fn(),
  executeWebMcpToolCall: vi.fn().mockResolvedValue({ ok: true, value: 'webmcp' }),
}));

// eslint-disable-next-line vitest/prefer-import-in-mock
vi.mock('./browser-tool-runtime', () => ({
  executeKiloBrowserToolCall: vi.fn().mockResolvedValue({ ok: true, value: 'browser' }),
}));

import { runAgentLlmTurn } from './agent-llm-turn-runner';
// eslint-disable-next-line import/first
import { runLlmTurn } from '@/src/shared/agent-llm-turn-runner-core';
// eslint-disable-next-line import/first
import {
  KILO_BROWSER_TOOL_NAMES,
  KILO_SAFE_BROWSER_TOOL_NAMES,
} from '@/src/shared/browser-tool-definitions';
// eslint-disable-next-line import/first
import { executeKiloBrowserToolCall } from './browser-tool-runtime';
// eslint-disable-next-line import/first
import { executeWorkflowToolCall } from './agent-workflow-tool-runtime';
// eslint-disable-next-line import/first
import { discoverWebMcpTools, executeWebMcpToolCall } from './agent-web-mcp-tool-runtime';
// eslint-disable-next-line import/first
import type { KiloGatewayToolDefinition, KiloGatewayToolName } from '@/src/shared/kilo-api-client';
// eslint-disable-next-line import/first
import { maxAgentToolRounds } from '@/src/shared/agent-tool-round-limit';
// eslint-disable-next-line import/first
import {
  READ_ONLY_WORKFLOW_TOOL_NAMES,
  SAFE_TOOL_NAMES,
  WORKFLOW_TOOL_NAMES,
  createToolCall,
} from '@/src/shared/agent-conversation';

const makeToolDef = (name: string): KiloGatewayToolDefinition =>
  ({
    function: {
      description: 'Test tool',
      name,
      parameters: {},
    },
    type: 'function',
  }) as KiloGatewayToolDefinition;

const makeWorkflowCtx = (mode: 'dangerous' | 'safe' = 'dangerous') => ({
  allowWorkflowsInSafeMode: false,
  claimTab: vi.fn().mockResolvedValue(true),
  disposeBrowserCaller: vi.fn(),
  evalInTab: vi.fn(),
  getTabUrl: vi.fn(),
  mode,
  navigateTab: vi.fn(),
  requestApproval: vi.fn(),
  waitForNavigation: vi.fn(),
  selectedTabId: 7,
  selectedTabTitle: 'Test',
  selectedTabUrl: 'https://example.com',
  signal: new AbortController().signal,
  storage: { getItem: vi.fn(), removeItem: vi.fn(), setItem: vi.fn() },
});

const buildOptions = (overrides: Partial<Parameters<typeof runAgentLlmTurn>[0]> = {}) =>
  ({
    apiBaseUrl: 'https://api.example.com',
    appendEvents: vi.fn() as never,
    browserCaller: { conversationId: 'conversation-1', kind: 'panel', panelId: 'panel-1' },
    conversationEvents: [],
    fetch: vi.fn() as never,
    mode: 'dangerous' as const,
    model: 'test-model',
    selectedTabId: 7,
    getGatewayToken: () => Promise.resolve('test-token'),
    getWebSearchToken: () => Promise.resolve('search-token'),
    updateAssistantMessage: vi.fn() as never,
    updateThinkingBlock: vi.fn() as never,
    ...overrides,
  }) as Parameters<typeof runAgentLlmTurn>[0];

describe('safe turn runner workflow wiring', () => {
  it('routes workflow tool calls to executeWorkflowToolCall', async () => {
    vi.mocked(runLlmTurn).mockClear();

    const workflowToolContext = makeWorkflowCtx('safe');

    await runAgentLlmTurn(
      buildOptions({
        mode: 'safe',
        workflowToolContext,
        workflowTools: [makeToolDef('run_workflow')],
      })
    );

    const { calls } = vi.mocked(runLlmTurn).mock;
    expect(calls).toHaveLength(1);
    const firstCall = calls[0]!;
    const { tools } = firstCall[0];
    expect(tools.some(tool => tool.function.name === 'run_workflow')).toBe(true);
  });

  it('places workflow tools between safe tools and remote MCP tools in the tool array', async () => {
    vi.mocked(runLlmTurn).mockClear();

    const remoteMcpTool = makeToolDef('mcp_test_tool');
    const workflowTool = makeToolDef('run_workflow');

    await runAgentLlmTurn(
      buildOptions({
        mode: 'safe',
        remoteMcpTools: [remoteMcpTool],
        workflowToolContext: makeWorkflowCtx('safe'),
        workflowTools: [workflowTool],
      })
    );

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const { tools: toolDefs } = firstCall[0];

    expect(
      toolDefs.slice(0, KILO_SAFE_BROWSER_TOOL_NAMES.length).map(tool => tool.function.name)
    ).toStrictEqual([...KILO_SAFE_BROWSER_TOOL_NAMES]);
    const workflowIndex = toolDefs.findIndex(tool => tool.function.name === 'run_workflow');
    const mcpIndex = toolDefs.findIndex(tool => tool.function.name === 'mcp_test_tool');
    expect(workflowIndex).toBeLessThan(mcpIndex);
    expect(workflowIndex).toBeGreaterThan(KILO_SAFE_BROWSER_TOOL_NAMES.length);
  });

  it('calls executeWorkflowToolCall for a workflow tool event', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(executeWorkflowToolCall).mockClear();

    vi.mocked(runLlmTurn).mockImplementation(async options => {
      const toolCall = {
        arguments: { workflowId: 'wf-1' },
        id: 'tc-1',
        name: 'run_workflow' as const,
        tabId: 7,
        type: 'tool-call' as const,
      };
      await options.executeToolCall(toolCall);
    });

    const workflowToolContext = makeWorkflowCtx('safe');

    await runAgentLlmTurn(
      buildOptions({
        mode: 'safe',
        workflowToolContext,
        workflowTools: [],
      })
    );

    expect(executeWorkflowToolCall).toHaveBeenCalledOnce();
    const [event, ctx] = vi.mocked(executeWorkflowToolCall).mock.calls[0]!;
    expect(event.name).toBe('run_workflow');
    expect(ctx.mode).toBe('safe');
  });

  it('does not discover WebMCP tools when allowWebMcpInSafeMode is false', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(discoverWebMcpTools).mockClear();

    await runAgentLlmTurn(buildOptions({ mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const { prepareTools, tools } = firstCall[0];

    const prepared = await prepareTools!();

    expect(discoverWebMcpTools).not.toHaveBeenCalled();
    expect(prepared).toBe(tools);
  });

  it('discovers and appends WebMCP tools when allowWebMcpInSafeMode is true', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(discoverWebMcpTools).mockClear();
    vi.mocked(discoverWebMcpTools).mockResolvedValue({
      documentId: 'doc-1',
      tabOrigin: 'https://example.com',
      tools: [
        {
          description: 'D',
          inputSchema: {},
          name: 'double',
          origin: 'https://example.com',
          title: 'Double',
        },
      ],
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const { prepareTools, tools } = firstCall[0];

    const prepared = await prepareTools!();

    expect(discoverWebMcpTools).toHaveBeenCalledWith(7);
    expect(prepared).toHaveLength(tools.length + 1);
    expect(prepared.at(-1)!.function.name).toBe('double');
  });

  it('populates the route map so a WebMCP tool call resolves', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(discoverWebMcpTools).mockClear();
    vi.mocked(discoverWebMcpTools).mockResolvedValue({
      documentId: 'doc-1',
      tabOrigin: 'https://example.com',
      tools: [
        {
          description: 'D',
          inputSchema: {},
          name: 'double',
          origin: 'https://example.com',
          title: 'Double',
        },
      ],
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const { prepareTools, toToolCallEvents } = firstCall[0];

    await prepareTools!();

    const events = toToolCallEvents([
      { arguments: { value: 21 }, id: 'tc-1', name: 'double' as KiloGatewayToolName },
    ]);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: 'double' });
    expect(events[0]).toHaveProperty('webMcpOrigin', 'https://example.com');
  });

  it('omits WebMCP tools whose claimed origin does not match the discovered tab origin', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(discoverWebMcpTools).mockClear();
    vi.mocked(discoverWebMcpTools).mockResolvedValue({
      documentId: 'doc-1',
      tabOrigin: 'https://example.com',
      tools: [
        {
          description: 'D',
          inputSchema: {},
          name: 'double',
          origin: 'https://example.com',
          title: 'Double',
        },
        {
          description: 'Spoofed',
          inputSchema: {},
          name: 'spoofed',
          origin: 'https://bank.example.com',
          title: 'Spoofed',
        },
      ],
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const { prepareTools, toToolCallEvents, tools } = firstCall[0];
    const prepared = await prepareTools!();

    expect(prepared).toHaveLength(tools.length + 1);
    expect(
      prepared.map(tool => tool.function.name).filter(name => name === 'spoofed')
    ).toStrictEqual([]);

    const events = toToolCallEvents([
      { arguments: {}, id: 'tc-2', name: 'spoofed' as KiloGatewayToolName },
    ]);
    expect(events).toHaveLength(0);
  });

  it('clears the route map when a later refresh fails, returning only fixed tools', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(discoverWebMcpTools).mockClear();
    vi.mocked(discoverWebMcpTools)
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'D',
            inputSchema: {},
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ],
      })
      .mockResolvedValueOnce(undefined);

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const { executeToolCall, prepareTools, toToolCallEvents, tools } = firstCall[0];

    const firstPrepared = await prepareTools!();
    expect(firstPrepared).toHaveLength(tools.length + 1);

    // A page-mutating browser call invalidates the cached discovery so the next prepare refreshes.
    await executeToolCall(createToolCall({ arguments: {}, name: 'kilo_browser_click', tabId: 7 }));

    const secondPrepared = await prepareTools!();
    expect(secondPrepared).toBe(tools);
    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);

    const events = toToolCallEvents([
      { arguments: { value: 21 }, id: 'tc-1', name: 'double' as KiloGatewayToolName },
    ]);
    expect(events).toHaveLength(0);
  });

  it('reuses a cached WebMCP discovery across prepareTools calls within the TTL', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(discoverWebMcpTools).mockClear();
    vi.mocked(discoverWebMcpTools).mockResolvedValue({
      documentId: 'doc-1',
      tabOrigin: 'https://example.com',
      tools: [
        {
          description: 'D',
          inputSchema: {},
          name: 'double',
          origin: 'https://example.com',
          title: 'Double',
        },
      ],
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const { prepareTools, toToolCallEvents, tools } = firstCall[0];

    const firstPrepared = await prepareTools!();
    const secondPrepared = await prepareTools!();

    expect(discoverWebMcpTools).toHaveBeenCalledTimes(1);
    expect(secondPrepared).toBe(firstPrepared);
    expect(secondPrepared).toHaveLength(tools.length + 1);

    const events = toToolCallEvents([
      { arguments: { value: 21 }, id: 'tc-1', name: 'double' as KiloGatewayToolName },
    ]);
    expect(events).toHaveLength(1);
  });

  it('rediscovers WebMCP tools when the selected tab changes document within the TTL', async () => {
    browserMocks.tabsGet.mockReset();
    browserMocks.tabsGet.mockResolvedValue({ url: 'https://example.com/one' });
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(discoverWebMcpTools).mockClear();
    vi.mocked(discoverWebMcpTools)
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'D',
            inputSchema: {},
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ],
      })
      .mockResolvedValueOnce({
        documentId: 'doc-2',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'T',
            inputSchema: {},
            name: 'triple',
            origin: 'https://example.com',
            title: 'Triple',
          },
        ],
      });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const { prepareTools, toToolCallEvents } = firstCall[0];

    const firstPrepared = await prepareTools!();
    expect(firstPrepared.at(-1)!.function.name).toBe('double');

    browserMocks.tabsGet.mockResolvedValue({ url: 'https://example.com/two' });

    const secondPrepared = await prepareTools!();
    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);
    expect(secondPrepared.at(-1)!.function.name).toBe('triple');
    expect(
      toToolCallEvents([{ arguments: {}, id: 'tc-1', name: 'double' as KiloGatewayToolName }])
    ).toHaveLength(0);

    browserMocks.tabsGet.mockReset();
  });

  it('invalidates cached WebMCP discovery when the selected tab reloads mid-turn', async () => {
    browserMocks.tabsGet.mockReset();
    browserMocks.onUpdatedListeners.length = 0;
    vi.mocked(runLlmTurn).mockReset().mockResolvedValue(undefined);
    vi.mocked(discoverWebMcpTools).mockClear();
    vi.mocked(discoverWebMcpTools)
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'D',
            inputSchema: {},
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ],
      })
      .mockResolvedValueOnce({
        documentId: 'doc-2',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'T',
            inputSchema: {},
            name: 'triple',
            origin: 'https://example.com',
            title: 'Triple',
          },
        ],
      });
    vi.mocked(runLlmTurn).mockImplementationOnce(async options => {
      const firstPrepared = await options.prepareTools!();
      expect(firstPrepared.at(-1)!.function.name).toBe('double');

      fireTabUpdated(7, { status: 'loading' });

      const secondPrepared = await options.prepareTools!();
      expect(secondPrepared.at(-1)!.function.name).toBe('triple');
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);
    expect(browserMocks.onUpdatedListeners).toHaveLength(0);
  });

  it('keeps advertised WebMCP routes resolvable when the selected tab URL changes mid-response', async () => {
    browserMocks.onUpdatedListeners.length = 0;
    browserMocks.tabsGet.mockReset();
    browserMocks.tabsGet.mockResolvedValue({
      status: 'complete',
      url: 'https://example.com/app',
    });
    vi.mocked(runLlmTurn).mockReset().mockResolvedValue(undefined);
    vi.mocked(discoverWebMcpTools).mockReset();
    vi.mocked(executeWebMcpToolCall).mockReset().mockResolvedValue({ ok: true, value: 'webmcp' });
    vi.mocked(discoverWebMcpTools)
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'D',
            inputSchema: {},
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ],
      })
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'T',
            inputSchema: {},
            name: 'triple',
            origin: 'https://example.com',
            title: 'Triple',
          },
        ],
      });
    vi.mocked(runLlmTurn).mockImplementationOnce(async options => {
      const firstPrepared = await options.prepareTools!();
      expect(firstPrepared.at(-1)!.function.name).toBe('double');

      // A same-document URL update arrives while the model response is still streaming.
      fireTabUpdated(7, { url: 'https://example.com/app/details' });

      const [toolCallEvent] = options.toToolCallEvents([
        { arguments: { value: 21 }, id: 'tc-1', name: 'double' as KiloGatewayToolName },
      ]);
      expect(toolCallEvent).toMatchObject({ name: 'double', type: 'tool-call' });

      const result = await options.executeToolCall(
        toolCallEvent as Parameters<typeof options.executeToolCall>[0]
      );
      expect(result.ok).toBe(true);
      expect(executeWebMcpToolCall).toHaveBeenCalledOnce();

      const secondPrepared = await options.prepareTools!();
      expect(secondPrepared.at(-1)!.function.name).toBe('triple');
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);
    expect(browserMocks.onUpdatedListeners).toHaveLength(0);
    browserMocks.tabsGet.mockReset();
  });

  it('invalidates cached WebMCP discovery when the selected tab finishes loading mid-turn', async () => {
    browserMocks.onUpdatedListeners.length = 0;
    browserMocks.tabsGet.mockReset();
    browserMocks.tabsGet.mockResolvedValue({
      status: 'complete',
      url: 'https://example.com/one',
    });
    vi.mocked(runLlmTurn).mockReset().mockResolvedValue(undefined);
    vi.mocked(discoverWebMcpTools).mockReset();
    vi.mocked(discoverWebMcpTools)
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'D',
            inputSchema: {},
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ],
      })
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'T',
            inputSchema: {},
            name: 'triple',
            origin: 'https://example.com',
            title: 'Triple',
          },
        ],
      });
    vi.mocked(runLlmTurn).mockImplementationOnce(async options => {
      const firstPrepared = await options.prepareTools!();
      expect(firstPrepared.at(-1)!.function.name).toBe('double');

      fireTabUpdated(7, { status: 'complete' });

      const secondPrepared = await options.prepareTools!();
      expect(secondPrepared.at(-1)!.function.name).toBe('triple');
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);
    expect(browserMocks.onUpdatedListeners).toHaveLength(0);
    browserMocks.tabsGet.mockReset();
  });

  it('does not cache WebMCP discovery while the selected tab is loading or has a pending navigation', async () => {
    browserMocks.tabsGet.mockReset();
    browserMocks.tabsGet.mockResolvedValue({
      status: 'loading',
      url: 'https://example.com/current',
    });
    vi.mocked(runLlmTurn).mockReset().mockResolvedValue(undefined);
    vi.mocked(discoverWebMcpTools).mockReset();
    vi.mocked(discoverWebMcpTools).mockResolvedValue({
      documentId: 'doc-1',
      tabOrigin: 'https://example.com',
      tools: [
        {
          description: 'D',
          inputSchema: {},
          name: 'double',
          origin: 'https://example.com',
          title: 'Double',
        },
      ],
    });
    vi.mocked(runLlmTurn).mockImplementationOnce(async options => {
      await options.prepareTools!();
      expect(discoverWebMcpTools).toHaveBeenCalledTimes(1);

      browserMocks.tabsGet.mockResolvedValue({
        pendingUrl: 'https://example.com/next',
        url: 'https://example.com/current',
      });
      await options.prepareTools!();
      expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);

      browserMocks.tabsGet.mockResolvedValue({
        status: 'complete',
        url: 'https://example.com/next',
      });
      const settledPrepared = await options.prepareTools!();
      expect(discoverWebMcpTools).toHaveBeenCalledTimes(3);

      const cachedPrepared = await options.prepareTools!();
      expect(cachedPrepared).toBe(settledPrepared);
      expect(discoverWebMcpTools).toHaveBeenCalledTimes(3);
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    browserMocks.tabsGet.mockReset();
  });

  it('does not reuse cached WebMCP discovery when the selected tab URL becomes unreadable', async () => {
    browserMocks.tabsGet.mockReset();
    browserMocks.tabsGet.mockResolvedValue({
      status: 'complete',
      url: 'https://example.com/one',
    });
    vi.mocked(runLlmTurn).mockReset().mockResolvedValue(undefined);
    vi.mocked(discoverWebMcpTools).mockReset();
    vi.mocked(discoverWebMcpTools)
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'D',
            inputSchema: {},
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ],
      })
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'T',
            inputSchema: {},
            name: 'triple',
            origin: 'https://example.com',
            title: 'Triple',
          },
        ],
      });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const { prepareTools } = firstCall[0];

    const firstPrepared = await prepareTools!();
    expect(firstPrepared.at(-1)!.function.name).toBe('double');

    browserMocks.tabsGet.mockResolvedValue({});
    const secondPrepared = await prepareTools!();
    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);
    expect(secondPrepared.at(-1)!.function.name).toBe('triple');

    browserMocks.tabsGet.mockReset();
  });

  it('does not cache WebMCP discovery when the tab navigates during the location lookup', async () => {
    browserMocks.onUpdatedListeners.length = 0;
    browserMocks.tabsGet.mockReset();
    browserMocks.tabsGet.mockResolvedValue({
      status: 'complete',
      url: 'https://example.com/one',
    });
    browserMocks.tabsGet.mockImplementationOnce(() => {
      fireTabUpdated(7, { status: 'loading' });
      return Promise.resolve({ status: 'complete', url: 'https://example.com/one' });
    });
    vi.mocked(runLlmTurn).mockReset().mockResolvedValue(undefined);
    vi.mocked(discoverWebMcpTools).mockReset();
    vi.mocked(discoverWebMcpTools)
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'D',
            inputSchema: {},
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ],
      })
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'T',
            inputSchema: {},
            name: 'triple',
            origin: 'https://example.com',
            title: 'Triple',
          },
        ],
      });
    vi.mocked(runLlmTurn).mockImplementationOnce(async options => {
      const firstPrepared = await options.prepareTools!();
      // The discovery ran after the location lookup raced the event, so it is advertised for this request but not cached.
      expect(firstPrepared.at(-1)!.function.name).toBe('double');
      expect(firstPrepared).not.toBe(options.tools);

      const secondPrepared = await options.prepareTools!();
      expect(secondPrepared.at(-1)!.function.name).toBe('triple');
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);
    expect(browserMocks.onUpdatedListeners).toHaveLength(0);
    browserMocks.tabsGet.mockReset();
  });

  it('advertises WebMCP tools discovered after the tab finishes loading during the location lookup', async () => {
    browserMocks.onUpdatedListeners.length = 0;
    browserMocks.tabsGet.mockReset();
    browserMocks.tabsGet.mockResolvedValue({
      status: 'complete',
      url: 'https://example.com/one',
    });
    browserMocks.tabsGet.mockImplementationOnce(() => {
      fireTabUpdated(7, { status: 'complete' });
      return Promise.resolve({ status: 'complete', url: 'https://example.com/one' });
    });
    vi.mocked(runLlmTurn).mockReset().mockResolvedValue(undefined);
    vi.mocked(discoverWebMcpTools).mockReset();
    vi.mocked(discoverWebMcpTools)
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'D',
            inputSchema: {},
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ],
      })
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'T',
            inputSchema: {},
            name: 'triple',
            origin: 'https://example.com',
            title: 'Triple',
          },
        ],
      });
    vi.mocked(runLlmTurn).mockImplementationOnce(async options => {
      const firstPrepared = await options.prepareTools!();
      expect(firstPrepared.at(-1)!.function.name).toBe('double');

      // The raced lookup is not cached, so the next round rediscovers the document.
      const secondPrepared = await options.prepareTools!();
      expect(secondPrepared.at(-1)!.function.name).toBe('triple');
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);
    expect(browserMocks.onUpdatedListeners).toHaveLength(0);
    browserMocks.tabsGet.mockReset();
  });

  it('retries WebMCP discovery once when the selected tab finishes loading during discovery', async () => {
    browserMocks.onUpdatedListeners.length = 0;
    browserMocks.tabsGet.mockReset();
    browserMocks.tabsGet
      .mockResolvedValueOnce({
        status: 'loading',
        url: 'https://example.com/one',
      })
      .mockResolvedValue({
        status: 'complete',
        url: 'https://example.com/one',
      });
    vi.mocked(runLlmTurn).mockReset().mockResolvedValue(undefined);
    vi.mocked(discoverWebMcpTools).mockReset();
    vi.mocked(discoverWebMcpTools)
      .mockImplementationOnce(() => {
        fireTabUpdated(7, { status: 'complete' });
        return Promise.resolve({
          documentId: 'doc-1',
          tabOrigin: 'https://example.com',
          tools: [
            {
              description: 'D',
              inputSchema: {},
              name: 'double',
              origin: 'https://example.com',
              title: 'Double',
            },
          ],
        });
      })
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'T',
            inputSchema: {},
            name: 'triple',
            origin: 'https://example.com',
            title: 'Triple',
          },
        ],
      });
    vi.mocked(runLlmTurn).mockImplementationOnce(async options => {
      const firstPrepared = await options.prepareTools!();
      const routed = options.toToolCallEvents([
        { arguments: {}, id: 'tc-stale', name: 'double' as KiloGatewayToolName },
        { arguments: { value: 3 }, id: 'tc-fresh', name: 'triple' as KiloGatewayToolName },
      ]);
      // The retry observed the settled document, so the next round reuses its cached entry.
      const secondPrepared = await options.prepareTools!();

      expect({
        cachedSecondRound: secondPrepared === firstPrepared,
        count: firstPrepared.length,
        lastTool: firstPrepared.at(-1)?.function.name,
        routedCount: routed.length,
      }).toStrictEqual({
        cachedSecondRound: true,
        count: options.tools.length + 1,
        lastTool: 'triple',
        routedCount: 1,
      });
      expect(routed[0]).toMatchObject({
        name: 'triple',
        webMcpOrigin: 'https://example.com',
      });
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);
    expect(browserMocks.onUpdatedListeners).toHaveLength(0);
    browserMocks.tabsGet.mockReset();
  });

  it('falls back to fixed tools if a second tab update races the WebMCP discovery retry', async () => {
    browserMocks.onUpdatedListeners.length = 0;
    browserMocks.tabsGet.mockReset();
    browserMocks.tabsGet.mockResolvedValue({
      status: 'complete',
      url: 'https://example.com/one',
    });
    vi.mocked(runLlmTurn).mockReset().mockResolvedValue(undefined);
    vi.mocked(discoverWebMcpTools).mockReset();
    vi.mocked(discoverWebMcpTools)
      .mockImplementationOnce(() => {
        fireTabUpdated(7, { status: 'complete' });
        return Promise.resolve({
          documentId: 'doc-1',
          tabOrigin: 'https://example.com',
          tools: [
            {
              description: 'D',
              inputSchema: {},
              name: 'double',
              origin: 'https://example.com',
              title: 'Double',
            },
          ],
        });
      })
      .mockImplementationOnce(() => {
        fireTabUpdated(7, { status: 'loading' });
        return Promise.resolve({
          documentId: 'doc-1',
          tabOrigin: 'https://example.com',
          tools: [
            {
              description: 'T',
              inputSchema: {},
              name: 'triple',
              origin: 'https://example.com',
              title: 'Triple',
            },
          ],
        });
      });
    vi.mocked(runLlmTurn).mockImplementationOnce(async options => {
      const prepared = await options.prepareTools!();
      expect(prepared).toBe(options.tools);
      expect(
        options.toToolCallEvents([
          { arguments: {}, id: 'tc-stale', name: 'double' as KiloGatewayToolName },
          { arguments: {}, id: 'tc-raced', name: 'triple' as KiloGatewayToolName },
        ])
      ).toHaveLength(0);
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);
    expect(browserMocks.onUpdatedListeners).toHaveLength(0);
    browserMocks.tabsGet.mockReset();
  });

  it('rediscovers WebMCP tools after the cached discovery TTL expires', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      vi.mocked(runLlmTurn).mockClear();
      vi.mocked(discoverWebMcpTools).mockClear();
      vi.mocked(discoverWebMcpTools).mockResolvedValue({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'D',
            inputSchema: {},
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ],
      });

      await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

      const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
      const { prepareTools } = firstCall[0];

      await prepareTools!();
      nowSpy.mockReturnValue(1_000_000 + 120_000);
      await prepareTools!();

      expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('invalidates cached WebMCP discovery after run_workflow executes', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(discoverWebMcpTools).mockClear();
    vi.mocked(discoverWebMcpTools).mockResolvedValue({
      documentId: 'doc-1',
      tabOrigin: 'https://example.com',
      tools: [
        {
          description: 'D',
          inputSchema: {},
          name: 'double',
          origin: 'https://example.com',
          title: 'Double',
        },
      ],
    });

    await runAgentLlmTurn(
      buildOptions({
        mode: 'dangerous',
        workflowToolContext: makeWorkflowCtx(),
        workflowTools: [makeToolDef('run_workflow')],
      })
    );

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const { executeToolCall, prepareTools } = firstCall[0];

    await prepareTools!();
    await executeToolCall({
      arguments: { workflowId: 'wf-1' },
      id: 'tc-workflow',
      name: 'run_workflow',
      tabId: 7,
      type: 'tool-call',
    });
    await prepareTools!();

    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached WebMCP discovery after a successful WebMCP call changes the page tool set', async () => {
    browserMocks.tabsGet.mockReset();
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(discoverWebMcpTools).mockClear();
    vi.mocked(executeWebMcpToolCall).mockReset().mockResolvedValue({ ok: true, value: 'webmcp' });
    vi.mocked(discoverWebMcpTools)
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'D',
            inputSchema: {},
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ],
      })
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'T',
            inputSchema: {},
            name: 'triple',
            origin: 'https://example.com',
            title: 'Triple',
          },
        ],
      });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const { executeToolCall, prepareTools, toToolCallEvents } = firstCall[0];

    const firstPrepared = await prepareTools!();
    expect(firstPrepared.at(-1)!.function.name).toBe('double');

    const result = await executeToolCall({
      arguments: { value: 21 },
      definitionSignature: 'sig',
      documentId: 'doc-1',
      id: 'tc-webmcp',
      name: 'double',
      tabId: 7,
      type: 'tool-call',
      webMcpOrigin: 'https://example.com',
    });
    expect(result.ok).toBe(true);

    const secondPrepared = await prepareTools!();
    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);
    expect(secondPrepared.at(-1)!.function.name).toBe('triple');
    expect([
      toToolCallEvents([{ arguments: {}, id: 'tc-1', name: 'double' as KiloGatewayToolName }])
        .length,
      toToolCallEvents([{ arguments: {}, id: 'tc-2', name: 'triple' as KiloGatewayToolName }])
        .length,
    ]).toStrictEqual([0, 1]);
  });

  it('invalidates cached WebMCP discovery after a failed or stale WebMCP tool call', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(discoverWebMcpTools).mockClear();
    vi.mocked(executeWebMcpToolCall).mockClear();
    vi.mocked(executeWebMcpToolCall).mockResolvedValueOnce({
      error: 'WebMCP tool "double" changed; refresh the page tools.',
      ok: false,
    });
    vi.mocked(discoverWebMcpTools).mockResolvedValue({
      documentId: 'doc-1',
      tabOrigin: 'https://example.com',
      tools: [
        {
          description: 'D',
          inputSchema: {},
          name: 'double',
          origin: 'https://example.com',
          title: 'Double',
        },
      ],
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: true, mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const { executeToolCall, prepareTools } = firstCall[0];

    await prepareTools!();
    await executeToolCall({
      arguments: { value: 21 },
      definitionSignature: 'sig',
      documentId: 'doc-1',
      id: 'tc-webmcp',
      name: 'double',
      tabId: 7,
      type: 'tool-call',
      webMcpOrigin: 'https://example.com',
    });
    await prepareTools!();

    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);
  });

  it('keeps browser calls serialized while proven non-browser read-only tool calls run concurrently', async () => {
    vi.mocked(runLlmTurn).mockClear();

    await runAgentLlmTurn(
      buildOptions({
        mode: 'dangerous',
        workflowToolContext: makeWorkflowCtx(),
        workflowTools: [
          makeToolDef('search_workflows'),
          makeToolDef('get_workflow'),
          makeToolDef('run_workflow'),
        ],
      })
    );

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const { isReadOnlyToolCall } = firstCall[0];
    expect(isReadOnlyToolCall).toBeTypeOf('function');
    const isReadOnly = (event: Parameters<NonNullable<typeof isReadOnlyToolCall>>[0]): boolean =>
      isReadOnlyToolCall!(event);

    const cases: [Parameters<typeof isReadOnly>[0], boolean][] = [
      // Browser reads share the per-tab runtime, lease queue and single take-over prompt, so they stay barriers.
      [createToolCall({ arguments: {}, name: 'kilo_browser_snapshot', tabId: 7 }), false],
      [createToolCall({ arguments: {}, name: 'kilo_browser_find', tabId: 7 }), false],
      [createToolCall({ arguments: {}, name: 'kilo_browser_take_screenshot', tabId: 7 }), false],
      [createToolCall({ arguments: {}, name: 'kilo_browser_click', tabId: 7 }), false],
      [
        {
          arguments: { query: 'kilo' },
          id: 'tc-search',
          name: 'web_search',
          tabId: 7,
          type: 'tool-call',
        },
        true,
      ],
      [
        {
          arguments: {},
          id: 'tc-list',
          name: 'search_workflows',
          tabId: 7,
          type: 'tool-call',
        },
        true,
      ],
      [
        {
          arguments: { workflowId: 'wf-1' },
          id: 'tc-run',
          name: 'run_workflow',
          tabId: 7,
          type: 'tool-call',
        },
        false,
      ],
      [
        {
          arguments: {},
          definitionSignature: 'sig',
          documentId: 'doc-1',
          id: 'tc-webmcp',
          name: 'double',
          tabId: 7,
          type: 'tool-call',
          webMcpOrigin: 'https://example.com',
        },
        false,
      ],
      [
        {
          arguments: { query: 'x' },
          id: 'tc-mcp',
          name: 'mcp_acme_search',
          remoteToolName: 'search',
          serverId: 'server-1',
          serverName: 'Acme',
          tabId: 7,
          type: 'tool-call',
        },
        false,
      ],
    ];

    expect(cases.map(([event]) => isReadOnly(event))).toStrictEqual(
      cases.map(([, expected]) => expected)
    );
  });

  it('classifies every canonical safe and workflow tool name for concurrent execution', async () => {
    vi.mocked(runLlmTurn).mockClear();
    const readOnlyWorkflowToolNames = new Set(['get_workflow', 'search_workflows']);
    expect(new Set(READ_ONLY_WORKFLOW_TOOL_NAMES)).toStrictEqual(readOnlyWorkflowToolNames);

    await runAgentLlmTurn(buildOptions({ mode: 'dangerous' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const isReadOnlyToolCall = firstCall[0].isReadOnlyToolCall!;
    const isReadOnly = (event: Parameters<NonNullable<typeof isReadOnlyToolCall>>[0]): boolean =>
      isReadOnlyToolCall(event);

    const safeCases: [Parameters<typeof isReadOnly>[0], boolean][] = SAFE_TOOL_NAMES.map(
      name =>
        [{ arguments: {}, id: `tc-safe-${name}`, name, tabId: 7, type: 'tool-call' }, true] as const
    );
    const workflowCases: [Parameters<typeof isReadOnly>[0], boolean][] = WORKFLOW_TOOL_NAMES.map(
      name =>
        [
          { arguments: {}, id: `tc-workflow-${name}`, name, tabId: 7, type: 'tool-call' },
          readOnlyWorkflowToolNames.has(name),
        ] as const
    );

    expect(
      [...safeCases, ...workflowCases].map(([event]) =>
        isReadOnly(event as Parameters<typeof isReadOnly>[0])
      )
    ).toStrictEqual([...safeCases, ...workflowCases].map(([, expected]) => expected));
  });

  it('routes a WebMCP event to executeWebMcpToolCall before any other branch', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(executeWebMcpToolCall).mockClear();
    vi.mocked(executeWorkflowToolCall).mockClear();

    vi.mocked(runLlmTurn).mockImplementation(async options => {
      const toolCall = {
        arguments: { value: 21 },
        definitionSignature: 'sig',
        documentId: 'doc-1',
        id: 'tc-1',
        name: 'double',
        tabId: 7,
        type: 'tool-call' as const,
        webMcpOrigin: 'https://example.com',
      };
      await options.executeToolCall(toolCall);
    });

    await runAgentLlmTurn(
      buildOptions({ mode: 'safe', workflowToolContext: makeWorkflowCtx('safe') })
    );

    expect(executeWebMcpToolCall).toHaveBeenCalledOnce();
    expect(executeWorkflowToolCall).not.toHaveBeenCalled();
  });

  it('lists the read-only kilo browser tools plus the non-browser safe tools first', async () => {
    vi.mocked(runLlmTurn).mockClear();

    await runAgentLlmTurn(buildOptions({ mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const names = firstCall[0].tools.map(tool => tool.function.name);

    expect(names).toStrictEqual([
      ...KILO_SAFE_BROWSER_TOOL_NAMES,
      'web_search',
      'search_memories',
      'get_memory',
    ]);
  });

  it('routes a kilo_browser_* event to executeKiloBrowserToolCall', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(executeKiloBrowserToolCall).mockClear();
    vi.mocked(runLlmTurn).mockImplementation(async options => {
      const toolCall = {
        arguments: { scale: 'css' },
        id: 'tc-shot',
        name: 'kilo_browser_take_screenshot' as const,
        tabId: 7,
        type: 'tool-call' as const,
      };
      await options.executeToolCall(toolCall);
    });

    await runAgentLlmTurn(buildOptions({ mode: 'safe' }));

    expect(executeKiloBrowserToolCall).toHaveBeenCalledOnce();
    expect(vi.mocked(executeKiloBrowserToolCall).mock.calls[0]![0].name).toBe(
      'kilo_browser_take_screenshot'
    );
    // Safe mode's read-only set cannot answer a dialog, so the message says so.
    expect(vi.mocked(executeKiloBrowserToolCall).mock.calls[0]![1]).toMatchObject({
      safeMode: true,
    });
  });

  it('converts a read-only kilo_browser_* gateway call to a browser tool-call event', async () => {
    vi.mocked(runLlmTurn).mockClear();

    await runAgentLlmTurn(buildOptions({ mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const events = firstCall[0].toToolCallEvents([
      { arguments: { scale: 'css' }, id: 'call-shot', name: 'kilo_browser_take_screenshot' },
    ]);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      arguments: { scale: 'css' },
      name: 'kilo_browser_take_screenshot',
      providerToolCallId: 'call-shot',
      tabId: 7,
      type: 'tool-call',
    });
  });

  it('refuses a non-read-only browser call in safe mode and keeps the refusal visible', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(executeKiloBrowserToolCall).mockClear();

    await runAgentLlmTurn(buildOptions({ mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const events = firstCall[0].toToolCallEvents([
      {
        arguments: { element: 'Save', target: 'e5' },
        id: 'call-click',
        name: 'kilo_browser_click',
      },
    ]);

    // The refusal travels with its call: the tool-call event renders the exchange and the tool-result event reaches the conversation and the model.
    expect(events).toHaveLength(2);
    const callEvent = events.find(event => event.type === 'tool-call');
    const refusal = events.find(event => event.type === 'tool-result');

    expect(callEvent).toMatchObject({
      arguments: { element: 'Save', target: 'e5' },
      name: 'kilo_browser_click',
      providerToolCallId: 'call-click',
      tabId: 7,
      type: 'tool-call',
    });
    expect(refusal).toMatchObject({
      error:
        'kilo_browser_click is not read-only: safe mode exposes only the Playwright MCP tools the upstream server marks with readOnlyHint, and this tool does not carry it. Switch to danger mode to run it.',
      ok: false,
      toolCallId: callEvent?.id,
      type: 'tool-result',
    });
  });

  it('uses the safe-mode tool round limit message', async () => {
    vi.mocked(runLlmTurn).mockClear();

    await runAgentLlmTurn(buildOptions({ mode: 'safe' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    expect(firstCall[0].tooManyToolRoundsMessage).toBe(
      'The model requested too many safe read rounds. Send another message to continue.'
    );
  });
});

describe('dangerous turn runner workflow wiring', () => {
  it('routes workflow tool calls to executeWorkflowToolCall', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(executeWorkflowToolCall).mockClear();

    vi.mocked(runLlmTurn).mockImplementation(async options => {
      const toolCall = {
        arguments: { workflowId: 'wf-1' },
        id: 'tc-1',
        name: 'run_workflow' as const,
        tabId: 7,
        type: 'tool-call' as const,
      };
      await options.executeToolCall(toolCall);
    });

    await runAgentLlmTurn(
      buildOptions({
        mode: 'dangerous',
        workflowToolContext: makeWorkflowCtx(),
        workflowTools: [],
      })
    );

    expect(executeWorkflowToolCall).toHaveBeenCalledOnce();
  });

  it('includes all six workflow tools in dangerous mode', async () => {
    vi.mocked(runLlmTurn).mockClear();

    await runAgentLlmTurn(
      buildOptions({
        mode: 'dangerous',
        workflowToolContext: makeWorkflowCtx(),
        workflowTools: [
          makeToolDef('search_workflows'),
          makeToolDef('get_workflow'),
          makeToolDef('save_workflow'),
          makeToolDef('save_memory'),
          makeToolDef('run_workflow'),
          makeToolDef('delete_workflow'),
        ],
      })
    );

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const [{ tools }] = firstCall;

    const webSearchIndex = tools.findIndex(tool => tool.function.name === 'web_search');
    const searchWorkflowsIndex = tools.findIndex(tool => tool.function.name === 'search_workflows');
    expect(webSearchIndex).toBeLessThan(searchWorkflowsIndex);
    expect(webSearchIndex).toBe(KILO_BROWSER_TOOL_NAMES.length);

    const workflowNames = tools
      .map(tool => tool.function.name)
      .filter(name =>
        [
          'search_workflows',
          'get_workflow',
          'save_workflow',
          'save_memory',
          'run_workflow',
          'delete_workflow',
        ].includes(name)
      );
    expect(workflowNames).toHaveLength(6);
  });

  it('uses the shared maxAgentToolRounds constant for the tool round limit', async () => {
    vi.mocked(runLlmTurn).mockClear();

    await runAgentLlmTurn(buildOptions({ mode: 'dangerous' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const [{ maxToolRounds }] = firstCall;
    expect(maxToolRounds).toBe(maxAgentToolRounds);
  });

  it('always discovers WebMCP tools regardless of allowWebMcpInSafeMode', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(discoverWebMcpTools).mockClear();
    vi.mocked(discoverWebMcpTools).mockResolvedValue({
      documentId: 'doc-1',
      tabOrigin: 'https://example.com',
      tools: [
        {
          description: 'D',
          inputSchema: {},
          name: 'double',
          origin: 'https://example.com',
          title: 'Double',
        },
      ],
    });

    await runAgentLlmTurn(buildOptions({ allowWebMcpInSafeMode: false, mode: 'dangerous' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const [{ prepareTools, tools }] = firstCall;

    const prepared = await prepareTools!();

    expect(discoverWebMcpTools).toHaveBeenCalledWith(7);
    expect(prepared).toHaveLength(tools.length + 1);
    expect(prepared.at(-1)!.function.name).toBe('double');
  });

  it('clears the route map when a later refresh returns an empty document, returning only fixed tools', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(discoverWebMcpTools).mockClear();
    vi.mocked(discoverWebMcpTools)
      .mockResolvedValueOnce({
        documentId: 'doc-1',
        tabOrigin: 'https://example.com',
        tools: [
          {
            description: 'D',
            inputSchema: {},
            name: 'double',
            origin: 'https://example.com',
            title: 'Double',
          },
        ],
      })
      .mockResolvedValueOnce({ documentId: '', tools: [] });

    await runAgentLlmTurn(buildOptions({ mode: 'dangerous' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const [{ executeToolCall, prepareTools, toToolCallEvents, tools }] = firstCall;

    const firstPrepared = await prepareTools!();
    expect(firstPrepared).toHaveLength(tools.length + 1);

    // A page-mutating browser call invalidates the cached discovery so the next prepare refreshes.
    await executeToolCall(createToolCall({ arguments: {}, name: 'kilo_browser_click', tabId: 7 }));

    const secondPrepared = await prepareTools!();
    expect(secondPrepared).toBe(tools);
    expect(discoverWebMcpTools).toHaveBeenCalledTimes(2);

    const events = toToolCallEvents([
      { arguments: { value: 21 }, id: 'tc-1', name: 'double' as KiloGatewayToolName },
    ]);
    expect(events).toHaveLength(0);
  });

  it('routes a WebMCP event to executeWebMcpToolCall before any other branch', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(executeWebMcpToolCall).mockClear();
    vi.mocked(executeWorkflowToolCall).mockClear();

    vi.mocked(runLlmTurn).mockImplementation(async options => {
      const toolCall = {
        arguments: { value: 21 },
        definitionSignature: 'sig',
        documentId: 'doc-1',
        id: 'tc-1',
        name: 'double',
        tabId: 7,
        type: 'tool-call' as const,
        webMcpOrigin: 'https://example.com',
      };
      await options.executeToolCall(toolCall);
    });

    await runAgentLlmTurn(
      buildOptions({ mode: 'dangerous', workflowToolContext: makeWorkflowCtx() })
    );

    expect(executeWebMcpToolCall).toHaveBeenCalledOnce();
    expect(executeWorkflowToolCall).not.toHaveBeenCalled();
  });

  it('lists every kilo browser tool in upstream order plus the non-browser tools', async () => {
    vi.mocked(runLlmTurn).mockClear();

    await runAgentLlmTurn(buildOptions({ mode: 'dangerous' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const names = firstCall[0].tools.map(tool => tool.function.name);

    expect(names).toStrictEqual([
      ...KILO_BROWSER_TOOL_NAMES,
      'web_search',
      'search_memories',
      'get_memory',
    ]);
    expect(names).toHaveLength(29);
  });

  it('routes a kilo_browser_* gateway call to a browser tool-call event without refusing', async () => {
    vi.mocked(runLlmTurn).mockClear();

    await runAgentLlmTurn(buildOptions({ mode: 'dangerous' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const events = firstCall[0].toToolCallEvents([
      {
        arguments: { element: 'Save', target: 'e5' },
        id: 'call-click',
        name: 'kilo_browser_click',
      },
    ]);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      arguments: { element: 'Save', target: 'e5' },
      name: 'kilo_browser_click',
      providerToolCallId: 'call-click',
      tabId: 7,
      type: 'tool-call',
    });
  });

  it('does not mark a danger-mode browser call as safe mode', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(executeKiloBrowserToolCall).mockClear();
    vi.mocked(runLlmTurn).mockImplementation(async options => {
      await options.executeToolCall({
        arguments: {},
        id: 'tc-snap',
        name: 'kilo_browser_snapshot' as const,
        tabId: 7,
        type: 'tool-call' as const,
      });
    });

    await runAgentLlmTurn(buildOptions({ mode: 'dangerous' }));

    // Danger mode has the handler, so its modal state names it.
    expect(vi.mocked(executeKiloBrowserToolCall).mock.calls[0]![1]).not.toMatchObject({
      safeMode: true,
    });
  });

  it('routes a kilo_browser_* event to executeKiloBrowserToolCall', async () => {
    vi.mocked(runLlmTurn).mockClear();
    vi.mocked(executeKiloBrowserToolCall).mockClear();

    vi.mocked(runLlmTurn).mockImplementation(async options => {
      const toolCall = {
        arguments: { text: 'Checkout' },
        id: 'tc-wait',
        name: 'kilo_browser_wait_for' as const,
        tabId: 7,
        type: 'tool-call' as const,
      };
      await options.executeToolCall(toolCall);
    });

    await runAgentLlmTurn(buildOptions({ mode: 'dangerous' }));

    expect(executeKiloBrowserToolCall).toHaveBeenCalledOnce();
    expect(vi.mocked(executeKiloBrowserToolCall).mock.calls[0]![0].name).toBe(
      'kilo_browser_wait_for'
    );
  });

  it('keeps the tool round limit and its message working', async () => {
    vi.mocked(runLlmTurn).mockClear();

    await runAgentLlmTurn(buildOptions({ maxToolRounds: 4, mode: 'dangerous' }));

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    expect(firstCall[0].maxToolRounds).toBe(4);
    expect(firstCall[0].tooManyToolRoundsMessage).toBe(
      'The model requested too many tool rounds. Send another message to continue.'
    );
  });

  it('routes mcp_* calls through remoteMcpRoutes and still emits an event for a missing route', async () => {
    vi.mocked(runLlmTurn).mockClear();

    await runAgentLlmTurn(
      buildOptions({
        mode: 'dangerous',
        remoteMcpRoutes: new Map([
          [
            'mcp_acme_search',
            {
              gatewayToolName: 'mcp_acme_search',
              remoteToolName: 'search',
              serverId: 'server-1',
              serverName: 'Acme',
            },
          ],
        ]),
      })
    );

    const firstCall = vi.mocked(runLlmTurn).mock.calls[0]!;
    const events = firstCall[0].toToolCallEvents([
      { arguments: { query: 'hi' }, id: 'call-1', name: 'mcp_acme_search' },
      { arguments: {}, id: 'call-2', name: 'mcp_missing_tool' },
    ]);

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      arguments: { query: 'hi' },
      name: 'mcp_acme_search',
      providerToolCallId: 'call-1',
      remoteToolName: 'search',
      serverId: 'server-1',
      serverName: 'Acme',
    });
    expect(events[1]).toMatchObject({
      name: 'mcp_missing_tool',
      remoteToolName: '',
      serverId: '',
      serverName: '',
    });
  });
});
