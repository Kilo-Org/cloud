import { test, describe, expect, afterEach, beforeEach } from '@jest/globals';
import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import { captureException, captureMessage } from '@sentry/nextjs';
import {
  extractGenerateContentPromptInfo,
  extractGenerateContentSystemPromptText,
  parseGenerateContentMicrodollarUsageFromStream,
  parseGenerateContentMicrodollarUsageFromString,
  processGenerateContentUsage,
} from './processUsage.generateContent';

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log');

const mockedReportCompatHack = jest.mocked(reportCompatHack);

beforeEach(() => {
  mockedReportCompatHack.mockClear();
});

function streamFromText(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

afterEach(() => {
  jest.mocked(captureException).mockClear();
  jest.mocked(captureMessage).mockClear();
});

const sse = (...events: unknown[]) => events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('');

const parseStream = (
  text: string,
  provider = 'direct-byok' as const,
  usesUserCredentials = false
) =>
  parseGenerateContentMicrodollarUsageFromStream(
    streamFromText(text),
    'fake-user-id',
    undefined,
    provider,
    200,
    usesUserCredentials
  );

describe('processGenerateContentUsage', () => {
  const coreProps = {
    messageId: 'test-message-id',
    model: 'test-model',
    responseContent: 'test-response',
    hasError: false,
    inference_provider: null,
    finish_reason: null,
    latency: null,
    generation_time: null,
    streamed: null,
    cancelled: null,
    status_code: 200,
  };

  test('adds thoughts to output and tool use prompt to input, and reports cached tokens', () => {
    const result = processGenerateContentUsage(
      {
        promptTokenCount: 40,
        toolUsePromptTokenCount: 5,
        candidatesTokenCount: 6,
        thoughtsTokenCount: 96,
        cachedContentTokenCount: 12,
        cost: 0.001,
      },
      null,
      coreProps,
      'openrouter'
    );

    expect(result).toMatchObject({
      inputTokens: 45,
      outputTokens: 102,
      cacheHitTokens: 12,
      cacheWriteTokens: 0,
      cost_mUsd: 1000,
    });
  });

  test('returns zero tokens and cost without usage', () => {
    expect(processGenerateContentUsage(null, null, coreProps, 'openrouter')).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheHitTokens: 0,
      cacheWriteTokens: 0,
      cost_mUsd: 0,
      is_byok: null,
    });
  });
});

describe('parseGenerateContentMicrodollarUsageFromStream', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('accumulates text, ignores thoughts in the content and keeps the latest usage', async () => {
    const result = await parseStream(
      sse(
        {
          responseId: 'resp-1',
          modelVersion: 'gemini-4-argon',
          candidates: [
            { content: { role: 'model', parts: [{ text: 'thinking...', thought: true }] } },
          ],
          usageMetadata: { promptTokenCount: 40 },
        },
        {
          responseId: 'resp-1',
          candidates: [{ content: { role: 'model', parts: [{ text: 'Hel' }] } }],
        },
        {
          responseId: 'resp-1',
          modelVersion: 'gemini-4-argon',
          candidates: [
            { finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'lo' }] } },
          ],
          usageMetadata: {
            promptTokenCount: 40,
            candidatesTokenCount: 6,
            thoughtsTokenCount: 96,
            cachedContentTokenCount: 10,
            toolUsePromptTokenCount: 2,
            totalTokenCount: 144,
            cost: 0.0025,
          },
        }
      )
    );

    expect(result).toMatchObject({
      messageId: 'resp-1',
      model: 'gemini-4-argon',
      responseContent: 'Hello',
      finish_reason: 'stop',
      hasError: false,
      streamed: true,
      inputTokens: 42,
      outputTokens: 102,
      cacheHitTokens: 10,
      cacheWriteTokens: 0,
      cost_mUsd: 2500,
    });
    expect(captureMessage).not.toHaveBeenCalled();
  });

  test('records function calls without text', async () => {
    const result = await parseStream(
      sse({
        responseId: 'resp-3',
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ functionCall: { name: 'get_weather', args: { city: 'Rome' } } }] },
          },
        ],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8 },
      })
    );

    expect(result).toMatchObject({ responseContent: '', hasError: false, outputTokens: 8 });
  });

  test('marks an error finish reason as an error and keeps usage', async () => {
    const result = await parseStream(
      sse({
        candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'cut' }] } }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
      })
    );

    expect(result).toMatchObject({
      hasError: true,
      finish_reason: 'max_tokens',
      inputTokens: 4,
      outputTokens: 2,
    });
  });

  test('warns when the stream carries no usage', async () => {
    await parseStream(sse({ candidates: [{ content: { parts: [{ text: 'Hi' }] } }] }));

    expect(captureMessage).toHaveBeenCalledWith(
      'SUSPICIOUS: No usage in Generate Content API stream',
      expect.objectContaining({ level: 'warning' })
    );
  });

  test('records an error event as an errored stream with its status as finish reason', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await parseStream(
      sse({ error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } })
    );

    expect(result).toMatchObject({
      hasError: true,
      finish_reason: 'RESOURCE_EXHAUSTED',
      cost_mUsd: 0,
      inputTokens: 0,
    });
    expect(captureMessage).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'Generate Content API stream error: Quota exceeded',
      expect.objectContaining({ code: 429, error_type: 'RESOURCE_EXHAUSTED' })
    );
  });

  test('reports an authentication error on Kilo credentials to Sentry', async () => {
    await parseStream(
      sse({ error: { code: 401, message: 'API key not valid', status: 'UNAUTHENTICATED' } })
    );

    expect(captureException).toHaveBeenCalledWith(
      new Error('Generate Content API stream error: API key not valid'),
      expect.objectContaining({ tags: { source: 'generate_content_sse_processing' } })
    );
  });

  test('retains later usage after a malformed event and flags the error', async () => {
    const result = await parseStream(
      'data: not-json\n\n' +
        sse({
          responseId: 'resp-4',
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
          usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 1 },
        })
    );

    expect(result).toMatchObject({ messageId: 'resp-4', hasError: true, inputTokens: 7 });
  });
});

