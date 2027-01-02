import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  webhookBodySchema,
  invalidateWebhookBodySchemaCache,
  parseStoredWebhookBodySchema,
  unsupportedPatternPaths,
  validateWebhookBody,
  WEBHOOK_BODY_SCHEMA_EXAMPLE,
  WEBHOOK_BODY_SCHEMA_MAX_BYTES,
} from './webhook-body-validation';

const nestedSchema = webhookBodySchema.parse({
  type: 'object',
  properties: {
    event: { type: 'string', enum: ['issue.opened', 'issue.closed'] },
    changes: {
      type: 'array',
      minItems: 1,
      maxItems: 2,
      items: {
        type: 'object',
        properties: { count: { type: 'integer', minimum: 1, maximum: 5 } },
        required: ['count'],
        additionalProperties: false,
      },
    },
  },
  required: ['event', 'changes'],
  additionalProperties: false,
});

describe('webhook body validation', () => {
  it('accepts nested payloads and preserves input and schema values', () => {
    const raw = ' { "event" : "issue.opened", "changes": [{"count":2}] }\n';
    const before = JSON.stringify(nestedSchema);
    expect(validateWebhookBody(nestedSchema, raw)).toEqual({ valid: true });
    expect(raw).toBe(' { "event" : "issue.opened", "changes": [{"count":2}] }\n');
    expect(JSON.stringify(nestedSchema)).toBe(before);
    expect(webhookBodySchema.safeParse(nestedSchema).success).toBe(true);
  });

  it.each([
    '{',
    '{}',
    '{"event":"unknown","changes":[{"count":2}]}',
    '{"event":"issue.closed","changes":[{"count":"2"}]}',
    '{"event":"issue.closed","changes":[{"count":0}]}',
    '{"event":"issue.closed","changes":[{"count":6}]}',
    '{"event":"issue.closed","changes":[]}',
    '{"event":"issue.closed","changes":[{"count":2,"extra":"private-value"}]}',
  ])('rejects invalid JSON, types, ranges, enums and additional properties: %s', raw => {
    const result = validateWebhookBody(nestedSchema, raw);
    expect(result.valid).toBe(false);
    if (result.valid) return;
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues.length).toBeLessThanOrEqual(10);
    expect(JSON.stringify(result.issues)).not.toContain('private-value');
    for (const issue of result.issues) {
      expect(issue.path.length).toBeLessThanOrEqual(256);
      expect(issue.message.length).toBeLessThan(100);
    }
  });

  it('applies enums, const, lengths, unique items and compositions without coercion', () => {
    const schema = webhookBodySchema.parse({
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 2, maxLength: 5 },
        values: { type: 'array', uniqueItems: true, items: { enum: ['a', 'b'] } },
        enabled: { const: true },
        score: { allOf: [{ type: 'number' }, { multipleOf: 2 }], not: { const: 0 } },
        choice: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        alternative: { anyOf: [{ const: 2 }, { const: 'two' }] },
      },
      required: ['name', 'values', 'enabled', 'score', 'choice', 'alternative'],
    });
    const valid = {
      name: 'abc',
      values: ['a', 'b'],
      enabled: true,
      score: 2,
      choice: null,
      alternative: 'two',
    };
    expect(validateWebhookBody(schema, JSON.stringify(valid)).valid).toBe(true);
    for (const change of [
      { name: 'a' },
      { values: ['a', 'a'] },
      { enabled: false },
      { score: 0 },
      { score: '2' },
      { choice: 2 },
      { alternative: false },
    ]) {
      expect(validateWebhookBody(schema, JSON.stringify({ ...valid, ...change })).valid).toBe(
        false
      );
    }
  });

  it.each([
    null,
    [],
    true,
    { type: 'made-up' },
    { properties: { nested: { format: 'email' } } },
    { pattern: '[' },
    { pattern: '\\a' },
    { $ref: 'https://example.com/schema' },
    { $ref: '#' },
    { default: 'secret' },
    { minLength: -1 },
    { multipleOf: 0 },
    { required: 'name' },
    { additionalProperties: 'no' },
  ])('rejects malformed or unsupported schemas: %j', schema => {
    expect(webhookBodySchema.safeParse(schema).success).toBe(false);
  });

  it('bounds schema bytes, depth, and nodes before recursive parsing', () => {
    expect(webhookBodySchema.safeParse({ enum: ['a'.repeat(32769)] }).success).toBe(false);
    const prefixLength = JSON.stringify({ const: '' }).length;
    const padding = 'a'.repeat(WEBHOOK_BODY_SCHEMA_MAX_BYTES - prefixLength);
    const atLimit = { const: padding };
    expect(new TextEncoder().encode(JSON.stringify(atLimit)).length).toBe(
      WEBHOOK_BODY_SCHEMA_MAX_BYTES
    );
    expect(webhookBodySchema.safeParse(atLimit).success).toBe(true);
    const overLimit = webhookBodySchema.safeParse({ const: `${padding}a` });
    expect(overLimit.success).toBe(false);
    expect(overLimit.error?.issues[0]?.message).toBe('Schema must be at most 32 KiB');
    let deep: unknown = {};
    for (let i = 0; i < 20; i++) deep = { items: deep };
    expect(webhookBodySchema.safeParse(deep).success).toBe(false);
    expect(
      webhookBodySchema.safeParse({ enum: Array.from({ length: 513 }, (_, i) => i) }).success
    ).toBe(false);
  });

  it('refuses patterns outside the accepted subset', () => {
    const unsupported = '^(a+)+$';
    const root = webhookBodySchema.safeParse({ type: 'string', pattern: unsupported });
    expect(root.success).toBe(false);
    expect(root.error?.issues.map(issue => issue.message)).toEqual([
      'Pattern must not combine quantifiers that exceed 64 combined repetitions',
    ]);
    expect(webhookBodySchema.safeParse({ pattern: '(a)\\1' }).error?.issues[0]?.message).toBe(
      'Pattern must not use backreferences'
    );
    const nested = webhookBodySchema.safeParse({
      type: 'object',
      properties: { event: { type: 'string', pattern: '(a|a)+' } },
    });
    expect(nested.success).toBe(false);
    expect(nested.error?.issues.map(issue => [issue.path, issue.message])).toEqual([
      [
        ['properties', 'event', 'pattern'],
        'Pattern must not repeat alternatives that can match the same characters',
      ],
    ]);
    expect(webhookBodySchema.safeParse({ pattern: '[' }).error?.issues[0]?.message).toBe(
      'Pattern must be a valid regular expression'
    );
  });

  it('keeps a stored schema loadable and reports the patterns it cannot apply', () => {
    const stored = {
      type: 'object',
      properties: {
        event: { type: 'string', pattern: '^(a+)+$' },
        keep: { type: 'string', pattern: '^ok$' },
      },
      required: ['event', 'keep'],
      additionalProperties: false,
    };
    expect(webhookBodySchema.safeParse(stored).success).toBe(false);
    const loaded = parseStoredWebhookBodySchema(stored);
    expect(loaded).toEqual(stored);
    expect(unsupportedPatternPaths(loaded)).toEqual(['/properties/event/pattern']);
    expect(validateWebhookBody(loaded, JSON.stringify({ event: 'anything' }))).toEqual({
      valid: true,
      unsupportedPatterns: ['/properties/event/pattern'],
    });
    expect(validateWebhookBody(loaded, '{').valid).toBe(false);
  });

  it('reports an unsupported pattern nested under a negation', () => {
    const stored = parseStoredWebhookBodySchema({
      type: 'object',
      properties: { event: { not: { pattern: '^(a+)+$' } } },
    });
    expect(validateWebhookBody(stored, '{"event":"value"}')).toEqual({
      valid: true,
      unsupportedPatterns: ['/properties/event/not/pattern'],
    });
  });

  it('provides an accepted example', () => {
    expect(webhookBodySchema.safeParse(WEBHOOK_BODY_SCHEMA_EXAMPLE).success).toBe(true);
    expect(
      validateWebhookBody(WEBHOOK_BODY_SCHEMA_EXAMPLE, '{"url":"https://example.com/webhook"}')
        .valid
    ).toBe(true);
  });
});

