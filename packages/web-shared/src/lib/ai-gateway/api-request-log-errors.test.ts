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

function sse(events: Record<string, unknown>[]) {
  return events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
}

const weatherSchema = {
  type: 'object',
  properties: { city: { type: 'string' } },
  required: ['city'],
};

describe('detectToolCallArgumentErrors across provider accumulators', () => {
  test('validates responses function calls when each item completes', () => {
    const responsesRequest = {
      kind: 'responses',
      body: {
        model: 'm',
        input: 'hi',
        tools: [{ type: 'function', name: 'get_weather', parameters: weatherSchema }],
      },
    } as unknown as GatewayRequest;

    expect(
      detectToolCallArgumentErrors(
        sse([
          {
            type: 'response.output_item.done',
            item: {
              type: 'function_call',
              call_id: 'call-1',
              name: 'get_weather',
              arguments: JSON.stringify({ city: 7 }),
            },
          },
          {
            type: 'response.output_item.done',
            item: {
              type: 'function_call',
              call_id: 'call-2',
              name: 'delete_everything',
              arguments: '{}',
            },
          },
        ]),
        responsesRequest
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

  test('validates messages tool_use input assembled across stream deltas', () => {
    const messagesRequest = {
      kind: 'messages',
      body: {
        model: 'm',
        max_tokens: 1,
        messages: [],
        tools: [{ name: 'get_weather', input_schema: weatherSchema }],
      },
    } as unknown as GatewayRequest;

    expect(
      detectToolCallArgumentErrors(
        sse([
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'call-1', name: 'get_weather', input: {} },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"city":7}' },
          },
        ]),
        messagesRequest
      )
    ).toEqual({
      invalid_tool_call_arguments: [
        expect.objectContaining({
          tool_call_id: 'call-1',
          tool_name: 'get_weather',
          kind: 'schema_mismatch',
        }),
      ],
    });
  });

  test('validates chat completions tool calls buffered until finalize', () => {
    const chatRequest = {
      kind: 'chat_completions',
      body: {
        model: 'm',
        messages: [],
        tools: [
          {
            type: 'function',
            function: { name: 'get_weather', parameters: weatherSchema },
          },
        ],
      },
    } as unknown as GatewayRequest;

    expect(
      detectToolCallArgumentErrors(
        sse([
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call-1',
                      function: { name: 'get_weather', arguments: '{"ci' },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: 'ty":7}' } }],
                },
              },
            ],
          },
        ]),
        chatRequest
      )
    ).toEqual({
      invalid_tool_call_arguments: [
        expect.objectContaining({
          tool_call_id: 'call-1',
          tool_name: 'get_weather',
          kind: 'schema_mismatch',
        }),
      ],
    });
  });
});

