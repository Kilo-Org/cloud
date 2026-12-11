import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  applyThinkingToggleAndReasoningEffort,
  isReasoningExplicitlyDisabled,
  removeChatCompletionsMessageNames,
  replaceReasoningObjectWithReasoningEffort,
} from './request-helpers';

jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log', () => ({
  reportCompatHack: jest.fn(),
}));

function responsesRequest(
  body: Partial<Extract<GatewayRequest, { kind: 'responses' }>['body']>
): Extract<GatewayRequest, { kind: 'responses' }> {
  return { kind: 'responses', body: { model: 'meta/muse-spark-1.3', input: 'hello', ...body } };
}

function chatRequest(
  body: Partial<Extract<GatewayRequest, { kind: 'chat_completions' }>['body']>
): Extract<GatewayRequest, { kind: 'chat_completions' }> {
  return { kind: 'chat_completions', body: { model: 'zai/glm-5', messages: [], ...body } };
}

const reportMock = jest.mocked(reportCompatHack);

beforeEach(() => {
  reportMock.mockClear();
});

describe('applyThinkingToggleAndReasoningEffort', () => {
  test('enables thinking and keeps the reasoning effort for Chat Completions requests', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: { model: 'zai/glm-5', messages: [], reasoning: { effort: 'high' } },
    };

    applyThinkingToggleAndReasoningEffort(request);

    expect(request.body).toEqual({
      model: 'zai/glm-5',
      messages: [],
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
    });
    expect(request.body).not.toHaveProperty('reasoning');
  });

  test('disables thinking when the client disables it', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: { model: 'zai/glm-5', messages: [], enable_thinking: false },
    };

    applyThinkingToggleAndReasoningEffort(request);

    expect(request.body.thinking).toEqual({ type: 'disabled' });
  });

  test('disables thinking for an explicit reasoning disable', () => {
    const request = chatRequest({ reasoning: { enabled: false } });

    applyThinkingToggleAndReasoningEffort(request);

    expect(request.body).toEqual({
      model: 'zai/glm-5',
      messages: [],
      thinking: { type: 'disabled' },
    });
  });

  test('disables thinking for a none reasoning effort', () => {
    const request = chatRequest({ reasoning: { effort: 'none' } });

    applyThinkingToggleAndReasoningEffort(request);

    expect(request.body.thinking).toEqual({ type: 'disabled' });
    expect(request.body.reasoning_effort).toBe('none');
  });

  test('leaves Responses and Messages requests untouched', () => {
    const requests: GatewayRequest[] = [
      responsesRequest({ reasoning: { effort: 'high' } }),
      {
        kind: 'messages',
        body: { model: 'anthropic/claude-sonnet-5.5', max_tokens: 1024, messages: [] },
      },
    ];
    const before = structuredClone(requests);

    for (const request of requests) {
      applyThinkingToggleAndReasoningEffort(request);
    }

    expect(requests).toEqual(before);
  });
});

describe('isReasoningExplicitlyDisabled', () => {
  const cases: [Partial<Extract<GatewayRequest, { kind: 'chat_completions' }>['body']>, boolean][] =
    [
      [{ reasoning: { enabled: false } }, true],
      [{ reasoning: { enabled: false, effort: 'high' } }, true],
      [{ reasoning: { effort: 'none' } }, true],
      [{ reasoning_effort: 'none' }, true],
      [{ enable_thinking: false }, true],
      [{ thinking: { type: 'disabled' } }, true],
      [{ reasoning: { enabled: true, effort: 'none' } }, false],
      [{ reasoning: { effort: 'high' } }, false],
    ];

  test.each(cases)('%j is %s', (body, expected) => {
    expect(isReasoningExplicitlyDisabled(chatRequest(body))).toBe(expected);
  });

  test.each([
    [{ thinkingBudget: 0 }, true],
    [{ thinkingBudget: 1024 }, false],
    [{ thinkingLevel: 'LOW' as const }, false],
    [undefined, false],
  ])('generateContent thinkingConfig %j is %s', (thinkingConfig, expected) => {
    expect(
      isReasoningExplicitlyDisabled({
        kind: 'generate_content',
        body: { model: 'm', contents: [], generationConfig: { thinkingConfig } },
      })
    ).toBe(expected);
  });
});

describe('request helper compat hack reports', () => {
  test('reports removed message names and not a request without any', () => {
    removeChatCompletionsMessageNames({
      model: 'zai/glm-5',
      messages: [
        { role: 'user', content: 'hi', name: 'alice' },
        { role: 'user', content: 'hello' },
      ],
    });
    expect(reportMock).toHaveBeenCalledWith('chat-message-names-removed', {
      model: 'zai/glm-5',
      messageCount: 1,
    });

    reportMock.mockClear();
    removeChatCompletionsMessageNames({
      model: 'zai/glm-5',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(reportMock).not.toHaveBeenCalled();
  });

  test('reports a replaced reasoning object and not a request without one', () => {
    replaceReasoningObjectWithReasoningEffort(chatRequest({ reasoning: { effort: 'low' } }));
    expect(reportMock).toHaveBeenCalledWith('reasoning-object-replaced-with-reasoning-effort', {
      model: 'zai/glm-5',
      reasoningEffort: 'low',
    });

    reportMock.mockClear();
    replaceReasoningObjectWithReasoningEffort(chatRequest({ reasoning_effort: 'low' }));
    expect(reportMock).not.toHaveBeenCalled();
  });

  test('reports a thinking toggle that overwrites the client value', () => {
    applyThinkingToggleAndReasoningEffort(
      chatRequest({ thinking: { type: 'enabled' }, reasoning: { enabled: false } })
    );

    expect(reportMock).toHaveBeenCalledWith('thinking-toggle-overwritten', {
      model: 'zai/glm-5',
      from: 'enabled',
      to: 'disabled',
    });
  });

  test('does not report a thinking toggle that matches the client value', () => {
    applyThinkingToggleAndReasoningEffort(chatRequest({ thinking: { type: 'enabled' } }));

    expect(reportMock).not.toHaveBeenCalled();
  });
});
