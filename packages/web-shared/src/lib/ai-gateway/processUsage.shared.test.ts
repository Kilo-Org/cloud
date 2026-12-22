import { captureException, captureMessage } from '@sentry/nextjs';
import type { Span } from '@sentry/nextjs';
import {
  appendResponseContent,
  computeUsageQuote,
  drainSseStream,
  MAX_JSON_RESPONSE_BYTES,
  MAX_RESPONSE_CONTENT_CHARS,
  MAX_SSE_EVENT_BYTES,
  parseUsageWithRecovery,
  processSseUsageStream,
  readResponseText,
  selectUsageCostFields,
  UpstreamResponseTooLargeError,
  vercelUsageQuote,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';
import type {
  MicrodollarUsageContext,
  MicrodollarUsageStats,
  VercelProviderMetaData,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { sentryRootSpan } from '@kilocode/web-shared/lib/getRootSpan';
import { createControlledClock } from '@kilocode/web-shared/tests/helpers/timed-body.helper';

jest.mock('@kilocode/web-shared/lib/getRootSpan', () => ({ sentryRootSpan: jest.fn() }));

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

const span = { end: () => {} } as Span;

const clock = createControlledClock();
const { bodyArrivingAt } = clock;

beforeEach(() => {
  clock.install();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('drainSseStream', () => {
  test('times from the first generated output until the final event', async () => {
    const events: string[] = [];

    const result = await drainSseStream(
      bodyArrivingAt([
        [100, ': OPENROUTER PROCESSING\n\n'],
        [150, 'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'],
        [250, 'data: {"choices":[{"delta":{"content":"Hel'],
        [300, 'lo"}}]}\n\n'],
        [800, 'data: {"choices":[],"usage":{}}\n\n'],
        [900, 'data: [DONE]\n\n'],
      ]),
      event => {
        events.push(event.data);
        return event.data.includes('Hello');
      },
      span,
      20,
      'test.time_to_first_token_ms'
    );

    expect(events).toEqual([
      '{"choices":[{"delta":{"role":"assistant"}}]}',
      '{"choices":[{"delta":{"content":"Hello"}}]}',
      '{"choices":[],"usage":{}}',
      '[DONE]',
    ]);
    expect(result).toEqual({
      wasAborted: false,
      malformedEventCount: 0,
      timing: { latency: 280, generation_time: 600 },
    });
  });

  test('reports no timing without generated output', async () => {
    const result = await drainSseStream(
      bodyArrivingAt([
        [100, 'data: {"type":"response.created"}\n\n'],
        [400, 'data: {"type":"response.completed"}\n\n'],
      ]),
      () => false,
      span,
      0,
      'test.time_to_first_token_ms'
    );

    expect(result.timing).toEqual({ latency: null, generation_time: null });
  });

  test('reports no timing for a body without SSE events', async () => {
    const result = await drainSseStream(
      bodyArrivingAt([
        [100, '\n'],
        [400, '{"error":{"code":502,'],
        [450, '"message":"Bad gateway"}}'],
      ]),
      () => true,
      span,
      0,
      'test.time_to_first_token_ms'
    );

    expect(result.timing).toEqual({ latency: null, generation_time: null });
  });

  test('reports no latency without a request start', async () => {
    const result = await drainSseStream(
      bodyArrivingAt([
        [100, 'data: {}\n\n'],
        [150, 'data: [DONE]\n\n'],
      ]),
      () => true,
      span,
      undefined,
      'test.time_to_first_token_ms'
    );

    expect(result.timing).toEqual({ latency: null, generation_time: 50 });
  });

  test('reports time to first token on the root span from the request start', async () => {
    const setAttribute = jest.fn();
    jest.mocked(sentryRootSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);

    await drainSseStream(
      bodyArrivingAt([
        [100, 'data: lifecycle\n\n'],
        [700, 'data: token\n\n'],
        [800, 'data: token\n\n'],
      ]),
      event => event.data === 'token',
      span,
      50,
      'test.time_to_first_token_ms'
    );

    expect(setAttribute.mock.calls).toEqual([['test.time_to_first_token_ms', 650]]);
  });

  test('counts callback failures, parses later events, and reports only ids', async () => {
    jest.mocked(captureException).mockClear();
    jest.mocked(captureMessage).mockClear();

    const stream = bodyArrivingAt([
      [100, 'data: first private event body\n\n'],
      [200, 'data: second private event body\n\n'],
      [300, 'data: valid event\n\n'],
    ]);
    const reader = stream.getReader();
    const cancel = jest.spyOn(reader, 'cancel');
    const releaseLock = jest.spyOn(reader, 'releaseLock');
    const events: string[] = [];
    const endSpan: Span['end'] = jest.fn();

    const result = await drainSseStream(
      { getReader: () => reader } as ReadableStream<Uint8Array>,
      event => {
        if (event.data !== 'valid event') throw new Error(`Invalid event: ${event.data}`);
        events.push(event.data);
        return true;
      },
      { end: endSpan } as Span,
      0,
      'test.time_to_first_token_ms',
      () => ({ usageId: 'usage-id', messageId: 'message-id' })
    );

    expect(result).toEqual({
      wasAborted: false,
      malformedEventCount: 2,
      timing: { latency: 300, generation_time: 0 },
    });
    expect(events).toEqual(['valid event']);
    expect(cancel).not.toHaveBeenCalled();
    expect(releaseLock).toHaveBeenCalledTimes(1);
    expect(endSpan).toHaveBeenCalledTimes(1);
    expect(captureMessage).toHaveBeenCalledTimes(1);
    expect(captureMessage).toHaveBeenCalledWith('Malformed upstream usage SSE events', {
      level: 'error',
      tags: { source: 'usage_stream_parsing' },
      extra: {
        usageId: 'usage-id',
        messageId: 'message-id',
        malformedEventCount: 2,
        errorName: 'Error',
      },
    });
    expect(captureException).not.toHaveBeenCalled();

    stream.getReader().releaseLock();
  });

  test('preserves partial counts and cleans up after a read failure', async () => {
    jest.mocked(captureException).mockClear();
    jest.mocked(captureMessage).mockClear();

    const stream = bodyArrivingAt(
      [[100, 'data: private malformed event body\n\n']],
      new Error('private upstream read error')
    );
    const reader = stream.getReader();
    const cancel = jest.spyOn(reader, 'cancel');
    const releaseLock = jest.spyOn(reader, 'releaseLock');
    const endSpan: Span['end'] = jest.fn();

    const result = await drainSseStream(
      { getReader: () => reader } as ReadableStream<Uint8Array>,
      () => {
        throw new Error('private callback error');
      },
      { end: endSpan } as Span,
      0,
      'test.time_to_first_token_ms',
      () => ({ usageId: 'usage-id', messageId: 'message-id' })
    );

    expect(result).toEqual({
      wasAborted: true,
      malformedEventCount: 1,
      timing: { latency: null, generation_time: null },
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(releaseLock).toHaveBeenCalledTimes(1);
    expect(endSpan).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Unable to read upstream usage stream' }),
      {
        tags: { source: 'usage_stream_parsing' },
        extra: { usageId: 'usage-id', messageId: 'message-id', errorName: 'Error' },
      }
    );
    expect(captureMessage).toHaveBeenCalledWith('Malformed upstream usage SSE events', {
      level: 'error',
      tags: { source: 'usage_stream_parsing' },
      extra: {
        usageId: 'usage-id',
        messageId: 'message-id',
        malformedEventCount: 1,
        errorName: 'Error',
      },
    });

    stream.getReader().releaseLock();
  });

  test('aborts an oversized SSE event without waiting for cancellation', async () => {
    jest.mocked(captureException).mockClear();
    const upstreamCancel = jest.fn(() => new Promise<void>(() => {}));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_SSE_EVENT_BYTES + 1).fill(0x61));
      },
      cancel: upstreamCancel,
    });
    const endSpan: Span['end'] = jest.fn();

    const result = await Promise.race([
      drainSseStream(
        stream,
        () => true,
        { end: endSpan } as Span,
        0,
        'test.time_to_first_token_ms',
        () => ({ usageId: 'usage-id' })
      ),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('drainSseStream waited for cancellation')), 1000);
      }),
    ]);

    expect(result).toEqual({
      wasAborted: true,
      malformedEventCount: 0,
      timing: { latency: null, generation_time: null },
    });
    expect(upstreamCancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
    expect(endSpan).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Unable to read upstream usage stream' }),
      {
        tags: { source: 'usage_stream_parsing' },
        extra: { usageId: 'usage-id', errorName: 'UpstreamResponseTooLargeError' },
      }
    );
  }, 20_000);

  test('aborts an SSE event that grows across chunks', async () => {
    const chunk = new Uint8Array(Math.floor(MAX_SSE_EVENT_BYTES / 2) + 1).fill(0x61);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
      },
    });

    const endSpan: Span['end'] = jest.fn();
    const result = await drainSseStream(
      stream,
      () => true,
      { end: endSpan } as Span,
      0,
      'test.time_to_first_token_ms'
    );

    expect(result.wasAborted).toBe(true);
    expect(stream.locked).toBe(false);
  }, 20_000);

  test('counts valid events independently when one chunk spans an event boundary', async () => {
    const encoder = new TextEncoder();
    const firstPrefix = encoder.encode('data: ');
    const firstSuffix = encoder.encode('\n\n');
    const firstFillLength = MAX_SSE_EVENT_BYTES - 1024;
    const second = encoder.encode(`data: ${'b'.repeat(2048)}\n\n`);
    const chunk = new Uint8Array(
      firstPrefix.byteLength + firstFillLength + firstSuffix.byteLength + second.byteLength
    );
    chunk.set(firstPrefix);
    chunk.fill(0x61, firstPrefix.byteLength, firstPrefix.byteLength + firstFillLength);
    const firstSuffixStart = firstPrefix.byteLength + firstFillLength;
    chunk.set(firstSuffix, firstSuffixStart);
    chunk.set(second, firstSuffixStart + firstSuffix.byteLength);
    expect(chunk.byteLength).toBeGreaterThan(MAX_SSE_EVENT_BYTES);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const received: string[] = [];
    const endSpan: Span['end'] = jest.fn();

    const result = await drainSseStream(
      stream,
      event => {
        received.push(event.data);
        return true;
      },
      { end: endSpan } as Span,
      0,
      'test.time_to_first_token_ms'
    );

    expect(result.wasAborted).toBe(false);
    expect(received).toHaveLength(2);
    expect(received[0]).toHaveLength(firstFillLength);
    expect(received[1]).toBe('b'.repeat(2048));
  }, 20_000);

  test('aborts an event that crosses the limit after a boundary in an earlier chunk', async () => {
    const encoder = new TextEncoder();
    const first = encoder.encode('data: {"first":1}\n\n');
    const eventPrefix = encoder.encode('data: "');
    const eventSuffix = encoder.encode('"\n\n');
    const totalSecondLength = MAX_SSE_EVENT_BYTES + 128;
    const second = new Uint8Array(totalSecondLength);
    second.set(eventPrefix);
    second.fill(0x62, eventPrefix.byteLength, totalSecondLength - eventSuffix.byteLength);
    second.set(eventSuffix, totalSecondLength - eventSuffix.byteLength);
    const secondPrefixLength = 128;
    const firstChunk = new Uint8Array(first.byteLength + secondPrefixLength);
    firstChunk.set(first);
    firstChunk.set(second.subarray(0, secondPrefixLength), first.byteLength);
    const secondChunk = second.subarray(secondPrefixLength);
    expect(secondChunk.byteLength).toBe(MAX_SSE_EVENT_BYTES);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(firstChunk);
        controller.enqueue(secondChunk);
        controller.close();
      },
    });
    const received: string[] = [];
    const endSpan: Span['end'] = jest.fn();

    const result = await drainSseStream(
      stream,
      event => {
        received.push(event.data);
        return true;
      },
      { end: endSpan } as Span,
      0,
      'test.time_to_first_token_ms'
    );

    expect(result.wasAborted).toBe(true);
    expect(received).toEqual(['{"first":1}']);
    expect(stream.locked).toBe(false);
  }, 20_000);

  test.each(['AbortError', 'ResponseAborted', 'TimeoutError'])(
    'treats a %s read failure as aborted without reporting it',
    async name => {
      jest.mocked(captureException).mockClear();
      const error = new Error('interrupted');
      error.name = name;

      const result = await drainSseStream(
        bodyArrivingAt([[100, 'data: {}\n\n']], error),
        () => true,
        { end: jest.fn() } as unknown as Span,
        0,
        'test.time_to_first_token_ms'
      );

      expect(result.wasAborted).toBe(true);
      expect(captureException).not.toHaveBeenCalled();
    }
  );
});

