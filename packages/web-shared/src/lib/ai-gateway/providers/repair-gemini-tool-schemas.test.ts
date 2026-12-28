jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal', () => {
  const actual = jest.requireActual<typeof jsonSchemaTraversal>(
    '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal'
  );
  return {
    ...actual,
    forEachChildSchema: jest.fn(actual.forEachChildSchema),
  };
});

import { describe, expect, it } from '@jest/globals';
import * as jsonSchemaTraversal from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import {
  repairGeminiJsonSchema,
  repairGeminiToolSchemas,
} from '@kilocode/web-shared/lib/ai-gateway/providers/repair-gemini-tool-schemas';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

const forEachChildSchemaMock = jsonSchemaTraversal.forEachChildSchema as jest.MockedFunction<
  typeof jsonSchemaTraversal.forEachChildSchema
>;

function repaired(property: unknown) {
  const schema = { type: 'object', properties: { value: property } };
  repairGeminiJsonSchema(schema);
  return schema.properties.value;
}

// Keys beside an anyOf other than the ones Gemini allows, anywhere in the schema.
function offenders(node: unknown, path: string[] = []): string[] {
  if (node === null || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap((item, i) => offenders(item, [...path, String(i)]));
  const own =
    'anyOf' in node
      ? Object.keys(node).filter(key => !['anyOf', 'nullable', 'description'].includes(key))
      : [];
  return [
    ...own.map(key => [...path, key].join('.')),
    ...Object.entries(node).flatMap(([key, value]) => offenders(value, [...path, key])),
  ];
}

describe('repairGeminiJsonSchema', () => {
  describe('Kilo CLI type array output', () => {
    it('repairs a nullable string enum', () => {
      expect(
        repaired({
          anyOf: [{ type: 'string' }],
          nullable: true,
          enum: ['left', 'center', 'right', 'null'],
          description: 'Alignment; null clears it.',
        })
      ).toEqual({
        anyOf: [{ type: 'string', enum: ['left', 'center', 'right'] }, { type: 'null' }],
        description: 'Alignment; null clears it.',
      });
    });

    it('turns a nullable integer enum the CLI stringified into a string enum', () => {
      expect(
        repaired({ anyOf: [{ type: 'integer' }], nullable: true, enum: ['1', '2', '3', 'null'] })
      ).toEqual({ anyOf: [{ type: 'string', enum: ['1', '2', '3'] }, { type: 'null' }] });
    });

    it('merges a mixed enum the CLI stringified into one string branch', () => {
      expect(
        repaired({
          anyOf: [{ type: 'string' }, { type: 'number' }],
          nullable: true,
          enum: ['auto', '0', '1', 'null'],
          pattern: '^[a-z]+$',
          description: 'mixed value',
        })
      ).toEqual({
        anyOf: [
          { type: 'string', enum: ['auto', '0', '1'], pattern: '^[a-z]+$' },
          { type: 'null' },
        ],
        description: 'mixed value',
      });
    });

    it('moves type-specific keywords into the matching branches', () => {
      expect(
        repaired({
          anyOf: [{ type: 'string' }, { type: 'integer' }],
          format: 'date-time',
          pattern: '^r[0-9]+$',
          minLength: 2,
          minimum: 1,
          title: 'Revision',
        })
      ).toEqual({
        anyOf: [
          {
            type: 'string',
            format: 'date-time',
            pattern: '^r[0-9]+$',
            minLength: 2,
            title: 'Revision',
          },
          { type: 'integer', format: 'date-time', minimum: 1, title: 'Revision' },
        ],
      });
    });

    it('moves object and array keywords into their branches', () => {
      expect(
        repaired({
          anyOf: [{ type: 'object' }, { type: 'array' }],
          nullable: true,
          properties: { id: { type: 'string' } },
          required: ['id'],
          items: { type: 'string' },
        })
      ).toEqual({
        anyOf: [
          { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          { type: 'array', items: { type: 'string' } },
          { type: 'null' },
        ],
      });
    });
  });

  it('keeps only a null branch when null was the only enum value', () => {
    expect(repaired({ anyOf: [{ type: 'string' }], nullable: true, enum: ['null'] })).toEqual({
      anyOf: [{ type: 'null' }],
    });
  });

  it('drops branches a const cannot match', () => {
    expect(repaired({ anyOf: [{ type: 'string' }, { type: 'integer' }], const: 'x' })).toEqual({
      anyOf: [{ type: 'string', const: 'x' }],
    });
  });

  it('restores a nullable boolean enum the CLI stringified', () => {
    expect(
      repaired({ anyOf: [{ type: 'boolean' }], nullable: true, enum: ['true', 'false', 'null'] })
    ).toEqual({ anyOf: [{ type: 'boolean', enum: [true, false] }, { type: 'null' }] });
  });

  it.each([
    [{ anyOf: [{ type: 'string' }], type: 'object' }],
    [{ anyOf: [{ type: 'object', required: ['b'] }], required: ['a'] }],
    [{ anyOf: [{ type: 'string' }, { type: 'integer' }], const: true }],
  ])('leaves %p alone when merging would change what it accepts', property => {
    const expected = structuredClone(property);

    expect(repaired(property)).toEqual(expected);
  });

  it.each([
    [
      {
        anyOf: [{ anyOf: [{ type: 'string' }, { type: 'number' }] }, { type: 'null' }],
        title: 'T',
      },
    ],
    [{ anyOf: [{ $ref: '#/$defs/a' }, { type: 'string' }], title: 'T' }],
    [{ anyOf: [{ type: 'string' }, { type: 'string', minLength: 2 }], title: 'T' }],
    [{ anyOf: [{ type: 'string' }, { type: 'integer' }], not: { const: 'x' } }],
  ])('leaves %p alone when merging would copy a subschema into several branches', property => {
    const expected = structuredClone(property);

    expect(repaired(property)).toEqual(expected);
  });

  it.each([
    [{ anyOf: [{ type: 'a1' }, { type: 'a2' }], enum: ['x', 'y'], title: 'T' }],
    [{ type: ['a1', 'a2'], enum: ['x', 1] }],
  ])('leaves %p alone when a type is not a JSON type', property => {
    const expected = structuredClone(property);

    expect(repaired(property)).toEqual(expected);
  });

  it('leaves a schema wider than the budget untouched', () => {
    const leaf = { anyOf: [{ type: 'string' }], nullable: true, enum: ['a', 'null'] };
    const schema = {
      type: 'object',
      properties: { leaf, wide: { anyOf: Array.from({ length: 100_001 }, () => true) } },
    };
    const expected = structuredClone(schema);

    expect(repairGeminiJsonSchema(schema)).toBe(0);
    expect(schema).toEqual(expected);
  });

  it('leaves a schema deeper than the budget untouched', () => {
    const leaf = { anyOf: [{ type: 'string' }], nullable: true, enum: ['a', 'null'] };
    let deep: Record<string, unknown> = leaf;
    for (let i = 0; i < 70; i++) deep = { type: 'object', properties: { next: deep } };
    const schema = { type: 'object', properties: { root: deep } };
    const expected = structuredClone(schema);

    expect(repairGeminiJsonSchema(schema)).toBe(0);
    expect(schema).toEqual(expected);
  });

  it('leaves the root schema alone', () => {
    const schema = {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'string' } },
      anyOf: [{ required: ['a'] }, { required: ['b'] }],
    };
    const expected = structuredClone(schema);

    expect(repairGeminiJsonSchema(schema)).toBe(0);
    expect(schema).toEqual(expected);
  });

  it('keeps the string "null" in an enum that is not nullable', () => {
    expect(repaired({ anyOf: [{ type: 'string' }], enum: ['a', 'null'] })).toEqual({
      anyOf: [{ type: 'string', enum: ['a', 'null'] }],
    });
  });

  it('copies a default only into branches of its type', () => {
    expect(
      repaired({ anyOf: [{ type: 'string' }, { type: 'integer' }], default: 'x', title: 'T' })
    ).toEqual({
      anyOf: [
        { type: 'string', default: 'x', title: 'T' },
        { type: 'integer', title: 'T' },
      ],
    });
  });

  it('lowers a type array whose enum spans several types', () => {
    expect(
      repaired({
        type: ['string', 'number', 'null'],
        enum: ['auto', 0, 1, null],
        pattern: '^[a-z]+$',
        minimum: 0,
        description: 'mixed value',
      })
    ).toEqual({
      anyOf: [
        { type: 'string', enum: ['auto'], pattern: '^[a-z]+$' },
        { type: 'number', enum: [0, 1], minimum: 0 },
        { type: 'null' },
      ],
      description: 'mixed value',
    });
  });

  it('adds a null branch only when null is an enum value', () => {
    expect(repaired({ type: ['string', 'integer', 'null'], enum: ['a', 1] })).toEqual({
      anyOf: [
        { type: 'string', enum: ['a'] },
        { type: 'integer', enum: [1] },
      ],
    });
  });

  it.each([
    [{ type: ['string', 'null'], enum: ['left', 'center', null] }],
    [{ type: ['integer', 'number'], enum: [1, 2] }],
    [{ type: ['string', 'number'], enum: ['a', 'b'] }],
    [{ type: ['string', 'integer'], pattern: '^r[0-9]+$', minimum: 1 }],
    [{ anyOf: [{ type: 'string' }, { type: 'null' }], nullable: true, description: 'd' }],
    [{ type: 'string', enum: ['a'] }],
  ])('leaves schema %p that Gemini accepts alone', property => {
    const expected = structuredClone(property);

    expect(repaired(property)).toEqual(expected);
  });

  it('repairs nested schemas and leaves no keys beside anyOf', () => {
    const schema = {
      type: 'object',
      properties: {
        operations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              attrs: {
                anyOf: [{ type: 'object' }],
                nullable: true,
                properties: {
                  align: { anyOf: [{ type: 'string' }], nullable: true, enum: ['left', 'null'] },
                },
              },
            },
          },
        },
      },
      $defs: { level: { anyOf: [{ type: 'integer' }], enum: ['1'] } },
    };

    expect(repairGeminiJsonSchema(schema)).toBe(3);
    expect(offenders(schema)).toEqual([]);
    expect(schema.properties.operations.items.properties.attrs).toEqual({
      anyOf: [
        {
          type: 'object',
          properties: {
            align: { anyOf: [{ type: 'string', enum: ['left'] }, { type: 'null' }] },
          },
        },
        { type: 'null' },
      ],
    });
  });

  it('ignores anyOf-shaped data', () => {
    const schema = {
      type: 'object',
      default: { anyOf: [], enum: ['a'] },
      properties: { anyOf: { type: 'string' } },
    };
    const expected = structuredClone(schema);

    expect(repairGeminiJsonSchema(schema)).toBe(0);
    expect(schema).toEqual(expected);
  });

  it.each([
    [{ type: 'array' }, { type: 'array', items: {} }],
    [
      { type: 'array', items: { type: 'array' } },
      { type: 'array', items: { type: 'array', items: {} } },
    ],
    [
      { type: 'array', prefixItems: [{ type: 'string' }] },
      { type: 'array', prefixItems: [{ type: 'string' }], items: {} },
    ],
    [{ type: ['array', 'null'] }, { type: ['array', 'null'], items: {} }],
    [
      { anyOf: [{ type: 'array' }, { type: 'string' }] },
      { anyOf: [{ type: 'array', items: {} }, { type: 'string' }] },
    ],
  ])('adds the empty items schema to array schema %j', (schema, expected) => {
    expect(repaired(schema)).toEqual(expected);
  });

  // Kilo CLI before Kilo-Org/kilocode#16540 sends these for typed arrays beside a combiner.
  it.each([
    [
      { type: 'array', anyOf: [{ minItems: 1 }, { maxItems: 3 }] },
      {
        anyOf: [
          { type: 'array', minItems: 1, items: {} },
          { type: 'array', maxItems: 3, items: {} },
        ],
      },
    ],
    [
      {
        type: 'array',
        oneOf: [{ items: { type: 'integer' } }, { maxItems: 2 }],
        nullable: true,
        description: 'ids',
      },
      {
        type: 'array',
        items: {},
        oneOf: [{ items: { type: 'integer' } }, { maxItems: 2 }],
        nullable: true,
        description: 'ids',
      },
    ],
    [
      {
        anyOf: [
          { type: 'array', anyOf: [{ minLength: 1 }, { minItems: 1 }] },
          { type: 'string', anyOf: [{ minLength: 1 }, { minItems: 1 }] },
        ],
      },
      {
        anyOf: [
          {
            anyOf: [
              { type: 'array', minLength: 1, items: {} },
              { type: 'array', minItems: 1, items: {} },
            ],
          },
          {
            anyOf: [
              { type: 'string', minLength: 1 },
              { type: 'string', minItems: 1 },
            ],
          },
        ],
      },
    ],
  ])('repairs a typed array beside a combiner %j', (schema, expected) => {
    expect(repaired(schema)).toEqual(expected);
  });

  describe('typed node beside anyOf', () => {
    it('copies the object keywords into every branch', () => {
      const properties = { a: { type: 'string' }, b: { type: 'string' } };

      expect(
        repaired({
          type: 'object',
          description: 'one of a or b',
          properties,
          anyOf: [{ required: ['a'] }, { required: ['b'] }],
        })
      ).toEqual({
        anyOf: [
          { type: 'object', properties, required: ['a'] },
          { type: 'object', properties, required: ['b'] },
        ],
        description: 'one of a or b',
      });
    });

    it('does not share copied subschemas between branches', () => {
      const result = repaired({
        type: 'array',
        items: { type: 'string' },
        anyOf: [{ minItems: 1 }, { maxItems: 3 }],
      }) as { anyOf: { items: unknown }[] };

      expect(result.anyOf[0].items).toEqual({ type: 'string' });
      expect(result.anyOf[0].items).not.toBe(result.anyOf[1].items);
    });

    it('keeps a declared items schema and a branch key equal to the copied one', () => {
      expect(
        repaired({
          type: 'array',
          items: { type: 'integer' },
          anyOf: [{ items: { type: 'integer' }, minItems: 1 }, { maxItems: 2 }],
        })
      ).toEqual({
        anyOf: [
          { type: 'array', items: { type: 'integer' }, minItems: 1 },
          { type: 'array', items: { type: 'integer' }, maxItems: 2 },
        ],
      });
    });

    it('keeps nullable beside the anyOf', () => {
      expect(
        repaired({ type: 'string', nullable: true, anyOf: [{ enum: ['a'] }, { enum: ['b'] }] })
      ).toEqual({
        anyOf: [
          { type: 'string', enum: ['a'] },
          { type: 'string', enum: ['b'] },
        ],
        nullable: true,
      });
    });

    it('spreads a nested typed anyOf', () => {
      expect(
        repaired({
          type: 'array',
          anyOf: [{ type: 'array', anyOf: [{ minItems: 1 }, { maxItems: 2 }] }, { maxItems: 5 }],
        })
      ).toEqual({
        anyOf: [
          {
            anyOf: [
              { type: 'array', minItems: 1, items: {} },
              { type: 'array', maxItems: 2, items: {} },
            ],
          },
          { type: 'array', maxItems: 5, items: {} },
        ],
      });
    });

    it('spreads into a branch with its own untyped anyOf', () => {
      const properties = { a: { type: 'string' } };

      expect(
        repaired({
          type: 'object',
          properties,
          anyOf: [{ anyOf: [{ required: ['a'] }, { minProperties: 1 }] }, { maxProperties: 0 }],
        })
      ).toEqual({
        anyOf: [
          {
            anyOf: [
              { type: 'object', properties, required: ['a'] },
              { type: 'object', properties, minProperties: 1 },
            ],
          },
          { type: 'object', properties, maxProperties: 0 },
        ],
      });
    });

    it.each([
      [{ type: 'string', anyOf: [{ type: 'integer' }, { minLength: 1 }] }],
      [
        {
          type: 'array',
          items: { type: 'string' },
          anyOf: [{ items: { type: 'integer' } }, { maxItems: 2 }],
        },
      ],
      [{ type: 'string', anyOf: [{ minLength: 1 }, true] }],
      [{ type: 'string', anyOf: [{ minLength: 1, nullable: true }, { maxLength: 3 }] }],
    ])('leaves %j alone when merging would change what it accepts', property => {
      const expected = structuredClone(property);

      expect(repaired(property)).toEqual(expected);
    });

    it('leaves a node alone when its copies would exceed the copy budget', () => {
      const property = {
        type: 'string',
        enum: Array.from({ length: 20_000 }, (_, i) => `value-${i}`),
        anyOf: Array.from({ length: 2_000 }, () => ({})),
      };
      const expected = structuredClone(property);

      expect(repaired(property)).toEqual(expected);
    });
  });

  it('keeps the added items schema on the array branch of a lowered type array', () => {
    expect(repaired({ type: ['array', 'string'], enum: ['a', ['b']] })).toEqual({
      anyOf: [
        { type: 'array', enum: [['b']], items: {} },
        { type: 'string', enum: ['a'] },
      ],
    });
  });

  it.each([
    [{ type: 'array', items: { type: 'string' } }],
    [{ type: 'array', items: false }],
    [{ type: 'object', properties: { items: { type: 'string' } } }],
  ])('leaves array schema %j with items unchanged', schema => {
    const expected = structuredClone(schema);

    expect(repaired(schema)).toEqual(expected);
  });

  it.each([null, 'string', 42, []])('ignores non-object schema %p', schema => {
    expect(repairGeminiJsonSchema(schema)).toBe(0);
  });

  it('walks a clean schema once', () => {
    const schema = {
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: { type: 'array', items: { type: 'number' } },
        c: { type: ['string', 'null'], enum: ['a', null] },
      },
    };
    forEachChildSchemaMock.mockClear();
    expect(repairGeminiJsonSchema(schema)).toBe(0);
    expect(forEachChildSchemaMock).toHaveBeenCalledTimes(5);
  });

  it('walks a missing-items-only schema once', () => {
    const schema = {
      type: 'object',
      properties: {
        a: { type: 'array' },
        b: { type: 'object', properties: { inner: { type: 'array' } } },
      },
    };
    forEachChildSchemaMock.mockClear();
    expect(repairGeminiJsonSchema(schema)).toBe(2);
    expect(forEachChildSchemaMock).toHaveBeenCalledTimes(4);
  });

  it('only re-checks missing items inside rewritten subtrees', () => {
    const clean = { type: 'object', properties: {} } as Record<string, unknown>;
    for (let i = 0; i < 10; i++) {
      (clean.properties as Record<string, unknown>)[`p${i}`] = { type: 'string' };
    }
    const schema = {
      type: 'object',
      properties: {
        clean,
        broken: {
          type: 'array',
          anyOf: [{ minItems: 1 }, { maxItems: 2 }],
        },
      },
    };
    forEachChildSchemaMock.mockClear();
    expect(repairGeminiJsonSchema(schema)).toBe(3);
    // 15 nodes are collected once, then only the rewritten node and its two
    // new branches are swept for missing items.
    expect(forEachChildSchemaMock).toHaveBeenCalledTimes(18);
  });

  it('does not mutate or count descendants dropped by a structural rewrite', () => {
    const droppedArray = { type: 'array' };
    const droppedBranch = { type: 'integer', allOf: [droppedArray] };
    const schema = {
      type: 'object',
      properties: {
        value: {
          anyOf: [{ type: 'string' }, droppedBranch],
          const: 'x',
        },
      },
    };
    expect(repairGeminiJsonSchema(schema)).toBe(1);
    expect(schema.properties.value).toEqual({ anyOf: [{ type: 'string', const: 'x' }] });
    expect(droppedArray).toEqual({ type: 'array' });
  });

  it('compares equal subschemas structurally without serializing or cloning', () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const cloneSpy = jest.spyOn(globalThis, 'structuredClone');
    let result: unknown = null;
    let repairs = 0;
    try {
      result = repaired({
        type: 'array',
        items: { a: 1, b: 2 },
        anyOf: [{ items: { b: 2, a: 1 } }],
      });
      repairs = repairGeminiJsonSchema({ type: 'object', properties: { x: { type: 'array' } } });
      expect(stringifySpy).not.toHaveBeenCalled();
      expect(cloneSpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
      cloneSpy.mockRestore();
    }
    expect(result).toEqual({ anyOf: [{ type: 'array', items: { b: 2, a: 1 } }] });
    expect(repairs).toBe(1);
  });

  it('copies a __proto__ sibling safely without prototype mutation', () => {
    const node = JSON.parse(
      '{"type":"object","properties":{"a":{"type":"string"}},"anyOf":[{"required":["a"]},{"required":["b"]}],"__proto__":{"polluted":true}}'
    );
    const result = repaired(node) as { anyOf: Record<string, unknown>[] };

    expect(Object.prototype).not.toHaveProperty('polluted');
    expect(Object.getPrototypeOf(result.anyOf[0])).toBe(Object.prototype);
    expect(Object.hasOwn(result.anyOf[0], '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(result.anyOf[0], '__proto__')?.value).toEqual({
      polluted: true,
    });
    expect(result.anyOf[0].properties).not.toBe(result.anyOf[1].properties);
  });
});