describe('JSON own-property semantics', () => {
  it.each(['constructor', 'toString', '__proto__'])(
    'preserves and validates %s at root and nested positions',
    key => {
      for (const nested of [false, true]) {
        const objectSchema = {
          type: 'object',
          properties: { [key]: { type: 'string' } },
          additionalProperties: false,
        };
        const wrapSchema = (schema: object) =>
          nested
            ? {
                type: 'object',
                properties: { outer: schema },
                required: ['outer'],
                additionalProperties: false,
              }
            : schema;
        const body = (value: object) => JSON.stringify(nested ? { outer: value } : value);
        const optional = webhookBodySchema.parse(wrapSchema(objectSchema));
        const stored = nested
          ? (optional.properties as Record<string, { properties: object }>).outer.properties
          : optional.properties;
        expect(Object.hasOwn(stored as object, key)).toBe(true);
        expect(validateWebhookBody(optional, body({}))).toEqual({ valid: true });
        expect(validateWebhookBody(optional, body({ [key]: 'value' }))).toEqual({ valid: true });
        expect(validateWebhookBody(optional, body({ [key]: 42 })).valid).toBe(false);
        const required = webhookBodySchema.parse(wrapSchema({ ...objectSchema, required: [key] }));
        expect(validateWebhookBody(required, body({})).valid).toBe(false);
        expect(validateWebhookBody(required, body({ [key]: 'value' }))).toEqual({ valid: true });
        expect(validateWebhookBody(required, body({ [key]: 42 })).valid).toBe(false);
        const noProperties = webhookBodySchema.parse(
          wrapSchema({ type: 'object', properties: {}, additionalProperties: false })
        );
        expect(validateWebhookBody(noProperties, body({ [key]: 'value' })).valid).toBe(false);
      }
    }
  );

  it('ignores inherited schema definitions while preserving own special-name definitions', () => {
    const properties = Object.create({
      constructor: { type: 'string' },
      toString: { type: 'string' },
    });
    Object.defineProperty(properties, '__proto__', { enumerable: true, value: { type: 'number' } });
    const schema = webhookBodySchema.parse({
      type: 'object',
      properties,
      additionalProperties: false,
    });
    expect(Object.keys(schema.properties as object)).toEqual(['__proto__']);
    expect(validateWebhookBody(schema, '{}')).toEqual({ valid: true });
    expect(validateWebhookBody(schema, '{"constructor":"extra"}').valid).toBe(false);
    expect(validateWebhookBody(schema, '{"toString":"extra"}').valid).toBe(false);
    expect(validateWebhookBody(schema, '{"__proto__":2}')).toEqual({ valid: true });
    expect(validateWebhookBody(schema, '{"__proto__":"wrong"}').valid).toBe(false);
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'retains JSON equality semantics for const, enum and uniqueItems containing %s',
    key => {
      const value = { [key]: { nested: ['value', null, true] } };
      const differentKey = { other: { nested: ['value', null, true] } };
      const constant = webhookBodySchema.parse({ const: value });
      const enumeration = webhookBodySchema.parse({ enum: [value] });
      for (const schema of [constant, enumeration]) {
        expect(validateWebhookBody(schema, JSON.stringify(value))).toEqual({ valid: true });
        expect(validateWebhookBody(schema, JSON.stringify(differentKey)).valid).toBe(false);
        expect(
          validateWebhookBody(
            schema,
            JSON.stringify({ [key]: { nested: ['changed', null, true] } })
          ).valid
        ).toBe(false);
      }
      const unique = webhookBodySchema.parse({ type: 'array', uniqueItems: true });
      expect(validateWebhookBody(unique, JSON.stringify([value, value])).valid).toBe(false);
      expect(validateWebhookBody(unique, JSON.stringify([value, differentKey]))).toEqual({
        valid: true,
      });
    }
  );

  it('validates own __proto__ property schemas instead of stripping unsupported keywords', () => {
    expect(
      webhookBodySchema.safeParse({ properties: { ['__proto__']: { format: 'email' } } }).success
    ).toBe(false);
  });
});

describe('fixed URL validation with standard JSON Schema', () => {
  it('accepts the exact starter URL and rejects origin, path and trailing-data changes', () => {
    const schema = webhookBodySchema.parse(WEBHOOK_BODY_SCHEMA_EXAMPLE);
    expect(validateWebhookBody(schema, '{"url":"https://example.com/webhook"}')).toEqual({
      valid: true,
    });
    for (const url of [
      'http://example.com/webhook',
      'https://other.example/webhook',
      'https://example.com/other',
      'https://example.com/webhook/',
      'https://example.com/webhook?extra=true',
      'https://example.com/webhook#extra',
      'https://example.com/webhook trailing',
    ]) {
      expect(validateWebhookBody(schema, JSON.stringify({ url })).valid).toBe(false);
    }
  });

  it('accepts a short enum list and rejects a URL outside the list', () => {
    const urls = ['https://example.com/webhook', 'https://example.com/other'];
    const schema = webhookBodySchema.parse({
      type: 'object',
      properties: { url: { type: 'string', enum: urls } },
      required: ['url'],
      additionalProperties: false,
    });
    for (const url of urls)
      expect(validateWebhookBody(schema, JSON.stringify({ url }))).toEqual({ valid: true });
    expect(validateWebhookBody(schema, '{"url":"https://example.com/unknown"}').valid).toBe(false);
  });
});

describe('schema cache and in-place payload normalization', () => {
  beforeEach(() => {
    invalidateWebhookBodySchemaCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    invalidateWebhookBodySchemaCache();
  });

  it('reuses compiled validators across calls', () => {
    const schema = webhookBodySchema.parse({ type: 'string' });
    expect(validateWebhookBody(schema, '"ok"')).toEqual({ valid: true });
    const setPrototypeOf = vi.spyOn(Object, 'setPrototypeOf');
    expect(validateWebhookBody(schema, '"ok"')).toEqual({ valid: true });
    expect(setPrototypeOf).not.toHaveBeenCalled();
  });

  it('expires cached validators after the TTL', () => {
    vi.useFakeTimers();
    const schema = webhookBodySchema.parse({ type: 'string' });
    expect(validateWebhookBody(schema, '"ok"')).toEqual({ valid: true });
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    const setPrototypeOf = vi.spyOn(Object, 'setPrototypeOf');
    expect(validateWebhookBody(schema, '"ok"')).toEqual({ valid: true });
    expect(setPrototypeOf).toHaveBeenCalled();
  });

  it('bounds the cache with LRU eviction', () => {
    const schemaFor = (index: number) => ({ type: 'string', title: `schema-${index}` });
    for (let index = 0; index < 64; index++) {
      expect(validateWebhookBody(schemaFor(index), '"ok"')).toEqual({ valid: true });
    }
    // Refresh entry 0 so the next insertion evicts entry 1 instead.
    expect(validateWebhookBody(schemaFor(0), '"ok"')).toEqual({ valid: true });
    expect(validateWebhookBody(schemaFor(64), '"ok"')).toEqual({ valid: true });
    const setPrototypeOf = vi.spyOn(Object, 'setPrototypeOf');
    expect(validateWebhookBody(schemaFor(0), '"ok"')).toEqual({ valid: true });
    expect(setPrototypeOf).not.toHaveBeenCalled();
    expect(validateWebhookBody(schemaFor(1), '"ok"')).toEqual({ valid: true });
    expect(setPrototypeOf).toHaveBeenCalled();
  });

  it('returns defensive copies of unsupported pattern paths', () => {
    const stored = parseStoredWebhookBodySchema({
      type: 'object',
      properties: { event: { type: 'string', pattern: '^(a+)+$' } },
    });
    const first = validateWebhookBody(stored, '{"event":"value"}');
    expect(first).toEqual({ valid: true, unsupportedPatterns: ['/properties/event/pattern'] });
    if (!first.valid) return;
    first.unsupportedPatterns?.push('/tampered');
    expect(validateWebhookBody(stored, '{"event":"value"}')).toEqual({
      valid: true,
      unsupportedPatterns: ['/properties/event/pattern'],
    });
  });

  it('invalidates cached entries explicitly', () => {
    const schema = webhookBodySchema.parse({ type: 'string' });
    expect(validateWebhookBody(schema, '"ok"')).toEqual({ valid: true });
    invalidateWebhookBodySchemaCache();
    const setPrototypeOf = vi.spyOn(Object, 'setPrototypeOf');
    expect(validateWebhookBody(schema, '"ok"')).toEqual({ valid: true });
    expect(setPrototypeOf).toHaveBeenCalled();
  });

  it('caches parsed stored schemas but never caches invalid ones', () => {
    const stored = { type: 'string' };
    const first = parseStoredWebhookBodySchema(stored);
    expect(parseStoredWebhookBodySchema(stored)).toBe(first);
    expect(() => parseStoredWebhookBodySchema({ type: 'made-up' })).toThrow();
    expect(() => parseStoredWebhookBodySchema({ type: 'made-up' })).toThrow();
  });

  it('expires cached stored schemas after the TTL', () => {
    vi.useFakeTimers();
    const stored = { type: 'string' };
    const first = parseStoredWebhookBodySchema(stored);
    expect(parseStoredWebhookBodySchema(stored)).toBe(first);
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(parseStoredWebhookBodySchema(stored)).not.toBe(first);
  });

  it('bounds the stored schema cache with LRU eviction', () => {
    const storedFor = (index: number) => ({ type: 'string', title: `stored-${index}` });
    const parsed: unknown[] = [];
    for (let index = 0; index < 64; index++) {
      parsed.push(parseStoredWebhookBodySchema(storedFor(index)));
    }
    const refreshed = parseStoredWebhookBodySchema(storedFor(0));
    expect(refreshed).toBe(parsed[0]);
    parseStoredWebhookBodySchema(storedFor(64));
    expect(parseStoredWebhookBodySchema(storedFor(0))).toBe(refreshed);
    expect(parseStoredWebhookBodySchema(storedFor(1))).not.toBe(parsed[1]);
  });

  it('invalidates cached stored schemas explicitly', () => {
    const stored = { type: 'string' };
    const first = parseStoredWebhookBodySchema(stored);
    expect(parseStoredWebhookBodySchema(stored)).toBe(first);
    invalidateWebhookBodySchemaCache();
    expect(parseStoredWebhookBodySchema(stored)).not.toBe(first);
  });

  it('does not let invalid schema values collide with cached valid entries', () => {
    parseStoredWebhookBodySchema({ type: 'string' });
    parseStoredWebhookBodySchema({ const: null });
    parseStoredWebhookBodySchema({ enum: [null] });
    expect(() => parseStoredWebhookBodySchema({ type: 'string', invalidKey: undefined })).toThrow();
    expect(() => parseStoredWebhookBodySchema({ type: 'string', fn: () => {} })).toThrow();
    expect(() => parseStoredWebhookBodySchema({ const: NaN })).toThrow();
    expect(() => parseStoredWebhookBodySchema({ const: Infinity })).toThrow();
    expect(() => parseStoredWebhookBodySchema({ enum: [undefined] })).toThrow();
    expect(() => parseStoredWebhookBodySchema({ toJSON: () => ({ type: 'string' }) })).toThrow();
    const cachedStringConst = parseStoredWebhookBodySchema({ const: 'x' });
    const boxedConst = parseStoredWebhookBodySchema({ const: new String('x') });
    expect(boxedConst).not.toBe(cachedStringConst);
  });

  it('does not let invalid validator schemas collide with cached valid entries', () => {
    validateWebhookBody({ type: 'string' }, '"ok"');
    const valid = { type: 'string' };
    const invalid = { type: 'string', toJSON: () => ({ type: 'string' }) };
    // Bypasses the cache for the toJSON object, recompiling rather than reusing the entry.
    const setPrototypeOf = vi.spyOn(Object, 'setPrototypeOf');
    expect(validateWebhookBody(invalid, '"ok"')).toEqual({ valid: true });
    expect(setPrototypeOf).toHaveBeenCalled();
    setPrototypeOf.mockClear();
    expect(validateWebhookBody(valid, '"ok"')).toEqual({ valid: true });
    expect(setPrototypeOf).not.toHaveBeenCalled();
  });

  it('never invokes schema toJSON accessors while computing cache keys', () => {
    let reads = 0;
    const schema: Record<string, unknown> = { type: 'string' };
    Object.defineProperty(schema, 'toJSON', {
      get() {
        reads++;
        return undefined;
      },
    });
    expect(validateWebhookBody(schema, '"ok"')).toEqual({ valid: true });
    expect(validateWebhookBody(schema, '"ok"')).toEqual({ valid: true });

    const enumSchema: Record<string, unknown> = { type: 'string', enum: ['ok'] };
    Object.defineProperty(enumSchema['enum'], 'toJSON', {
      get() {
        reads++;
        return undefined;
      },
    });
    expect(validateWebhookBody(enumSchema, '"ok"')).toEqual({ valid: true });
    expect(reads).toBe(0);
  });

  it('does not reuse cached validators for schemas with non-enumerable toJSON', () => {
    const setPrototypeOf = vi.spyOn(Object, 'setPrototypeOf');

    expect(validateWebhookBody({ type: 'string' }, '"ok"')).toEqual({ valid: true });
    const objectWithToJSON = { type: 'string' };
    Object.defineProperty(objectWithToJSON, 'toJSON', { value: () => objectWithToJSON });
    setPrototypeOf.mockClear();
    expect(validateWebhookBody(objectWithToJSON, '"ok"')).toEqual({ valid: true });
    expect(setPrototypeOf).toHaveBeenCalled();

    invalidateWebhookBodySchemaCache();
    expect(validateWebhookBody({ type: 'string', enum: ['ok'] }, '"ok"')).toEqual({
      valid: true,
    });
    const enumWithToJSON: unknown[] = ['ok'];
    Object.defineProperty(enumWithToJSON, 'toJSON', { value: () => ['other'] });
    setPrototypeOf.mockClear();
    expect(validateWebhookBody({ type: 'string', enum: enumWithToJSON }, '"ok"')).toEqual({
      valid: true,
    });
    expect(setPrototypeOf).toHaveBeenCalled();
  });

  it('does not mutate caller-supplied schema objects', () => {
    const schema = {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    };
    const properties = schema.properties;
    const nameSchema = schema.properties.name;
    expect(validateWebhookBody(schema, '{"name":"ok"}')).toEqual({ valid: true });
    expect(Object.getPrototypeOf(schema)).toBe(Object.prototype);
    expect(schema.properties).toBe(properties);
    expect(schema.properties.name).toBe(nameSchema);
  });

  it('null-prototypes freshly parsed payloads in place while preserving arrays', () => {
    const parsed = JSON.parse('{"outer":{"items":[{"value":1}]},"list":[1,{"x":true}]}');
    vi.spyOn(JSON, 'parse').mockReturnValue(parsed);
    const schema = webhookBodySchema.parse({ type: 'object' });
    expect(validateWebhookBody(schema, 'ignored')).toEqual({ valid: true });
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect(Object.getPrototypeOf(parsed.outer)).toBeNull();
    expect(Object.getPrototypeOf(parsed.outer.items[0])).toBeNull();
    expect(Object.getPrototypeOf(parsed.list[1])).toBeNull();
    expect(Array.isArray(parsed.outer.items)).toBe(true);
    expect(Object.getPrototypeOf(parsed.outer.items)).toBe(Array.prototype);
  });
});

describe('standard JSON Schema pattern matching', () => {
  it.each([
    ['^issue\\.(opened|closed)$', 'issue.opened', 'issue.changed'],
    ['issue\\.(opened|closed)', 'prefix issue.closed suffix', 'prefix issue.changed suffix'],
    [
      '^https://example\\.com/issues/[0-9]+$',
      'https://example.com/issues/123',
      'https://example.com/issues/abc',
    ],
  ])('uses ordinary pattern semantics for %s', (pattern, accepted, rejected) => {
    const schema = webhookBodySchema.parse({ type: 'string', pattern });
    expect(validateWebhookBody(schema, JSON.stringify(accepted))).toEqual({ valid: true });
    expect(validateWebhookBody(schema, JSON.stringify(rejected)).valid).toBe(false);
  });

  it('applies patterns inside nested objects, arrays and compositions', () => {
    const schema = webhookBodySchema.parse({
      type: 'object',
      properties: {
        events: {
          type: 'array',
          items: { allOf: [{ type: 'string' }, { pattern: 'issue\\.(opened|closed)' }] },
        },
      },
      required: ['events'],
      additionalProperties: false,
    });
    expect(
      validateWebhookBody(schema, '{"events":["issue.opened","prefix issue.closed suffix"]}')
    ).toEqual({ valid: true });
    expect(validateWebhookBody(schema, '{"events":["issue.opened","issue.changed"]}').valid).toBe(
      false
    );
  });
});
