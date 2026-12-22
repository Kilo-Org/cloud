import { test, describe, expect } from '@jest/globals';
import type * as ZodModule from 'zod';

jest.mock('zod', () => {
  const actual = jest.requireActual<typeof ZodModule>('zod');
  const countingString = (...args: Parameters<typeof actual.z.string>) => {
    const state = globalThis as typeof globalThis & { __kwfZodStringAllocations?: number };
    state.__kwfZodStringAllocations = (state.__kwfZodStringAllocations ?? 0) + 1;
    return actual.z.string(...args);
  };
  const z = new Proxy({} as typeof actual.z, {
    get(_target, property) {
      if (property === 'string') return countingString;
      const value = Reflect.get(actual.z, property, actual.z);
      return typeof value === 'function' ? value.bind(actual.z) : value;
    },
  });
  return { ...actual, z };
});
import {
  extractResponsesPromptInfo,
  extractResponsesSystemPromptText,
  parseResponsesMicrodollarUsageFromStream,
  parseResponsesMicrodollarUsageFromString,
  processResponsesApiUsage,
} from './processUsage.responses';
import { verifyApproval } from '@kilocode/web-shared/tests/helpers/approval.helper';
import { join } from 'node:path';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { GatewayResponsesRequest } from './providers/openrouter/types';
import { MAX_RESPONSE_CONTENT_CHARS } from './processUsage.shared';

const sampleDir = join(process.cwd(), 'src/tests/sample');

