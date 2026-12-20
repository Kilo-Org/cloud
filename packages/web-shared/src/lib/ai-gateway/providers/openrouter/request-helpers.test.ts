import type { GatewayRequest } from './types';
import {
  addCacheBreakpoints,
  CACHE_CONTROL_NODE_BUDGET,
  enableReasoningSummaries,
  getMaxTokens,
  getReasoningEffort,
} from './request-helpers';

function responsesRequest(
  body: Partial<Extract<GatewayRequest, { kind: 'responses' }>['body']>
): Extract<GatewayRequest, { kind: 'responses' }> {
  return { kind: 'responses', body: { model: 'meta/muse-spark-1.3', input: 'hello', ...body } };
}

function messagesRequest(
  content: Extract<GatewayRequest, { kind: 'messages' }>['body']['messages'][number]['content']
): Extract<GatewayRequest, { kind: 'messages' }> {
  return {
    kind: 'messages',
    body: {
      model: 'anthropic/claude-sonnet-5.5',
      max_tokens: 1024,
      messages: [{ role: 'user', content }],
    },
  };
}

function lastMessageContent(request: Extract<GatewayRequest, { kind: 'messages' }>) {
  const lastMessage = request.body.messages.at(-1);
  return Array.isArray(lastMessage?.content) ? lastMessage.content : [];
}

describe('enableReasoningSummaries', () => {
  test('requests summaries for Responses requests without a reasoning object', () => {
    const request = responsesRequest({});

    enableReasoningSummaries(request);

    expect(request.body.reasoning).toEqual({ summary: 'auto' });
  });

  test('requests summaries when the reasoning object is null', () => {
    const request = responsesRequest({ reasoning: null });

    enableReasoningSummaries(request);

    expect(request.body.reasoning).toEqual({ summary: 'auto' });
  });

  test('keeps the requested effort when adding summaries', () => {
    const request = responsesRequest({ reasoning: { effort: 'low' } });

    enableReasoningSummaries(request);

    expect(request.body.reasoning).toEqual({ effort: 'low', summary: 'auto' });
  });

  test('keeps an explicitly requested summary mode', () => {
    const request = responsesRequest({ reasoning: { effort: 'high', summary: 'detailed' } });

    enableReasoningSummaries(request);

    expect(request.body.reasoning).toEqual({ effort: 'high', summary: 'detailed' });
  });

  test('leaves Chat Completions requests without reasoning untouched', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: { model: 'meta/muse-spark-1.3', messages: [] },
    };

    enableReasoningSummaries(request);

    expect(request.body).not.toHaveProperty('reasoning');
  });

  test('leaves Messages requests without thinking untouched', () => {
    const request: GatewayRequest = {
      kind: 'messages',
      body: { model: 'anthropic/claude-sonnet-5.5', max_tokens: 1024, messages: [] },
    };

    enableReasoningSummaries(request);

    expect(request.body).not.toHaveProperty('thinking');
  });
});

