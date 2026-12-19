/* eslint-disable max-lines -- cohesive unit suite for conversation storage round-trip with schema validation */
import { describe, expect, it, vi } from 'vitest';
import {
  createCompactionSummary,
  createConversationErrorEvent,
  createRemoteMcpToolCall,
  createSafeToolCall,
  createToolCall,
  createToolResult,
  createUserMessage,
  createWebMcpToolCall,
  createWorkflowToolCall,
} from '@/src/shared/agent-conversation';
import { SAFE_TOOL_NAMES, WORKFLOW_TOOL_NAMES } from '@/src/shared/agent-conversation';
import { SUMMARY_PREFIX } from '@/src/shared/agent-context-compaction';
import type { AgentConversationEvent } from '@/src/shared/agent-conversation';
import type { StoredAgentConversationStore } from '@/src/shared/agent-conversation-tabs';
import { LEGACY_PAGE_TOOL_NAMES, conversationEventsSchema } from './agent-conversation-schemas';

// This module transitively imports the WXT '#imports' virtual module; stub it so the graph loads under vitest.
// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => ({
  browser: { runtime: { sendMessage: vi.fn() } },
  storage: { getItem: vi.fn(), removeItem: vi.fn(), setItem: vi.fn() },
}));

// eslint-disable-next-line import/first
import {
  MAX_STORED_CONVERSATIONS,
  MAX_STORED_EVENTS_PER_CONVERSATION,
  applyConversationRetention,
  normalizeStoredConversationStore,
  toPersistedConversationStore,
} from './agent-conversation-storage';

describe('remote MCP tool-call persistence round-trip', () => {
  it('survives a persist -> reload cycle without wiping the store', () => {
    const toolCall = createRemoteMcpToolCall({
      arguments: { city: 'Skopje' },
      name: 'mcp_fixture-mcp_get_weather',
      remoteToolName: 'get_weather',
      serverId: 'server-1',
      serverName: 'Fixture MCP',
    });
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [
            toolCall,
            createToolResult({
              ok: true,
              toolCallId: toolCall.id,
              value: { tempC: 21 },
            }),
          ],
          id: 'conversation-1',
          title: 'Weather chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    // Reload from storage output. A missing schema member fails whole-store parse (history reset).
    const reloaded = normalizeStoredConversationStore(toPersistedConversationStore(store));

    expect(reloaded).toBeDefined();
    expect(reloaded?.conversations).toHaveLength(1);
    expect(reloaded?.conversations[0]?.events).toStrictEqual([
      {
        arguments: { city: 'Skopje' },
        id: toolCall.id,
        name: 'mcp_fixture-mcp_get_weather',
        remoteToolName: 'get_weather',
        serverId: 'server-1',
        serverName: 'Fixture MCP',
        type: 'tool-call',
      },
      {
        id: reloaded?.conversations[0]?.events[1]?.id,
        ok: true,
        toolCallId: toolCall.id,
        type: 'tool-result',
        value: { tempC: 21 },
      },
    ]);
  });
});

describe('safe memory tool-call persistence round-trip', () => {
  it('keeps memoryId through a persist -> reload cycle', () => {
    const toolCall = createSafeToolCall({
      memoryId: 'memory-42',
      name: 'get_memory',
      tabId: 7,
    });
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [
            toolCall,
            createToolResult({
              ok: true,
              toolCallId: toolCall.id,
              value: { id: 'memory-42', text: 'saved' },
            }),
          ],
          id: 'conversation-1',
          title: 'Memory chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    const reloaded = normalizeStoredConversationStore(toPersistedConversationStore(store));

    expect(reloaded?.conversations[0]?.events[0]).toStrictEqual({
      id: toolCall.id,
      memoryId: 'memory-42',
      name: 'get_memory',
      tabId: 7,
      type: 'tool-call',
    });
  });

  it('drops retired page-tool fields from a stored safe tool call', () => {
    const store = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [
            {
              elementId: 'e12',
              id: 'ev-memory-query',
              memoryId: 'memory-42',
              name: 'search_memories',
              query: 'release notes',
              snapshotId: 'snapshot-1',
              tabId: 7,
              textStart: 100,
              type: 'tool-call',
            },
          ],
          id: 'conversation-1',
          title: 'Legacy memory chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    const reloaded = normalizeStoredConversationStore(store);

    expect(reloaded?.conversations[0]?.events).toStrictEqual([
      {
        id: 'ev-memory-query',
        memoryId: 'memory-42',
        name: 'search_memories',
        query: 'release notes',
        tabId: 7,
        type: 'tool-call',
      },
    ]);
  });
});

