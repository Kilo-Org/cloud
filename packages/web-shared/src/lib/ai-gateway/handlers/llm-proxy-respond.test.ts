import { NextResponse } from 'next/server';
import type { User } from '@kilocode/db';
import type { Span } from '@sentry/nextjs';
import type { ProviderRoute } from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import type { MicrodollarUsageContext } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { RequestLoggingParams } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse';
import { accountForMicrodollarUsage } from '@kilocode/web-shared/lib/ai-gateway/usage-accounting';
import { rewriteModelResponse } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse';
import { splitResponseBounded, respondToUpstream } from './llm-proxy-respond';

jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/utils.server') as Record<string, unknown>),
  errorExceptInTest: jest.fn(),
  logExceptInTest: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/anonymous', () => ({
  isAnonymousContext: jest.fn(() => false),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/upstream-error-policy', () => ({
  applyUpstreamErrorPolicy: jest.fn(async () => undefined),
}));

jest.mock('@kilocode/web-shared/lib/agent-briefing-usage', () => ({
  recordBriefingUsage: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/terminal-no-charge-receipt', () => ({
  recordTerminalNoChargeReceipt: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/processUsage', () => ({
  logMicrodollarUsage: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/upstream-error-rewrite', () => ({
  makeErrorReadable: jest.fn(async () => undefined),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/upstream-response-headers', () => ({
  setResolvedModelHeader: jest.fn((response: Response) => response),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/request-body-signals', () => ({
  extractInferenceRegion: jest.fn(() => null),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server', () => ({
  emitApiMetricsForResponse: jest.fn(),
  emitGatewayApiMetrics: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/model-utils', () => ({
  normalizeModelId: jest.fn((model: string) => model),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse', () => ({
  logUnrewrittenResponse: jest.fn(),
  rewriteModelResponse: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/usage-accounting', () => ({
  accountForMicrodollarUsage: jest.fn(),
}));

const mockedAccountForUsage = jest.mocked(accountForMicrodollarUsage);
const mockedRewriteModelResponse = jest.mocked(rewriteModelResponse);

function makeInput(response: Response, request: GatewayRequest) {
  const user = { id: 'user-1' } as User;
  const provider = {
    type: 'custom',
    apiUrl: 'https://upstream.example.com',
  } as unknown as ProviderRoute['provider'];
  const providerResult: ProviderRoute = {
    provider,
    userByok: null,
    isFree: true,
    bypassAccessCheck: true,
  };
  const usageContext = {
    status_code: null,
    editor_name: null,
    machine_id: null,
    session_id: null,
    mode: null,
    auto_model: null,
    reasoning_setting: null,
    inference_region: null,
    api_kind: 'chat_completions',
    kiloUserId: 'user-1',
    fraudHeaders: {},
    provider: 'custom',
    requested_model: 'test-model',
    is_free: true,
    pricing: null,
    promptInfo: { system_prompt_kind: null },
    isStreaming: true,
    prior_microdollar_usage: 0,
    project_id: null,
    user_byok: false,
    has_tools: false,
    feature: null,
    ttfb_ms: null,
  } as MicrodollarUsageContext;
  const logging = {
    usage_id: 'usage-1',
    user: null,
    organization_id: null,
    session_id: null,
    vercel_request_id: null,
    request,
  } as RequestLoggingParams;
  return {
    upstream: {
      type: 'success' as const,
      response,
      toolsAvailable: [],
      toolsUsed: [],
    },
    request,
    model: 'test-model',
    requestedModel: 'test-model',
    providerResult,
    user,
    organizationId: undefined,
    usageContext,
    upstreamSpan: {} as Span,
    requestStartedAt: performance.now(),
    briefingSettlementToken: null,
    logging,
    keepAliveUntilFirstByte: false,
  };
}