describe('processSseUsageStream', () => {
  const state = {
    messageId: null as string | null,
    model: null as string | null,
    responseContent: '',
    reportedError: false,
    inference_provider: null as string | null,
    finish_reason: null as unknown,
    hasUsage: false,
  };
  const streamContext = {
    kiloUserId: 'user-id',
    provider: 'openrouter' as const,
    statusCode: 200,
    requestStartedAt: undefined,
  };

  beforeEach(() => {
    Object.assign(state, {
      messageId: null,
      model: null,
      responseContent: '',
      reportedError: false,
      inference_provider: null,
      finish_reason: null,
      hasUsage: false,
    });
    jest.mocked(captureMessage).mockClear();
  });

  test('warns when the stream carries no usage and returns common core props', async () => {
    const requestSpan = { end: jest.fn() } as unknown as Span;
    state.messageId = 'msg-1';
    state.model = 'test/model';

    const result = await processSseUsageStream(
      'generate_content',
      bodyArrivingAt([[100, 'data: {"text":"Hi"}\n\n']]),
      event => {
        state.responseContent += (JSON.parse(event.data) as { text: string }).text;
        return true;
      },
      requestSpan,
      streamContext,
      state
    );

    expect(requestSpan.end).toHaveBeenCalled();
    expect(captureMessage).toHaveBeenCalledWith(
      'SUSPICIOUS: No usage in Generate Content API stream',
      {
        level: 'warning',
        tags: { source: 'generate_content_usage_processing' },
        extra: {
          kiloUserId: 'user-id',
          provider: 'openrouter',
          messageId: 'msg-1',
          model: 'test/model',
        },
      }
    );
    expect(result).toMatchObject({
      messageId: 'msg-1',
      model: 'test/model',
      responseContent: 'Hi',
      streamed: true,
      status_code: 200,
      hasError: false,
    });
  });

  test('flags malformed events as errors even without a reported error', async () => {
    state.finish_reason = 'stop';

    const result = await processSseUsageStream(
      'generate_content',
      bodyArrivingAt([[100, 'data: not-json\n\n']]),
      () => {
        throw new Error('malformed event');
      },
      undefined,
      streamContext,
      state
    );

    expect(result.hasError).toBe(true);
    expect(captureMessage).toHaveBeenCalledWith(
      'Malformed upstream usage SSE events',
      expect.objectContaining({
        level: 'error',
        extra: expect.objectContaining({ malformedEventCount: 1 }),
      })
    );
  });

  test('skips the missing-usage warning when the stream reported an error', async () => {
    state.reportedError = true;

    const result = await processSseUsageStream(
      'generate_content',
      bodyArrivingAt([[100, 'data: {}\n\n']]),
      () => true,
      undefined,
      streamContext,
      state
    );

    expect(result.hasError).toBe(true);
    expect(captureMessage).not.toHaveBeenCalledWith(
      'SUSPICIOUS: No usage in Generate Content API stream',
      expect.anything()
    );
  });
});