describe('workflow tool-call persistence round-trip', () => {
  it('survives a persist -> reload cycle for search_workflows', () => {
    const toolCall = createWorkflowToolCall({
      arguments: { query: 'checkout' },
      name: 'search_workflows',
      tabId: 7,
    });
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [
            toolCall,
            createToolResult({ ok: true, toolCallId: toolCall.id, value: { ok: true } }),
          ],
          id: 'conversation-1',
          title: 'search_workflows chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    const reloaded = normalizeStoredConversationStore(toPersistedConversationStore(store));

    expect(reloaded?.conversations[0]?.events[0]).toStrictEqual({
      arguments: { query: 'checkout' },
      id: toolCall.id,
      name: 'search_workflows',
      tabId: 7,
      type: 'tool-call',
    });
  });

  it('survives a persist -> reload cycle for get_workflow', () => {
    const toolCall = createWorkflowToolCall({
      arguments: { workflowId: 'wf-1' },
      name: 'get_workflow',
      tabId: 7,
    });
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [
            toolCall,
            createToolResult({ ok: true, toolCallId: toolCall.id, value: { ok: true } }),
          ],
          id: 'conversation-1',
          title: 'get_workflow chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    const reloaded = normalizeStoredConversationStore(toPersistedConversationStore(store));

    expect(reloaded?.conversations[0]?.events[0]).toStrictEqual({
      arguments: { workflowId: 'wf-1' },
      id: toolCall.id,
      name: 'get_workflow',
      tabId: 7,
      type: 'tool-call',
    });
  });

  it('survives a persist -> reload cycle for save_workflow and save_memory', () => {
    const saveCall = createWorkflowToolCall({
      arguments: { workflowId: 'wf-1' },
      name: 'save_workflow',
      tabId: 7,
    });
    const saveMemCall = createWorkflowToolCall({
      arguments: { workflowId: 'wf-1' },
      name: 'save_memory',
      tabId: 7,
    });

    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [saveCall, saveMemCall],
          id: 'conversation-1',
          title: 'save workflow chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    const reloaded = normalizeStoredConversationStore(toPersistedConversationStore(store));

    expect(reloaded?.conversations[0]?.events[0]).toStrictEqual({
      arguments: { workflowId: 'wf-1' },
      id: saveCall.id,
      name: 'save_workflow',
      tabId: 7,
      type: 'tool-call',
    });
    expect(reloaded?.conversations[0]?.events[1]).toStrictEqual({
      arguments: { workflowId: 'wf-1' },
      id: saveMemCall.id,
      name: 'save_memory',
      tabId: 7,
      type: 'tool-call',
    });
  });

  it('survives a persist -> reload cycle for run_workflow and delete_workflow', () => {
    const runCall = createWorkflowToolCall({
      arguments: { workflowId: 'wf-1' },
      name: 'run_workflow',
      tabId: 7,
    });
    const deleteCall = createWorkflowToolCall({
      arguments: { workflowId: 'wf-1' },
      name: 'delete_workflow',
      tabId: 7,
    });

    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [runCall, deleteCall],
          id: 'conversation-1',
          title: 'run/delete workflow chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    const reloaded = normalizeStoredConversationStore(toPersistedConversationStore(store));

    expect(reloaded?.conversations[0]?.events[0]).toStrictEqual({
      arguments: { workflowId: 'wf-1' },
      id: runCall.id,
      name: 'run_workflow',
      tabId: 7,
      type: 'tool-call',
    });
    expect(reloaded?.conversations[0]?.events[1]).toStrictEqual({
      arguments: { workflowId: 'wf-1' },
      id: deleteCall.id,
      name: 'delete_workflow',
      tabId: 7,
      type: 'tool-call',
    });
  });

  it('returns a defined store for a complete workflow round-trip', () => {
    const toolCall = createWorkflowToolCall({
      arguments: { workflowId: 'wf-1' },
      name: 'get_workflow',
      tabId: 7,
    });
    const result = createToolResult({
      ok: true,
      toolCallId: toolCall.id,
      value: { ok: true },
    });
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [toolCall, result],
          id: 'conversation-1',
          title: 'defined store test',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };
    const reloaded = normalizeStoredConversationStore(toPersistedConversationStore(store));
    expect(reloaded).toBeDefined();
    expect(reloaded?.conversations).toHaveLength(1);
  });
});
describe('retired browser tool migration on load', () => {
  it('loads a conversation persisted with the retired page tools and eval', () => {
    const store = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [
            {
              code: 'return document.title;',
              id: 'ev-eval',
              name: 'eval',
              tabId: 7,
              type: 'tool-call',
            },
            {
              id: 'ev-snapshot',
              name: 'get_page_snapshot',
              tabId: 7,
              textStart: 100,
              type: 'tool-call',
            },
            { id: 'ev-shot', name: 'get_viewport_screenshot', tabId: 7, type: 'tool-call' },
            {
              id: 'ev-find',
              name: 'find_in_page',
              query: 'checkout',
              tabId: 7,
              type: 'tool-call',
            },
            {
              elementId: 'e12',
              id: 'ev-element',
              name: 'get_element_details',
              snapshotId: 'snapshot-1',
              tabId: 7,
              type: 'tool-call',
            },
            {
              id: 'ev-memory',
              memoryId: 'memory-42',
              name: 'get_memory',
              tabId: 7,
              type: 'tool-call',
            },
            {
              id: 'ev-result',
              ok: true,
              toolCallId: 'ev-snapshot',
              type: 'tool-result',
              value: 'page text',
            },
          ],
          id: 'conversation-1',
          title: 'Legacy chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    const reloaded = normalizeStoredConversationStore(store);

    expect(reloaded?.conversations[0]?.events).toStrictEqual([
      {
        arguments: { function: 'return document.title;' },
        id: 'ev-eval',
        name: 'kilo_browser_evaluate',
        tabId: 7,
        type: 'tool-call',
      },
      {
        arguments: {},
        id: 'ev-snapshot',
        name: 'kilo_browser_snapshot',
        tabId: 7,
        type: 'tool-call',
      },
      {
        arguments: { scale: 'css' },
        id: 'ev-shot',
        name: 'kilo_browser_take_screenshot',
        tabId: 7,
        type: 'tool-call',
      },
      {
        arguments: { text: 'checkout' },
        id: 'ev-find',
        name: 'kilo_browser_find',
        tabId: 7,
        type: 'tool-call',
      },
      {
        arguments: { target: 'e12' },
        id: 'ev-element',
        name: 'kilo_browser_snapshot',
        tabId: 7,
        type: 'tool-call',
      },
      {
        id: 'ev-memory',
        memoryId: 'memory-42',
        name: 'get_memory',
        tabId: 7,
        type: 'tool-call',
      },
      {
        id: 'ev-result',
        ok: true,
        toolCallId: 'ev-snapshot',
        type: 'tool-result',
        value: 'page text',
      },
    ]);
  });
});

