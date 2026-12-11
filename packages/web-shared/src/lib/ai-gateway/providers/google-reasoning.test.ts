import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  applyGeminiReasoningRequestTransform,
  stripOpenRouterGeminiSignatureSuffixes,
} from '@kilocode/web-shared/lib/ai-gateway/providers/google-reasoning';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { OpenRouterChatCompletionRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/utils.server') as Record<string, unknown>),
  warnExceptInTest: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log', () => ({
  reportCompatHack: jest.fn(),
}));

const mockedWarn = jest.mocked(warnExceptInTest);

/**
 * The transform writes `google`, `thoughtSignature` and `extra_content`, which the request types
 * do not declare, so fixture bodies are built as records. The single cast is the test boundary.
 */
function request(body: Record<string, unknown>): OpenRouterChatCompletionRequest {
  return {
    model: 'google/gemini-3.8-flash',
    messages: [{ role: 'user', content: 'hello' }],
    ...body,
  } as OpenRouterChatCompletionRequest;
}

const reportMock = jest.mocked(reportCompatHack);

beforeEach(() => {
  reportMock.mockClear();
});

describe('applyGeminiReasoningRequestTransform thinking config', () => {
  it.each(['high', 'medium', 'low'])(
    'carries the %s effort into thinking_config and drops reasoning_effort',
    effort => {
      const body = request({ reasoning_effort: effort });

      applyGeminiReasoningRequestTransform(body);

      expect(body).not.toHaveProperty('reasoning_effort');
      expect(body).toMatchObject({
        google: {
          thinking_config: { thinking_level: effort, include_thoughts: true },
          thought_tag_marker: 'think',
        },
      });
    }
  );

  it('asks for thinking without a level when the request names no effort', () => {
    const body = request({});

    applyGeminiReasoningRequestTransform(body);

    expect(body).toMatchObject({
      google: { thinking_config: { include_thoughts: true }, thought_tag_marker: 'think' },
    });
    expect(body).not.toHaveProperty('google.thinking_config.thinking_level');
  });

  it('leaves google untouched when the effort is none', () => {
    const body = request({ reasoning_effort: 'none', google: { existing: true } });

    applyGeminiReasoningRequestTransform(body);

    // The legacy effort field still goes, but no thinking_config is built.
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).toMatchObject({ google: { existing: true } });
    expect(body).not.toHaveProperty('google.thinking_config');
  });

  it.each([
    [false, true],
    [undefined, true],
    [true, false],
  ])('adds the thought tag marker only without streaming (stream: %s)', (stream, tagged) => {
    const body = request({ reasoning_effort: 'high', stream });

    applyGeminiReasoningRequestTransform(body);

    expect(body).toMatchObject({
      google: tagged ? { thought_tag_marker: 'think' } : {},
    });
    if (!tagged) expect(body).not.toHaveProperty('google.thought_tag_marker');
  });

  it("carries the effort of OpenRouter's reasoning object, which Kilo clients send", () => {
    const body = request({ reasoning: { effort: 'low' } });

    applyGeminiReasoningRequestTransform(body);

    expect(body).not.toHaveProperty('reasoning');
    expect(body).toMatchObject({
      google: { thinking_config: { thinking_level: 'low', include_thoughts: true } },
    });
  });

  it('leaves thinking alone when the reasoning object turns reasoning off', () => {
    const body = request({ reasoning: { enabled: false } });

    applyGeminiReasoningRequestTransform(body);

    expect(body).not.toHaveProperty('reasoning');
    expect(body).not.toHaveProperty('google');
  });

  it('keeps other google fields beside thinking_config', () => {
    const body = request({ reasoning_effort: 'high', google: { other: 'kept' } });

    applyGeminiReasoningRequestTransform(body);

    expect(body).toMatchObject({
      google: { other: 'kept', thinking_config: { thinking_level: 'high' } },
    });
  });
});