describe('respondToUpstream response splitting', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('pauses upstream reads when the client branch is paused while accounting consumes its branch', async () => {
    const totalChunks = 200;
    const chunkSize = 64 * 1024;
    let produced = 0;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced >= totalChunks) {
          controller.close();
          return;
        }
        produced += 1;
        controller.enqueue(new Uint8Array(chunkSize));
      },
    });
    const response = new Response(upstream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });

    let accountingChunks = 0;
    let accountingReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let clientReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let stopAccounting = false;
    const accountingDone = Promise.withResolvers<void>();

    mockedAccountForUsage.mockImplementation(accountingResponse => {
      const reader = accountingResponse.body!.getReader();
      accountingReader = reader;
      const statsPromise = (async () => {
        try {
          while (!stopAccounting) {
            const { done } = await reader.read();
            if (done) break;
            accountingChunks += 1;
          }
        } catch {
          // Cancelled during cleanup.
        } finally {
          accountingDone.resolve();
        }
        return { messageId: null };
      })() as ReturnType<typeof accountForMicrodollarUsage>['statsPromise'];
      return {
        statsPromise,
        usagePromise: Promise.resolve(null),
      } as unknown as ReturnType<typeof accountForMicrodollarUsage>;
    });

    mockedRewriteModelResponse.mockImplementation(async ({ response: clientResponse }) => {
      const reader = clientResponse.body!.getReader();
      clientReader = reader;
      const first = await reader.read();
      expect(first.done).toBe(false);
      // The client reads one chunk and pauses; the splitter must stop pulling upstream.
      return NextResponse.json({ ok: true });
    });

    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'test-model',
        messages: [{ role: 'user', content: 'test' }],
        stream: true,
      },
    };
    const input = makeInput(response, request);
    await respondToUpstream(input as unknown as Parameters<typeof respondToUpstream>[0]);
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(accountingChunks).toBeGreaterThan(0);
    expect(produced).toBeLessThan(10);

    stopAccounting = true;
    await clientReader?.cancel();
    await accountingReader?.cancel();
    await accountingDone.promise;
  });

  it('cancelling one branch keeps the other readable, and cancelling both cancels upstream', async () => {
    let upstreamCancelledWith: unknown;
    const chunks = [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])];
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = chunks.shift();
          if (chunk) controller.enqueue(chunk);
          else controller.close();
        },
        cancel(reason) {
          upstreamCancelledWith = reason;
        },
      }),
      { status: 200 }
    );

    const [first, second] = splitResponseBounded(response, 4);
    const firstReader = first.body!.getReader();
    const secondReader = second.body!.getReader();
    await expect(firstReader.read()).resolves.toMatchObject({ done: false });
    await firstReader.cancel('first done');

    const received: number[] = [];
    for (;;) {
      const { done, value } = await secondReader.read();
      if (done) break;
      received.push(value![0]);
    }
    expect(received).toEqual([1, 2, 3]);
    expect(upstreamCancelledWith).toBeUndefined();

    let cancelReason: unknown;
    const pending = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array([9]));
        },
        cancel(reason) {
          cancelReason = reason;
        },
      }),
      { status: 200 }
    );
    const [left, right] = splitResponseBounded(pending, 1);
    const leftReader = left.body!.getReader();
    const rightReader = right.body!.getReader();
    await leftReader.read();
    await leftReader.cancel('left');
    await rightReader.cancel('right');
    await Promise.resolve();
    expect(cancelReason).toBe('right');
  });

  it('skips zero-length chunks so empty reads cannot fill the branch queues', async () => {
    const encoder = new TextEncoder();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 100; i += 1) controller.enqueue(new Uint8Array(0));
        controller.enqueue(encoder.encode('payload'));
        controller.close();
      },
    });
    const response = new Response(source, { status: 200 });
    const [first, second] = splitResponseBounded(response, 1024);
    const firstReader = first.body!.getReader();
    const firstChunk = await firstReader.read();
    expect(firstChunk.done).toBe(false);
    expect(new TextDecoder().decode(firstChunk.value)).toBe('payload');
    await expect(firstReader.read()).resolves.toMatchObject({ done: true });
    const secondReader = second.body!.getReader();
    const secondChunk = await secondReader.read();
    expect(new TextDecoder().decode(secondChunk.value)).toBe('payload');
    await secondReader.cancel();
  });

  it('cancels the client branch when the rewrite throws so accounting can finish', async () => {
    const totalChunks = 4;
    const chunkSize = 64 * 1024;
    let produced = 0;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced >= totalChunks) {
          controller.close();
          return;
        }
        produced += 1;
        controller.enqueue(new Uint8Array(chunkSize));
      },
    });
    const response = new Response(upstream, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    let accountingBytes = 0;
    const accountingDone = Promise.withResolvers<void>();
    mockedAccountForUsage.mockImplementation(accountingResponse => {
      const statsPromise = (async () => {
        const reader = accountingResponse.body!.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            accountingBytes += value!.byteLength;
          }
        } finally {
          accountingDone.resolve();
        }
        return { messageId: null };
      })() as ReturnType<typeof accountForMicrodollarUsage>['statsPromise'];
      return {
        statsPromise,
        usagePromise: Promise.resolve(null),
      } as unknown as ReturnType<typeof accountForMicrodollarUsage>;
    });
    mockedRewriteModelResponse.mockRejectedValueOnce(new Error('rewrite failed'));
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'test-model',
        messages: [{ role: 'user', content: 'test' }],
        stream: true,
      },
    };
    const input = makeInput(response, request);

    await expect(
      respondToUpstream(input as unknown as Parameters<typeof respondToUpstream>[0])
    ).rejects.toThrow('rewrite failed');
    await Promise.race([
      accountingDone.promise,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('accounting waited for the client branch')), 1000);
      }),
    ]);

    expect(accountingBytes).toBe(totalChunks * chunkSize);
  });
});
