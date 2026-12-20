import { describe, expect, test } from '@jest/globals';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  detectToolCallArgumentErrors,
  invalidateCompiledToolSchemaCache,
} from './api-request-log-errors';

const request: GatewayRequest = {
  kind: 'generate_content',
  body: {
    model: 'm',
    contents: [],
    tools: [
      {
        functionDeclarations: [
          {
            name: 'get_weather',
            parametersJsonSchema: {
              type: 'object',
              properties: { city: { type: 'string' } },
              required: ['city'],
            },
          },
          { name: 'legacy', parameters: {} },
        ],
      },
    ],
  },
};

function stream(...functionCalls: Record<string, unknown>[]) {
  return functionCalls
    .map(
      functionCall =>
        `data: ${JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }, { functionCall }] } }],
        })}\n\n`
    )
    .join('');
}

function countingSchema(schema: object) {
  let reads = 0;
  const tracked = new Proxy(schema, {
    get(target, property, receiver) {
      reads += 1;
      return Reflect.get(target, property, receiver);
    },
    has(target, property) {
      reads += 1;
      return Reflect.has(target, property);
    },
    ownKeys(target) {
      reads += 1;
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(target, property) {
      reads += 1;
      return Reflect.getOwnPropertyDescriptor(target, property);
    },
  });
  return { schema: tracked, reads: () => reads };
}

function requestWithSchema(schema: object): GatewayRequest {
  return {
    kind: 'generate_content',
    body: {
      model: 'm',
      contents: [],
      tools: [
        {
          functionDeclarations: [{ name: 'get_weather', parametersJsonSchema: schema }],
        },
      ],
    },
  } as unknown as GatewayRequest;
}

describe('detectToolCallArgumentErrors tool schema cache', () => {
  test('compiles a shared tool schema once across repeated tool calls', () => {
    invalidateCompiledToolSchemaCache();
    const { schema, reads } = countingSchema({
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    });

    expect(
      detectToolCallArgumentErrors(
        stream({ id: 'call-1', name: 'get_weather', args: { city: 'Amsterdam' } }),
        requestWithSchema(schema)
      )
    ).toBeNull();
    const readsAfterFirst = reads();
    expect(readsAfterFirst).toBeGreaterThan(0);

    expect(
      detectToolCallArgumentErrors(
        stream(
          { id: 'call-1', name: 'get_weather', args: { city: 'Amsterdam' } },
          { id: 'call-2', name: 'get_weather', args: { city: 'Paris' } },
          { id: 'call-3', name: 'get_weather', args: { city: 'Berlin' } }
        ),
        requestWithSchema(schema)
      )
    ).toBeNull();
    expect(reads()).toBe(readsAfterFirst);
  });

  test('recompiles after invalidation', () => {
    invalidateCompiledToolSchemaCache();
    const { schema, reads } = countingSchema({
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    });
    const request = requestWithSchema(schema);
    const body = stream({ id: 'call-1', name: 'get_weather', args: { city: 'Amsterdam' } });

    detectToolCallArgumentErrors(body, request);
    const readsBeforeInvalidation = reads();
    invalidateCompiledToolSchemaCache();
    detectToolCallArgumentErrors(body, request);

    expect(reads()).toBeGreaterThan(readsBeforeInvalidation);
  });
});

describe('detectToolCallArgumentErrors for generate_content', () => {
  test('accepts declared calls whose arguments match the JSON Schema', () => {
    expect(
      detectToolCallArgumentErrors(
        stream({ name: 'get_weather', args: { city: 'Amsterdam' } }, { name: 'legacy', args: {} }),
        request
      )
    ).toBeNull();
  });

  test('reports unknown tools and arguments that do not match the schema', () => {
    expect(
      detectToolCallArgumentErrors(
        stream(
          { id: 'call-1', name: 'get_weather', args: { city: 7 } },
          { id: 'call-2', name: 'delete_everything', args: {} }
        ),
        request
      )
    ).toEqual({
      invalid_tool_call_arguments: [
        expect.objectContaining({
          tool_call_id: 'call-1',
          tool_name: 'get_weather',
          kind: 'schema_mismatch',
        }),
        { tool_call_id: 'call-2', tool_name: 'delete_everything', kind: 'unknown_tool' },
      ],
    });
  });

  test('ignores a response that is not a stream', () => {
    expect(detectToolCallArgumentErrors(JSON.stringify({ candidates: [] }), request)).toBeNull();
  });
});
