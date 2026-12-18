/* eslint-disable max-lines -- the grouped-transcript ordering and performance cases belong with the event suite they exercise. */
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
import type { AgentConversationEvent, GroupedConversationItem } from './agent-conversation';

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

  it('pairs only the first duplicate tool result and emits later ones standalone', () => {
    const toolCall = createToolCall({
      arguments: { url: 'https://example.com' },
      name: 'kilo_browser_navigate',
      tabId: 7,
    });
    const firstResult = createToolResult({
      ok: true,
      toolCallId: toolCall.id,
      value: 'first',
    });
    const secondResult = createToolResult({
      error: 'duplicate',
      ok: false,
      toolCallId: toolCall.id,
    });

    expect(groupConversationEvents([toolCall, firstResult, secondResult])).toStrictEqual([
      { result: firstResult, toolCall, type: 'tool-exchange' },
      { event: secondResult, type: 'event' },
    ]);
  });

  it('emits orphan tool results as standalone events', () => {
    const toolResult = createToolResult({
      ok: true,
      toolCallId: 'missing-call',
      value: 'orphan',
    });

    expect(groupConversationEvents([toolResult])).toStrictEqual([
      { event: toolResult, type: 'event' },
    ]);
  });

  it('preserves emission order when a tool result appears before its call', () => {
    const toolCall = createToolCall({
      arguments: { url: 'https://example.com' },
      name: 'kilo_browser_navigate',
      tabId: 7,
    });
    const toolResult = createToolResult({
      ok: true,
      toolCallId: toolCall.id,
      value: 'early',
    });

    expect(groupConversationEvents([toolResult, toolCall])).toStrictEqual([
      { event: toolResult, type: 'event' },
      { result: toolResult, toolCall, type: 'tool-exchange' },
    ]);
  });

  it('performs a linear number of event property accesses on large transcripts', () => {
    const callCount = 200;
    let accessCount = 0;
    const events: AgentConversationEvent[] = [];
    const expected: GroupedConversationItem[] = [];

    for (let index = 0; index < callCount; index += 1) {
      const toolCall = createToolCall({
        arguments: { url: `https://example.com/${index}` },
        name: 'kilo_browser_navigate',
        tabId: 7,
      });
      const toolResult = createToolResult({
        ok: true,
        toolCallId: toolCall.id,
        value: index,
      });
      events.push(toolCall, toolResult);
      expected.push({ result: toolResult, toolCall, type: 'tool-exchange' });
    }

    const instrumented = events.map(
      event =>
        new Proxy(event, {
          get(target, property, receiver) {
            accessCount += 1;
            return Reflect.get(target, property, receiver) as unknown;
          },
        })
    );

    const grouped = groupConversationEvents(instrumented);

    expect(grouped).toStrictEqual(expected);
    expect(accessCount).toBeLessThan(events.length * 20);
  });
});
