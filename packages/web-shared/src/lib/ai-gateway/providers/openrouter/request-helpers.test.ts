import type {
  GatewayRequest,
  GatewayResponsesRequest,
  OpenRouterChatCompletionRequest,
} from './types';
import {
  addCacheBreakpoints,
  enableReasoningSummaries,
  fixResponsesRequest,
  getMaxTokens,
  getReasoningEffort,
  mapReasoningDetailsToReasoning,
  mapReasoningDetailsToReasoningContent,
  scrubOpenCodeSpecificProperties,
} from './request-helpers';

import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';

jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log', () => ({
  reportCompatHack: jest.fn(),
}));

const reportCompatHackMock = jest.mocked(reportCompatHack);

beforeEach(() => {
  reportCompatHackMock.mockClear();
});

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

describe('compat hack reports', () => {
  function chatRequest(messages: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
    return {
      model: 'test-model',
      messages,
      ...extra,
    } as unknown as OpenRouterChatCompletionRequest;
  }

  it('reports the OpenCode-specific properties it removes', () => {
    const request = chatRequest([], { description: 'x', reasoningEffort: 'high' });

    scrubOpenCodeSpecificProperties(request);

    expect(request).toEqual({ model: 'test-model', messages: [] });
    expect(reportCompatHackMock).toHaveBeenCalledTimes(1);
    expect(reportCompatHackMock).toHaveBeenCalledWith('opencode-specific-properties-removed', {
      model: 'test-model',
      removed: ['description', 'reasoningEffort'],
    });
  });

  it('does not report when there are no OpenCode-specific properties', () => {
    scrubOpenCodeSpecificProperties(chatRequest([]));

    expect(reportCompatHackMock).not.toHaveBeenCalled();
  });

  it('reports a thinking display or responses summary it adds, and nothing when present', () => {
    const messages = messagesRequest('hi');
    messages.body.thinking = { type: 'enabled', budget_tokens: 1024 };
    enableReasoningSummaries(messages);
    expect(reportCompatHackMock).toHaveBeenCalledTimes(1);
    expect(reportCompatHackMock).toHaveBeenCalledWith('messages-thinking-display-summarized', {
      model: 'anthropic/claude-sonnet-5.5',
    });

    reportCompatHackMock.mockClear();
    enableReasoningSummaries(messages);
    enableReasoningSummaries(responsesRequest({ reasoning: { summary: 'detailed' } }));
    expect(reportCompatHackMock).not.toHaveBeenCalled();

    enableReasoningSummaries(responsesRequest({}));
    expect(reportCompatHackMock).toHaveBeenCalledTimes(1);
    expect(reportCompatHackMock).toHaveBeenCalledWith('responses-reasoning-summary-auto', {
      model: 'meta/muse-spark-1.3',
    });
  });

  it('reports the assistant input items it fills in once per request', () => {
    const body = {
      model: 'test-model',
      input: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'a' },
        { role: 'assistant', type: 'message', content: 'b' },
        { role: 'assistant', type: 'message', status: 'completed', content: 'c' },
      ],
    } as unknown as GatewayResponsesRequest;

    fixResponsesRequest(body);

    expect(reportCompatHackMock).toHaveBeenCalledTimes(1);
    expect(reportCompatHackMock).toHaveBeenCalledWith(
      'responses-assistant-input-type-status-filled',
      {
        model: 'test-model',
        typesFilled: 1,
        statusesFilled: 2,
      }
    );
  });

  it('does not report a compliant responses request', () => {
    fixResponsesRequest({
      model: 'test-model',
      input: [{ role: 'assistant', type: 'message', status: 'completed', content: 'c' }],
    } as unknown as GatewayResponsesRequest);

    expect(reportCompatHackMock).not.toHaveBeenCalled();
  });

  it('reports lost encrypted and summary reasoning details but not plain text ones', () => {
    const request = chatRequest([
      {
        role: 'assistant',
        content: 'a',
        reasoning_details: [
          { type: 'reasoning.text', text: 'thinking' },
          { type: 'reasoning.summary', summary: 's' },
          { type: 'reasoning.encrypted', data: 'blob' },
          { type: 'reasoning.encrypted', data: 'blob2' },
        ],
      },
    ]);

    mapReasoningDetailsToReasoningContent(request);

    expect(request.messages[0]).toMatchObject({ reasoning_content: 'thinking' });
    expect(reportCompatHackMock).toHaveBeenCalledTimes(1);
    expect(reportCompatHackMock).toHaveBeenCalledWith(
      'reasoning-details-encrypted-or-summary-dropped',
      {
        model: 'test-model',
        field: 'reasoning_content',
        encryptedDropped: 2,
        summariesDropped: 1,
      }
    );
  });

  it('does not report reasoning details that are all text', () => {
    mapReasoningDetailsToReasoning(
      chatRequest([
        {
          role: 'assistant',
          content: 'a',
          reasoning_details: [{ type: 'reasoning.text', text: 'thinking' }],
        },
      ])
    );

    expect(reportCompatHackMock).not.toHaveBeenCalled();
  });
});
