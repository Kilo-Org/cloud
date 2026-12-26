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

  test('handles null content items in chat_completions', () => {
    const request = {
      kind: 'chat_completions',
      body: {
        model: 'meta/muse-spark-1.3',
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'hello' }, null, { type: 'text', text: 'world' }],
          },
        ],
      },
    } as unknown as Extract<GatewayRequest, { kind: 'chat_completions' }>;

    addCacheBreakpoints(request);

    const content = request.body.messages[0].content as unknown as Array<Record<string, unknown>>;
    expect(content[1]).toBeNull();
    expect(content[0]).not.toHaveProperty('cache_control');
    expect(content[2]).toHaveProperty('cache_control');
  });

  test('handles null content items in responses', () => {
    const request = responsesRequest({
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'hello' },
            null,
            { type: 'input_text', text: 'world' },
          ],
        },
      ] as unknown as Extract<GatewayRequest, { kind: 'responses' }>['body']['input'],
    });

    addCacheBreakpoints(request);

    const input = request.body.input as unknown as Array<Record<string, unknown>>;
    const content = input[0].content as Array<Record<string, unknown>>;
    expect(content[1]).toBeNull();
    expect(content[0]).not.toHaveProperty('prompt_cache_breakpoint');
    expect(content[2]).toHaveProperty('prompt_cache_breakpoint');
  });

  test('handles null content items in messages', () => {
    const request = messagesRequest([{ type: 'text', text: 'hello' }, null] as unknown as Extract<
      GatewayRequest,
      { kind: 'messages' }
    >['body']['messages'][number]['content']);

    addCacheBreakpoints(request);

    const blocks = lastMessageContent(request) as unknown as Array<Record<string, unknown> | null>;
    expect(blocks[1]).toBeNull();
    expect(blocks[0]).toHaveProperty('cache_control');
  });

  test('handles a null block before environment details in messages', () => {
    const request = messagesRequest([
      { type: 'text', text: 'hello' },
      null,
      { type: 'text', text: '<environment_details>x</environment_details>' },
      { type: 'text', text: 'after' },
    ] as unknown as Extract<
      GatewayRequest,
      { kind: 'messages' }
    >['body']['messages'][number]['content']);

    addCacheBreakpoints(request);

    const blocks = lastMessageContent(request) as unknown as Array<Record<string, unknown> | null>;
    expect(blocks[1]).toBeNull();
    expect(blocks[0]).not.toHaveProperty('cache_control');
    expect(blocks[2]).not.toHaveProperty('cache_control');
    expect(blocks[3]).toHaveProperty('cache_control');
  });

  test('deletes top-level cache_control when a system breakpoint already exists', () => {
    const system = [
      { type: 'text', text: 'system', cache_control: { type: 'ephemeral', ttl: '1h' } },
    ];
    const request = messagesRequest('hello');
    const withTopLevel = {
      kind: 'messages',
      body: {
        ...request.body,
        system,
        cache_control: { type: 'ephemeral', ttl: '5m' },
      },
    } as unknown as Extract<GatewayRequest, { kind: 'messages' }>;

    addCacheBreakpoints(withTopLevel);

    expect(withTopLevel.body).not.toHaveProperty('cache_control');
    expect(withTopLevel.body.system).toEqual(system);
    expect(withTopLevel.body.messages).toEqual([{ role: 'user', content: 'hello' }]);
  });

  test('deletes top-level cache_control when a message breakpoint already exists', () => {
    const content: Extract<
      GatewayRequest,
      { kind: 'messages' }
    >['body']['messages'][number]['content'] = [
      { type: 'text', text: 'hello', cache_control: { type: 'ephemeral', ttl: '1h' } },
    ];
    const request = messagesRequest(content);
    const withTopLevel = {
      kind: 'messages',
      body: {
        ...request.body,
        cache_control: { type: 'ephemeral' },
      },
    } as unknown as Extract<GatewayRequest, { kind: 'messages' }>;

    addCacheBreakpoints(withTopLevel);

    expect(withTopLevel.body).not.toHaveProperty('cache_control');
    expect(withTopLevel.body.messages[0].content).toEqual(content);
  });

  test('skips a messages request whose last message has only null content', () => {
    const request = {
      kind: 'messages',
      body: {
        model: 'anthropic/claude-sonnet-5.5',
        max_tokens: 1024,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hello' }] },
          { role: 'user', content: [null] },
        ],
      },
    } as unknown as Extract<GatewayRequest, { kind: 'messages' }>;

    addCacheBreakpoints(request);

    const first = request.body.messages[0].content as unknown as Array<Record<string, unknown>>;
    const last = request.body.messages[1].content as unknown as Array<unknown>;
    expect(first[0]).toHaveProperty('cache_control');
    expect(last).toEqual([null]);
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

  test('enumerates each object once without allocating key or value arrays', () => {
    let ownKeysCalls = 0;
    const nested = new Proxy(
      { first: 'a', second: { third: 'b' } },
      {
        ownKeys(target) {
          ownKeysCalls += 1;
          return Reflect.ownKeys(target);
        },
      }
    );
    const request = chatRequestWithAssistantField({ metadata: nested });
    const spies = [
      jest.spyOn(Object, 'values'),
      jest.spyOn(Object, 'keys'),
      jest.spyOn(Object, 'entries'),
    ];
    let allocationCalls: number[] = [];
    try {
      addCacheBreakpoints(request);
      allocationCalls = spies.map(spy => spy.mock.calls.length);
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }

    expect(ownKeysCalls).toBe(1);
    expect(allocationCalls).toEqual([0, 0, 0]);
    expect(request.body.messages[1].content).not.toBe('hello');
  });

  test('stops inspecting object keys as soon as the node budget is reached', () => {
    const budgetFiller = Array.from({ length: CACHE_CONTROL_NODE_BUDGET - 20 }, () => 'x');
    const wideTarget: Record<string, string> = {};
    for (let index = 0; index < 500; index += 1) {
      wideTarget[`key${index}`] = 'x';
    }
    let inspectedKeys = 0;
    const wideObject = new Proxy(wideTarget, {
      getOwnPropertyDescriptor(target, property) {
        if (property !== 'cache_control' && property !== 'prompt_cache_breakpoint') {
          inspectedKeys += 1;
        }
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    // Stack traversal visits later keys first, so place `budgetFiller` after `wideObject`.
    const request = chatRequestWithAssistantField({
      metadata: { wideObject, budgetFiller },
    });

    addCacheBreakpoints(request);

    expect(request.body.messages[1].content).toBe('hello');
    expect(inspectedKeys).toBeLessThan(100);
  });

  test('enforces exact node budget boundaries for plain objects and arrays', () => {
    const arrayAtBudget = chatRequestWithAssistantField({
      content: Array.from({ length: CACHE_CONTROL_NODE_BUDGET - 7 }, () => 'x'),
    });
    addCacheBreakpoints(arrayAtBudget);
    expect(arrayAtBudget.body.messages[1].content).not.toBe('hello');

    const arrayOverBudget = chatRequestWithAssistantField({
      content: Array.from({ length: CACHE_CONTROL_NODE_BUDGET - 6 }, () => 'x'),
    });
    addCacheBreakpoints(arrayOverBudget);
    expect(arrayOverBudget.body.messages[1].content).toBe('hello');

    const objectAtBudgetEntries: Record<string, string> = {};
    for (let index = 0; index < CACHE_CONTROL_NODE_BUDGET - 8; index += 1) {
      objectAtBudgetEntries[`key${index}`] = 'x';
    }
    const objectAtBudget = chatRequestWithAssistantField({ metadata: objectAtBudgetEntries });
    addCacheBreakpoints(objectAtBudget);
    expect(objectAtBudget.body.messages[1].content).not.toBe('hello');

    const objectOverBudgetEntries: Record<string, string> = {
      ...objectAtBudgetEntries,
      extra: 'x',
    };
    const objectOverBudget = chatRequestWithAssistantField({ metadata: objectOverBudgetEntries });
    addCacheBreakpoints(objectOverBudget);
    expect(objectOverBudget.body.messages[1].content).toBe('hello');
  });

  test('does not count inherited properties toward the node budget', () => {
    const prototype: Record<string, string> = {};
    for (let index = 0; index < CACHE_CONTROL_NODE_BUDGET; index += 1) {
      prototype[`key${index}`] = 'x';
    }
    const metadata = Object.create(prototype) as Record<string, unknown>;
    const request = chatRequestWithAssistantField({ metadata });

    addCacheBreakpoints(request);

    expect(request.body.messages[1].content).not.toBe('hello');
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
