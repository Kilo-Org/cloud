import { describe, expect, test } from '@jest/globals';
import { ReasoningDetailType } from '../custom-llm/reasoning-details';
import { addCacheBreakpoints } from '../providers/openrouter/request-helpers';
import type { GatewayRequest } from '../providers/openrouter/types';
import { ISOLATED_INFERENCE_MODEL, readIsolatedInferenceBody } from './isolated-inference';

function isolatedRequest(reasoningDetails: unknown[]) {
  return new Request('https://example.test/api/v1/isolated/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: ISOLATED_INFERENCE_MODEL,
      messages: [{ role: 'assistant', reasoning_details: reasoningDetails }],
    }),
  });
}

function isolatedMessagesRequest(body: Record<string, unknown>) {
  return new Request('https://example.test/api/v1/isolated/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: ISOLATED_INFERENCE_MODEL, ...body }),
  });
}

describe('readIsolatedInferenceBody reasoning details', () => {
  test.each(Object.values(ReasoningDetailType))(
    'accepts the canonical %s detail type with the full field set',
    async type => {
      const detail = {
        type,
        id: 'synthetic-id',
        format: 'anthropic-claude-v1',
        index: 0,
        data: 'synthetic-data',
        text: 'synthetic-text',
        summary: 'synthetic-summary',
        signature: 'synthetic-signature',
      };

      const parsed = await readIsolatedInferenceBody(isolatedRequest([detail]));

      expect(parsed).not.toBeNull();
      expect(parsed?.messages).toEqual([{ role: 'assistant', reasoning_details: [detail] }]);
    }
  );

  test('accepts nullable and omitted optional fields', async () => {
    const parsed = await readIsolatedInferenceBody(
      isolatedRequest([
        {
          type: ReasoningDetailType.Text,
          id: null,
          format: null,
          data: null,
          text: null,
          summary: null,
          signature: null,
        },
      ])
    );

    expect(parsed).not.toBeNull();
  });

  test('accepts a detail type added to the canonical vocabulary after module load', async () => {
    const enumRecord = ReasoningDetailType as unknown as Record<string, string>;
    enumRecord['reasoning.synthetic_future'] = 'reasoning.synthetic_future';

    try {
      const parsed = await readIsolatedInferenceBody(
        isolatedRequest([{ type: 'reasoning.synthetic_future', text: 'synthetic-text' }])
      );

      expect(parsed).not.toBeNull();
    } finally {
      delete enumRecord['reasoning.synthetic_future'];
    }
  });

  test('rejects unknown detail types', async () => {
    const parsed = await readIsolatedInferenceBody(
      isolatedRequest([{ type: 'reasoning.unknown', text: 'synthetic-text' }])
    );

    expect(parsed).toBeNull();
  });

  test('rejects unknown fields', async () => {
    const parsed = await readIsolatedInferenceBody(
      isolatedRequest([
        { type: ReasoningDetailType.Text, text: 'synthetic-text', unexpected: true },
      ])
    );

    expect(parsed).toBeNull();
  });
});

describe('readIsolatedInferenceBody top-level cache_control', () => {
  test.each([
    { type: 'ephemeral' },
    { type: 'ephemeral', ttl: '5m' },
    { type: 'ephemeral', ttl: '1h' },
  ])('accepts and preserves %j', async cache_control => {
    const parsed = await readIsolatedInferenceBody(
      isolatedMessagesRequest({
        cache_control,
        system: 'Stable system prefix',
        messages: [{ role: 'user', content: 'hello' }],
      })
    );

    expect(parsed?.cache_control).toEqual(cache_control);
  });

  test.each([
    ['a string', 'ephemeral'],
    ['null', null],
    ['an array', []],
    ['an unknown type', { type: 'persistent' }],
    ['a missing type', { ttl: '5m' }],
    ['an invalid ttl', { type: 'ephemeral', ttl: '2h' }],
    ['an unknown key', { type: 'ephemeral', extra: true }],
  ])('rejects %s', async (_label, cache_control) => {
    const parsed = await readIsolatedInferenceBody(
      isolatedMessagesRequest({
        cache_control,
        messages: [{ role: 'user', content: 'hello' }],
      })
    );

    expect(parsed).toBeNull();
  });

  test('translates valid top-level cache_control into stable provider breakpoints', async () => {
    const buildRequest = async (prompt: string) => {
      const parsed = await readIsolatedInferenceBody(
        isolatedMessagesRequest({
          system: [{ type: 'text', text: 'Stable system prefix' }],
          tools: [
            {
              name: 'read_file',
              description: 'Read a file',
              input_schema: { type: 'object' },
            },
          ],
          cache_control: { type: 'ephemeral', ttl: '1h' },
          messages: [
            { role: 'assistant', content: 'warmup' },
            { role: 'user', content: prompt },
          ],
        })
      );
      expect(parsed).not.toBeNull();
      const request = {
        kind: 'messages',
        body: parsed,
      } as unknown as Extract<GatewayRequest, { kind: 'messages' }>;
      addCacheBreakpoints(request);
      return request;
    };

    const first = await buildRequest('first turn');
    const second = await buildRequest('second turn');
    const stablePrefix = (request: Extract<GatewayRequest, { kind: 'messages' }>) => {
      const { messages: _messages, ...stable } = request.body;
      return JSON.stringify(stable);
    };

    expect(stablePrefix(first)).toBe(stablePrefix(second));
    expect(first.body).not.toHaveProperty('cache_control');
    expect(first.body.system).toEqual([
      {
        type: 'text',
        text: 'Stable system prefix',
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
    ]);
    const lastMessage = first.body.messages.at(-1);
    expect(lastMessage?.content).toEqual([
      { type: 'text', text: 'first turn', cache_control: { type: 'ephemeral', ttl: '1h' } },
    ]);
    expect(second.body.messages.at(-1)?.content).toEqual([
      { type: 'text', text: 'second turn', cache_control: { type: 'ephemeral', ttl: '1h' } },
    ]);
  });
});