describe('compaction-summary persistence', () => {
  it('round-trips a compaction-summary event through storage schema validation', () => {
    const summary = createCompactionSummary(`${SUMMARY_PREFIX}Earlier context`);
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [summary, createUserMessage('next question')],
          id: 'conversation-1',
          title: 'Compacted chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    const reloaded = normalizeStoredConversationStore(toPersistedConversationStore(store));

    expect(reloaded?.conversations[0]?.events).toStrictEqual([
      { id: summary.id, text: `${SUMMARY_PREFIX}Earlier context`, type: 'compaction-summary' },
      {
        id: reloaded?.conversations[0]?.events[1]?.id,
        role: 'user',
        text: 'next question',
        type: 'message',
      },
    ]);
  });

  it('migrates a legacy leading assistant summary message to compaction-summary on load', () => {
    const store = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [
            {
              id: 'ev-summary',
              role: 'assistant',
              text: `${SUMMARY_PREFIX}Earlier context`,
              type: 'message',
            },
            {
              id: 'ev-user',
              role: 'user',
              text: 'next question',
              type: 'message',
            },
          ],
          id: 'conversation-1',
          title: 'Legacy compacted chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    const reloaded = normalizeStoredConversationStore(store);

    expect(reloaded?.conversations[0]?.events[0]).toStrictEqual({
      id: 'ev-summary',
      text: `${SUMMARY_PREFIX}Earlier context`,
      type: 'compaction-summary',
    });
  });

  it('does not migrate a non-leading assistant message that starts with the summary prefix', () => {
    const store = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [
            { id: 'ev-user-1', role: 'user', text: 'hello', type: 'message' },
            {
              id: 'ev-assistant',
              role: 'assistant',
              text: `${SUMMARY_PREFIX}quoted`,
              type: 'message',
            },
          ],
          id: 'conversation-1',
          title: 'Legacy chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    const reloaded = normalizeStoredConversationStore(store);

    expect(reloaded?.conversations[0]?.events[1]).toMatchObject({
      role: 'assistant',
      type: 'message',
    });
  });
});