describe('parseUsageWithRecovery', () => {
  const context = {
    api_kind: 'chat_completions',
    kiloUserId: 'user-id',
    organizationId: 'organization-id',
    provider: 'openrouter',
    isStreaming: false,
    usageId: 'usage-id',
  } as MicrodollarUsageContext;

  test('preserves successful stats and fills a missing message id from the header', async () => {
    jest.mocked(captureException).mockClear();

    const stats: MicrodollarUsageStats = {
      messageId: null,
      model: 'test-model',
      responseContent: 'test response',
      hasError: false,
      inference_provider: 'test-provider',
      finish_reason: 'stop',
      latency: 12,
      generation_time: 45,
      streamed: false,
      cancelled: false,
      status_code: 201,
      cost_mUsd: 25,
      inputTokens: 2,
      outputTokens: 4,
      cacheWriteTokens: 1,
      cacheHitTokens: 3,
      is_byok: false,
    };
    const response = new Response(null, {
      status: 201,
      headers: { 'x-generation-id': 'header-message-id' },
    });

    await expect(parseUsageWithRecovery(response, context, () => stats)).resolves.toEqual({
      ...stats,
      messageId: 'header-message-id',
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  const parserFailures: { name: string; parse: () => null | Promise<null> }[] = [
    {
      name: 'throws with sensitive contents',
      parse: () => {
        throw new Error('private response body');
      },
    },
    { name: 'returns null', parse: () => null },
  ];

  test.each(parserFailures)('returns zeroed stats when the parser $name', async ({ parse }) => {
    jest.mocked(captureException).mockClear();

    const response = new Response('private response body', {
      status: 503,
      headers: {
        'content-type': 'application/json',
        'x-generation-id': 'header-message-id',
      },
    });

    await expect(parseUsageWithRecovery(response, context, parse)).resolves.toEqual({
      messageId: 'header-message-id',
      model: null,
      responseContent: '',
      hasError: true,
      inference_provider: null,
      finish_reason: null,
      latency: null,
      generation_time: null,
      streamed: false,
      cancelled: null,
      status_code: 503,
      cost_mUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheHitTokens: 0,
      is_byok: null,
    });
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Unable to read or parse upstream usage response' }),
      {
        tags: { source: 'usage_response_parsing', api_kind: 'chat_completions' },
        extra: {
          usageId: 'usage-id',
          kiloUserId: 'user-id',
          organizationId: 'organization-id',
          provider: 'openrouter',
          messageId: 'header-message-id',
          errorName: 'Error',
        },
      }
    );
  });
});

describe('readResponseText', () => {
  test('times a JSON body from its first non-whitespace chunk', async () => {
    const result = await readResponseText(
      bodyArrivingAt([
        [100, '\n \n'],
        [400, '{"id":"gen-1",'],
        [450, '"model":"m"}'],
      ]),
      0
    );

    expect(result).toEqual({
      text: '\n \n{"id":"gen-1","model":"m"}',
      timing: { latency: 400, generation_time: 50 },
    });
  });

  test('reports no timing for an empty body', async () => {
    const result = await readResponseText(bodyArrivingAt([]), 0);

    expect(result).toEqual({ text: '', timing: { latency: null, generation_time: null } });
  });

  test('rejects with the body error', async () => {
    const error = new Error('Response interrupted');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(error);
      },
    });

    await expect(readResponseText(body, 0)).rejects.toBe(error);
  });

  test('rejects an oversized body without waiting for cancellation', async () => {
    const upstreamCancel = jest.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_JSON_RESPONSE_BYTES + 1));
      },
      cancel: upstreamCancel,
    });

    const result = readResponseText(body, 0);
    await expect(
      Promise.race([
        result,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('readResponseText waited for cancellation')), 1000);
        }),
      ])
    ).rejects.toBeInstanceOf(UpstreamResponseTooLargeError);
    expect(upstreamCancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  }, 20_000);
});

