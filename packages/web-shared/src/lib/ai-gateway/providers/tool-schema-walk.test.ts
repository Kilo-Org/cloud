import { describe, expect, it } from '@jest/globals';
import {
  appendToolSchemaConstraints,
  clearRewrittenToolSchemaStrict,
  forEachToolSchema,
} from '@kilocode/web-shared/lib/ai-gateway/providers/tool-schema-walk';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

describe('tool schema walkers', () => {
  it('skips malformed chat completions tools and function entries', () => {
    const request = {
      kind: 'chat_completions',
      body: {
        model: 'test-model',
        messages: [],
        tools: [
          null,
          'not-a-tool',
          { type: 'function' },
          { type: 'function', function: null },
          { type: 'function', function: 'not-an-object' },
          { type: 'function', function: { name: 'valid', parameters: { type: 'object' } } },
        ],
      },
    } as unknown as GatewayRequest;

    const visited: string[] = [];
    forEachToolSchema(request, name => visited.push(name));

    expect(visited).toEqual(['valid']);
  });

  it('skips non-array tools and malformed tool entries in every request kind', () => {
    const requests: GatewayRequest[] = [
      {
        kind: 'chat_completions',
        body: { model: 'm', messages: [], tools: 'not-an-array' },
      },
      {
        kind: 'responses',
        body: { model: 'm', input: [], tools: [{ type: 'function', name: 'ok' }, null, 'bad'] },
      },
      {
        kind: 'messages',
        body: { model: 'm', max_tokens: 1, messages: [], tools: { not: 'array' } },
      },
      {
        kind: 'generate_content',
        body: {
          model: 'm',
          contents: [],
          tools: [
            { functionDeclarations: 'not-an-array' },
            { functionDeclarations: [null, { name: 'gemini', parameters: { type: 'object' } }] },
          ],
        },
      },
    ] as unknown as GatewayRequest[];

    expect(() => {
      for (const request of requests) {
        forEachToolSchema(request, () => {});
        appendToolSchemaConstraints(request, () => 'constraint');
        clearRewrittenToolSchemaStrict(request, () => true);
      }
    }).not.toThrow();

    const visited: string[] = [];
    forEachToolSchema(requests[1], name => visited.push(name));
    expect(visited).toEqual(['ok']);
  });

  it('appends constraints to malformed chat tools only when function is an object', () => {
    const request = {
      kind: 'chat_completions',
      body: {
        model: 'test-model',
        messages: [],
        tools: [
          { type: 'function' },
          { type: 'function', function: null },
          { type: 'function', function: { name: 'valid', parameters: { type: 'object' } } },
        ],
      },
    } as unknown as GatewayRequest;

    expect(() => appendToolSchemaConstraints(request, () => 'constraint')).not.toThrow();
  });

  it('clears strict only on well-formed rewritten chat tools', () => {
    const valid = { name: 'valid', parameters: {}, strict: true };
    const request = {
      kind: 'chat_completions',
      body: {
        model: 'test-model',
        messages: [],
        tools: [
          { type: 'function' },
          { type: 'function', function: null },
          { type: 'function', function: valid },
        ],
      },
    } as unknown as GatewayRequest;

    clearRewrittenToolSchemaStrict(request, () => true);

    expect(valid).not.toHaveProperty('strict');
  });

  it('clears rewritten strict flags in the way each request kind expects', () => {
    const responsesTool = { type: 'function', name: 'r', parameters: {}, strict: true };
    const responsesRequest = {
      kind: 'responses',
      body: { model: 'test-model', input: [], tools: [responsesTool] },
    } as unknown as GatewayRequest;

    clearRewrittenToolSchemaStrict(responsesRequest, () => true);

    expect(responsesTool.strict).toBe(false);

    const messagesTool = { name: 'm', input_schema: {}, strict: true };
    const messagesRequest = {
      kind: 'messages',
      body: { model: 'test-model', max_tokens: 1, messages: [], tools: [messagesTool] },
    } as unknown as GatewayRequest;

    clearRewrittenToolSchemaStrict(messagesRequest, () => true);

    expect(messagesTool).not.toHaveProperty('strict');

    const declaration = { name: 'g', parameters: {} };
    const generateContentRequest = {
      kind: 'generate_content',
      body: { model: 'test-model', contents: [], tools: [{ functionDeclarations: [declaration] }] },
    } as unknown as GatewayRequest;
    let rewrittenCount = 0;

    clearRewrittenToolSchemaStrict(generateContentRequest, () => {
      rewrittenCount++;
      return true;
    });

    expect(rewrittenCount).toBe(1);
    expect(declaration).not.toHaveProperty('strict');
  });
});