describe('repairGeminiToolSchemas', () => {
  const brokenSchema = () => ({
    type: 'object' as const,
    properties: { align: { anyOf: [{ type: 'string' }], nullable: true, enum: ['left', 'null'] } },
  });
  const repairedSchema = {
    type: 'object',
    properties: { align: { anyOf: [{ type: 'string', enum: ['left'] }, { type: 'null' }] } },
  };

  it('repairs chat completions function tools', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'google/gemini-3.7-flash',
        messages: [{ role: 'user', content: 'hello' }],
        tools: [{ type: 'function', function: { name: 'f', parameters: brokenSchema() } }],
      },
    };

    repairGeminiToolSchemas(request);

    const tool = request.body.tools?.[0];
    expect(tool?.type === 'function' && tool.function.parameters).toEqual(repairedSchema);
  });

  it('repairs Responses function tools', () => {
    const request: GatewayRequest = {
      kind: 'responses',
      body: {
        model: 'google/gemini-3.7-flash',
        input: 'hello',
        tools: [{ type: 'function', name: 'f', strict: false, parameters: brokenSchema() }],
      },
    };

    repairGeminiToolSchemas(request);

    const tool = request.body.tools?.[0];
    expect(tool?.type === 'function' && tool.parameters).toEqual(repairedSchema);
  });

  it('repairs Messages tools', () => {
    const request: GatewayRequest = {
      kind: 'messages',
      body: {
        model: 'google/gemini-3.7-flash',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'hello' }],
        tools: [{ name: 'f', input_schema: brokenSchema() }],
      },
    };

    repairGeminiToolSchemas(request);

    const tool = request.body.tools?.[0];
    expect(tool && 'input_schema' in tool && tool.input_schema).toEqual(repairedSchema);
  });

  it('shares the spread copy budget across tool schemas', () => {
    const payload = 'x'.repeat(300_000);
    const spreadNode = () => ({
      type: 'object',
      properties: { payload: { type: 'string', const: payload } },
      anyOf: [{ required: ['a'] }, { required: ['b'] }],
    });
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'google/gemini-3.7-flash',
        messages: [{ role: 'user', content: 'hello' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'first',
              parameters: { type: 'object', properties: { spread: spreadNode() } },
            },
          },
          {
            type: 'function',
            function: {
              name: 'second',
              parameters: {
                type: 'object',
                properties: {
                  spread: spreadNode(),
                  mixed: { type: ['string', 'integer'], enum: ['a', 1] },
                  arr: { type: 'array' },
                },
              },
            },
          },
        ],
      },
    };

    repairGeminiToolSchemas(request);

    const first = request.body.tools?.[0];
    const second = request.body.tools?.[1];
    const firstParams =
      first?.type === 'function' && first.function.parameters
        ? (first.function.parameters as { properties: Record<string, Record<string, unknown>> })
        : undefined;
    const secondParams =
      second?.type === 'function' && second.function.parameters
        ? (second.function.parameters as { properties: Record<string, Record<string, unknown>> })
        : undefined;

    const firstSpread = firstParams?.properties.spread as {
      anyOf: Record<string, unknown>[];
    };
    expect(firstSpread.anyOf).toEqual([
      {
        type: 'object',
        properties: { payload: { type: 'string', const: payload } },
        required: ['a'],
      },
      {
        type: 'object',
        properties: { payload: { type: 'string', const: payload } },
        required: ['b'],
      },
    ]);

    const secondSpread = secondParams?.properties.spread as {
      properties: unknown;
      anyOf: unknown;
    };
    expect(secondSpread.properties).toEqual({
      payload: { type: 'string', const: payload },
    });
    expect(secondSpread.anyOf).toEqual([{ required: ['a'] }, { required: ['b'] }]);
    expect(secondParams?.properties.mixed).toEqual({
      anyOf: [
        { type: 'string', enum: ['a'] },
        { type: 'integer', enum: [1] },
      ],
    });
    expect(secondParams?.properties.arr).toEqual({ type: 'array', items: {} });
  });
});