describe('schema rejection of unknown workflow-shaped tool', () => {
  it('rejects a tool-call with arguments and a name not in WorkflowToolName', () => {
    const result = conversationEventsSchema.safeParse([
      {
        arguments: { query: 'checkout' },
        id: 'ev-1',
        name: 'unknown_workflow',
        tabId: 7,
        type: 'tool-call',
      },
    ]);
    expect(result.success).toBe(false);
  });

  it('accepts every canonical safe, workflow, and retired page tool name', () => {
    const names = [
      ...SAFE_TOOL_NAMES,
      ...WORKFLOW_TOOL_NAMES,
      ...Object.keys(LEGACY_PAGE_TOOL_NAMES),
    ];
    for (const name of names) {
      const result = conversationEventsSchema.safeParse([
        { arguments: {}, id: 'ev-canonical', name, tabId: 7, type: 'tool-call' },
      ]);
      expect(result.success, name).toBe(true);
    }
  });
});

describe('browser tool-call persistence round-trip', () => {
  it('preserves reasoningDetails through a persist -> reload cycle', () => {
    const toolCall = {
      ...createToolCall({ arguments: { target: 'e1' }, name: 'kilo_browser_click', tabId: 7 }),
      reasoningDetails: [{ data: 'abc', type: 'reasoning.encrypted' }],
    };
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [toolCall],
          id: 'conversation-1',
          title: 'Browser chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    const reloaded = normalizeStoredConversationStore(toPersistedConversationStore(store));

    expect(reloaded?.conversations[0]?.events[0]).toStrictEqual({
      arguments: { target: 'e1' },
      id: toolCall.id,
      name: 'kilo_browser_click',
      reasoningDetails: [{ data: 'abc', type: 'reasoning.encrypted' }],
      tabId: 7,
      type: 'tool-call',
    });
  });
});

