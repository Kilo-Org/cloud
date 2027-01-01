/* eslint-disable max-lines, sort-keys, no-promise-executor-return, promise/avoid-new, promise/prefer-await-to-then, jest/no-conditional-in-test, consistent-type-imports, jest/no-untyped-mock-factory, vitest/prefer-import-in-mock -- Retry fixtures need attempt-conditional fakes and raw promises; the typed stream-client mock needs importOriginal. */
import { ERROR_FINISH_REASONS } from '@kilocode/app-shared/utils';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createToolCall, createToolResult, createUserMessage } from './agent-conversation';
import type { AgentConversationEvent } from './agent-conversation';
import type { FetchLike } from './kilo-api-url';
import { maxAgentToolRounds } from './agent-tool-round-limit';
import type {
  KiloGatewayChatCompletion,
  KiloGatewayToolCallRequest,
  KiloGatewayToolDefinition,
} from './kilo-api-client';
import {
  runLlmTurn,
  STOPPED_MESSAGE,
  STREAM_RETRY_DELAYS_MS,
  TARGET_TAB_UNAVAILABLE_ABORT_REASON,
} from './agent-llm-turn-runner-core';
import { buildGatewayMessagesFromEvents } from './agent-llm-harness';
import type { EvalTabResult } from './tab-debugger';

const kiloApiClientMocks = vi.hoisted(() => ({
  fetchKiloGatewayChatCompletionStream: vi.fn(),
}));

// Delegate to the real stream client by default so existing tests are unaffected; the prepareTools tests override per-call.
vi.mock('./kilo-api-client', async importOriginal => {
  const actual = await importOriginal<typeof import('./kilo-api-client')>();
  kiloApiClientMocks.fetchKiloGatewayChatCompletionStream.mockImplementation(
    actual.fetchKiloGatewayChatCompletionStream
  );
  return {
    ...actual,
    fetchKiloGatewayChatCompletionStream: kiloApiClientMocks.fetchKiloGatewayChatCompletionStream,
  };
});

const stringBodySchema = z.string();
const requestBodySchema = z.looseObject({ messages: z.array(z.unknown()) });
const FAST_RETRY_DELAYS_MS = [10, 20];

// The stream gate validates streamed tool-call names against the offered `tools` set.
// Fixtures stream a `kilo_browser_snapshot` call, so the offered set must include that name.
const getPageSnapshotTool: KiloGatewayToolDefinition = {
  function: {
    description: 'Read a bounded, sanitized snapshot of the selected browser tab.',
    name: 'kilo_browser_snapshot',
    parameters: { type: 'object' },
  },
  type: 'function',
};

function* createGatewayResponses(): Generator<Response, Response> {
  yield streamResponse([
    'data: {"choices":[{"delta":{"content":"Reading"}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snapshot","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]}}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":5,"total_tokens":105,"cost":0.0007}}\n\n',
    'data: [DONE]\n\n',
  ]);
  yield streamResponse([
    'data: {"choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":200,"completion_tokens":3,"total_tokens":203,"cost":0.001}}\n\n',
    'data: [DONE]\n\n',
  ]);
  return streamResponse(['data: [DONE]\n\n']);
}

function* createToolOnlyGatewayResponses(rounds: number): Generator<Response, Response> {
  for (let index = 0; index < rounds; index += 1) {
    yield streamResponse([
      `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snapshot_${index}","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]}}]}\n\n`,
      'data: [DONE]\n\n',
    ]);
  }

  return streamResponse([
    'data: {"choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ]);
}

const streamResponse = (chunks: string[]): Response => {
  const encoder = new TextEncoder();

  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }

        controller.close();
      },
    }),
    {
      headers: { 'Content-Type': 'text/event-stream' },
      status: 200,
    }
  );
};

describe('agent LLM turn runner core', () => {
  it('forwards completion usage to onUsage', async () => {
    const usageCalls: unknown[] = [];
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"completion_tokens":5,"prompt_tokens":999,"total_tokens":1004,"cost":0.0123}}\n\n',
        'data: [DONE]\n\n',
      ]);

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: () => {},
      conversationEvents: [createUserMessage('Hello')],
      executeToolCall: () => Promise.resolve({ ok: true, value: { text: '' } }),
      fetch,
      maxToolRounds: 4,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      onUsage: usage => usageCalls.push(usage),
      signal: undefined,
      toToolCallEvents: () => [],
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many rounds.',
      tools: [],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    expect(usageCalls).toContainEqual({
      costUsd: 0.0123,
      promptTokens: 999,
    });
  });

  it('streams, runs tools, and continues with tool results', async () => {
    const appendedEvents: AgentConversationEvent[] = [];
    const updatedMessages: string[] = [];
    const usageCalls: unknown[] = [];
    const fetchCalls: unknown[] = [];
    const responses = createGatewayResponses();
    const fetch: FetchLike = (_input, init) => {
      fetchCalls.push(JSON.parse(stringBodySchema.parse(init?.body)));

      return responses.next().value;
    };

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: events => {
        appendedEvents.push(...events);
      },
      conversationEvents: [createUserMessage('Inspect this page')],
      executeToolCall: () => Promise.resolve({ ok: true, value: { text: 'Page text' } }),
      fetch,
      maxToolRounds: 4,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'The model did not return a response.',
      onUsage: usage => usageCalls.push(usage),
      signal: undefined,
      toToolCallEvents: (toolCalls: KiloGatewayToolCallRequest[]) =>
        toolCalls.map(toolCall =>
          createToolCall({
            arguments: {},
            name: 'kilo_browser_snapshot',
            providerToolCallId: toolCall.id,
            tabId: 123,
          })
        ),
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many tool rounds.',
      tools: [getPageSnapshotTool],
      updateAssistantMessage: (_eventId, text) => {
        updatedMessages.push(text);
      },
      updateThinkingBlock: () => {},
    });

    expect(updatedMessages).toStrictEqual([]);
    expect(appendedEvents.map(event => event.type)).toStrictEqual([
      'message',
      'tool-call',
      'tool-result',
      'message',
    ]);
    expect(appendedEvents).toMatchObject([
      { role: 'assistant', text: 'Reading', type: 'message' },
      {
        name: 'kilo_browser_snapshot',
        providerToolCallId: 'call_snapshot',
        tabId: 123,
        type: 'tool-call',
      },
      { ok: true, type: 'tool-result', value: { text: 'Page text' } },
      { role: 'assistant', text: 'Done.', type: 'message' },
    ]);
    expect(fetchCalls).toHaveLength(2);
    expect(usageCalls).toStrictEqual([
      { costUsd: 0.0007, promptTokens: 100 },
      { costUsd: 0.001, promptTokens: 200 },
    ]);
  });

  it('replays a pre-resolved refusal and never executes the refused call', async () => {
    const appendedEvents: AgentConversationEvent[] = [];
    const fetchCalls: { readonly messages: readonly unknown[] }[] = [];
    const executeToolCall = vi.fn();
    const responses = createGatewayResponses();
    const fetch: FetchLike = (_input, init) => {
      fetchCalls.push(requestBodySchema.parse(JSON.parse(stringBodySchema.parse(init?.body))));

      return responses.next().value;
    };

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: events => {
        appendedEvents.push(...events);
      },
      conversationEvents: [createUserMessage('Click save')],
      executeToolCall,
      fetch,
      maxToolRounds: 4,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'The model did not return a response.',
      signal: undefined,
      toToolCallEvents: (toolCalls: KiloGatewayToolCallRequest[]) => {
        const [toolCall] = toolCalls;

        if (toolCall === undefined) {
          return [];
        }

        const callEvent = createToolCall({
          arguments: {},
          name: 'kilo_browser_click',
          providerToolCallId: toolCall.id,
          tabId: 123,
        });

        return [
          callEvent,
          createToolResult({ error: 'Refused.', ok: false, toolCallId: callEvent.id }),
        ];
      },
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many tool rounds.',
      tools: [getPageSnapshotTool],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    expect(executeToolCall).not.toHaveBeenCalled();
    expect(appendedEvents.map(event => event.type)).toStrictEqual([
      'message',
      'tool-call',
      'tool-result',
      'message',
    ]);
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[1]?.messages).toContainEqual({
      content: '{"error":"Refused.","ok":false}',
      role: 'tool',
      tool_call_id: 'call_snapshot',
    });
  });

  it('allows the shared maxAgentToolRounds tool rounds before asking the user to continue', async () => {
    const appendedEvents: AgentConversationEvent[] = [];
    const responses = createToolOnlyGatewayResponses(maxAgentToolRounds);
    const fetch: FetchLike = () => responses.next().value;

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: events => {
        appendedEvents.push(...events);
      },
      conversationEvents: [createUserMessage('Inspect this page')],
      executeToolCall: () => Promise.resolve({ ok: true, value: { text: 'Page text' } }),
      fetch,
      maxToolRounds: maxAgentToolRounds,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'The model did not return a response.',
      signal: undefined,
      toToolCallEvents: (toolCalls: KiloGatewayToolCallRequest[]) =>
        toolCalls.map(toolCall =>
          createToolCall({
            arguments: {},
            name: 'kilo_browser_snapshot',
            providerToolCallId: toolCall.id,
            tabId: 123,
          })
        ),
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many tool rounds.',
      tools: [getPageSnapshotTool],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    expect(appendedEvents.filter(event => event.type === 'tool-result')).toHaveLength(
      maxAgentToolRounds
    );
    expect(appendedEvents.at(-1)).toMatchObject({
      role: 'assistant',
      text: 'Too many tool rounds.',
      type: 'message',
    });
  });

  it('fires onAssistantStreaming with the event id at first content delta and undefined when the stream resolves', async () => {
    const streamingCalls: (string | undefined)[] = [];
    const appendedEvents: AgentConversationEvent[] = [];
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":" world"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: events => {
        appendedEvents.push(...events);
      },
      conversationEvents: [createUserMessage('Hi')],
      executeToolCall: () => Promise.resolve({ ok: true, value: { text: '' } }),
      fetch,
      maxToolRounds: 4,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      onAssistantStreaming: eventId => {
        streamingCalls.push(eventId);
      },
      signal: undefined,
      toToolCallEvents: () => [],
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many rounds.',
      tools: [],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    const assistantMessages = appendedEvents.filter(
      (event): event is Extract<AgentConversationEvent, { type: 'message' }> =>
        event.type === 'message'
    );
    expect(assistantMessages).toHaveLength(1);
    expect(streamingCalls).toHaveLength(2);
    expect(streamingCalls[0]).toBe(assistantMessages[0]?.id);
    expect(streamingCalls[1]).toBeUndefined();
  });

  it('fires onAssistantStreaming undefined via try/finally when the stream rejects after a start', async () => {
    const streamingCalls: (string | undefined)[] = [];
    const encoder = new TextEncoder();
    // Pull 1 delivers a content delta (starts streaming); pull 2 errors the stream.
    // Array dispatch avoids controller.error wiping an already-enqueued chunk before the first read.
    const pullActions: ((controller: ReadableStreamDefaultController<Uint8Array>) => void)[] = [
      controller => {
        controller.enqueue(
          encoder.encode('data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n')
        );
      },
      controller => {
        controller.error(new Error('network dropped'));
      },
    ];
    let pullIndex = 0;
    const fetch: FetchLike = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pullActions[pullIndex]?.(controller);
            pullIndex += 1;
          },
        }),
        {
          headers: { 'Content-Type': 'text/event-stream' },
          status: 200,
        }
      );

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: () => {},
      conversationEvents: [createUserMessage('Hi')],
      executeToolCall: () => Promise.resolve({ ok: true, value: { text: '' } }),
      fetch,
      maxToolRounds: 4,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      onAssistantStreaming: eventId => {
        streamingCalls.push(eventId);
      },
      signal: undefined,
      toToolCallEvents: () => [],
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many rounds.',
      tools: [],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    expect(streamingCalls).toHaveLength(2);
    const [startedId, endedId] = streamingCalls;
    expect(startedId).toBeDefined();
    expect(startedId).not.toBe('');
    expect(endedId).toBeUndefined();
  });

  it(
    'never fires onAssistantStreaming when the stream has no content deltas',
    { timeout: 20_000 },
    async () => {
      const streamingCalls: (string | undefined)[] = [];
      // Empty stream: no onContentDelta calls, so the non-streamed start path never runs.
      // Deltas absent means the defensive completion.content branch is not exercised here;
      // The public stream client never produces content without deltas.
      const fetch: FetchLike = () => streamResponse(['data: [DONE]\n\n']);

      await runLlmTurn({
        apiBaseUrl: 'https://app.kilo.ai',
        appendEvents: () => {},
        conversationEvents: [createUserMessage('Hi')],
        executeToolCall: () => Promise.resolve({ ok: true, value: { text: '' } }),
        fetch,
        maxToolRounds: 4,
        model: 'anthropic/claude-sonnet-4',
        noResponseMessage: 'No response.',
        onAssistantStreaming: eventId => {
          streamingCalls.push(eventId);
        },
        retryDelaysMs: FAST_RETRY_DELAYS_MS,
        signal: undefined,
        toToolCallEvents: () => [],
        getToken: () => Promise.resolve('token-1'),
        tooManyToolRoundsMessage: 'Too many rounds.',
        tools: [],
        updateAssistantMessage: () => {},
        updateThinkingBlock: () => {},
      });

      expect(streamingCalls).toStrictEqual([]);
    }
  );
});