function streamFromText(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

describe('extractResponsesPromptInfo', () => {
  test('extracts system and developer input messages', () => {
    expect(
      extractResponsesPromptInfo({
        model: 'openai/gpt-5.4',
        input: [
          {
            role: 'system',
            content: [{ type: 'input_text', text: 'You are Kilo Code.' }],
          },
          { role: 'developer', content: 'Follow the repository instructions.' },
          { role: 'user', content: 'Fix the bug.' },
        ],
      })
    ).toEqual({ system_prompt_kind: 'kilo' });
  });

  test('combines top-level instructions with input message instructions', () => {
    expect(
      extractResponsesSystemPromptText({
        model: 'openai/gpt-5.4',
        instructions: 'Use concise language.',
        input: [
          { role: 'developer', content: 'Return plain text.' },
          { role: 'user', content: 'Summarize this.' },
        ],
      })
    ).toBe('Use concise language.\nReturn plain text.');
  });

  test('ignores malformed input while preserving valid text', () => {
    const body = {
      model: 'openai/gpt-5.4',
      input: [
        null,
        'invalid item',
        { role: 1, content: 'invalid role' },
        {
          role: 'system',
          content: [
            null,
            { type: 'input_text' },
            { type: 'input_text', text: 'Valid system prompt.' },
          ],
        },
        { role: 'user', content: [{ type: 'input_text', text: 'Valid user prompt.' }] },
      ],
    } as GatewayResponsesRequest;

    expect(extractResponsesSystemPromptText(body)).toBe('Valid system prompt.');

    expect(
      extractResponsesPromptInfo({
        model: 'openai/gpt-5.4',
        input: { invalid: true },
      } as unknown as GatewayResponsesRequest)
    ).toEqual({ system_prompt_kind: null });
  });
});

describe('processResponsesApiUsage', () => {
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

  test('correctly processes OpenRouter usage for a non-byok case', () => {
    const usage = {
      input_tokens: 50,
      output_tokens: 100,
      total_tokens: 150,
      input_tokens_details: { cached_tokens: 10, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
      cost: 0.001,
      is_byok: false,
      cost_details: { upstream_inference_cost: 0.7 },
    };

    const result = processResponsesApiUsage(usage, null, coreProps, 'openrouter');

    expect(result.cost_mUsd).toBe(1000);
    expect(result.is_byok).toBe(false);
    expect(result.inputTokens).toBe(50);
    expect(result.outputTokens).toBe(100);
    expect(result.cacheHitTokens).toBe(10);
    expect(result.cacheWriteTokens).toBe(0);
  });

  test('correctly processes OpenRouter usage for a byok case', () => {
    const usage = {
      input_tokens: 50,
      output_tokens: 100,
      total_tokens: 150,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
      cost: 0.001,
      is_byok: true,
      cost_details: { upstream_inference_cost: 0.02 },
    };

    const result = processResponsesApiUsage(usage, null, coreProps, 'openrouter');

    expect(result.cost_mUsd).toBe(20000);
    expect(result.is_byok).toBe(true);
  });

  test('correctly processes Vercel usage with cache writes included in input tokens', () => {
    const usage = {
      input_tokens: 15377,
      output_tokens: 6,
      total_tokens: 15383,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 15374 },
      output_tokens_details: { reasoning_tokens: 0 },
    };
    const providerMetadata = {
      gateway: { routing: { finalProvider: 'openai' }, cost: '0', marketCost: '0.0962825' },
    };

    const result = processResponsesApiUsage(usage, providerMetadata, coreProps, 'vercel');

    expect(result.cost_mUsd).toBe(96283); // toMicrodollars(0.0962825)
    expect(result.is_byok).toBeNull();
    expect(result.inputTokens).toBe(15377);
    expect(result.outputTokens).toBe(6);
    expect(result.cacheWriteTokens).toBe(15374);
    expect(result.inputTokens - result.cacheWriteTokens).toBe(3);
  });

  test.each([
    // Real Vercel responses: Perplexity searches billed to gateway credits, and a
    // native OpenAI web search billed to the BYOK key within marketCost.
    { cost: '0.025', marketCost: '0.041388', nonInference: 25000 },
    { cost: '0', marketCost: '0.05655', nonInference: 0 },
  ])('charges Vercel BYOK non-inference costs from gateway cost $cost', input => {
    const usage = {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    };
    const providerMetadata = {
      gateway: {
        routing: {
          finalProvider: 'xai',
          modelAttempts: [
            {
              success: true,
              providerAttempts: [{ provider: 'xai', credentialType: 'byok', success: true }],
            },
          ],
        },
        cost: input.cost,
        marketCost: input.marketCost,
      },
    };

    const result = processResponsesApiUsage(usage, providerMetadata, coreProps, 'vercel');

    expect(result.is_byok).toBe(true);
    expect(result.nonInferenceCost_mUsd).toBe(input.nonInference);
    expect(result.cost_mUsd).toBe(
      Math.round(parseFloat(input.marketCost) * 1_000_000) + input.nonInference
    );
  });

  test('charges OpenRouter BYOK non-inference costs without the 5% BYOK fee', () => {
    // A real OpenRouter Responses request with one $0.007 Exa search.
    const usage = {
      input_tokens: 1421,
      output_tokens: 203,
      total_tokens: 1624,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 142 },
      cost: 0.00765975,
      is_byok: true,
      cost_details: { upstream_inference_cost: 0.013195 },
    };

    const result = processResponsesApiUsage(usage, null, coreProps, 'openrouter');

    expect(result.nonInferenceCost_mUsd).toBe(7000);
    expect(result.cost_mUsd).toBe(13195 + 7000);
  });

  test('returns zero cost when no usage or metadata is provided', () => {
    const result = processResponsesApiUsage(null, null, coreProps, 'openrouter');

    expect(result.cost_mUsd).toBe(0);
    expect(result.is_byok).toBeNull();
    expect(result.inputTokens).toBe(0);
    expect(result.outputTokens).toBe(0);
  });

  test('extracts is_byok=true from Vercel modelAttempts credentialType', () => {
    const usage = {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    };
    const providerMetadata = {
      gateway: {
        routing: {
          finalProvider: 'openai',
          modelAttempts: [
            {
              success: true,
              providerAttempts: [{ provider: 'openai', credentialType: 'byok', success: true }],
            },
          ],
        },
        cost: '0',
        marketCost: '0.0001',
      },
    };

    const result = processResponsesApiUsage(usage, providerMetadata, coreProps, 'vercel');

    expect(result.is_byok).toBe(true);
    expect(result.cost_mUsd).toBe(100);
  });

  test('extracts is_byok=false from Vercel system credentialType with cost fallback', () => {
    const usage = {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 },
      output_tokens_details: { reasoning_tokens: 0 },
    };
    const providerMetadata = {
      gateway: {
        routing: {
          finalProvider: 'openai',
          modelAttempts: [
            {
              success: true,
              providerAttempts: [{ provider: 'openai', credentialType: 'system', success: true }],
            },
          ],
        },
        cost: '0.0002',
      },
    };

    const result = processResponsesApiUsage(usage, providerMetadata, coreProps, 'openrouter');

    expect(result).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 0,
      cacheHitTokens: 4,
      cacheWriteTokens: 2,
      cost_mUsd: 200,
      is_byok: false,
    });
  });

  test('prefers OpenRouter zero cost over Vercel metadata', () => {
    const usage = {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
      cost: 0,
      is_byok: false,
    };
    const providerMetadata = {
      gateway: { routing: { finalProvider: 'openai' }, marketCost: '0.5' },
    };

    const result = processResponsesApiUsage(usage, providerMetadata, coreProps, 'openrouter');

    expect(result.cost_mUsd).toBe(0);
    expect(result.is_byok).toBe(false);
  });
});