describe('addCacheBreakpoints', () => {
  test('breaks before environment details, never on a trailing reasoning block', () => {
    // The block before <environment_details> is a thinking block, and the content also ends on a
    // thinking block. So the fallback must skip reasoning twice: a plain "last block" fallback
    // would land on the trailing reasoning block instead of the environment-details text.
    const request = messagesRequest([
      { type: 'text', text: 'prompt' },
      { type: 'thinking', thinking: 'reasoning', signature: 'sig' },
      { type: 'text', text: '<environment_details>x</environment_details>' },
      { type: 'thinking', thinking: 'more reasoning', signature: 'sig2' },
    ]);

    addCacheBreakpoints(request);

    const blocks = lastMessageContent(request);
    expect(blocks[2]).toHaveProperty('cache_control');
    expect(blocks[0]).not.toHaveProperty('cache_control');
    expect(blocks[1]).not.toHaveProperty('cache_control');
    expect(blocks[3]).not.toHaveProperty('cache_control');
  });

  test('breaks on the block before environment details when it is cacheable', () => {
    const request = messagesRequest([
      { type: 'text', text: 'hello' },
      { type: 'text', text: '<environment_details>x</environment_details>' },
      { type: 'text', text: 'after' },
    ]);

    addCacheBreakpoints(request);

    const blocks = lastMessageContent(request);
    expect(blocks[0]).toHaveProperty('cache_control');
    expect(blocks[1]).not.toHaveProperty('cache_control');
    expect(blocks[2]).not.toHaveProperty('cache_control');
  });

  test('skips a thinking block that sits before environment details', () => {
    const request = messagesRequest([
      { type: 'text', text: 'hello' },
      { type: 'thinking', thinking: 'reasoning', signature: 'sig' },
      { type: 'text', text: '<environment_details>x</environment_details>' },
    ]);

    addCacheBreakpoints(request);

    const blocks = lastMessageContent(request);
    expect(blocks[2]).toHaveProperty('cache_control');
    expect(blocks[0]).not.toHaveProperty('cache_control');
    expect(blocks[1]).not.toHaveProperty('cache_control');
  });

  test('skips a redacted_thinking block that sits before environment details', () => {
    const request = messagesRequest([
      { type: 'redacted_thinking', data: 'opaque' },
      { type: 'text', text: '<environment_details>x</environment_details>' },
      { type: 'text', text: 'after' },
    ]);

    addCacheBreakpoints(request);

    const blocks = lastMessageContent(request);
    expect(blocks[2]).toHaveProperty('cache_control');
    expect(blocks[0]).not.toHaveProperty('cache_control');
  });

  function chatRequestWithAssistantField(assistantField: Record<string, unknown>) {
    return {
      kind: 'chat_completions',
      body: {
        model: 'meta/muse-spark-1.3',
        messages: [
          { role: 'assistant', content: 'ok', ...assistantField },
          { role: 'user', content: 'hello' },
        ],
      },
    } as unknown as Extract<GatewayRequest, { kind: 'chat_completions' }>;
  }

  test('detects cache_control at any depth without allocating Object.values arrays', () => {
    const request = chatRequestWithAssistantField({
      metadata: { nested: [{ item: { cache_control: { type: 'ephemeral' } } }] },
    });
    const valuesSpy = jest.spyOn(Object, 'values');
    let calls = 0;
    try {
      addCacheBreakpoints(request);
      calls = valuesSpy.mock.calls.length;
    } finally {
      valuesSpy.mockRestore();
    }

    expect(calls).toBe(0);
    expect(request.body.messages[1].content).toBe('hello');
  });

  test('detects own cache breakpoints on nested and null-prototype objects', () => {
    const nullPrototype = Object.assign(Object.create(null) as object, {
      prompt_cache_breakpoint: { mode: 'explicit' },
    });
    const ownRequest = chatRequestWithAssistantField({ metadata: { nullPrototype } });
    addCacheBreakpoints(ownRequest);

    expect(ownRequest.body.messages[1].content).toBe('hello');

    const nestedOwn = chatRequestWithAssistantField({
      metadata: { inner: [{ cache_control: { type: 'ephemeral' } }] },
    });
    addCacheBreakpoints(nestedOwn);

    expect(nestedOwn.body.messages[1].content).toBe('hello');
  });

  test('ignores inherited cache breakpoint properties', () => {
    const inherited = Object.create({ cache_control: { type: 'ephemeral' } }) as Record<
      string,
      unknown
    >;
    const request = chatRequestWithAssistantField({ metadata: { inherited } });

    addCacheBreakpoints(request);

    expect(request.body.messages[1].content).not.toBe('hello');
  });

  test('skips the transformation when the payload exceeds the node budget', () => {
    const overBudget = chatRequestWithAssistantField({
      content: Array.from({ length: CACHE_CONTROL_NODE_BUDGET }, () => 'x'),
    });
    addCacheBreakpoints(overBudget);

    expect(overBudget.body.messages[1].content).toBe('hello');

    const withinBudget = chatRequestWithAssistantField({ content: ['x'] });
    addCacheBreakpoints(withinBudget);

    expect(withinBudget.body.messages[1].content).not.toBe('hello');
  });

  test('skips the transformation on circular references', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const request = chatRequestWithAssistantField({ metadata: cyclic });

    addCacheBreakpoints(request);

    expect(request.body.messages[1].content).toBe('hello');
  });
});

describe('getMaxTokens and getReasoningEffort for generate_content', () => {
  function generateContentRequest(
    generationConfig?: Extract<
      GatewayRequest,
      { kind: 'generate_content' }
    >['body']['generationConfig']
  ): GatewayRequest {
    return { kind: 'generate_content', body: { model: 'm', contents: [], generationConfig } };
  }

  test('reads maxOutputTokens', () => {
    expect(getMaxTokens(generateContentRequest({ maxOutputTokens: 512 }))).toBe(512);
    expect(getMaxTokens(generateContentRequest({}))).toBeNull();
    expect(getMaxTokens(generateContentRequest())).toBeNull();
  });

  test('reads the thinking level in lower case', () => {
    expect(
      getReasoningEffort(generateContentRequest({ thinkingConfig: { thinkingLevel: 'HIGH' } }))
    ).toBe('high');
    expect(
      getReasoningEffort(generateContentRequest({ thinkingConfig: { thinkingBudget: 1 } }))
    ).toBeNull();
    expect(getReasoningEffort(generateContentRequest())).toBeNull();
  });
});