describe('stream delta coalescing', () => {
  const isAssistantMessageEvent = (
    event: AgentConversationEvent | undefined
  ): event is Extract<AgentConversationEvent, { type: 'message' }> => event?.type === 'message';

  const isThinkingEvent = (
    event: AgentConversationEvent | undefined
  ): event is Extract<AgentConversationEvent, { type: 'thinking' }> => event?.type === 'thinking';

  const baseOptions = (
    fetch: FetchLike,
    appendEvents: (events: AgentConversationEvent[]) => void
  ) => ({
    apiBaseUrl: 'https://app.kilo.ai',
    appendEvents,
    conversationEvents: [createUserMessage('Hello')],
    executeToolCall: () => Promise.resolve({ ok: true as const, value: { text: '' } }),
    fetch,
    maxToolRounds: 4,
    model: 'anthropic/claude-sonnet-4',
    noResponseMessage: 'No response.',
    toToolCallEvents: () => [],
    getToken: () => Promise.resolve('token-1'),
    tooManyToolRoundsMessage: 'Too many rounds.',
    tools: [],
    updateAssistantMessage: () => {},
    updateThinkingBlock: () => {},
  });

  it('coalesces streaming content and reasoning bursts into one update per channel', async () => {
    const appendBatches: AgentConversationEvent[][] = [];
    const assistantUpdates: { id: string; text: string }[] = [];
    const thinkingUpdates: { id: string; text: string }[] = [];
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"reasoning":"Plan"}}]}\n\n',
        'data: {"choices":[{"delta":{"reasoning":" more"}}]}\n\n',
        'data: {"choices":[{"delta":{"reasoning":" now"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":" world"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"!"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await runLlmTurn({
      ...baseOptions(fetch, events => appendBatches.push(events)),
      updateAssistantMessage: (id, text) => assistantUpdates.push({ id, text }),
      updateThinkingBlock: (id, text) => thinkingUpdates.push({ id, text }),
    });

    expect(appendBatches.map(batch => batch.map(event => event.type))).toStrictEqual([
      ['thinking'],
      ['message'],
    ]);
    const thinkingEvent = appendBatches[0]?.find(isThinkingEvent);
    const assistantEvent = appendBatches[1]?.find(isAssistantMessageEvent);
    expect(assistantEvent?.text).toBe('Hello');
    expect(thinkingEvent?.text).toBe('Plan');
    expect(assistantUpdates).toStrictEqual([{ id: assistantEvent?.id, text: 'Hello world!' }]);
    expect(thinkingUpdates).toStrictEqual([{ id: thinkingEvent?.id, text: 'Plan more now' }]);
  });

  it('batches interleaved answer and reasoning deltas onto the same update window', async () => {
    vi.useFakeTimers();
    try {
      const encoder = new TextEncoder();
      const stream: { controller?: ReadableStreamDefaultController<Uint8Array> } = {};
      const fetch: FetchLike = () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(streamController) {
                stream.controller = streamController;
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
          )
        );
      const appendBatches: AgentConversationEvent[][] = [];
      const assistantUpdates: { id: string; text: string }[] = [];
      const thinkingUpdates: { id: string; text: string }[] = [];
      const send = (payload: string): void => {
        stream.controller?.enqueue(encoder.encode(payload));
      };
      const run = runLlmTurn({
        ...baseOptions(fetch, events => appendBatches.push(events)),
        updateAssistantMessage: (id, text) => assistantUpdates.push({ id, text }),
        updateThinkingBlock: (id, text) => thinkingUpdates.push({ id, text }),
      });

      await vi.advanceTimersByTimeAsync(0);
      send('data: {"choices":[{"delta":{"reasoning":"R1","content":"C1"}}]}\n\n');
      send('data: {"choices":[{"delta":{"reasoning":"R2","content":"C2"}}]}\n\n');
      await vi.advanceTimersByTimeAsync(0);

      // First events append immediately, retaining their ids.
      const assistantEvent = appendBatches[0]?.find(isAssistantMessageEvent);
      const thinkingEvent = appendBatches[1]?.find(isThinkingEvent);
      expect({
        appendBatches: appendBatches.map(batch => batch.map(event => event.type)),
        assistantText: assistantEvent?.text,
        assistantUpdates,
        thinkingText: thinkingEvent?.text,
        thinkingUpdates,
      }).toStrictEqual({
        appendBatches: [['message'], ['thinking']],
        assistantText: 'C1',
        assistantUpdates: [],
        thinkingText: 'R1',
        thinkingUpdates: [],
      });

      // Repeated mixed and alternating deltas neither flush early nor move the deadline.
      send('data: {"choices":[{"delta":{"reasoning":"R3","content":"C3"}}]}\n\n');
      send('data: {"choices":[{"delta":{"content":"C4"}}]}\n\n');
      send('data: {"choices":[{"delta":{"reasoning":"R4"}}]}\n\n');
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(30);
      send('data: {"choices":[{"delta":{"reasoning":"R5","content":"C5"}}]}\n\n');
      await vi.advanceTimersByTimeAsync(0);
      expect([assistantUpdates, thinkingUpdates]).toStrictEqual([[], []]);

      await vi.advanceTimersByTimeAsync(20);
      expect([assistantUpdates, thinkingUpdates]).toStrictEqual([
        [{ id: assistantEvent?.id, text: 'C1C2C3C4C5' }],
        [{ id: thinkingEvent?.id, text: 'R1R2R3R4R5' }],
      ]);

      // A second mixed tail is published once at the stream boundary without another interval.
      send('data: {"choices":[{"delta":{"reasoning":"R6","content":"C6"}}]}\n\n');
      await vi.advanceTimersByTimeAsync(0);
      expect([assistantUpdates.length, thinkingUpdates.length]).toStrictEqual([1, 1]);

      send('data: {"choices":[{"finish_reason":"stop"}]}\n\n');
      send('data: [DONE]\n\n');
      stream.controller?.close();
      await vi.advanceTimersByTimeAsync(0);
      await run;

      expect({
        appendBatches: appendBatches.map(batch => batch.map(event => event.type)),
        assistantUpdates,
        thinkingUpdates,
        timerCount: vi.getTimerCount(),
      }).toStrictEqual({
        appendBatches: [['message'], ['thinking']],
        assistantUpdates: [
          { id: assistantEvent?.id, text: 'C1C2C3C4C5' },
          { id: assistantEvent?.id, text: 'C1C2C3C4C5C6' },
        ],
        thinkingUpdates: [
          { id: thinkingEvent?.id, text: 'R1R2R3R4R5' },
          { id: thinkingEvent?.id, text: 'R1R2R3R4R5R6' },
        ],
        timerCount: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not issue redundant updates after a single-delta stream append', async () => {
    const appendBatches: AgentConversationEvent[][] = [];
    const assistantUpdates: string[] = [];
    const thinkingUpdates: string[] = [];
    const fetch: FetchLike = () =>
      streamResponse([
        'data: {"choices":[{"delta":{"reasoning":"Thought."}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Only."},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);

    await runLlmTurn({
      ...baseOptions(fetch, events => appendBatches.push(events)),
      updateAssistantMessage: (_id, text) => assistantUpdates.push(text),
      updateThinkingBlock: (_id, text) => thinkingUpdates.push(text),
    });

    expect(appendBatches.map(batch => batch.map(event => event.type))).toStrictEqual([
      ['thinking'],
      ['message'],
    ]);
    expect(assistantUpdates).toStrictEqual([]);
    expect(thinkingUpdates).toStrictEqual([]);
  });

  it('appends a content burst once immediately and patches its cumulative tail without an empty final append', async () => {
    vi.useFakeTimers();
    try {
      const encoder = new TextEncoder();
      const stream: { controller?: ReadableStreamDefaultController<Uint8Array> } = {};
      const fetch: FetchLike = () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(streamController) {
                stream.controller = streamController;
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
          )
        );
      const appendBatches: AgentConversationEvent[][] = [];
      const updates: { id: string; text: string }[] = [];
      const run = runLlmTurn({
        ...baseOptions(fetch, events => appendBatches.push(events)),
        updateAssistantMessage: (id, text) => updates.push({ id, text }),
      });

      await vi.advanceTimersByTimeAsync(0);
      const deltas = Array.from({ length: 200 }, (_item, index) => `d${String(index)} `);
      for (const delta of deltas) {
        stream.controller?.enqueue(
          encoder.encode(`data: {"choices":[{"delta":{"content":${JSON.stringify(delta)}}}]}\n\n`)
        );
      }
      await vi.advanceTimersByTimeAsync(0);

      const assistantEvent = appendBatches[0]?.find(isAssistantMessageEvent);
      expect({
        appendBatches: appendBatches.map(batch => batch.map(event => event.type)),
        firstText: assistantEvent?.text,
        updates,
      }).toStrictEqual({
        appendBatches: [['message']],
        firstText: deltas[0],
        updates: [],
      });

      await vi.advanceTimersByTimeAsync(50);
      expect(updates).toStrictEqual([{ id: assistantEvent?.id, text: deltas.join('') }]);

      stream.controller?.enqueue(
        encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n')
      );
      stream.controller?.enqueue(encoder.encode('data: [DONE]\n\n'));
      stream.controller?.close();
      await vi.advanceTimersByTimeAsync(0);
      await run;

      expect({
        appendBatches: appendBatches.map(batch => batch.map(event => event.type)),
        updates,
        timerCount: vi.getTimerCount(),
      }).toStrictEqual({
        appendBatches: [['message']],
        updates: [{ id: assistantEvent?.id, text: deltas.join('') }],
        timerCount: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes progressively across a long stream and clears the timer on completion', async () => {
    vi.useFakeTimers();
    try {
      const encoder = new TextEncoder();
      const stream: { controller?: ReadableStreamDefaultController<Uint8Array> } = {};
      const fetch: FetchLike = () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(streamController) {
                stream.controller = streamController;
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
          )
        );
      const appendBatches: AgentConversationEvent[][] = [];
      const updates: string[] = [];
      const run = runLlmTurn({
        ...baseOptions(fetch, events => appendBatches.push(events)),
        updateAssistantMessage: (_id, text) => updates.push(text),
      });

      await vi.advanceTimersByTimeAsync(0);
      stream.controller?.enqueue(
        encoder.encode('data: {"choices":[{"delta":{"content":"A"}}]}\n\n')
      );
      stream.controller?.enqueue(
        encoder.encode('data: {"choices":[{"delta":{"content":"B"}}]}\n\n')
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(updates).toStrictEqual([]);

      await vi.advanceTimersByTimeAsync(50);
      expect(updates).toStrictEqual(['AB']);

      stream.controller?.enqueue(
        encoder.encode('data: {"choices":[{"delta":{"content":"C"}}]}\n\n')
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(updates).toStrictEqual(['AB']);

      stream.controller?.enqueue(
        encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n')
      );
      stream.controller?.enqueue(encoder.encode('data: [DONE]\n\n'));
      stream.controller?.close();
      await vi.advanceTimersByTimeAsync(0);
      await run;

      expect({
        appendBatches: appendBatches.map(batch => batch.map(event => event.type)),
        lastUpdate: updates.at(-1),
        timerCount: vi.getTimerCount(),
      }).toStrictEqual({
        appendBatches: [['message']],
        lastUpdate: 'ABC',
        timerCount: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes pending deltas before reporting streaming end on mid-stream failure', async () => {
    vi.useFakeTimers();
    try {
      const encoder = new TextEncoder();
      const pullActions = [
        (controller: ReadableStreamDefaultController<Uint8Array>) => {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"Part"}}]}\n\n')
          );
        },
        (controller: ReadableStreamDefaultController<Uint8Array>) => {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"reasoning":"Think"}}]}\n\n')
          );
        },
        (controller: ReadableStreamDefaultController<Uint8Array>) => {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"ial"}}]}\n\n'));
        },
        (controller: ReadableStreamDefaultController<Uint8Array>) => {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"reasoning":"ing"}}]}\n\n')
          );
        },
        (controller: ReadableStreamDefaultController<Uint8Array>) => {
          controller.error(new Error('socket closed'));
        },
      ];
      let pullIndex = 0;
      const fetch: FetchLike = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pullActions[pullIndex]?.(controller);
              pullIndex += 1;
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
        );
      const log: string[] = [];
      const run = runLlmTurn({
        ...baseOptions(fetch, () => {}),
        onAssistantStreaming: eventId => {
          log.push(eventId === undefined ? 'end' : 'start');
        },
        updateAssistantMessage: (_id, text) => {
          log.push(`update:${text}`);
        },
        updateThinkingBlock: (_id, text) => {
          log.push(`thinking:${text}`);
        },
      });

      await vi.advanceTimersByTimeAsync(0);
      await run;

      expect(log).toStrictEqual(['start', 'update:Partial', 'thinking:Thinking', 'end']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes pending deltas before retry backoff and preserves exact final text across retries', async () => {
    vi.useFakeTimers();
    try {
      const encoder = new TextEncoder();
      let calls = 0;
      const fetch: FetchLike = () => {
        calls += 1;
        if (calls === 1) {
          const pullActions = [
            (controller: ReadableStreamDefaultController<Uint8Array>) => {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"Half"}}]}\n\n')
              );
            },
            (controller: ReadableStreamDefaultController<Uint8Array>) => {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"reasoning":"Consider"}}]}\n\n')
              );
            },
            (controller: ReadableStreamDefaultController<Uint8Array>) => {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":" way"}}]}\n\n')
              );
            },
            (controller: ReadableStreamDefaultController<Uint8Array>) => {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"reasoning":"ing"}}]}\n\n')
              );
            },
            (controller: ReadableStreamDefaultController<Uint8Array>) => {
              controller.error(new TypeError('network glitch'));
            },
          ];
          let pullIndex = 0;
          return Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  pullActions[pullIndex]?.(controller);
                  pullIndex += 1;
                },
              }),
              { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
            )
          );
        }
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"content":"Full answer."}}]}\n\n',
            'data: {"choices":[{"delta":{"reasoning":"Final thought."}}]}\n\n',
            'data: {"choices":[{"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      };
      const appendBatches: AgentConversationEvent[][] = [];
      const updates: { id: string; text: string }[] = [];
      const thinkingUpdates: { id: string; text: string }[] = [];
      const run = runLlmTurn({
        ...baseOptions(fetch, events => appendBatches.push(events)),
        updateAssistantMessage: (id, text) => updates.push({ id, text }),
        updateThinkingBlock: (id, text) => thinkingUpdates.push({ id, text }),
      });

      await vi.advanceTimersByTimeAsync(0);
      expect([
        updates.map(update => update.text),
        thinkingUpdates.map(update => update.text),
      ]).toStrictEqual([['Half way'], ['Considering']]);

      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(0);
      await run;

      expect({
        appendBatches: appendBatches.map(batch => batch.map(event => event.type)),
        calls,
      }).toStrictEqual({
        appendBatches: [['message'], ['thinking']],
        calls: 2,
      });
      const firstAppendedMessage = appendBatches[0]?.find(isAssistantMessageEvent);
      const firstAppendedThinking = appendBatches[1]?.find(isThinkingEvent);
      // Exact equality also proves no empty update slipped in between.
      expect(updates).toStrictEqual([
        { id: firstAppendedMessage?.id, text: 'Half way' },
        { id: firstAppendedMessage?.id, text: 'Full answer.' },
      ]);
      expect(thinkingUpdates).toStrictEqual([
        { id: firstAppendedThinking?.id, text: 'Considering' },
        { id: firstAppendedThinking?.id, text: 'Final thought.' },
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('appends a streamed tool batch once alongside streamed text', async () => {
    const appendBatches: AgentConversationEvent[][] = [];
    const responses = createGatewayResponses();
    const fetch: FetchLike = () => responses.next().value;

    await runLlmTurn({
      ...baseOptions(fetch, events => appendBatches.push(events)),
      executeToolCall: () => Promise.resolve({ ok: true, value: { text: 'Page text' } }),
      toToolCallEvents: (toolCalls: KiloGatewayToolCallRequest[]) =>
        toolCalls.map(toolCall =>
          createToolCall({
            arguments: {},
            name: 'kilo_browser_snapshot',
            providerToolCallId: toolCall.id,
            tabId: 123,
          })
        ),
      tools: [getPageSnapshotTool],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    expect(appendBatches.map(batch => batch.map(event => event.type))).toStrictEqual([
      ['message'],
      ['tool-call'],
      ['tool-result'],
      ['message'],
    ]);
    const toolBatch = appendBatches[1] ?? [];
    expect(toolBatch).toHaveLength(1);
    expect(toolBatch[0]).toMatchObject({
      name: 'kilo_browser_snapshot',
      type: 'tool-call',
    });
  });
});

describe('prepareTools', () => {
  const preparedTools: KiloGatewayToolDefinition[] = [
    {
      function: {
        description: 'A tool supplied by prepareTools.',
        name: 'kilo_browser_snapshot',
        parameters: { type: 'object' },
      },
      type: 'function',
    },
  ];

  it('calls prepareTools before the gateway request and sends its returned tools', async () => {
    const capturedTools: KiloGatewayToolDefinition[][] = [];
    let prepareCallCount = 0;

    kiloApiClientMocks.fetchKiloGatewayChatCompletionStream.mockImplementationOnce(
      (options: { tools: KiloGatewayToolDefinition[] }) => {
        capturedTools.push(options.tools);
        return {
          content: 'Done.',
          finishReason: 'stop',
          toolCalls: [],
        } satisfies KiloGatewayChatCompletion;
      }
    );

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: () => {},
      conversationEvents: [createUserMessage('Hello')],
      executeToolCall: () => Promise.resolve({ ok: true, value: {} }),
      fetch: () => Promise.resolve(new Response('', { status: 500 })),
      maxToolRounds: 4,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      prepareTools: () => {
        prepareCallCount += 1;
        return Promise.resolve(preparedTools);
      },
      signal: undefined,
      toToolCallEvents: () => [],
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many rounds.',
      tools: [getPageSnapshotTool],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    expect(prepareCallCount).toBe(1);
    expect(capturedTools).toStrictEqual([preparedTools]);
  });

  it('awaits prepareTools on both attempts and sends each attempt its returned tools', async () => {
    const capturedTools: KiloGatewayToolDefinition[][] = [];
    let prepareCallCount = 0;
    const firstList: KiloGatewayToolDefinition[] = [
      {
        function: {
          description: 'First attempt tool list.',
          name: 'kilo_browser_snapshot',
          parameters: { type: 'object' },
        },
        type: 'function',
      },
    ];
    const secondList: KiloGatewayToolDefinition[] = [
      {
        function: {
          description: 'Second attempt tool list.',
          name: 'kilo_browser_snapshot',
          parameters: { type: 'object' },
        },
        type: 'function',
      },
    ];

    // First attempt fails with a retriable network error; the retry succeeds.
    kiloApiClientMocks.fetchKiloGatewayChatCompletionStream.mockImplementationOnce(
      (options: { tools: KiloGatewayToolDefinition[] }) => {
        capturedTools.push(options.tools);
        throw new TypeError('Failed to fetch');
      }
    );
    kiloApiClientMocks.fetchKiloGatewayChatCompletionStream.mockImplementationOnce(
      (options: { tools: KiloGatewayToolDefinition[] }) => {
        capturedTools.push(options.tools);
        return {
          content: 'Done.',
          finishReason: 'stop',
          toolCalls: [],
        } satisfies KiloGatewayChatCompletion;
      }
    );

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: () => {},
      conversationEvents: [createUserMessage('Hello')],
      executeToolCall: () => Promise.resolve({ ok: true, value: {} }),
      fetch: () => Promise.resolve(new Response('', { status: 500 })),
      maxToolRounds: 4,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      prepareTools: () => {
        prepareCallCount += 1;
        return Promise.resolve(prepareCallCount === 1 ? firstList : secondList);
      },
      retryDelaysMs: FAST_RETRY_DELAYS_MS,
      signal: undefined,
      toToolCallEvents: () => [],
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many rounds.',
      tools: [getPageSnapshotTool],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    expect(prepareCallCount).toBe(2);
    expect(capturedTools).toStrictEqual([firstList, secondList]);
  });

  it('starts getToken before prepareTools settles and forwards both to the gateway request', async () => {
    let resolvePrepare: (tools: KiloGatewayToolDefinition[]) => void = () => {};
    let resolveToken: (token: string) => void = () => {};
    const preparePromise = new Promise<KiloGatewayToolDefinition[]>(resolve => {
      resolvePrepare = resolve;
    });
    const tokenPromise = new Promise<string>(resolve => {
      resolveToken = resolve;
    });
    const prepareTools = vi.fn(() => preparePromise);
    const getToken = vi.fn(() => tokenPromise);
    const captured: { readonly token: string; readonly tools: KiloGatewayToolDefinition[] }[] = [];

    kiloApiClientMocks.fetchKiloGatewayChatCompletionStream.mockImplementationOnce(
      (options: { token: string; tools: KiloGatewayToolDefinition[] }) => {
        captured.push({ token: options.token, tools: options.tools });
        return {
          content: 'Done.',
          finishReason: 'stop',
          toolCalls: [],
        } satisfies KiloGatewayChatCompletion;
      }
    );

    const turn = runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: () => {},
      conversationEvents: [createUserMessage('Hello')],
      executeToolCall: () => Promise.resolve({ ok: true, value: {} }),
      fetch: () => Promise.resolve(new Response('', { status: 500 })),
      maxToolRounds: 4,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      prepareTools,
      signal: undefined,
      toToolCallEvents: () => [],
      getToken,
      tooManyToolRoundsMessage: 'Too many rounds.',
      tools: [getPageSnapshotTool],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    // Both independent lookups start before either settles; a serial source order leaves getToken uncalled here.
    // eslint-disable-next-line vitest/prefer-called-once -- the installed linter also requires CalledTimes
    expect(prepareTools).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line vitest/prefer-called-once -- the installed linter also requires CalledTimes
    expect(getToken).toHaveBeenCalledTimes(1);

    // Resolve token first, then tools: neither ordering may change what reaches the gateway.
    resolveToken('token-1');
    await Promise.resolve();
    expect(captured).toStrictEqual([]);
    resolvePrepare(preparedTools);
    await turn;

    expect(captured).toStrictEqual([{ token: 'token-1', tools: preparedTools }]);
  });

  it('records a turn error without requesting the gateway when prepareTools or getToken rejects', async () => {
    const cases: {
      readonly getToken: () => Promise<string>;
      readonly prepareTools: () => Promise<KiloGatewayToolDefinition[]>;
    }[] = [
      {
        getToken: () => Promise.resolve('token-1'),
        prepareTools: () => Promise.reject(new Error('discovery failed')),
      },
      {
        getToken: () => Promise.reject(new Error('issuer unavailable')),
        prepareTools: () => Promise.resolve(preparedTools),
      },
      {
        getToken: () => Promise.reject(new Error('issuer unavailable')),
        prepareTools: () => Promise.reject(new Error('discovery failed')),
      },
    ];

    kiloApiClientMocks.fetchKiloGatewayChatCompletionStream.mockClear();

    await Promise.all(
      cases.map(async rejectionCase => {
        const fetch = vi.fn<FetchLike>();
        const appended: AgentConversationEvent[] = [];

        await runLlmTurn({
          apiBaseUrl: 'https://app.kilo.ai',
          appendEvents: events => {
            appended.push(...events);
          },
          conversationEvents: [createUserMessage('Hello')],
          executeToolCall: () => Promise.resolve({ ok: true, value: {} }),
          fetch,
          maxToolRounds: 4,
          model: 'anthropic/claude-sonnet-4',
          noResponseMessage: 'No response.',
          prepareTools: rejectionCase.prepareTools,
          signal: undefined,
          toToolCallEvents: () => [],
          getToken: rejectionCase.getToken,
          tooManyToolRoundsMessage: 'Too many rounds.',
          tools: [getPageSnapshotTool],
          updateAssistantMessage: () => {},
          updateThinkingBlock: () => {},
        });

        expect(kiloApiClientMocks.fetchKiloGatewayChatCompletionStream).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect(appended.some(event => event.type === 'error')).toBe(true);
      })
    );
  });

  it('uses the fixed tools array when prepareTools is undefined', async () => {
    const capturedTools: KiloGatewayToolDefinition[][] = [];

    kiloApiClientMocks.fetchKiloGatewayChatCompletionStream.mockImplementationOnce(
      (options: { tools: KiloGatewayToolDefinition[] }) => {
        capturedTools.push(options.tools);
        return {
          content: 'Done.',
          finishReason: 'stop',
          toolCalls: [],
        } satisfies KiloGatewayChatCompletion;
      }
    );

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: () => {},
      conversationEvents: [createUserMessage('Hello')],
      executeToolCall: () => Promise.resolve({ ok: true, value: {} }),
      fetch: () => Promise.resolve(new Response('', { status: 500 })),
      maxToolRounds: 4,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      signal: undefined,
      toToolCallEvents: () => [],
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many rounds.',
      tools: [getPageSnapshotTool],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    expect(capturedTools).toStrictEqual([[getPageSnapshotTool]]);
  });
});

describe('stream retry', () => {
  const baseOptions = (
    fetch: FetchLike,
    appendEvents: (events: AgentConversationEvent[]) => void
  ) => ({
    apiBaseUrl: 'https://app.kilo.ai',
    appendEvents,
    conversationEvents: [createUserMessage('Hello')],
    executeToolCall: () => Promise.resolve({ ok: true as const, value: { text: '' } }),
    fetch,
    maxToolRounds: 4,
    model: 'kilo-auto/efficient',
    noResponseMessage: 'no response',
    retryDelaysMs: FAST_RETRY_DELAYS_MS,
    toToolCallEvents: (toolCalls: KiloGatewayToolCallRequest[]) =>
      toolCalls.flatMap(toolCall =>
        toolCall.name === 'kilo_browser_snapshot'
          ? [
              createToolCall({
                arguments: {},
                name: 'kilo_browser_snapshot',
                tabId: 1,
                providerToolCallId: toolCall.id,
              }),
            ]
          : []
      ),
    getToken: () => Promise.resolve('token'),
    tooManyToolRoundsMessage: 'too many rounds',
    tools: [getPageSnapshotTool],
    updateAssistantMessage: () => {},
    updateThinkingBlock: () => {},
  });

  it('reports a credential failure as a turn error without a request', async () => {
    const fetch = vi.fn<FetchLike>();
    const appended: AgentConversationEvent[] = [];

    await runLlmTurn({
      ...baseOptions(fetch, events => appended.push(...events)),
      getToken: () => Promise.reject(new Error('issuer unavailable')),
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(appended.some(event => event.type === 'error')).toBe(true);
  });

  it('pins production stream retry delays at [1000, 4000] ms and uses the first delay by default', async () => {
    expect(STREAM_RETRY_DELAYS_MS).toStrictEqual([1000, 4000]);

    vi.useFakeTimers();
    try {
      let calls = 0;
      const fetch: FetchLike = () => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve(new Response('', { status: 503 }));
        }
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"content":"Ok."},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      };
      const { retryDelaysMs: _omit, ...defaultOptions } = baseOptions(fetch, () => {});
      const run = runLlmTurn(defaultOptions);

      await vi.advanceTimersByTimeAsync(999);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await run;

      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a 503 response transparently and completes the turn', async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(new Response('', { status: 503 }));
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Recovered."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };
    const appended: AgentConversationEvent[] = [];

    await runLlmTurn(baseOptions(fetch, events => appended.push(...events)));

    expect(calls).toBe(2);
    const texts = appended.flatMap(event => (event.type === 'message' ? [event.text] : []));
    expect(texts).toContain('Recovered.');
    expect(appended.some(event => event.type === 'error')).toBe(false);
  });

  it('resets partially streamed text into the same event on retry', async () => {
    let calls = 0;
    const encoder = new TextEncoder();
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        // Streams one delta, then fails mid-stream with a network-ish TypeError.
        // The delay lets the delta reach the consumer before the error lands.
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                controller.enqueue(
                  encoder.encode('data: {"choices":[{"delta":{"content":"Half"}}]}\n\n')
                );
                await new Promise(resolve => setTimeout(resolve, 20));
                controller.error(new TypeError('network glitch'));
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' }, status: 200 }
          )
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Full answer."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };
    const appended: AgentConversationEvent[] = [];
    const updates: { id: string; text: string }[] = [];
    const options = {
      ...baseOptions(fetch, events => appended.push(...events)),
      updateAssistantMessage: (eventId: string, text: string) => {
        updates.push({ id: eventId, text });
      },
    };

    await runLlmTurn(options);

    expect(calls).toBe(2);
    // The retry replaces the half-streamed text in place when its own first delta arrives; the text is never cleared to an empty bubble.
    const firstAppendedMessage = appended.find(event => event.type === 'message');
    expect(updates.some(update => update.text === '')).toBe(false);
    expect(updates.at(-1)?.text).toBe('Full answer.');
    expect(updates.every(update => update.id === firstAppendedMessage?.id)).toBe(true);
  });

  it('gives up after three attempts and reports the failure', { timeout: 15_000 }, async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      return Promise.resolve(new Response('', { status: 503 }));
    };
    const appended: AgentConversationEvent[] = [];

    await runLlmTurn(baseOptions(fetch, events => appended.push(...events)));

    expect(calls).toBe(3);
    const errorEvents = appended.filter(event => event.type === 'error');
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0]).toMatchObject({ retry: 'turn', type: 'error' });
    // The raw runner string never reaches the transcript.
    expect(appended.some(event => event.type === 'message')).toBe(false);
  });

  it('does not retry a non-retriable HTTP status', async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      return Promise.resolve(new Response('', { status: 401 }));
    };
    const appended: AgentConversationEvent[] = [];

    await runLlmTurn(baseOptions(fetch, events => appended.push(...events)));

    expect(calls).toBe(1);
    const errorEvents = appended.filter(event => event.type === 'error');
    expect(errorEvents).toHaveLength(1);
    // A rejected key cannot be fixed by repeating the request, so the notice offers no Retry.
    expect(errorEvents[0]).not.toHaveProperty('retry');
    expect(appended.some(event => event.type === 'message')).toBe(false);
  });

  it(
    'answers a tool call that never ran when the user stops the turn',
    { timeout: 15_000 },
    async () => {
      const abort = new AbortController();
      const appended: AgentConversationEvent[] = [];
      const fetch: FetchLike = () =>
        Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      const options = {
        ...baseOptions(fetch, events => appended.push(...events)),
        executeToolCall: () => {
          abort.abort();
          const error = new Error('The user aborted a request.');
          error.name = 'AbortError';
          return Promise.reject(error);
        },
        signal: abort.signal,
      };

      await runLlmTurn(options);

      const toolCall = appended.find(event => event.type === 'tool-call');
      // A replayed call without a result is rejected by the provider, so the stopped call still gets one.
      expect(appended.find(event => event.type === 'tool-result')).toMatchObject({
        ok: false,
        toolCallId: toolCall?.id,
      });
      expect(appended.at(-1)).toMatchObject({ role: 'assistant', text: 'Stopped.' });
    }
  );
});

