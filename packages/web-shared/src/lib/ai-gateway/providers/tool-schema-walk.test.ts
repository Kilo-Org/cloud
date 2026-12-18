import { describe, expect, test } from '@jest/globals';
import {
  appendToolSchemaConstraints,
  clearRewrittenToolSchemaStrict,
  forEachToolSchema,
} from './tool-schema-walk';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

function malformedRequest(kind: GatewayRequest['kind']): GatewayRequest {
  return {
    kind,
    body: {
      model: 'test-model',
      tools: [null, 'not-an-object', { type: 'function' }, { type: 'function', function: null }],
    },
  } as unknown as GatewayRequest;
}

describe('tool schema walks', () => {
  test.each([
    ['chat_completions', []],
    [
      'responses',
      [
        [undefined, undefined, undefined],
        [undefined, undefined, undefined],
      ],
    ],
    ['messages', []],
    ['generate_content', []],
  ] as const)(
    'skip malformed tools and chat completions tools without a function object in %s',
    (kind, expectedVisits) => {
      const request = malformedRequest(kind);
      const visits: unknown[] = [];

      expect(() => forEachToolSchema(request, (...args) => visits.push(args))).not.toThrow();
      expect(visits).toEqual(expectedVisits);
    }
  );

  test('skip malformed tools and chat completions tools without a function object when appending', () => {
    const request = malformedRequest('chat_completions');

    expect(() => appendToolSchemaConstraints(request, () => 'constraint')).not.toThrow();
  });

  test('skip malformed tools and chat completions tools without a function object when clearing strict', () => {
    const request = malformedRequest('chat_completions');

    expect(() => clearRewrittenToolSchemaStrict(request, () => true)).not.toThrow();
  });

  test.each(['chat_completions', 'responses', 'messages', 'generate_content'] as const)(
    'skip a non-array tools field in %s',
    kind => {
      const request = {
        kind,
        body: { model: 'test-model', tools: { type: 'function' } },
      } as unknown as GatewayRequest;
      const visits: unknown[] = [];

      expect(() => forEachToolSchema(request, (...args) => visits.push(args))).not.toThrow();
      expect(() => appendToolSchemaConstraints(request, () => 'constraint')).not.toThrow();
      expect(() => clearRewrittenToolSchemaStrict(request, () => true)).not.toThrow();
      expect(visits).toEqual([]);
    }
  );

  test('skip malformed generate_content tools and declarations', () => {
    const request = {
      kind: 'generate_content',
      body: {
        model: 'test-model',
        tools: [null, { functionDeclarations: [null, 'bad', { name: 'f', parameters: {} }] }],
      },
    } as unknown as GatewayRequest;
    const visits: unknown[] = [];

    expect(() => forEachToolSchema(request, (...args) => visits.push(args))).not.toThrow();
    expect(visits).toEqual([['f', {}, undefined]]);
    expect(() => appendToolSchemaConstraints(request, () => 'constraint')).not.toThrow();
    expect(() => clearRewrittenToolSchemaStrict(request, () => true)).not.toThrow();
    if (request.kind !== 'generate_content') return;
    expect(request.body.tools?.[1]?.functionDeclarations?.[2]?.description).toBe('constraint');
  });
});
