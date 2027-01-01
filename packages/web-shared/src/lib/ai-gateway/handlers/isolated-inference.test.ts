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

function messagesRequestWithCacheControl(prompt: string, cacheControl: unknown) {
  return new Request('https://example.test/api/v1/isolated/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: ISOLATED_INFERENCE_MODEL,
      max_tokens: 1024,
      system: [{ type: 'text', text: 'Stable system prefix' }],
      tools: [
        {
          name: 'read_file',
          description: 'Read a file',
          input_schema: { type: 'object' },
          cache_control: { type: 'ephemeral', ttl: '1h' },
        },
      ],
      messages: [{ role: 'user', content: prompt }],
      cache_control: cacheControl,
    }),
  });
}

function asMessagesGatewayRequest(body: unknown) {
  return {
    kind: 'messages',
    body,
  } as unknown as Extract<GatewayRequest, { kind: 'messages' }>;
}

describe('readIsolatedInferenceBody top-level cache_control', () => {
  test.each([
    { type: 'ephemeral' },
    { type: 'ephemeral', ttl: '5m' },
    { type: 'ephemeral', ttl: '1h' },
  ])('accepts the standard ephemeral shape %j', async cacheControl => {
    const parsed = await readIsolatedInferenceBody(
      messagesRequestWithCacheControl('hello', cacheControl)
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.cache_control).toEqual(cacheControl);
  });

  test.each([
    [{ type: 'persistent' }],
    [{ type: 'ephemeral', ttl: '2h' }],
    [{ type: 'ephemeral', ttl: 3600 }],
    [{ type: 'ephemeral', unexpected: true }],
    [{}],
    [null],
    ['ephemeral'],
    [['ephemeral']],
  ])('rejects malformed values %j', async cacheControl => {
    const parsed = await readIsolatedInferenceBody(
      messagesRequestWithCacheControl('hello', cacheControl)
    );

    expect(parsed).toBeNull();
  });

  test('moves top-level cache_control to stable system and last-message breakpoints', async () => {
    const cacheControl = { type: 'ephemeral', ttl: '1h' };
    const outgoing = async (prompt: string) => {
      const parsed = await readIsolatedInferenceBody(
        messagesRequestWithCacheControl(prompt, cacheControl)
      );
      expect(parsed).not.toBeNull();
      const request = asMessagesGatewayRequest(parsed);
      addCacheBreakpoints(request);
      return request.body;
    };

    const first = await outgoing('first turn');
    const second = await outgoing('second turn');

    expect(first).not.toHaveProperty('cache_control');
    expect(second).not.toHaveProperty('cache_control');

    const stablePrefix = (body: typeof first) => {
      const serialized = JSON.stringify(body);
      const boundary = serialized.indexOf(',"messages":');
      expect(boundary).toBeGreaterThan(0);
      return serialized.slice(0, boundary);
    };
    expect(stablePrefix(first)).toBe(stablePrefix(second));
    expect(stablePrefix(first)).toContain('"text":"Stable system prefix"');
    expect(stablePrefix(first)).toContain('"cache_control":{"type":"ephemeral","ttl":"1h"}');
    expect(JSON.stringify(first)).not.toBe(JSON.stringify(second));

    const expectedSystem = [
      { type: 'text', text: 'Stable system prefix', cache_control: cacheControl },
    ];
    expect(first.system).toEqual(expectedSystem);
    expect(second.system).toEqual(expectedSystem);

    expect(first.messages.at(-1)?.content).toEqual([
      { type: 'text', text: 'first turn', cache_control: cacheControl },
    ]);
    expect(second.messages.at(-1)?.content).toEqual([
      { type: 'text', text: 'second turn', cache_control: cacheControl },
    ]);

    const expectedToolCacheControl = { type: 'ephemeral', ttl: '1h' };
    expect(first.tools).toHaveLength(1);
    expect(first.tools?.[0]).toHaveProperty('cache_control', expectedToolCacheControl);
    expect(second.tools).toEqual(first.tools);
  });

  test('drops top-level cache_control when system already carries a breakpoint', async () => {
    const systemBreakpoint = { type: 'ephemeral', ttl: '5m' };
    const parsed = await readIsolatedInferenceBody(
      new Request('https://example.test/api/v1/isolated/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: ISOLATED_INFERENCE_MODEL,
          max_tokens: 1024,
          system: [{ type: 'text', text: 'Stable system prefix', cache_control: systemBreakpoint }],
          messages: [{ role: 'user', content: 'hello' }],
          cache_control: { type: 'ephemeral', ttl: '1h' },
        }),
      })
    );

    expect(parsed).not.toBeNull();
    const request = asMessagesGatewayRequest(parsed);
    addCacheBreakpoints(request);

    expect(request.body).not.toHaveProperty('cache_control');
    expect(request.body.system).toEqual([
      { type: 'text', text: 'Stable system prefix', cache_control: systemBreakpoint },
    ]);
    expect(request.body.messages).toEqual([{ role: 'user', content: 'hello' }]);
  });
});

describe('readIsolatedInferenceBody prompt cache fields', () => {
  function promptCacheRequest(prompt: string, fields: Record<string, unknown>) {
    return new Request('https://example.test/api/v1/isolated/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: ISOLATED_INFERENCE_MODEL,
        system: [{ type: 'text', text: 'Stable system prefix' }],
        messages: [{ role: 'user', content: prompt }],
        ...fields,
      }),
    });
  }

  test.each([
    { prompt_cache_key: 'session-derived-cache-key' },
    { prompt_cache_key: 'k'.repeat(64) },
    { prompt_cache_retention: 'in_memory' },
    { prompt_cache_retention: '24h' },
    {
      prompt_cache_key: 'session-derived-cache-key',
      prompt_cache_retention: 'in_memory',
    },
  ])('accepts standard prompt cache fields %j', async fields => {
    const parsed = await readIsolatedInferenceBody(promptCacheRequest('hello', fields));

    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject(fields);
  });

  test.each([
    { prompt_cache_key: '' },
    { prompt_cache_key: 'k'.repeat(65) },
    { prompt_cache_key: 123 },
    { prompt_cache_key: null },
    { prompt_cache_key: ['key'] },
    { prompt_cache_retention: 'in-memory' },
    { prompt_cache_retention: 'persistent' },
    { prompt_cache_retention: '' },
    { prompt_cache_retention: 24 },
    { prompt_cache_retention: null },
  ])('rejects malformed prompt cache fields %j', async fields => {
    const parsed = await readIsolatedInferenceBody(promptCacheRequest('hello', fields));

    expect(parsed).toBeNull();
  });

  test('keeps prompt cache fields in the stable prefix across turns', async () => {
    const fields = {
      prompt_cache_key: 'session-derived-cache-key',
      prompt_cache_retention: '24h',
    };
    const first = await readIsolatedInferenceBody(promptCacheRequest('first turn', fields));
    const second = await readIsolatedInferenceBody(promptCacheRequest('second turn', fields));

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    const stablePrefix = (body: unknown) => {
      const serialized = JSON.stringify(body);
      const boundary = serialized.indexOf(',"messages":');
      expect(boundary).toBeGreaterThan(0);
      return serialized.slice(0, boundary);
    };
    expect(stablePrefix(first)).toBe(stablePrefix(second));
    expect(stablePrefix(first)).toContain('"prompt_cache_key":"session-derived-cache-key"');
    expect(stablePrefix(first)).toContain('"prompt_cache_retention":"24h"');
    expect(first).not.toEqual(second);
  });
});