const DETERMINISTIC_REJECTION_FINISH_REASONS: readonly string[] = [
  'content_filter',
  'content-filter',
  'refusal',
  'safety',
  'recitation',
  'language',
  'blocklist',
  'prohibited_content',
  'spii',
  'image_safety',
];

describe('truncated completion retry', () => {
  it('retries a completion cut short by finish_reason length with no tool calls', async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"content":"Creating"},"finish_reason":null}]}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Saved the workflow."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };
    const appended: AgentConversationEvent[] = [];
    const updates: string[] = [];
    const options = {
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: (events: AgentConversationEvent[]) => appended.push(...events),
      conversationEvents: [createUserMessage('Create a workflow')],
      executeToolCall: () => Promise.resolve({ ok: true as const, value: {} }),
      fetch,
      maxToolRounds: 4,
      model: 'kilo-auto/efficient',
      noResponseMessage: 'no response',
      retryDelaysMs: FAST_RETRY_DELAYS_MS,
      getToken: () => Promise.resolve('token'),
      tools: [],
      tooManyToolRoundsMessage: 'too many rounds',
      toToolCallEvents: () => [],
      updateAssistantMessage: (_eventId: string, text: string) => {
        updates.push(text);
      },
      updateThinkingBlock: () => {},
    };

    await runLlmTurn(options);

    expect(calls).toBe(2);
    expect(updates.at(-1)).toBe('Saved the workflow.');
    expect(appended.some(event => event.type === 'error')).toBe(false);
  });

  it.each(
    ERROR_FINISH_REASONS.filter(
      reason =>
        reason !== 'model_context_window_exceeded' &&
        !DETERMINISTIC_REJECTION_FINISH_REASONS.includes(reason)
    )
  )('retries a completion cut short by canonical error finish_reason %s', async finishReason => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            `data: {"choices":[{"delta":{"content":"Creating"},"finish_reason":"${finishReason}"}]}\n\n`,
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Saved."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };
    const appended: AgentConversationEvent[] = [];

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: (events: AgentConversationEvent[]) => appended.push(...events),
      conversationEvents: [createUserMessage('Create a workflow')],
      executeToolCall: () => Promise.resolve({ ok: true as const, value: {} }),
      fetch,
      maxToolRounds: 4,
      model: 'kilo-auto/efficient',
      noResponseMessage: 'no response',
      retryDelaysMs: FAST_RETRY_DELAYS_MS,
      getToken: () => Promise.resolve('token'),
      tools: [],
      tooManyToolRoundsMessage: 'too many rounds',
      toToolCallEvents: () => [],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    expect(calls).toBe(2);
    expect(appended.some(event => event.type === 'error')).toBe(false);
  });

  it('does not retry a completion that stopped normally', async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"All done."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };
    const appended: AgentConversationEvent[] = [];

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: (events: AgentConversationEvent[]) => appended.push(...events),
      conversationEvents: [createUserMessage('Hello')],
      executeToolCall: () => Promise.resolve({ ok: true as const, value: {} }),
      fetch,
      maxToolRounds: 4,
      model: 'kilo-auto/efficient',
      noResponseMessage: 'no response',
      getToken: () => Promise.resolve('token'),
      tools: [],
      tooManyToolRoundsMessage: 'too many rounds',
      toToolCallEvents: () => [],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    expect(calls).toBe(1);
  });

  it.each(DETERMINISTIC_REJECTION_FINISH_REASONS)(
    'does not retry deterministic rejection finish_reason %s and keeps the partial text',
    async finishReason => {
      let calls = 0;
      const fetch: FetchLike = () => {
        calls += 1;
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"content":"Partial answer before the block"},"finish_reason":null}]}\n\n',
            `data: {"choices":[{"delta":{},"finish_reason":"${finishReason}"}]}\n\n`,
            'data: [DONE]\n\n',
          ])
        );
      };
      const appended: AgentConversationEvent[] = [];

      await runLlmTurn({
        apiBaseUrl: 'https://app.kilo.ai',
        appendEvents: (events: AgentConversationEvent[]) => appended.push(...events),
        conversationEvents: [createUserMessage('Hello')],
        executeToolCall: () => Promise.resolve({ ok: true as const, value: {} }),
        fetch,
        maxToolRounds: 4,
        model: 'kilo-auto/efficient',
        noResponseMessage: 'no response',
        retryDelaysMs: FAST_RETRY_DELAYS_MS,
        getToken: () => Promise.resolve('token'),
        tools: [],
        tooManyToolRoundsMessage: 'too many rounds',
        toToolCallEvents: () => [],
        updateAssistantMessage: () => {},
        updateThinkingBlock: () => {},
      });

      // Replaying the same messages reproduces a deterministic block; one billed attempt, keep the partial text.
      expect(calls).toBe(1);
      const texts = appended.flatMap(event => (event.type === 'message' ? [event.text] : []));
      expect(texts).toContain('Partial answer before the block');
      expect(appended.some(event => event.type === 'error')).toBe(false);
    }
  );

  it('does not retry a context-window overflow and keeps the partial text', async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Partial answer before the overflow"},"finish_reason":null}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"model_context_window_exceeded"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };
    const appended: AgentConversationEvent[] = [];

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: (events: AgentConversationEvent[]) => appended.push(...events),
      conversationEvents: [createUserMessage('Hello')],
      executeToolCall: () => Promise.resolve({ ok: true as const, value: {} }),
      fetch,
      maxToolRounds: 4,
      model: 'kilo-auto/efficient',
      noResponseMessage: 'no response',
      getToken: () => Promise.resolve('token'),
      tools: [],
      tooManyToolRoundsMessage: 'too many rounds',
      toToolCallEvents: () => [],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    // A prompt that overflowed the context cannot fit on a retry of the same messages; one billed attempt, degrade immediately.
    expect(calls).toBe(1);
    const texts = appended.flatMap(event => (event.type === 'message' ? [event.text] : []));
    expect(texts).toContain('Partial answer before the overflow');
    expect(appended.some(event => event.type === 'error')).toBe(false);
  });
});