describe('reasoning details survive a persist -> reload cycle for every tool-call family', () => {
  // The turn runner attaches the streamed reasoning to the first tool call of the turn whatever its family, and the gateway replay reads it back off that call.
  const reasoningDetails = [{ data: 'abc', type: 'reasoning.encrypted' }];

  const roundTrip = (event: AgentConversationEvent): AgentConversationEvent | undefined => {
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [event],
          id: 'conversation-1',
          title: 'Reasoning chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    return normalizeStoredConversationStore(toPersistedConversationStore(store))?.conversations[0]
      ?.events[0];
  };

  it('keeps reasoningDetails on a safe memory tool call', () => {
    const toolCall = {
      ...createSafeToolCall({ name: 'get_memory', tabId: 7 }),
      reasoningDetails,
    };

    expect(roundTrip(toolCall)).toStrictEqual({
      id: toolCall.id,
      name: 'get_memory',
      reasoningDetails,
      tabId: 7,
      type: 'tool-call',
    });
  });

  it('keeps reasoningDetails on a remote MCP tool call', () => {
    const toolCall = {
      ...createRemoteMcpToolCall({
        arguments: { city: 'Skopje' },
        name: 'mcp_fixture-mcp_get_weather',
        remoteToolName: 'get_weather',
        serverId: 'server-1',
        serverName: 'Fixture MCP',
      }),
      reasoningDetails,
    };

    expect(roundTrip(toolCall)).toStrictEqual({
      arguments: { city: 'Skopje' },
      id: toolCall.id,
      name: 'mcp_fixture-mcp_get_weather',
      reasoningDetails,
      remoteToolName: 'get_weather',
      serverId: 'server-1',
      serverName: 'Fixture MCP',
      type: 'tool-call',
    });
  });

  it('keeps reasoningDetails on a WebMCP tool call', () => {
    const toolCall = {
      ...createWebMcpToolCall({
        arguments: { query: 'kilo' },
        definitionSignature: '["search","Search","Find","https://example.com",{"type":"object"}]',
        documentId: 'doc-1',
        name: 'search',
        providerToolCallId: 'call_webmcp_1',
        tabId: 7,
        webMcpOrigin: 'https://example.com',
      }),
      reasoningDetails,
    };

    expect(roundTrip(toolCall)).toStrictEqual({
      arguments: { query: 'kilo' },
      definitionSignature: '["search","Search","Find","https://example.com",{"type":"object"}]',
      documentId: 'doc-1',
      id: toolCall.id,
      name: 'search',
      providerToolCallId: 'call_webmcp_1',
      reasoningDetails,
      tabId: 7,
      type: 'tool-call',
      webMcpOrigin: 'https://example.com',
    });
  });

  it('keeps reasoningDetails through the retired page tool migration', () => {
    const reloaded = normalizeStoredConversationStore({
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [
            {
              id: 'ev-snapshot',
              name: 'get_page_snapshot',
              reasoningDetails,
              tabId: 7,
              type: 'tool-call',
            },
          ],
          id: 'conversation-1',
          title: 'Legacy chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    });

    expect(reloaded?.conversations[0]?.events[0]).toStrictEqual({
      arguments: {},
      id: 'ev-snapshot',
      name: 'kilo_browser_snapshot',
      reasoningDetails,
      tabId: 7,
      type: 'tool-call',
    });
  });

  it('keeps reasoningDetails through the eval migration', () => {
    const reloaded = normalizeStoredConversationStore({
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [
            {
              code: 'return document.title;',
              id: 'ev-eval',
              name: 'eval',
              reasoningDetails,
              tabId: 7,
              type: 'tool-call',
            },
          ],
          id: 'conversation-1',
          title: 'Legacy chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    });

    expect(reloaded?.conversations[0]?.events[0]).toStrictEqual({
      arguments: { function: 'return document.title;' },
      id: 'ev-eval',
      name: 'kilo_browser_evaluate',
      reasoningDetails,
      tabId: 7,
      type: 'tool-call',
    });
  });
});

describe('web MCP tool-call persistence round-trip', () => {
  it('preserves every WebMCP route field through a persist -> reload cycle', () => {
    const toolCall = createWebMcpToolCall({
      arguments: { query: 'kilo' },
      definitionSignature: '["search","Search","Find","https://example.com",{"type":"object"}]',
      documentId: 'doc-1',
      name: 'search',
      providerToolCallId: 'call_webmcp_1',
      tabId: 7,
      webMcpOrigin: 'https://example.com',
    });
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [
            toolCall,
            createToolResult({ ok: true, toolCallId: toolCall.id, value: { hits: 2 } }),
          ],
          id: 'conversation-1',
          title: 'WebMCP chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    const reloaded = normalizeStoredConversationStore(toPersistedConversationStore(store));

    expect(reloaded?.conversations[0]?.events[0]).toStrictEqual({
      arguments: { query: 'kilo' },
      definitionSignature: '["search","Search","Find","https://example.com",{"type":"object"}]',
      documentId: 'doc-1',
      id: toolCall.id,
      name: 'search',
      providerToolCallId: 'call_webmcp_1',
      tabId: 7,
      type: 'tool-call',
      webMcpOrigin: 'https://example.com',
    });
  });
});

describe('error event persistence round-trip', () => {
  it('keeps the notice, its server reason and its retry through a persist -> reload cycle', () => {
    const errorEvent = createConversationErrorEvent({
      detail: 'Insufficient credits',
      retry: 'compaction',
      title: "You're out of credits.",
    });
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [
            errorEvent,
            createConversationErrorEvent({ retry: 'turn', title: 'Server busy.' }),
          ],
          id: 'conversation-1',
          title: 'Failed turn',
          updatedAt: '2026-07-01T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    const reloaded = normalizeStoredConversationStore(toPersistedConversationStore(store));

    expect(reloaded?.conversations[0]?.events).toStrictEqual([
      {
        detail: 'Insufficient credits',
        id: errorEvent.id,
        retry: 'compaction',
        title: "You're out of credits.",
        type: 'error',
      },
      {
        id: reloaded?.conversations[0]?.events[1]?.id,
        retry: 'turn',
        title: 'Server busy.',
        type: 'error',
      },
    ]);
  });
});

describe('discriminated event schema dispatch', () => {
  it('dispatches on the event type without probing sibling branches', () => {
    let typeReads = 0;
    const event = {
      detail: 'Insufficient credits',
      id: 'ev-error-1',
      title: "You're out of credits.",
      get type() {
        typeReads++;
        return 'error';
      },
    };

    const result = conversationEventsSchema.safeParse([event]);

    expect(result.success).toBe(true);
    // Discriminated dispatch reads the key to select a branch, then the selected schema reads it once.
    expect(typeReads).toBeLessThanOrEqual(2);
  });

  it('rejects unknown event types', () => {
    const result = conversationEventsSchema.safeParse([{ id: 'ev-unknown', type: 'unknown' }]);

    expect(result.success).toBe(false);
  });
});

describe('single-pass store hydration parse', () => {
  it('does not re-run conversationEventsSchema.safeParse on validated store events', () => {
    const event = createUserMessage('hello');
    const persisted = toPersistedConversationStore({
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [event],
          id: 'conversation-1',
          title: 'Hydration chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    });
    const safeParse = vi.spyOn(conversationEventsSchema, 'safeParse');

    try {
      const reloaded = normalizeStoredConversationStore(persisted);

      expect(reloaded?.conversations[0]?.events).toHaveLength(1);
      expect(safeParse).not.toHaveBeenCalled();
    } finally {
      safeParse.mockRestore();
    }
  });

  it('preserves store and conversation references when nothing needs stripping', () => {
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [createUserMessage('hello')],
          id: 'conversation-1',
          title: 'Unchanged chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };

    expect(toPersistedConversationStore(store)).toBe(store);
  });

  it('caps persisted events and drops orphaned leading tool results', () => {
    const events: AgentConversationEvent[] = [];
    for (let index = 0; index < 5; index += 1) {
      events.push({ id: `m-${index}`, role: 'user', text: 'm', type: 'message' });
    }
    events.push({
      id: 'orphaned-result',
      ok: true,
      toolCallId: 'truncated-call',
      type: 'tool-result',
    });
    for (let index = 6; index < MAX_STORED_EVENTS_PER_CONVERSATION + 5; index += 1) {
      events.push({ id: `m-${index}`, role: 'user', text: 'm', type: 'message' });
    }
    expect(events).toHaveLength(MAX_STORED_EVENTS_PER_CONVERSATION + 5);

    const retained = applyConversationRetention({
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events,
          id: 'conversation-1',
          title: 'Long chat',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    });

    const retainedEvents = retained.conversations.flatMap(conversation => conversation.events);
    expect(retainedEvents.length).toBeLessThanOrEqual(MAX_STORED_EVENTS_PER_CONVERSATION);
    expect(retainedEvents[0]?.type).toBe('message');
    expect(retainedEvents.at(-1)?.id).toBe(`m-${MAX_STORED_EVENTS_PER_CONVERSATION + 4}`);
  });

  it('preserves the latest user message when trimming a long single-turn conversation', () => {
    const userMessage = createUserMessage('long task');
    const events: AgentConversationEvent[] = [userMessage];
    for (let index = 0; index < MAX_STORED_EVENTS_PER_CONVERSATION + 10; index += 1) {
      events.push({
        id: `assistant-${index}`,
        role: 'assistant',
        text: 'step',
        type: 'message',
      });
    }

    const retained = applyConversationRetention({
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events,
          id: 'conversation-1',
          title: 'Long single turn',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    });

    const retainedEvents = retained.conversations.flatMap(conversation => conversation.events);
    expect(retainedEvents).toHaveLength(MAX_STORED_EVENTS_PER_CONVERSATION);
    expect(retainedEvents[0]).toBe(userMessage);
    expect(retainedEvents.at(-1)?.id).toBe(`assistant-${MAX_STORED_EVENTS_PER_CONVERSATION + 9}`);
  });

  it('drops orphaned tool results from a truncated parallel tool batch', () => {
    const callA = createToolCall({
      arguments: { scale: 'css' },
      name: 'kilo_browser_take_screenshot',
      tabId: 1,
    });
    const callB = createToolCall({
      arguments: { target: 'e1' },
      name: 'kilo_browser_click',
      tabId: 1,
    });
    const resultA = createToolResult({
      ok: true,
      toolCallId: callA.id,
      value: { dataUrl: 'data:image/png;base64,c2VjcmV0', mediaType: 'image/png' },
    });
    const resultB = createToolResult({ ok: true, toolCallId: callB.id, value: { ok: true } });
    const events: AgentConversationEvent[] = [
      { id: 'filler', role: 'assistant', text: 'filler', type: 'message' },
      callA,
      callB,
      resultA,
      resultB,
      createUserMessage('after batch'),
    ];
    for (let index = events.length; index < MAX_STORED_EVENTS_PER_CONVERSATION + 2; index += 1) {
      events.push({ id: `tail-${index}`, role: 'assistant', text: 'tail', type: 'message' });
    }

    const retained = applyConversationRetention({
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events,
          id: 'conversation-1',
          title: 'Parallel batch',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    });

    const retainedEvents = retained.conversations.flatMap(conversation => conversation.events);
    expect(retainedEvents.some(event => event.id === callB.id)).toBe(true);
    expect(retainedEvents.some(event => event.id === resultB.id)).toBe(true);
    expect(retainedEvents.some(event => event.id === resultA.id)).toBe(false);
    expect(retainedEvents[0]?.id).toBe(callB.id);
  });

  it('evicts only the oldest closed conversations while preserving active and open tabs', () => {
    const conversations = Array.from({ length: MAX_STORED_CONVERSATIONS + 5 }, (_value, index) => ({
      events: [createUserMessage(`hello ${index}`)],
      id: `conversation-${index + 1}`,
      title: `Conversation ${index + 1}`,
      updatedAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
    }));
    const openConversationIds = ['conversation-1', 'conversation-2'];
    const retained = applyConversationRetention({
      activeConversationId: 'conversation-1',
      conversations,
      openConversationIds,
    });

    expect(retained.conversations.map(conversation => conversation.id)).toStrictEqual([
      'conversation-1',
      'conversation-2',
      ...Array.from(
        { length: MAX_STORED_CONVERSATIONS - 2 },
        (_value, index) => `conversation-${index + 8}`
      ),
    ]);
    expect(retained.openConversationIds).toStrictEqual(openConversationIds);
  });

  it('keeps untouched conversation references when a screenshot is stripped elsewhere', () => {
    const call = createToolCall({
      arguments: { scale: 'css' },
      name: 'kilo_browser_take_screenshot',
      tabId: 1,
    });
    const result = createToolResult({
      ok: true,
      toolCallId: call.id,
      value: { dataUrl: 'data:image/png;base64,c2VjcmV0', mediaType: 'image/png' },
    });
    const untouched: StoredAgentConversationStore['conversations'][number] = {
      events: [createUserMessage('hello')],
      id: 'conversation-1',
      title: 'Unchanged chat',
      updatedAt: '2026-06-30T00:00:00.000Z',
    };
    const changed: StoredAgentConversationStore['conversations'][number] = {
      events: [call, result],
      id: 'conversation-2',
      title: 'Screenshot chat',
      updatedAt: '2026-06-30T00:00:00.000Z',
    };
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [untouched, changed],
      openConversationIds: ['conversation-1'],
    };

    const persisted = toPersistedConversationStore(store);

    expect(persisted).not.toBe(store);
    expect(persisted.conversations[0]).toBe(untouched);
    expect(persisted.conversations[1]).not.toBe(changed);
    expect(persisted.conversations[1]?.events).toStrictEqual([
      call,
      {
        ...result,
        value: {
          mediaType: 'image/png',
          note: 'Viewport screenshot omitted from persisted history.',
        },
      },
    ]);
  });
});