describe('parseGenerateContentMicrodollarUsageFromString', () => {
  test('parses a response with thoughts, cache and upstream cost', () => {
    const result = parseGenerateContentMicrodollarUsageFromString(
      JSON.stringify({
        responseId: 'resp-5',
        modelVersion: 'gemini-4-argon',
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{ text: 'why', thought: true }, { text: 'Hello ' }, { text: 'world' }],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 40,
          candidatesTokenCount: 6,
          thoughtsTokenCount: 96,
          cachedContentTokenCount: 8,
          toolUsePromptTokenCount: 0,
          cost: 0.0004,
        },
      }),
      200,
      'direct-byok'
    );

    expect(result).toMatchObject({
      messageId: 'resp-5',
      model: 'gemini-4-argon',
      responseContent: 'Hello world',
      finish_reason: 'stop',
      hasError: false,
      streamed: false,
      inputTokens: 40,
      outputTokens: 102,
      cacheHitTokens: 8,
      cost_mUsd: 400,
    });
  });

  test.each([
    [{ promptFeedback: { blockReason: 'SAFETY' } }, 'content_filter'],
    [{ candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }] }, 'safety'],
    [{ candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }] }, 'malformed_function_call'],
  ])('records a blocked or failed response as an error', (body, finishReason) => {
    expect(
      parseGenerateContentMicrodollarUsageFromString(JSON.stringify(body), 200, 'direct-byok')
    ).toMatchObject({ hasError: true, finish_reason: finishReason });
  });

  test('records an upstream error body as an error, not a parse failure', () => {
    const result = parseGenerateContentMicrodollarUsageFromString(
      '{"error":{"code":429,"message":"Quota exceeded","status":"RESOURCE_EXHAUSTED"}}',
      429,
      'direct-byok'
    );

    expect(result).toMatchObject({
      model: null,
      messageId: null,
      hasError: true,
      status_code: 429,
      finish_reason: 'RESOURCE_EXHAUSTED',
      inputTokens: 0,
      outputTokens: 0,
      cost_mUsd: 0,
    });
  });

  test('records an error body on a 200 response as an error', () => {
    const result = parseGenerateContentMicrodollarUsageFromString(
      '{"error":{"code":500,"message":"boom","status":"INTERNAL"}}',
      200,
      'direct-byok'
    );

    expect(result.hasError).toBe(true);
  });

  test.each(['not-json', 'null', '42', '[]', '{"usageMetadata":{"promptTokenCount":"x"}}'])(
    'rejects malformed response %s',
    response => {
      expect(() =>
        parseGenerateContentMicrodollarUsageFromString(response, 200, 'direct-byok')
      ).toThrow();
    }
  );
});

describe('prompt info extraction', () => {
  test('joins the text of the system instruction parts', () => {
    expect(
      extractGenerateContentSystemPromptText({
        model: 'gemini-4-argon',
        systemInstruction: {
          parts: [{ text: 'You are' }, { inlineData: {} }, { text: 'helpful' }],
        },
      })
    ).toBe('You are\nhelpful');
  });

  test('returns an empty prompt without a system instruction', () => {
    expect(extractGenerateContentSystemPromptText({ model: 'gemini-4-argon' })).toBe('');
    expect(extractGenerateContentPromptInfo({ model: 'gemini-4-argon' })).toMatchObject({
      system_prompt_length: 0,
    });
  });

  test('measures the system prompt length', () => {
    expect(
      extractGenerateContentPromptInfo({
        model: 'gemini-4-argon',
        systemInstruction: { parts: [{ text: 'abc' }] },
      }).system_prompt_length
    ).toBe(3);
  });
});

describe('parseGenerateContentMicrodollarUsageFromString missing usage report', () => {
  test('reports a successful response without usage', () => {
    parseGenerateContentMicrodollarUsageFromString(
      '{"modelVersion":"gemini-4-argon","candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"hi"}]}}]}',
      200,
      'direct-byok'
    );

    expect(mockedReportCompatHack).toHaveBeenCalledTimes(1);
    expect(mockedReportCompatHack).toHaveBeenCalledWith('non-streamed-response-missing-usage', {
      apiKind: 'generate_content',
      provider: 'direct-byok',
      model: 'gemini-4-argon',
    });
  });

  test('does not report a response with usage', () => {
    parseGenerateContentMicrodollarUsageFromString(
      '{"modelVersion":"gemini-4-argon","candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"hi"}]}}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":1}}',
      200,
      'direct-byok'
    );

    expect(mockedReportCompatHack).not.toHaveBeenCalled();
  });

  test('does not report an error response without usage', () => {
    parseGenerateContentMicrodollarUsageFromString(
      '{"error":{"code":429,"message":"Quota exceeded","status":"RESOURCE_EXHAUSTED"}}',
      429,
      'direct-byok'
    );

    expect(mockedReportCompatHack).not.toHaveBeenCalled();
  });
});