describe('identical failing tool call guard', () => {
  it('escalates the third identical failure and leaves earlier ones untouched', async () => {
    const appendedEvents: AgentConversationEvent[] = [];
    const responses = createToolOnlyGatewayResponses(4);
    const fetch: FetchLike = () => responses.next().value;

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: events => {
        appendedEvents.push(...events);
      },
      conversationEvents: [createUserMessage('Run the workflow')],
      executeToolCall: () => Promise.resolve({ error: 'Workflow run failed', ok: false }),
      fetch,
      maxToolRounds: 8,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      onUsage: () => {},
      signal: undefined,
      toToolCallEvents: (toolCalls: KiloGatewayToolCallRequest[]) =>
        toolCalls.map(toolCall => ({
          ...createToolCall({
            arguments: {},
            name: 'kilo_browser_snapshot',
            providerToolCallId: toolCall.id,
            tabId: 123,
          }),
          // Varies per round, like signed reasoning on a thinking model; the guard must still see identical repeats.
          reasoningDetails: [toolCall.id],
        })),
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many tool rounds.',
      tools: [getPageSnapshotTool],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    const failureTexts = appendedEvents
      .filter(event => event.type === 'tool-result')
      .map(event => JSON.stringify(event));
    const escalated = failureTexts.map(text => text.includes('Do not send it again'));
    expect(failureTexts).toHaveLength(4);
    expect(escalated).toStrictEqual([false, false, true, true]);
    expect(failureTexts[3]).toContain('4 times');
  });
});