describe('applyGeminiReasoningRequestTransform thought signatures', () => {
  it('drops a legacy message signature without migrating it', () => {
    const message: Record<string, unknown> = {
      role: 'assistant',
      content: 'hi',
      thoughtSignature: 'legacy',
    };
    const body = request({ messages: [message] });

    applyGeminiReasoningRequestTransform(body);

    // Only a tool call's legacy signature moves; a message-level one is discarded.
    expect(message).not.toHaveProperty('thoughtSignature');
    expect(message).not.toHaveProperty('extra_content');
  });

  it('moves a legacy tool-call signature and drops the legacy reasoning field', () => {
    const toolCall: Record<string, unknown> = {
      id: 'call-1',
      type: 'function',
      thoughtSignature: 'tool-sig',
    };
    const message: Record<string, unknown> = {
      role: 'assistant',
      content: null,
      reasoning: 'legacy',
      tool_calls: [toolCall],
    };
    const body = request({ messages: [message] });

    applyGeminiReasoningRequestTransform(body);

    expect(message).not.toHaveProperty('reasoning');
    expect(toolCall).not.toHaveProperty('thoughtSignature');
    expect(toolCall).toMatchObject({
      extra_content: { google: { thought_signature: 'tool-sig' } },
    });
  });

  it('writes an encrypted detail on the tool call its id names', () => {
    const toolCall: Record<string, unknown> = {
      id: 'call-1',
      type: 'function',
      function: { name: 'lookup' },
    };
    const message: Record<string, unknown> = {
      role: 'assistant',
      content: null,
      tool_calls: [toolCall],
      reasoning_details: [
        {
          type: 'reasoning.encrypted',
          data: 'detail-sig',
          id: 'call-1',
          format: 'google-gemini-v1',
        },
      ],
    };
    const body = request({ messages: [message] });

    applyGeminiReasoningRequestTransform(body);

    expect(message).not.toHaveProperty('reasoning_details');
    expect(toolCall).toMatchObject({
      extra_content: { google: { thought_signature: 'detail-sig' } },
    });
    expect(message).not.toHaveProperty('extra_content');
  });

  it('falls back to the message when the detail names no tool call', () => {
    const message: Record<string, unknown> = {
      role: 'assistant',
      content: null,
      reasoning_details: [
        { type: 'reasoning.encrypted', data: 'message-sig', format: 'google-gemini-v1' },
      ],
    };
    const body = request({ messages: [message] });

    applyGeminiReasoningRequestTransform(body);

    expect(message).toMatchObject({
      extra_content: { google: { thought_signature: 'message-sig' } },
    });
  });

  it('keeps the earliest tool call when one id appears twice', () => {
    const first: Record<string, unknown> = {
      id: 'call-1',
      type: 'function',
      function: { name: 'first' },
    };
    const second: Record<string, unknown> = {
      id: 'call-1',
      type: 'function',
      function: { name: 'second' },
    };
    const message: Record<string, unknown> = {
      role: 'assistant',
      content: null,
      tool_calls: [first, second],
      reasoning_details: [
        { type: 'reasoning.encrypted', data: 'dup-sig', id: 'call-1', format: 'google-gemini-v1' },
      ],
    };
    const body = request({ messages: [message] });

    applyGeminiReasoningRequestTransform(body);

    expect(first).toMatchObject({ extra_content: { google: { thought_signature: 'dup-sig' } } });
    expect(second).not.toHaveProperty('extra_content');
  });

  it.each([
    [
      'a different format',
      { type: 'reasoning.encrypted', data: 'x', format: 'anthropic-claude-v1' },
    ],
    ['no data', { type: 'reasoning.encrypted', format: 'google-gemini-v1' }],
    ['a text detail', { type: 'reasoning.text', text: 'x', format: 'google-gemini-v1' }],
  ])('ignores a detail carrying %s', (_label, detail) => {
    const message: Record<string, unknown> = {
      role: 'assistant',
      content: null,
      reasoning_details: [detail],
    };
    const body = request({ messages: [message] });

    applyGeminiReasoningRequestTransform(body);

    expect(message).not.toHaveProperty('extra_content');
    expect(message).not.toHaveProperty('reasoning_details');
  });
});

describe('applyGeminiReasoningRequestTransform compat hack report', () => {
  it('reports the replaced reasoning fields and moved signatures', () => {
    const body = request({
      reasoning_effort: 'high',
      messages: [{ role: 'assistant', content: null, thoughtSignature: 'sig', reasoning: 'x' }],
    });

    applyGeminiReasoningRequestTransform(body);

    expect(reportMock).toHaveBeenCalledTimes(1);
    expect(reportMock).toHaveBeenCalledWith('gemini-reasoning-request-rewritten', {
      model: 'google/gemini-3.8-flash',
      removedFields: ['reasoning_effort'],
      thinkingConfigAdded: true,
      reasoningEffort: 'high',
      messagesRewritten: 1,
      signaturesMoved: 0,
    });
  });

  it('does not report a request that already carries the thinking config', () => {
    applyGeminiReasoningRequestTransform(
      request({ stream: true, google: { thinking_config: { include_thoughts: true } } })
    );

    expect(reportMock).not.toHaveBeenCalled();
  });

  it('reports a disable without a thinking config', () => {
    applyGeminiReasoningRequestTransform(request({ reasoning: { enabled: false } }));

    expect(reportMock).toHaveBeenCalledWith('gemini-reasoning-request-rewritten', {
      model: 'google/gemini-3.8-flash',
      removedFields: ['reasoning'],
      thinkingConfigAdded: false,
      reasoningEffort: 'none',
      messagesRewritten: 0,
      signaturesMoved: 0,
    });
  });
});

describe('stripOpenRouterGeminiSignatureSuffixes', () => {
  beforeEach(() => {
    mockedWarn.mockClear();
  });

  function signature(data: string) {
    return { type: 'reasoning.encrypted', format: 'google-gemini-v1', data };
  }

  it('logs once per request with the number of stripped signatures', () => {
    const first = { role: 'assistant', content: null, reasoning_details: [signature('a1.e1')] };
    const second = {
      role: 'assistant',
      content: null,
      reasoning_details: [signature('a2.e2'), signature('a3')],
    };
    const body = request({ messages: [first, second] });

    stripOpenRouterGeminiSignatureSuffixes(body, 'vercel');

    expect(first.reasoning_details[0].data).toBe('a1');
    expect(second.reasoning_details.map(detail => detail.data)).toEqual(['a2', 'a3']);
    expect(mockedWarn).toHaveBeenCalledTimes(1);
    expect(mockedWarn).toHaveBeenCalledWith(
      '[stripOpenRouterGeminiSignatureSuffixes] stripped OpenRouter suffixes',
      { model: 'google/gemini-3.8-flash', providerType: 'vercel', signatures: 2 }
    );
  });

  it('does not log when nothing is stripped', () => {
    const body = request({
      messages: [{ role: 'assistant', content: null, reasoning_details: [signature('a1')] }],
    });

    stripOpenRouterGeminiSignatureSuffixes(body, 'vercel');

    expect(mockedWarn).not.toHaveBeenCalled();
  });
});
