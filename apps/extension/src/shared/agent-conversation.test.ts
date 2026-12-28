/* eslint-disable max-lines */
import { describe, expect, it, vi } from 'vitest';
import {
  createAssistantMessage,
  createRemoteMcpToolCall,
  createThinkingBlock,
  createToolCall,
  createToolResult,
  createUserMessage,
  createWorkflowToolCall,
  getConversationScrollKey,
  groupConversationEvents,
} from './agent-conversation';
import type {
  AgentConversationEvent,
  ConversationItemList,
  GroupedConversationItem,
} from './agent-conversation';

const expectToolExchange = (
  item: GroupedConversationItem | undefined
): Extract<GroupedConversationItem, { readonly type: 'tool-exchange' }> => {
  if (item?.type !== 'tool-exchange') {
    throw new Error('Expected a tool-exchange item');
  }
  return item;
};

const expectEventItem = (
  item: GroupedConversationItem | undefined
): Extract<GroupedConversationItem, { readonly type: 'event' }> => {
  if (item?.type !== 'event') {
    throw new Error('Expected an event item');
  }
  return item;
};

const createCountedEventGetter =
  (event: AgentConversationEvent, countRead: () => void): (() => AgentConversationEvent) =>
  () => {
    countRead();
    return event;
  };

describe('agent conversation events', () => {
  it('creates stable conversation events for messages and browser tools', () => {
    const userMessage = createUserMessage('Inspect the page');
    const assistantMessage = createAssistantMessage('I can do that.');
    const thinkingBlock = createThinkingBlock('I should inspect the title.');
    const toolCall = createToolCall({
      arguments: { function: 'return document.title;' },
      name: 'kilo_browser_evaluate',
      tabId: 7,
    });
    const toolResult = createToolResult({
      ok: true,
      toolCallId: 'event-3',
      value: 'Kilo',
    });

    const { id: userMessageId, ...userMessagePayload } = userMessage;
    const { id: assistantMessageId, ...assistantMessagePayload } = assistantMessage;
    const { id: thinkingBlockId, ...thinkingBlockPayload } = thinkingBlock;
    const { id: toolCallId, ...toolCallPayload } = toolCall;
    const { id: toolResultId, ...toolResultPayload } = toolResult;

    expect({
      assistantMessageIdType: typeof assistantMessageId,
      assistantMessagePayload,
      thinkingBlockIdType: typeof thinkingBlockId,
      thinkingBlockPayload,
      toolCallIdType: typeof toolCallId,
      toolCallPayload,
      toolResultIdType: typeof toolResultId,
      toolResultPayload,
      userMessageIdType: typeof userMessageId,
      userMessagePayload,
    }).toStrictEqual({
      assistantMessageIdType: 'string',
      assistantMessagePayload: {
        role: 'assistant',
        text: 'I can do that.',
        type: 'message',
      },
      thinkingBlockIdType: 'string',
      thinkingBlockPayload: {
        text: 'I should inspect the title.',
        type: 'thinking',
      },
      toolCallIdType: 'string',
      toolCallPayload: {
        arguments: { function: 'return document.title;' },
        name: 'kilo_browser_evaluate',
        tabId: 7,
        type: 'tool-call',
      },
      toolResultIdType: 'string',
      toolResultPayload: {
        ok: true,
        toolCallId: 'event-3',
        type: 'tool-result',
        value: 'Kilo',
      },
      userMessageIdType: 'string',
      userMessagePayload: {
        role: 'user',
        text: 'Inspect the page',
        type: 'message',
      },
    });
  });

  it('groups matching browser tool calls and results into one transcript item', () => {
    const userMessage = createUserMessage('Inspect');
    const toolCall = createToolCall({
      arguments: { function: 'return document.title;' },
      name: 'kilo_browser_evaluate',
      tabId: 7,
    });
    const toolResult = createToolResult({
      ok: true,
      toolCallId: toolCall.id,
      value: 'Kilo',
    });
    const assistantMessage = createAssistantMessage('The browser tool returned Kilo.');

    expect(
      groupConversationEvents([userMessage, toolCall, toolResult, assistantMessage])
    ).toStrictEqual([
      { event: userMessage, type: 'event' },
      { result: toolResult, toolCall, type: 'tool-exchange' },
      { event: assistantMessage, type: 'event' },
    ]);
  });

  it('changes the scroll key when a streamed message grows in place', () => {
    const assistantMessage = createAssistantMessage('Streaming');
    const firstKey = getConversationScrollKey(groupConversationEvents([assistantMessage]));
    const nextKey = getConversationScrollKey(
      groupConversationEvents([{ ...assistantMessage, text: 'Streaming more tokens' }])
    );

    expect(nextKey).not.toBe(firstKey);
  });

  it('does not reuse event ids across extension reloads', async () => {
    vi.resetModules();
    const firstSession = await import('./agent-conversation');
    const firstId = firstSession.createAssistantMessage('First session reply').id;

    vi.resetModules();
    const secondSession = await import('./agent-conversation');
    const secondId = secondSession.createAssistantMessage('Second session reply').id;

    expect(secondId).not.toBe(firstId);
  });

  it('changes the scroll key when a streamed thinking block grows in place', () => {
    const thinkingBlock = createThinkingBlock('Thinking');
    const firstKey = getConversationScrollKey(groupConversationEvents([thinkingBlock]));
    const nextKey = getConversationScrollKey(
      groupConversationEvents([{ ...thinkingBlock, text: 'Thinking more tokens' }])
    );

    expect(nextKey).not.toBe(firstKey);
  });

  it('marks an in-flight agent tool exchange in the scroll key', () => {
    const toolCall = {
      arguments: { filePath: 'src/auth.ts' },
      id: 'tc-agent',
      name: 'read',
      source: 'agent' as const,
      type: 'tool-call' as const,
    };
    const items: GroupedConversationItem[] = [{ toolCall, type: 'tool-exchange' }];

    expect(getConversationScrollKey(items)).toBe('tc-agent:running');
  });

  it('uses only the list length and tail item for multi-item scroll keys', () => {
    const tailMessage = createAssistantMessage('tail');
    const items: GroupedConversationItem[] = [
      { event: createUserMessage('first'), type: 'event' },
      { event: tailMessage, type: 'event' },
    ];

    Object.defineProperty(items, 0, {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('interior scroll-key item read');
      },
    });

    expect(getConversationScrollKey(items)).toBe(`2|${tailMessage.id}:${tailMessage.text.length}`);
    expect(getConversationScrollKey([])).toBe('');
  });

  it('changes the multi-item scroll key on append, tail growth, and tool completion', () => {
    const firstMessage = createAssistantMessage('first');
    const tailMessage = createAssistantMessage('streaming');
    const twoItems: GroupedConversationItem[] = [
      { event: firstMessage, type: 'event' },
      { event: tailMessage, type: 'event' },
    ];
    const firstKey = getConversationScrollKey(twoItems);

    const grownTailKey = getConversationScrollKey([
      twoItems[0]!,
      { event: { ...tailMessage, text: 'streaming more' }, type: 'event' },
    ]);
    const appendedKey = getConversationScrollKey([
      ...twoItems,
      { event: createUserMessage('next'), type: 'event' },
    ]);

    const toolCall = {
      arguments: { filePath: 'src/auth.ts' },
      id: 'tc-agent',
      name: 'read',
      source: 'agent' as const,
      type: 'tool-call' as const,
    };
    const runningKey = getConversationScrollKey([
      twoItems[0]!,
      { toolCall, type: 'tool-exchange' },
    ]);
    const result = createToolResult({ ok: true, toolCallId: toolCall.id, value: 'done' });
    const completedKey = getConversationScrollKey([
      twoItems[0]!,
      { result, toolCall, type: 'tool-exchange' },
    ]);

    expect(grownTailKey).not.toBe(firstKey);
    expect(appendedKey).not.toBe(firstKey);
    expect(runningKey).not.toBe(firstKey);
    expect(completedKey).not.toBe(runningKey);
  });

  it('keeps the result id in the scroll key once the tool exchange completes', () => {
    const toolCall = {
      arguments: { filePath: 'src/auth.ts' },
      id: 'tc-agent',
      name: 'read',
      source: 'agent' as const,
      type: 'tool-call' as const,
    };
    const result = createToolResult({
      ok: true,
      toolCallId: toolCall.id,
      value: 'export const guard = () => true;',
    });
    const items: GroupedConversationItem[] = [{ result, toolCall, type: 'tool-exchange' }];

    expect(getConversationScrollKey(items)).toBe(`tc-agent:${result.id}`);
  });

  it('creates a generic browser tool-call event with the upstream arguments verbatim', () => {
    const toolCall = createToolCall({
      arguments: { element: 'Save', nested: { deep: { value: [1, 2, 3] } }, ref: 'e5' },
      name: 'kilo_browser_click',
      providerToolCallId: 'call-1',
      tabId: 7,
    });
    const { id: _id, ...payload } = toolCall;

    expect(payload).toStrictEqual({
      arguments: { element: 'Save', nested: { deep: { value: [1, 2, 3] } }, ref: 'e5' },
      name: 'kilo_browser_click',
      providerToolCallId: 'call-1',
      tabId: 7,
      type: 'tool-call',
    });
  });

  it('creates remote MCP tool-call events', () => {
    const toolCall = createRemoteMcpToolCall({
      arguments: { query: 'kilo' },
      name: 'mcp_github_search_repos',
      providerToolCallId: 'call-1',
      remoteToolName: 'search_repos',
      serverId: 'server-1',
      serverName: 'GitHub',
    });
    const { id: _id, ...payload } = toolCall;

    expect(payload).toStrictEqual({
      arguments: { query: 'kilo' },
      name: 'mcp_github_search_repos',
      providerToolCallId: 'call-1',
      remoteToolName: 'search_repos',
      serverId: 'server-1',
      serverName: 'GitHub',
      type: 'tool-call',
    });
  });

  it('groups an in-flight tool call as a running exchange', () => {
    const toolCall = createToolCall({
      arguments: { url: 'https://example.com' },
      name: 'kilo_browser_navigate',
      tabId: 7,
    });

    expect(groupConversationEvents([toolCall])).toStrictEqual([
      { toolCall, type: 'tool-exchange' },
    ]);
  });

  it('groups workflow tool calls and results into one transcript item', () => {
    const toolCall = createWorkflowToolCall({
      arguments: { workflowId: 'wf-1' },
      name: 'run_workflow',
      tabId: 7,
    });
    const toolResult = createToolResult({
      ok: true,
      toolCallId: toolCall.id,
      value: { done: true, result: 'Completed' },
    });

    expect(groupConversationEvents([toolCall, toolResult])).toStrictEqual([
      { result: toolResult, toolCall, type: 'tool-exchange' },
    ]);
  });

  it('handles out-of-order, duplicate, and orphaned tool results', () => {
    const firstCall = createToolCall({
      arguments: { url: 'https://example.com/one' },
      name: 'kilo_browser_navigate',
      tabId: 7,
    });
    const secondCall = createToolCall({
      arguments: { url: 'https://example.com/two' },
      name: 'kilo_browser_navigate',
      tabId: 7,
    });
    const secondResult = createToolResult({
      ok: true,
      toolCallId: secondCall.id,
      value: 'two',
    });
    const firstResult = createToolResult({
      ok: true,
      toolCallId: firstCall.id,
      value: 'one',
    });
    const duplicateResult = createToolResult({
      error: 'duplicate',
      ok: false,
      toolCallId: firstCall.id,
    });
    const orphanResult = createToolResult({
      ok: true,
      toolCallId: 'missing-call',
      value: 'orphan',
    });

    const groupedItems = groupConversationEvents([
      firstCall,
      secondCall,
      secondResult,
      firstResult,
      duplicateResult,
      orphanResult,
    ]);

    expect(groupedItems).toStrictEqual([
      { result: firstResult, toolCall: firstCall, type: 'tool-exchange' },
      { result: secondResult, toolCall: secondCall, type: 'tool-exchange' },
      { event: duplicateResult, type: 'event' },
      { event: orphanResult, type: 'event' },
    ]);

    const [firstItem, secondItem, duplicateItem, orphanItem] = groupedItems;

    expect([
      expectToolExchange(firstItem).toolCall === firstCall,
      expectToolExchange(firstItem).result === firstResult,
      expectToolExchange(secondItem).toolCall === secondCall,
      expectToolExchange(secondItem).result === secondResult,
      expectEventItem(duplicateItem).event === duplicateResult,
      expectEventItem(orphanItem).event === orphanResult,
    ]).toStrictEqual([true, true, true, true, true, true]);
  });

  it('emits a result before its tool call standalone and still pairs the later call', () => {
    const toolCall = createToolCall({
      arguments: { url: 'https://example.com' },
      name: 'kilo_browser_navigate',
      tabId: 7,
    });
    const earlyResult = createToolResult({
      ok: true,
      toolCallId: toolCall.id,
      value: 'navigated',
    });

    const groupedItems = groupConversationEvents([earlyResult, toolCall]);

    expect(groupedItems).toStrictEqual([
      { event: earlyResult, type: 'event' },
      { result: earlyResult, toolCall, type: 'tool-exchange' },
    ]);

    const [standaloneItem, pairedItem] = groupedItems;

    expect(expectEventItem(standaloneItem).event).toBe(earlyResult);
    expect(expectToolExchange(pairedItem).toolCall).toBe(toolCall);
    expect(expectToolExchange(pairedItem).result).toBe(earlyResult);
  });

  it('computes scroll keys through the indexed ConversationItemList interface', () => {
    const items: GroupedConversationItem[] = [
      {
        event: { id: 'm1', role: 'assistant', text: 'first', type: 'message' },
        type: 'event',
      },
      {
        event: { id: 'm2', role: 'assistant', text: 'second', type: 'message' },
        type: 'event',
      },
    ];
    const indexedItems: ConversationItemList = {
      at: (index: number): GroupedConversationItem | undefined => items.at(index),
      length: items.length,
    };

    expect(getConversationScrollKey(indexedItems)).toBe(getConversationScrollKey(items));
    expect(getConversationScrollKey(indexedItems)).toBe('2|m2:6');
  });

  it('returns no items for an empty event list', () => {
    expect(groupConversationEvents([])).toStrictEqual([]);
  });

  it('looks up tool results with linear element reads across many tool calls', () => {
    const pairCount = 100;
    const events: AgentConversationEvent[] = [];
    const reads = { count: 0 };
    const countRead = () => {
      reads.count += 1;
    };

    for (let index = 0; index < pairCount; index++) {
      const toolCall = createToolCall({
        arguments: { index },
        name: 'kilo_browser_navigate',
        tabId: 7,
      });
      const toolResult = createToolResult({
        ok: true,
        toolCallId: toolCall.id,
        value: index,
      });

      for (const event of [toolCall, toolResult]) {
        Object.defineProperty(events, events.length, {
          configurable: true,
          enumerable: true,
          get: createCountedEventGetter(event, countRead),
        });
      }
    }

    const groupedItems = groupConversationEvents(events);

    expect(groupedItems).toHaveLength(pairCount);
    expect(reads.count).toBeLessThanOrEqual(events.length * 3);
  });
});