describe('parseMicrodollarUsageFromStream approval tests', () => {
  // Usage processing times the response chunks; a fixed clock keeps the approved output stable.
  let performanceNow: jest.SpiedFunction<typeof performance.now>;
  beforeEach(() => {
    performanceNow = jest.spyOn(performance, 'now').mockReturnValue(0);
  });
  afterEach(() => {
    performanceNow.mockRestore();
  });

  const openrouterResponses = 'openrouter-responses.log.resp.sse';
  test(openrouterResponses, async () => {
    const inputFile = join(sampleDir, openrouterResponses);
    const nodeStream = createReadStream(inputFile);
    const stream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
    const result = await parseResponsesMicrodollarUsageFromStream(
      stream,
      'fake-user-id',
      undefined,
      'openrouter',
      200,
      false
    );
    const resultString = JSON.stringify(result, null, 2);
    const approvalFilePath = inputFile + '.approved.json';
    await verifyApproval(resultString, approvalFilePath);
  });

  const vercelResponses = 'vercel-responses.log.resp.sse';
  test(vercelResponses, async () => {
    const inputFile = join(sampleDir, vercelResponses);
    const nodeStream = createReadStream(inputFile);
    const stream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
    const result = await parseResponsesMicrodollarUsageFromStream(
      stream,
      'fake-user-id',
      undefined,
      'vercel',
      200,
      false
    );
    const resultString = JSON.stringify(result, null, 2);
    const approvalFilePath = inputFile + '.approved.json';
    await verifyApproval(resultString, approvalFilePath);
  });

  test('handles ResponseAborted error gracefully and returns partial data', async () => {
    const partialSSEData =
      'data: {"type":"response.output_text.delta","delta":"Hello","item_id":"msg_1","output_index":0,"content_index":0,"sequence_number":1,"logprobs":[]}\n\n' +
      'data: {"type":"response.output_text.delta","delta":" world","item_id":"msg_1","output_index":0,"content_index":0,"sequence_number":2,"logprobs":[]}\n\n';

    const responseAbortedError = new Error('Response aborted');
    responseAbortedError.name = 'ResponseAborted';

    let pullCount = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount++;
        if (pullCount === 1) {
          controller.enqueue(new TextEncoder().encode(partialSSEData));
        } else {
          controller.error(responseAbortedError);
        }
      },
    });

    const result = await parseResponsesMicrodollarUsageFromStream(
      stream,
      'fake-user-id',
      undefined,
      'openrouter',
      200,
      false
    );

    expect(result.responseContent).toBe('Hello world');
    expect(result.hasError).toBe(true);
  });
});

describe('parseResponsesMicrodollarUsageFromStream validation', () => {
  test.each([
    'not-json',
    'null',
    '42',
    '[]',
    '{}',
    '{"type":"response.created"}',
    '{"type":"response.completed","response":null}',
    '{"type":"response.created","response":42}',
    '{"type":"response.output_text.delta"}',
    '{"type":"response.output_text.delta","delta":42}',
    '{"type":"response.completed","response":{"usage":{"input_tokens":"invalid"}}}',
  ])('retains later usage after malformed event %s', async malformedEvent => {
    const events = [
      malformedEvent,
      JSON.stringify({ type: 'response.output_text.delta', delta: 'Hello' }),
      JSON.stringify({
        type: 'response.completed',
        response: {
          id: 'resp_recovered',
          model: 'test-model',
          status: 'completed',
          usage: {
            input_tokens: 10,
            output_tokens: 7,
            input_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 },
            cost: 0.002,
            is_byok: false,
          },
        },
      }),
    ];

    const result = await parseResponsesMicrodollarUsageFromStream(
      streamFromText(events.map(event => `data: ${event}\n\n`).join('')),
      'fake-user-id',
      undefined,
      'openrouter',
      200,
      false
    );

    expect(result).toMatchObject({
      messageId: 'resp_recovered',
      model: 'test-model',
      responseContent: 'Hello',
      inputTokens: 10,
      outputTokens: 7,
      cacheHitTokens: 3,
      cacheWriteTokens: 2,
      cost_mUsd: 2000,
      hasError: true,
      finish_reason: 'completed',
    });
  });

  test('counts a standalone native Responses error as a failure even over HTTP 200', async () => {
    const result = await parseResponsesMicrodollarUsageFromStream(
      streamFromText(
        'event: error\ndata: {"type":"error","sequence_number":0,"code":"subscription_sharing_usage_limit_exceeded","message":"Rejected"}\n\n'
      ),
      'fake-user-id',
      undefined,
      'openai-chatgpt',
      200,
      true
    );

    expect(result).toMatchObject({
      hasError: true,
      status_code: 200,
      inputTokens: 0,
      outputTokens: 0,
    });
  });

  test('validates stream deltas without allocating a per-delta string schema', async () => {
    const events = Array.from({ length: 20 }, (_, index) =>
      JSON.stringify({ type: 'response.output_text.delta', delta: `token-${index} ` })
    );
    const state = globalThis as typeof globalThis & { __kwfZodStringAllocations?: number };
    state.__kwfZodStringAllocations = 0;

    const result = await parseResponsesMicrodollarUsageFromStream(
      streamFromText(events.map(event => `data: ${event}\n\n`).join('')),
      'fake-user-id',
      undefined,
      'openrouter',
      200,
      false
    );

    expect(result.responseContent).toBe(
      Array.from({ length: 20 }, (_, index) => `token-${index} `).join('')
    );
    expect(state.__kwfZodStringAllocations).toBe(0);
  });

  test('bounds responseContent while still parsing later usage and finish reason', async () => {
    const events = [
      { type: 'response.output_text.delta', delta: 'prefix' },
      {
        type: 'response.output_text.delta',
        delta: 'x'.repeat(MAX_RESPONSE_CONTENT_CHARS * 2),
      },
      {
        type: 'response.completed',
        response: {
          id: 'resp_bounded',
          model: 'test-model',
          status: 'completed',
          usage: { input_tokens: 10, output_tokens: 7, cost: 0.002, is_byok: false },
        },
      },
    ];

    const result = await parseResponsesMicrodollarUsageFromStream(
      streamFromText(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')),
      'fake-user-id',
      undefined,
      'openrouter',
      200,
      false
    );

    expect(result.responseContent).toBe(
      'prefix' + 'x'.repeat(MAX_RESPONSE_CONTENT_CHARS - 'prefix'.length)
    );
    expect(result).toMatchObject({
      messageId: 'resp_bounded',
      inputTokens: 10,
      outputTokens: 7,
      finish_reason: 'completed',
      hasError: false,
    });
  });

  test('treats error:null as no error', async () => {
    const result = await parseResponsesMicrodollarUsageFromStream(
      streamFromText(
        'data: {"type":"error","error":null}\n\n' +
          'data: {"type":"response.completed","error":null,"response":{"id":"resp_1","model":"model","status":"completed","usage":{"input_tokens":3,"output_tokens":2}}}\n\n'
      ),
      'fake-user-id',
      undefined,
      'direct-byok',
      200,
      true
    );

    expect(result).toMatchObject({ hasError: false, inputTokens: 3, outputTokens: 2 });
  });
});