describe('detectToolCallArgumentErrors JSON Schema regex sanitization', () => {
  const call = (args: unknown) => stream({ id: 'call-1', name: 'get_weather', args });

  test('ignores client pattern regexes instead of rejecting arguments on them', () => {
    invalidateCompiledToolSchemaCache();
    const schema = {
      type: 'object',
      properties: { value: { type: 'string', pattern: '^a+$' } },
      required: ['value'],
    };

    expect(
      detectToolCallArgumentErrors(call({ value: 'bbb' }), requestWithSchema(schema))
    ).toBeNull();
    expect(detectToolCallArgumentErrors(call({ value: 7 }), requestWithSchema(schema))).toEqual({
      invalid_tool_call_arguments: [
        expect.objectContaining({ tool_name: 'get_weather', kind: 'schema_mismatch' }),
      ],
    });
  });

  test('drops patternProperties and additionalProperties together', () => {
    invalidateCompiledToolSchemaCache();
    const schema = {
      type: 'object',
      patternProperties: { '^x_': { type: 'string' } },
      additionalProperties: false,
    };

    expect(detectToolCallArgumentErrors(call({ y: 1 }), requestWithSchema(schema))).toBeNull();
  });

  test('skips validation for regex keywords in non-monotonic not contexts', () => {
    invalidateCompiledToolSchemaCache();
    const schema = {
      type: 'object',
      properties: { value: { type: 'string' } },
      not: { properties: { value: { pattern: '^a+$' } } },
    };

    expect(
      detectToolCallArgumentErrors(call({ value: 'aaa' }), requestWithSchema(schema))
    ).toBeNull();
    expect(detectToolCallArgumentErrors(call({ value: 7 }), requestWithSchema(schema))).toBeNull();
  });

  test('skips validation when a root $ref is used inside a non-monotonic context', () => {
    invalidateCompiledToolSchemaCache();
    const schema = {
      type: 'object',
      properties: { a: { type: 'string', pattern: '^foo$' }, b: { not: { $ref: '#' } } },
    };

    expect(
      detectToolCallArgumentErrors(call({ a: 'foo', b: { a: 'bar' } }), requestWithSchema(schema))
    ).toBeNull();
    expect(
      detectToolCallArgumentErrors(call({ a: 7, b: { a: 'bar' } }), requestWithSchema(schema))
    ).toBeNull();
  });

  test('skips validation for risky reference constructs with regex keywords', () => {
    invalidateCompiledToolSchemaCache();
    const schema = {
      type: 'object',
      $anchor: 'tool',
      properties: { value: { type: 'string', pattern: '^a+$' } },
    };

    expect(
      detectToolCallArgumentErrors(call({ value: 'bbb' }), requestWithSchema(schema))
    ).toBeNull();
    expect(detectToolCallArgumentErrors(call({ value: 7 }), requestWithSchema(schema))).toBeNull();
  });

  test.each([
    [
      'non-standard ref to a default annotation',
      {
        type: 'object',
        properties: { value: { $ref: '#/default' } },
        default: { type: 'string', pattern: '^a+$' },
      },
    ],
    [
      'percent-encoded ref segments',
      {
        type: 'object',
        $defs: { a: { default: { type: 'string', pattern: '^a+$' } } },
        properties: { value: { $ref: '#/$defs/a%2Fdefault' } },
      },
    ],
    [
      'array-valued $defs indexed by ref',
      {
        type: 'object',
        $defs: [{ type: 'string', pattern: '^a+$' }],
        properties: { value: { $ref: '#/$defs/0' } },
      },
    ],
  ])('skips validation for %s pointing at regex keywords', (_name, schema) => {
    invalidateCompiledToolSchemaCache();
    expect(
      detectToolCallArgumentErrors(call({ value: 'bbb' }), requestWithSchema(schema))
    ).toBeNull();
    expect(detectToolCallArgumentErrors(call({ value: 7 }), requestWithSchema(schema))).toBeNull();
  });

  test('preserves tool parameters literally named pattern and patternProperties', () => {
    invalidateCompiledToolSchemaCache();
    const schema = {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        patternProperties: { type: 'number' },
      },
      required: ['pattern'],
    };

    expect(
      detectToolCallArgumentErrors(
        call({ pattern: 'ok', patternProperties: 1 }),
        requestWithSchema(schema)
      )
    ).toBeNull();
    expect(detectToolCallArgumentErrors(call({ pattern: 7 }), requestWithSchema(schema))).toEqual({
      invalid_tool_call_arguments: [
        expect.objectContaining({ tool_name: 'get_weather', kind: 'schema_mismatch' }),
      ],
    });
  });

  test('does not mutate the caller-supplied schema', () => {
    invalidateCompiledToolSchemaCache();
    const schema = {
      type: 'object',
      properties: { value: { type: 'string', pattern: '^a+$' } },
      patternProperties: { '^x_': { type: 'string' } },
      additionalProperties: false,
    };
    const snapshot = JSON.parse(JSON.stringify(schema));

    detectToolCallArgumentErrors(call({ value: 'aaa' }), requestWithSchema(schema));

    expect(schema).toEqual(snapshot);
  });

  test('skips validation for pattern hidden behind an own __proto__ schema key', () => {
    invalidateCompiledToolSchemaCache();
    const schema = JSON.parse(
      '{"type":"object","properties":{"value":{"type":"string","__proto__":{"pattern":"^(a+)+$"}}}}'
    );

    expect(
      detectToolCallArgumentErrors(call({ value: 'b' }), requestWithSchema(schema))
    ).toBeNull();
    expect(detectToolCallArgumentErrors(call({ value: 7 }), requestWithSchema(schema))).toBeNull();
  });

  test('skips validation for patternProperties hidden behind an own __proto__ schema key', () => {
    invalidateCompiledToolSchemaCache();
    const schema = JSON.parse(
      '{"type":"object","__proto__":{"patternProperties":{"^(a+)+$":{"type":"string"}}}}'
    );

    expect(detectToolCallArgumentErrors(call({ a: 1 }), requestWithSchema(schema))).toBeNull();
    expect(detectToolCallArgumentErrors(call({ b: 1 }), requestWithSchema(schema))).toBeNull();
  });
});