describe('appendResponseContent', () => {
  test('caps response content at the character limit while preserving non-empty content', () => {
    expect(appendResponseContent('', 'Hello')).toBe('Hello');
    expect(appendResponseContent('Hello', '')).toBe('Hello');
    const full = 'a'.repeat(MAX_RESPONSE_CONTENT_CHARS);
    expect(appendResponseContent('', full + 'overflow')).toBe(full);
    expect(appendResponseContent(full, 'more')).toBe(full);
  });
});

describe('selectUsageCostFields', () => {
  const coreProps = {
    messageId: 'test-message-id',
    model: 'test-model',
    responseContent: 'test-response',
    hasError: false,
    inference_provider: 'Provider',
    finish_reason: null,
    latency: null,
    generation_time: null,
    streamed: null,
    cancelled: null,
    status_code: 200,
  };

  function vercelGateway(
    costs: { cost?: string; marketCost?: string },
    credentialType?: 'byok' | 'system'
  ): VercelProviderMetaData {
    return {
      gateway: {
        routing: {
          finalProvider: 'anthropic',
          modelAttempts: credentialType
            ? [
                {
                  success: true,
                  providerAttempts: [{ provider: 'anthropic', credentialType, success: true }],
                },
              ]
            : undefined,
        },
        ...costs,
      },
    };
  }

  test('preserves sub-microdollar Vercel quotes separately from rounded gateway extras', () => {
    const { gateway } = vercelGateway({ marketCost: '0.0000004', cost: '0.002' }, 'byok');
    const quote = computeUsageQuote({}, 'direct-byok', vercelUsageQuote(gateway));
    expect(quote.upstreamInferenceCost_USD).toBe(0.0000004);
    expect(quote.costs.market_cost).toBe(2000);
  });

  type Case = {
    name: string;
    usage: Parameters<typeof selectUsageCostFields>[0];
    providerMetadata?: VercelProviderMetaData | null;
    provider?: ProviderType;
    expected: ReturnType<typeof selectUsageCostFields>;
    warns?: boolean;
  };

  const cases: Case[] = [
    ...(['partner', 'custom', 'custom-public', 'vercel'] as const).map(provider => ({
      name: `${provider} keeps the full gateway charge without an OpenRouter fee`,
      provider,
      usage: { cost: 0.002, is_byok: true, cost_details: { upstream_inference_cost: 0.02 } },
      expected: { cost_mUsd: 22000, nonInferenceCost_mUsd: 2000, is_byok: true },
    })),
    {
      name: 'OpenRouter non-BYOK uses usage.cost',
      usage: { cost: 0.001, is_byok: false, cost_details: { upstream_inference_cost: 0.7 } },
      expected: { cost_mUsd: 1000, is_byok: false },
    },
    {
      name: 'OpenRouter BYOK uses upstream_inference_cost',
      usage: { cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.02 } },
      expected: { cost_mUsd: 20000, nonInferenceCost_mUsd: 0, is_byok: true },
    },
    {
      name: 'OpenRouter BYOK charges gateway cost above the fee as non-inference cost',
      usage: { cost: 0.002, is_byok: true, cost_details: { upstream_inference_cost: 0.02 } },
      expected: { cost_mUsd: 21000, nonInferenceCost_mUsd: 1000, is_byok: true },
    },
    {
      name: 'OpenRouter zero cost takes precedence over Vercel metadata',
      usage: { cost: 0, is_byok: false },
      providerMetadata: vercelGateway({ marketCost: '0.5' }, 'byok'),
      expected: { cost_mUsd: 0, is_byok: false },
    },
    {
      name: 'OpenRouter zero cost without is_byok selects OpenRouter with unknown BYOK',
      usage: { cost: 0 },
      providerMetadata: vercelGateway({ marketCost: '0.5' }, 'system'),
      expected: { cost_mUsd: 0, is_byok: null },
    },
    {
      name: 'OpenRouter is_byok without cost still selects OpenRouter',
      usage: { is_byok: false },
      providerMetadata: vercelGateway({ marketCost: '0.5' }),
      expected: { cost_mUsd: 0, is_byok: false },
    },
    {
      name: 'missing is_byok with non-zero cost warns for providers that report it',
      usage: { cost: 0.001, is_byok: null },
      provider: 'openrouter',
      expected: { cost_mUsd: 1000, is_byok: null },
      warns: true,
    },
    {
      name: 'a direct router charge takes precedence over the undiscounted price',
      usage: {
        cost: 0.01,
        is_byok: false,
        opencode: { list_cost: 0.03 },
        cost_details: { upstream_inference_cost: 0.02 },
      },
      provider: 'direct-byok',
      expected: { cost_mUsd: 10000, market_cost: 10000, is_byok: false },
    },
    {
      name: 'OpenCode Go reports zero even if the subscription debit is omitted',
      usage: { opencode: { billing_source: 'go', list_cost: 0.00001215 } },
      provider: 'direct-byok',
      expected: { cost_mUsd: 0, market_cost: 0, is_byok: null },
    },
    {
      name: 'a real charge still takes precedence over an OpenCode Go list cost',
      usage: { cost: 0.00002, opencode: { billing_source: 'go', list_cost: 0.00001215 } },
      provider: 'direct-byok',
      expected: { cost_mUsd: 20, market_cost: 20, is_byok: null },
    },
    {
      name: 'a list price remains a fallback without the OpenCode Go subscription marker',
      usage: { cost: 0, opencode: { list_cost: 0.00001215 } },
      provider: 'direct-byok',
      expected: { cost_mUsd: 12, market_cost: 12, is_byok: null },
    },
    {
      name: 'direct BYOK upstream inference without a gateway cost is authoritative',
      usage: { cost_details: { upstream_inference_cost: 0.0025 } },
      providerMetadata: vercelGateway({ marketCost: '0.5' }),
      provider: 'direct-byok',
      expected: { cost_mUsd: 2500, market_cost: 2500, is_byok: null },
    },
    {
      name: 'a private gateway BYOK charge without marketCost is extras only',
      usage: {},
      providerMetadata: vercelGateway({ cost: '0.002' }, 'byok'),
      provider: 'direct-byok',
      expected: { cost_mUsd: 2000, nonInferenceCost_mUsd: 2000, is_byok: true },
    },
    {
      name: 'a malformed private gateway quote is not a reported zero',
      usage: {},
      providerMetadata: vercelGateway({ marketCost: 'not-a-number' }, 'system'),
      provider: 'direct-byok',
      expected: { cost_mUsd: 0, is_byok: false },
    },
    {
      name: 'a private gateway reporting zero market cost suppresses estimation',
      usage: {},
      providerMetadata: vercelGateway({ marketCost: '0' }, 'system'),
      provider: 'direct-byok',
      expected: { cost_mUsd: 0, market_cost: 0, is_byok: false },
    },
    {
      name: 'direct BYOK preserves an explicit zero upstream inference cost',
      usage: { cost_details: { upstream_inference_cost: 0 }, is_byok: true },
      provider: 'direct-byok',
      expected: { cost_mUsd: 0, market_cost: 0, nonInferenceCost_mUsd: 0, is_byok: true },
    },
    {
      name: 'direct BYOK keeps gateway extras without deducting an assumed OpenRouter fee',
      usage: { cost: 0.025, cost_details: { upstream_inference_cost: 0.041388 }, is_byok: true },
      provider: 'direct-byok',
      expected: {
        cost_mUsd: 66388,
        market_cost: 66388,
        nonInferenceCost_mUsd: 25000,
        is_byok: true,
      },
    },
    {
      name: 'a reported sub-microdollar direct cost is not an absent estimate',
      usage: { cost: 0.0000001 },
      provider: 'direct-byok',
      expected: { cost_mUsd: 0, market_cost: 0, is_byok: null },
    },
    {
      name: 'missing is_byok with non-zero cost does not warn for providers that never report it',
      usage: { cost: 0.001 },
      provider: 'direct-byok',
      expected: { cost_mUsd: 1000, market_cost: 1000, is_byok: null },
    },
    {
      name: 'BYOK cost below the 5% fee warns',
      usage: { cost: 0.0005, is_byok: true, cost_details: { upstream_inference_cost: 0.02 } },
      expected: { cost_mUsd: 20000, nonInferenceCost_mUsd: 0, is_byok: true },
      warns: true,
    },
    {
      name: 'Vercel prefers marketCost over cost',
      usage: {},
      providerMetadata: vercelGateway({ cost: '0.5', marketCost: '0.000375' }),
      expected: { cost_mUsd: 375, is_byok: null },
    },
    {
      name: 'Vercel falls back to cost and rounds to microdollars',
      usage: null,
      providerMetadata: vercelGateway({ cost: '0.0962825' }),
      expected: { cost_mUsd: 96283, is_byok: null },
    },
    {
      name: 'Vercel unparseable cost is zero',
      usage: undefined,
      providerMetadata: vercelGateway({ marketCost: 'not-a-number' }, 'system'),
      expected: { cost_mUsd: 0, is_byok: false },
    },
    {
      name: 'Vercel BYOK credential',
      usage: null,
      providerMetadata: vercelGateway({ marketCost: '0.000402' }, 'byok'),
      expected: { cost_mUsd: 402, nonInferenceCost_mUsd: 0, is_byok: true },
    },
    {
      name: 'Vercel system credential',
      usage: null,
      providerMetadata: vercelGateway({ marketCost: '0.000402' }, 'system'),
      expected: { cost_mUsd: 402, is_byok: false },
    },
    {
      name: 'Vercel zero cost still reports the credential type',
      usage: null,
      providerMetadata: vercelGateway({ marketCost: '0' }, 'byok'),
      expected: { cost_mUsd: 0, nonInferenceCost_mUsd: 0, is_byok: true },
    },
    {
      name: 'Vercel metadata without costs falls through to unknown',
      usage: null,
      providerMetadata: vercelGateway({}, 'byok'),
      expected: { cost_mUsd: 0, is_byok: null },
    },
    {
      name: 'no usage and no metadata is zero with unknown BYOK',
      usage: null,
      providerMetadata: null,
      expected: { cost_mUsd: 0, is_byok: null },
    },
  ];

  test.each(cases)(
    '$name',
    ({ usage, providerMetadata = null, provider = 'openrouter', expected, warns = false }) => {
      jest.mocked(captureMessage).mockClear();

      const result = selectUsageCostFields(
        usage,
        providerMetadata,
        coreProps,
        'test_source',
        provider
      );

      expect(result).toEqual(expected);
      if (warns) {
        expect(captureMessage).toHaveBeenCalledWith(
          "SUSPICIOUS: openrouters cost accounting doesn't make sense",
          expect.objectContaining({ tags: { source: 'test_source' } })
        );
      } else {
        expect(captureMessage).not.toHaveBeenCalled();
      }
    }
  );
});