describe('parseMicrodollarUsageFromString approval tests', () => {
  const openrouterResponsesJson = 'openrouter-responses.log.resp.json';
  test(openrouterResponsesJson, async () => {
    const inputFile = join(sampleDir, openrouterResponsesJson);
    const jsonString = await readFile(inputFile, 'utf-8');
    const result = parseResponsesMicrodollarUsageFromString(jsonString, 200, 'openrouter');
    const resultString = JSON.stringify(result, null, 2);
    const approvalFilePath = inputFile + '.approved.json';
    await verifyApproval(resultString, approvalFilePath);
  });

  const vercelResponsesJson = 'vercel-responses.log.resp.json';
  test(vercelResponsesJson, async () => {
    const inputFile = join(sampleDir, vercelResponsesJson);
    const jsonString = await readFile(inputFile, 'utf-8');
    const result = parseResponsesMicrodollarUsageFromString(jsonString, 200, 'vercel');
    const resultString = JSON.stringify(result, null, 2);
    const approvalFilePath = inputFile + '.approved.json';
    await verifyApproval(resultString, approvalFilePath);
  });
});

describe('parseResponsesMicrodollarUsageFromString validation', () => {
  test.each([
    'not-json',
    'null',
    '42',
    '[]',
    '{"model":42}',
    '{"model":"model","usage":{"input_tokens":"invalid"}}',
    '{"model":"model","output":{}}',
    '{"model":"model","output":[{"type":"message"}]}',
    '{"model":"model","output":[{"type":"message","content":[null]}]}',
    '{"model":"model","output":[{"type":"message","content":[{"type":"output_text"}]}]}',
    '{"model":"model","provider_metadata":{"gateway":{"routing":{"modelAttempts":{}}}}}',
  ])('rejects malformed nonstream response %s', response => {
    expect(() => parseResponsesMicrodollarUsageFromString(response, 200, 'openrouter')).toThrow();
  });

  test('records an upstream error body without a model as an error', () => {
    const result = parseResponsesMicrodollarUsageFromString(
      '{"error":{"code":"rate_limit_exceeded","message":"Rate limited"}}',
      429,
      'openrouter'
    );

    expect(result).toMatchObject({
      model: null,
      hasError: true,
      status_code: 429,
      inputTokens: 0,
      outputTokens: 0,
      cost_mUsd: 0,
    });
  });

  test('keeps usage when status is not a string', () => {
    const result = parseResponsesMicrodollarUsageFromString(
      '{"model":"model","status":3,"usage":{"input_tokens":10,"output_tokens":2}}',
      200,
      'openrouter'
    );
    expect(result).toMatchObject({ finish_reason: 3, inputTokens: 10, outputTokens: 2 });
  });
});