describe('per-tool failure cap', () => {
  it('ends the turn after 25 total failures of one tool, despite interleaved successes', async () => {
    const appendedEvents: AgentConversationEvent[] = [];
    let fetchCount = 0;
    const responses = createToolOnlyGatewayResponses(40);
    const fetch: FetchLike = () => {
      fetchCount += 1;
      return responses.next().value;
    };
    let callIndex = 0;

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: events => {
        appendedEvents.push(...events);
      },
      conversationEvents: [createUserMessage('Run the workflow')],
      // The error varies per call (the cap counts per tool name, not identical bytes), and every tenth call succeeds (an interleaved success must not reset the total).
      executeToolCall: () => {
        callIndex += 1;
        if (callIndex % 10 === 0) {
          return Promise.resolve({ ok: true, value: { text: 'ok' } });
        }
        return Promise.resolve({ error: `failure ${String(callIndex)}`, ok: false });
      },
      fetch,
      maxToolRounds: 40,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      onUsage: () => {},
      signal: undefined,
      toToolCallEvents: (toolCalls: KiloGatewayToolCallRequest[]) =>
        toolCalls.map(toolCall =>
          createToolCall({
            arguments: {},
            name: 'kilo_browser_snapshot',
            providerToolCallId: toolCall.id,
            tabId: 123,
          })
        ),
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many tool rounds.',
      tools: [getPageSnapshotTool],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    // 25 failures plus the 2 interleaved successes (calls 10 and 20) = 27 rounds.
    expect(fetchCount).toBe(27);
    const lastEvent = appendedEvents.at(-1);
    expect(JSON.stringify(lastEvent)).toContain(
      'Stopped: kilo_browser_snapshot failed 25 times this turn'
    );
  });
});

