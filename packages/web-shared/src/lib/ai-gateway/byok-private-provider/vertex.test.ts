import { describe, expect, it } from '@jest/globals';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  getGcpVertexRawPredictUrl,
  toGcpVertexAnthropicRequest,
  toGcpVertexOpenApiModelId,
  toMistralChatCompletionsBody,
} from './vertex';

import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';

jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log', () => ({
  reportCompatHack: jest.fn(),
}));

const reportCompatHackMock = jest.mocked(reportCompatHack);

beforeEach(() => {
  reportCompatHackMock.mockClear();
});

const BASE_URL = 'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global';

describe('getGcpVertexRawPredictUrl', () => {
  it.each([
    [false, 'rawPredict'],
    [true, 'streamRawPredict'],
  ])('puts the model and the streaming mode (stream: %s) in the path', (stream, method) => {
    expect(
      getGcpVertexRawPredictUrl(BASE_URL, 'anthropic', 'claude-sonnet-4-6@default', stream)
    ).toBe(`${BASE_URL}/publishers/anthropic/models/claude-sonnet-4-6@default:${method}`);
    expect(getGcpVertexRawPredictUrl(BASE_URL, 'mistralai', 'mistral-medium-3', stream)).toBe(
      `${BASE_URL}/publishers/mistralai/models/mistral-medium-3:${method}`
    );
  });

  it('puts the path before a query of the base URL', () => {
    expect(
      getGcpVertexRawPredictUrl(
        `${BASE_URL}?alt=sse`,
        'anthropic',
        'claude-sonnet-4-6@default',
        true
      )
    ).toBe(
      `${BASE_URL}/publishers/anthropic/models/claude-sonnet-4-6@default:streamRawPredict?alt=sse`
    );
  });

  it.each(['../other', '..', '.hidden', 'model/path', 'Model', 'model?x=1'])(
    'rejects the model id %s',
    modelId => {
      expect(() => getGcpVertexRawPredictUrl(BASE_URL, 'anthropic', modelId, false)).toThrow(
        'Invalid Vertex AI model id'
      );
    }
  );
});

describe('toGcpVertexOpenApiModelId', () => {
  it.each([
    ['gemini-3.5-flash', 'google/gemini-3.5-flash'],
    ['zai-org/glm-5.2-maas', 'zai-org/glm-5.2-maas'],
  ])('sends %s as %s', (modelId, upstreamModelId) => {
    expect(toGcpVertexOpenApiModelId(modelId)).toBe(upstreamModelId);
  });
});

describe('toGcpVertexAnthropicRequest', () => {
  function apply(model: string, request: GatewayRequest) {
    const context = { model, request, extraHeaders: {} as Record<string, string> };
    toGcpVertexAnthropicRequest(context);
    return context;
  }

  it('moves the Claude model into the URL and sets the Vertex API version', () => {
    const context = apply('claude-sonnet-4-6@default', {
      kind: 'messages',
      body: { model: 'claude-sonnet-4-6@default', messages: [], max_tokens: 10 },
    });

    expect(context.request.body).toEqual({
      messages: [],
      max_tokens: 10,
      anthropic_version: 'vertex-2023-10-16',
    });
  });

  it.each(
    ['claude-sonnet-5-5', 'claude-sonnet-latest'].flatMap(model =>
      (['adaptive', 'disabled', 'omitted'] as const).map(mode => ({ model, mode }))
    )
  )('handles $mode Claude thinking for $model', ({ model, mode }) => {
    const context = apply(model, {
      kind: 'messages',
      body: {
        model,
        messages: [
          { role: 'user', content: 'hello' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: '', signature: 'FAKE_VERTEX_TEST_SIGNATURE' },
              { type: 'redacted_thinking', data: 'FAKE_VERTEX_TEST_REDACTED_DATA' },
              { type: 'text', text: 'Previous answer.' },
            ],
          },
        ],
        max_tokens: 10,
        ...(mode !== 'omitted' && { thinking: { type: mode } }),
      },
    });

    expect(context.request.body).toMatchObject({
      max_tokens: 10,
      thinking:
        mode === 'disabled'
          ? { type: 'disabled' }
          : { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
      anthropic_version: 'vertex-2023-10-16',
    });
    expect(context.request.body).not.toHaveProperty('model');
    if (context.request.kind !== 'messages') throw new Error('Expected Messages request');
    expect(context.request.body.messages[1]).toMatchObject({
      role: 'assistant',
      content:
        mode === 'disabled'
          ? [{ type: 'text', text: 'Previous answer.' }]
          : [{ type: 'thinking' }, { type: 'redacted_thinking' }, { type: 'text' }],
    });
    expect(context.extraHeaders['anthropic-beta']).toBe('thinking-binding-controls-2026-08-01');
    expect(context.extraHeaders['x-anthropic-beta']).toBe('thinking-binding-controls-2026-08-01');
  });
});

describe('toMistralChatCompletionsBody', () => {
  it('renames the OpenAI-style fields and drops every field Mistral rejects', () => {
    const body = {
      model: 'mistral-medium-3',
      messages: [
        { role: 'user', content: 'hi', name: 'ada', reasoning: 'hidden' },
        { role: 'tool', content: 'result', tool_call_id: 'call-1', refusal: 'no' },
      ],
      max_completion_tokens: 100,
      seed: 7,
      stream: true,
      stream_options: { include_usage: true },
      tool_choice: 'auto',
      user: 'user-hash',
      safety_identifier: 'user-hash',
      prompt_cache_key: 'session-hash',
      reasoning_effort: 'high',
      tools: [
        {
          type: 'function',
          function: { name: 'read', parameters: { type: 'object' }, strict: true },
        },
      ],
    };

    toMistralChatCompletionsBody(body);

    expect(body).toStrictEqual({
      model: 'mistral-medium-3',
      messages: [
        { role: 'user', content: 'hi', name: 'ada' },
        { role: 'tool', content: 'result', tool_call_id: 'call-1' },
      ],
      max_tokens: 100,
      random_seed: 7,
      stream: true,
      stream_options: { include_usage: true },
      tool_choice: 'auto',
      tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
    });
  });

  it('keeps an explicit max_tokens and random_seed over the OpenAI names', () => {
    const body = { max_tokens: 5, max_completion_tokens: 9, random_seed: 1, seed: 2 };

    toMistralChatCompletionsBody(body);

    expect(body).toStrictEqual({ max_tokens: 5, random_seed: 1 });
  });
});

describe('toMistralChatCompletionsBody compat hack report', () => {
  it('reports removed and remapped fields once', () => {
    toMistralChatCompletionsBody({
      model: 'mistral-medium-3',
      messages: [
        { role: 'user', content: 'hi', reasoning: 'hidden' },
        { role: 'user', content: 'there', refusal: 'no' },
      ],
      max_completion_tokens: 100,
      seed: 7,
      user: 'user-hash',
      tools: [{ type: 'function', function: { name: 'read', strict: true } }],
    });

    expect(reportCompatHackMock).toHaveBeenCalledTimes(1);
    expect(reportCompatHackMock).toHaveBeenCalledWith('vertex-mistral-request-body-reduced', {
      model: 'mistral-medium-3',
      removedFields: ['max_completion_tokens', 'seed', 'user'],
      removedMessageFieldCount: 2,
      remapped: ['max_completion_tokens->max_tokens', 'seed->random_seed'],
      strictDroppedCount: 1,
    });
  });

  it('does not report a body Mistral already accepts', () => {
    toMistralChatCompletionsBody({
      model: 'mistral-medium-3',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 100,
    });

    expect(reportCompatHackMock).not.toHaveBeenCalled();
  });
});