describe('continue nudge', () => {
  const nudgeOptions = (fetch: FetchLike, appended: AgentConversationEvent[]) => ({
    apiBaseUrl: 'https://app.kilo.ai',
    appendEvents: (events: AgentConversationEvent[]) => appended.push(...events),
    conversationEvents: [createUserMessage('Create a workflow for this page')],
    executeToolCall: () => Promise.resolve({ ok: true as const, value: { text: 'snap' } }),
    failureMessage: String,
    fetch,
    maxToolRounds: 6,
    model: 'kilo-auto/efficient',
    noResponseMessage: 'no response',
    getToken: () => Promise.resolve('token'),
    tools: [getPageSnapshotTool],
    tooManyToolRoundsMessage: 'too many rounds',
    toToolCallEvents: (toolCalls: KiloGatewayToolCallRequest[]) =>
      toolCalls.flatMap(toolCall =>
        toolCall.name === 'kilo_browser_snapshot'
          ? [
              createToolCall({
                arguments: {},
                name: 'kilo_browser_snapshot',
                providerToolCallId: toolCall.id,
                tabId: 1,
              }),
            ]
          : []
      ),
    updateAssistantMessage: () => {},
    updateThinkingBlock: () => {},
  });

  it('sends one invisible continue after a tool-using turn ends on a short announcement', async () => {
    const requestBodies: string[] = [];
    let calls = 0;
    const fetch: FetchLike = (_input, init) => {
      requestBodies.push(typeof init?.body === 'string' ? init.body : '');
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      if (calls === 2) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"content":"Creating the workflow now."},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Saved and verified."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };
    const appended: AgentConversationEvent[] = [];

    await runLlmTurn(nudgeOptions(fetch, appended));

    expect(calls).toBe(3);
    expect(requestBodies[2]).toContain('Continue: finish the request now');
    const appendedTexts = appended.flatMap(event => (event.type === 'message' ? [event.text] : []));
    expect(appendedTexts).toContain('Saved and verified.');
    // The nudge is never persisted as a visible message.
    expect(appendedTexts.some(text => text.includes('Continue: finish the request'))).toBe(false);
  });

  it('nudges a turn that ends on thinking with no assistant text', async () => {
    const requestBodies: string[] = [];
    let calls = 0;
    const fetch: FetchLike = (_input, init) => {
      requestBodies.push(typeof init?.body === 'string' ? init.body : '');
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      if (calls === 2) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"reasoning":"The user wants a workflow. I should look at the page."},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Saved."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };

    await runLlmTurn(nudgeOptions(fetch, []));

    expect(calls).toBe(3);
    expect(requestBodies[2]).toContain('Continue: finish the request now');
  });

  it('nudges a thinking-only end even before any tool use', async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"reasoning":"Planning the workflow…"},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Here is the workflow plan."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };

    await runLlmTurn(nudgeOptions(fetch, []));

    expect(calls).toBe(2);
  });

  it('does not nudge a plain text answer with no tool use', async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Short answer."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };

    await runLlmTurn(nudgeOptions(fetch, []));

    expect(calls).toBe(1);
  });

  it("nudges on a first-person progressive announcement (I'm creating…)", async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      if (calls === 2) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"content":"I\'m saving it as a reusable flow now."},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Saved."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };

    await runLlmTurn(nudgeOptions(fetch, []));

    expect(calls).toBe(3);
  });

  it('does not nudge a completed-work statement (I am done)', async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"I am done. Nothing else is needed."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };

    await runLlmTurn(nudgeOptions(fetch, []));

    expect(calls).toBe(2);
  });

  it('does not nudge when the model asks the user a question', async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Which date should I use?"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };

    await runLlmTurn(nudgeOptions(fetch, []));

    expect(calls).toBe(2);
  });

  it('does not nudge an announcement that ended on a context-window overflow', async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Creating the workflow now."},"finish_reason":null}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"model_context_window_exceeded"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };

    await runLlmTurn(nudgeOptions(fetch, []));

    // The prompt already overflowed; a nudge re-sends it plus one more message, a guaranteed second overflow.
    expect(calls).toBe(2);
  });

  it('nudges an announcement that mentions a URL query string (mid-text ?)', async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      if (calls === 2) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"content":"The search uses https://example.com/search?q=. Let me verify the results page before creating the workflow."},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Saved."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };

    await runLlmTurn(nudgeOptions(fetch, []));

    expect(calls).toBe(3);
  });

  it('does not nudge a final answer that asks the user to act before it can continue', async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      if (calls === 2) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"content":"The tab stays with another Kilo session. Please stop that session or choose another tab, and I\'ll read the page."},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"I still cannot read the page."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };
    const appended: AgentConversationEvent[] = [];

    await runLlmTurn(nudgeOptions(fetch, appended));

    // The answer is complete and waiting on the user; a nudge bills a second request for a duplicate paragraph.
    expect(calls).toBe(2);
    const appendedTexts = appended.flatMap(event => (event.type === 'message' ? [event.text] : []));
    expect(appendedTexts).toHaveLength(1);
    expect(appendedTexts[0]).toContain('another Kilo session');
  });

  it('still nudges an announcement decorated with a bullet, emphasis or an opener', async () => {
    const shapes = [
      "Sure — I'll create the workflow now.",
      "**I'll** save that as a workflow.",
      "- I'll search the page next.",
      '1. First, I will open the page.',
      "Sure thing: I'll extract the prices.",
      "All right, I'll open the page.",
      "Got it — I'll snapshot the page now.",
      "Sounds good, I'll create the workflow.",
      'Of course, let me check the page first.',
      'No problem, I am going to read the page.',
      'Will do: I will create the workflow.',
      "Now, I'll create the workflow now.",
      "Next, I'll search the page.",
    ];
    const callsPerShape: number[] = [];

    for (const shape of shapes) {
      let calls = 0;
      const fetch: FetchLike = () => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve(
            streamResponse([
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
              'data: [DONE]\n\n',
            ])
          );
        }
        if (calls === 2) {
          return Promise.resolve(
            streamResponse([
              `data: {"choices":[{"delta":{"content":${JSON.stringify(shape)}},"finish_reason":"stop"}]}\n\n`,
              'data: [DONE]\n\n',
            ])
          );
        }

        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"content":"Saved."},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      };

      // eslint-disable-next-line no-await-in-loop -- one turn per shape, in order, so the same fixture cannot leak state.
      await runLlmTurn(nudgeOptions(fetch, []));
      callsPerShape.push(calls);
    }

    // A nudged turn bills one extra request, so three calls means the decoration did not hide the announcement.
    expect(callsPerShape).toStrictEqual(shapes.map(() => 3));
  });

  it('does not nudge a settled answer that merely opens with an opener word', async () => {
    const settled = [
      'Sure thing, the page is already open and idle.',
      'All right, the page is idle now.',
      'Got it - the results are already visible.',
      'No problem, the page shows the submitted status.',
      'Now the page shows the submitted status.',
      'Next, the results are already visible and complete.',
      'The tab stays with another Kilo session. Please stop that session or choose another tab, and I will read the page.',
    ];
    const callsPerShape: number[] = [];

    for (const shape of settled) {
      let calls = 0;
      const fetch: FetchLike = () => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve(
            streamResponse([
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
              'data: [DONE]\n\n',
            ])
          );
        }

        return Promise.resolve(
          streamResponse([
            `data: {"choices":[{"delta":{"content":${JSON.stringify(shape)}},"finish_reason":"stop"}]}\n\n`,
            'data: [DONE]\n\n',
          ])
        );
      };

      // eslint-disable-next-line no-await-in-loop -- one turn per shape, in order, so the same fixture cannot leak state.
      await runLlmTurn(nudgeOptions(fetch, []));
      callsPerShape.push(calls);
    }

    // Two calls means the tool round plus the settled answer, with no nudge billed on top.
    expect(callsPerShape).toStrictEqual(settled.map(() => 2));
  });

  it('does not nudge a completing sign-off that offers to keep helping', async () => {
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"The page heading is CLI-TAKE PAGE. Let me know if you want more detail."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };

    await runLlmTurn(nudgeOptions(fetch, []));

    expect(calls).toBe(2);
  });
});

describe('target tab closed during a turn', () => {
  const tabClosedOptions = (signal: AbortSignal, appended: AgentConversationEvent[]) => ({
    apiBaseUrl: 'https://app.kilo.ai',
    appendEvents: (events: AgentConversationEvent[]) => appended.push(...events),
    conversationEvents: [createUserMessage('Inspect this page')],
    executeToolCall: () => Promise.resolve({ ok: true as const, value: { text: 'snap' } }),
    fetch: (() =>
      Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      )) satisfies FetchLike,
    maxToolRounds: 4,
    model: 'kilo-auto/efficient',
    noResponseMessage: 'no response',
    signal,
    toToolCallEvents: (toolCalls: KiloGatewayToolCallRequest[]) =>
      toolCalls.map(toolCall =>
        createToolCall({
          arguments: {},
          name: 'kilo_browser_snapshot',
          providerToolCallId: toolCall.id,
          tabId: 1,
        })
      ),
    getToken: () => Promise.resolve('token'),
    tooManyToolRoundsMessage: 'too many rounds',
    tools: [getPageSnapshotTool],
    updateAssistantMessage: () => {},
    updateThinkingBlock: () => {},
  });

  it('says the target tab went away instead of reporting a Stop the user never pressed', async () => {
    const abort = new AbortController();
    const appended: AgentConversationEvent[] = [];

    abort.abort(TARGET_TAB_UNAVAILABLE_ABORT_REASON);
    await runLlmTurn({
      ...tabClosedOptions(abort.signal, appended),
      executeToolCall: () => Promise.resolve({ ok: true as const, value: { text: 'snap' } }),
    });

    const lastEvent = appended.at(-1);
    // Pinned as words, not against the constant: a constant compared to itself survives any regression.
    expect(lastEvent).toMatchObject({ role: 'assistant', type: 'message' });
    expect(lastEvent?.type === 'message' ? lastEvent.text : '').toContain('no longer available');
    expect(lastEvent?.type === 'message' ? lastEvent.text : '').toContain(
      'Open or pick a tab, then ask again.'
    );
  });

  it('says the target tab went away when the abort lands mid-stream', async () => {
    const abort = new AbortController();
    const appended: AgentConversationEvent[] = [];
    const fetch: FetchLike = () => {
      abort.abort(TARGET_TAB_UNAVAILABLE_ABORT_REASON);
      const error = new Error('The user aborted a request.');
      error.name = 'AbortError';
      return Promise.reject(error);
    };

    await runLlmTurn({ ...tabClosedOptions(abort.signal, appended), fetch });

    const lastEvent = appended.at(-1);
    expect(lastEvent).toMatchObject({ role: 'assistant', type: 'message' });
    expect(lastEvent?.type === 'message' ? lastEvent.text : '').toContain('no longer available');
    expect(lastEvent?.type === 'message' ? lastEvent.text : '').not.toBe(STOPPED_MESSAGE);
  });

  it('keeps the plain Stopped text when the user pressed Stop', async () => {
    const abort = new AbortController();
    const appended: AgentConversationEvent[] = [];

    abort.abort();
    await runLlmTurn(tabClosedOptions(abort.signal, appended));

    expect(appended.at(-1)).toMatchObject({ role: 'assistant', text: STOPPED_MESSAGE });
  });

  it('keeps the plain Stopped text when the user stops mid-stream', async () => {
    const abort = new AbortController();
    const appended: AgentConversationEvent[] = [];
    const fetch: FetchLike = () => {
      abort.abort();
      const error = new Error('The user aborted a request.');
      error.name = 'AbortError';
      return Promise.reject(error);
    };

    await runLlmTurn({ ...tabClosedOptions(abort.signal, appended), fetch });

    expect(appended.at(-1)).toMatchObject({ role: 'assistant', text: STOPPED_MESSAGE });
  });
});

describe('read-only tool concurrency', () => {
  it('streams overlapping reads, preserves a later completion, and fills aborted gaps in model order', async () => {
    const abort = new AbortController();
    const appended: AgentConversationEvent[] = [];
    const pending = new Map<
      string,
      {
        readonly reject: (error: unknown) => void;
        readonly resolve: (value: EvalTabResult) => void;
      }
    >();
    const startedToolCallIds: string[] = [];
    const modelToolCalls: ReturnType<typeof createToolCall>[] = [];
    const streamedCalls = [
      {
        function: { arguments: '{"target":"call_read_0"}', name: 'kilo_browser_snapshot' },
        id: 'call_read_0',
        index: 0,
        type: 'function',
      },
      {
        function: { arguments: '{"target":"call_read_1"}', name: 'kilo_browser_snapshot' },
        id: 'call_read_1',
        index: 1,
        type: 'function',
      },
      {
        function: { arguments: '{"target":"call_read_2"}', name: 'kilo_browser_snapshot' },
        id: 'call_read_2',
        index: 2,
        type: 'function',
      },
    ];
    const fetchChunk = JSON.stringify({
      choices: [{ delta: { tool_calls: streamedCalls }, finish_reason: 'tool_calls' }],
    });
    const fetch: FetchLike = () =>
      Promise.resolve(streamResponse([`data: ${fetchChunk}\n\n`, 'data: [DONE]\n\n']));

    const turnPromise = runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: events => {
        appended.push(...events);
      },
      conversationEvents: [createUserMessage('Read three things in parallel')],
      executeToolCall: toolCall => {
        startedToolCallIds.push(toolCall.id);
        return new Promise<EvalTabResult>((resolve, reject) => {
          pending.set(toolCall.id, { reject, resolve });
        });
      },
      fetch,
      isReadOnlyToolCall: () => true,
      maxToolRounds: 4,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      signal: abort.signal,
      getToken: () => Promise.resolve('token-1'),
      tools: [getPageSnapshotTool],
      tooManyToolRoundsMessage: 'Too many tool rounds.',
      toToolCallEvents: toolCalls =>
        toolCalls.map(toolCall => {
          const event = createToolCall({
            arguments: { target: toolCall.id },
            name: 'kilo_browser_snapshot',
            providerToolCallId: toolCall.id,
            tabId: 123,
          });
          modelToolCalls.push(event);
          return event;
        }),
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    for (let attempt = 0; attempt < 500 && startedToolCallIds.length < 3; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- Yield microtasks until the stream is parsed and every read has started.
      await Promise.resolve();
    }

    expect(startedToolCallIds).toStrictEqual(modelToolCalls.map(toolCall => toolCall.id));
    expect(modelToolCalls).toHaveLength(3);

    // A later read finishes first; the user stops before the earlier reads answer.
    pending.get(modelToolCalls[2]!.id)!.resolve({ ok: true, value: { text: 'done-2' } });
    await Promise.resolve();
    abort.abort();
    const abortError = new Error('The user aborted a request.');
    abortError.name = 'AbortError';
    pending.get(modelToolCalls[0]!.id)!.reject(abortError);
    pending.get(modelToolCalls[1]!.id)!.reject(abortError);

    await turnPromise;

    const toolResults = appended.filter(
      (event): event is Extract<AgentConversationEvent, { type: 'tool-result' }> =>
        event.type === 'tool-result'
    );
    expect(toolResults.map(result => result.toolCallId)).toStrictEqual(
      modelToolCalls.map(toolCall => toolCall.id)
    );
    expect(toolResults).toMatchObject([
      {
        error: 'Stopped before this tool ran.',
        ok: false,
        toolCallId: modelToolCalls[0]!.id,
      },
      {
        error: 'Stopped before this tool ran.',
        ok: false,
        toolCallId: modelToolCalls[1]!.id,
      },
      {
        ok: true,
        toolCallId: modelToolCalls[2]!.id,
        value: { text: 'done-2' },
      },
    ]);
  });
});

describe('reasoning details on persisted tool calls', () => {
  it('persists the streamed reasoning details on the first tool call so the gateway replay carries them', async () => {
    const reasoningDetails = [
      { format: 'unknown', index: 0, text: 'Thinking about the page.', type: 'reasoning.text' },
    ];
    const appendedEvents: AgentConversationEvent[] = [];
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            `data: {"choices":[{"delta":{"reasoning_details":${JSON.stringify(reasoningDetails)}}}]}\n\n`,
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: events => {
        appendedEvents.push(...events);
      },
      conversationEvents: [createUserMessage('Read the page')],
      executeToolCall: () => Promise.resolve({ ok: true as const, value: { text: 'ok' } }),
      fetch,
      maxToolRounds: 4,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      onUsage: () => {},
      signal: undefined,
      toToolCallEvents: (toolCalls: KiloGatewayToolCallRequest[]) =>
        toolCalls.map(toolCall =>
          createToolCall({
            arguments: {},
            name: 'kilo_browser_snapshot',
            providerToolCallId: toolCall.id,
            tabId: 123,
          })
        ),
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many tool rounds.',
      tools: [getPageSnapshotTool],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    const persistedToolCall = appendedEvents.find(event => event.type === 'tool-call');
    expect(persistedToolCall).toMatchObject({ reasoningDetails });

    const assistantMessage = buildGatewayMessagesFromEvents(appendedEvents).find(
      message => message.role === 'assistant'
    );
    expect(assistantMessage?.reasoning_details).toStrictEqual(reasoningDetails);
  });
});

describe('incremental gateway message construction', () => {
  const screenshotTool: KiloGatewayToolDefinition = {
    function: {
      description: 'Capture a screenshot of the selected tab.',
      name: 'kilo_browser_take_screenshot',
      parameters: { type: 'object' },
    },
    type: 'function',
  };

  it('parses screenshots and serializes tool results once across tool rounds and stream retries', async () => {
    let dataUrlReads = 0;
    let payloadSerializations = 0;
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_ss_1","type":"function","function":{"name":"kilo_browser_take_screenshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      if (calls === 2) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_ss_2","type":"function","function":{"name":"kilo_browser_take_screenshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      if (calls === 3) {
        return Promise.resolve(new Response('', { status: 503 }));
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: () => {},
      conversationEvents: [createUserMessage('Inspect the page')],
      executeToolCall: toolCall => {
        if (toolCall.providerToolCallId === 'call_ss_1') {
          return Promise.resolve({
            ok: true as const,
            value: {
              get dataUrl() {
                dataUrlReads += 1;
                return 'data:image/png;base64,c2NyZWVu';
              },
              mediaType: 'image/png',
            },
          });
        }
        return Promise.resolve({
          ok: true as const,
          value: {
            toJSON: () => {
              payloadSerializations += 1;
              return { text: 'Page text' };
            },
          },
        });
      },
      fetch,
      maxToolRounds: 4,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      onUsage: () => {},
      retryDelaysMs: FAST_RETRY_DELAYS_MS,
      signal: undefined,
      supportsImages: true,
      toToolCallEvents: (toolCalls: KiloGatewayToolCallRequest[]) =>
        toolCalls.map(toolCall =>
          createToolCall({
            arguments: {},
            name: 'kilo_browser_take_screenshot',
            providerToolCallId: toolCall.id,
            tabId: 123,
          })
        ),
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many tool rounds.',
      tools: [getPageSnapshotTool, screenshotTool],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    expect(calls).toBe(4);
    expect(dataUrlReads).toBe(1);
    expect(payloadSerializations).toBe(1);
  });

  it('does not re-serialize historical tool results when a continue nudge adds another round', async () => {
    let serializations = 0;
    let calls = 0;
    const fetch: FetchLike = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_snap_nudge","type":"function","function":{"name":"kilo_browser_snapshot","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      if (calls === 2) {
        return Promise.resolve(
          streamResponse([
            'data: {"choices":[{"delta":{"content":"I will inspect the page now."},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ])
        );
      }
      return Promise.resolve(
        streamResponse([
          'data: {"choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      );
    };

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: () => {},
      conversationEvents: [createUserMessage('Inspect the page')],
      executeToolCall: () =>
        Promise.resolve({
          ok: true as const,
          value: {
            toJSON: () => {
              serializations += 1;
              return { text: 'Page text' };
            },
          },
        }),
      fetch,
      maxToolRounds: 4,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      onUsage: () => {},
      signal: undefined,
      toToolCallEvents: (toolCalls: KiloGatewayToolCallRequest[]) =>
        toolCalls.map(toolCall =>
          createToolCall({
            arguments: {},
            name: 'kilo_browser_snapshot',
            providerToolCallId: toolCall.id,
            tabId: 123,
          })
        ),
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many tool rounds.',
      tools: [getPageSnapshotTool],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    expect(calls).toBe(3);
    expect(serializations).toBe(1);
  });

  it('builds no gateway messages when maxToolRounds is 0', async () => {
    let dataUrlReads = 0;
    const toolCall = createToolCall({
      arguments: {},
      name: 'kilo_browser_take_screenshot',
      providerToolCallId: 'call_existing',
      tabId: 1,
    });
    const appended: AgentConversationEvent[] = [];
    const fetch = vi.fn<FetchLike>();

    await runLlmTurn({
      apiBaseUrl: 'https://app.kilo.ai',
      appendEvents: events => appended.push(...events),
      conversationEvents: [
        createUserMessage('Inspect'),
        toolCall,
        createToolResult({
          ok: true,
          toolCallId: toolCall.id,
          value: {
            get dataUrl() {
              dataUrlReads += 1;
              return 'data:image/png;base64,c2NyZWVu';
            },
            mediaType: 'image/png',
          },
        }),
      ],
      executeToolCall: () => Promise.resolve({ ok: true as const, value: {} }),
      fetch,
      maxToolRounds: 0,
      model: 'anthropic/claude-sonnet-4',
      noResponseMessage: 'No response.',
      onUsage: () => {},
      signal: undefined,
      supportsImages: true,
      toToolCallEvents: () => [],
      getToken: () => Promise.resolve('token-1'),
      tooManyToolRoundsMessage: 'Too many tool rounds.',
      tools: [getPageSnapshotTool, screenshotTool],
      updateAssistantMessage: () => {},
      updateThinkingBlock: () => {},
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(dataUrlReads).toBe(0);
    expect(appended).toMatchObject([{ role: 'assistant', text: 'Too many tool rounds.' }]);
  });
});
