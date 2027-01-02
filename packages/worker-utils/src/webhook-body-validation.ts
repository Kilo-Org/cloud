import { Validator, type Schema } from '@cfworker/json-schema';
import { z } from 'zod';
import { patternSafetyIssue } from './pattern-safety';

export const WEBHOOK_BODY_SCHEMA_MAX_BYTES = 32_768;
const MAX_SCHEMA_DEPTH = 16;
const MAX_SCHEMA_NODES = 512;
const instanceType = z.enum(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
const jsonValue = z.custom<JsonValue>(value => {
  const pending: unknown[] = [value];
  while (pending.length) {
    const item = pending.pop();
    if (item === null || typeof item === 'string' || typeof item === 'boolean') continue;
    if (typeof item === 'number' && Number.isFinite(item)) continue;
    if (typeof item !== 'object') return false;
    const children: unknown[] = Object.values(item);
    pending.push(...children);
  }
  return true;
}, 'Must contain JSON values');
const count = z.number().int().nonnegative();

function compilesAsRegExp(value: string): boolean {
  try {
    new RegExp(value, 'u');
    return true;
  } catch {
    return false;
  }
}

// Write paths only accept a pattern that is inside the documented subset.
const pattern = z
  .string()
  .max(1024)
  .superRefine((value, ctx) => {
    if (!compilesAsRegExp(value)) {
      ctx.addIssue({ code: 'custom', message: 'Pattern must be a valid regular expression' });
      return;
    }
    const issue = patternSafetyIssue(value);
    if (issue !== null) ctx.addIssue({ code: 'custom', message: issue });
  });

// Schemas stored before a policy change must still load, so reads only require a compilable form.
const storedPattern = z
  .string()
  .max(1024)
  .refine(compilesAsRegExp, 'Pattern must be a valid regular expression');

// Keep RPC contracts shallow. The recursive parser validates every nested keyword.
export type WebhookBodySchema = Record<string, unknown>;
type SchemaNode = {
  type?: z.infer<typeof instanceType> | z.infer<typeof instanceType>[] | undefined;
  title?: string | undefined;
  description?: string | undefined;
  properties?: Record<string, SchemaNode> | undefined;
  required?: string[] | undefined;
  additionalProperties?: boolean | SchemaNode | undefined;
  items?: SchemaNode | undefined;
  enum?: JsonValue[] | undefined;
  const?: JsonValue | undefined;
  minimum?: number | undefined;
  maximum?: number | undefined;
  exclusiveMinimum?: number | undefined;
  exclusiveMaximum?: number | undefined;
  multipleOf?: number | undefined;
  minLength?: number | undefined;
  maxLength?: number | undefined;
  pattern?: string | undefined;
  minItems?: number | undefined;
  maxItems?: number | undefined;
  uniqueItems?: boolean | undefined;
  minProperties?: number | undefined;
  maxProperties?: number | undefined;
  allOf?: SchemaNode[] | undefined;
  anyOf?: SchemaNode[] | undefined;
  oneOf?: SchemaNode[] | undefined;
  not?: SchemaNode | undefined;
};

function createSchemaParser(patternSchema: z.ZodType<string>): z.ZodType<SchemaNode> {
  const recursiveSchema: z.ZodType<SchemaNode> = z.lazy(() =>
    z.strictObject({
      type: z.union([instanceType, z.array(instanceType).min(1).max(7)]).optional(),
      title: z.string().max(256).optional(),
      description: z.string().max(2048).optional(),
      properties: ownPropertySchemas.optional(),
      required: z.array(z.string()).max(256).optional(),
      additionalProperties: z.union([z.boolean(), recursiveSchema]).optional(),
      items: recursiveSchema.optional(),
      enum: z.array(jsonValue).min(1).max(256).optional(),
      const: jsonValue.optional(),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
      exclusiveMinimum: z.number().optional(),
      exclusiveMaximum: z.number().optional(),
      multipleOf: z.number().positive().optional(),
      minLength: count.optional(),
      maxLength: count.optional(),
      pattern: patternSchema.optional(),
      minItems: count.optional(),
      maxItems: count.optional(),
      uniqueItems: z.boolean().optional(),
      minProperties: count.optional(),
      maxProperties: count.optional(),
      allOf: z.array(recursiveSchema).min(1).max(32).optional(),
      anyOf: z.array(recursiveSchema).min(1).max(32).optional(),
      oneOf: z.array(recursiveSchema).min(1).max(32).optional(),
      not: recursiveSchema.optional(),
    })
  );

  // z.record intentionally strips __proto__. Schema property names must retain every JSON key.
  const ownPropertySchemas: z.ZodType<Record<string, SchemaNode>> = z
    .unknown()
    .transform((value, ctx) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        ctx.addIssue({ code: 'custom', message: 'Properties must be an object' });
        return z.NEVER;
      }
      const result: Record<string, SchemaNode> = {};
      let valid = true;
      for (const [key, child] of Object.entries(value)) {
        const parsed = recursiveSchema.safeParse(child);
        if (parsed.success) {
          Object.defineProperty(result, key, {
            value: parsed.data,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        } else {
          valid = false;
          for (const issue of parsed.error.issues) {
            ctx.addIssue({ ...issue, path: [key, ...issue.path] });
          }
        }
      }
      return valid ? result : z.NEVER;
    });

  return recursiveSchema;
}

// Null-prototype a freshly parsed JSON document in place. The payload is unshared, so no copy
// is needed; iterate so a deeply nested payload cannot overflow this step's call stack.
function nullPrototypeJsonObjectsInPlace(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  const pending: object[] = [value];
  while (pending.length) {
    const current = pending.pop();
    if (!current) break;
    if (!Array.isArray(current)) Object.setPrototypeOf(current, null);
    for (const child of Object.values(current as Record<string, unknown>)) {
      if (child !== null && typeof child === 'object') pending.push(child);
    }
  }
}

// The validator uses `in` and property reads. Null prototypes give JSON own-key semantics.
// Iterate so a deeply nested payload cannot overflow this normalization step's call stack.
function normalizeJsonObjects(value: Record<string, unknown>): Record<string, unknown>;
function normalizeJsonObjects(value: unknown): unknown;
function normalizeJsonObjects(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  const copyObject = (source: object): object => {
    if (Array.isArray(source)) return [];
    const copy = {};
    Object.setPrototypeOf(copy, null);
    return copy;
  };
  const root = copyObject(value);
  const pending = [{ source: value, target: root }];
  while (pending.length) {
    const item = pending.pop();
    if (!item) break;
    const entries: [string, unknown][] = Object.entries(item.source);
    for (const [key, child] of entries) {
      const copy: unknown = child !== null && typeof child === 'object' ? copyObject(child) : child;
      Object.defineProperty(item.target, key, {
        value: copy,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      if (
        child !== null &&
        typeof child === 'object' &&
        copy !== null &&
        typeof copy === 'object'
      ) {
        pending.push({ source: child, target: copy });
      }
    }
  }
  return root;
}

// Bound unknown input before recursive parsing, including enum and const values.
const boundedSchema = z.unknown().superRefine((value, ctx) => {
  let nodes = 0;
  const pending = [{ value, depth: 0 }];
  while (pending.length) {
    const item = pending.pop();
    if (!item) break;
    nodes++;
    if (nodes > MAX_SCHEMA_NODES || item.depth > MAX_SCHEMA_DEPTH) {
      ctx.addIssue({ code: 'custom', message: 'Schema exceeds the depth or node limit' });
      return;
    }
    if (item.value && typeof item.value === 'object') {
      for (const child of Object.values(item.value)) {
        pending.push({ value: child, depth: item.depth + 1 });
      }
    }
  }
  try {
    const serialized = JSON.stringify(value);
    const maxKiB = WEBHOOK_BODY_SCHEMA_MAX_BYTES / 1024;
    if (
      serialized === undefined ||
      new TextEncoder().encode(serialized).length > WEBHOOK_BODY_SCHEMA_MAX_BYTES
    ) {
      ctx.addIssue({ code: 'custom', message: `Schema must be at most ${maxKiB} KiB` });
    }
  } catch {
    ctx.addIssue({ code: 'custom', message: 'Schema must contain JSON values' });
  }
});

/** Supported JSON Schema subset. Unknown keywords and all references are rejected. */
export const webhookBodySchema: z.ZodType<WebhookBodySchema> = boundedSchema
  .transform(value => normalizeJsonObjects(value))
  .pipe(createSchemaParser(pattern));

/** Read-path schema that still accepts patterns written before the current write policy. */
export const storedWebhookBodySchema: z.ZodType<WebhookBodySchema> = boundedSchema
  .transform(value => normalizeJsonObjects(value))
  .pipe(createSchemaParser(storedPattern));

const CACHE_MAX_ENTRIES = 64;
const CACHE_TTL_MS = 5 * 60 * 1000;

type ValidatorCacheEntry = {
  validator: Validator | null;
  unsupportedPatterns: string[];
  expiresAt: number;
};

type StoredSchemaCacheEntry = {
  schema: WebhookBodySchema;
  expiresAt: number;
};

const validatorCache = new Map<string, ValidatorCacheEntry>();
const storedSchemaCache = new Map<string, StoredSchemaCacheEntry>();

const MAX_CACHE_KEY_NODES = 2048;
const MAX_CACHE_KEY_DEPTH = 32;

// JSON.stringify calls a `toJSON` method when one exists anywhere on the value. Inspect property
// descriptors instead of reading it, so a schema accessor is never invoked while keying the cache
// and any accessor is treated conservatively as potentially callable.
function mayHaveCallableToJSON(value: object): boolean {
  if (!('toJSON' in value)) return false;
  for (let current: object | null = value; current !== null;) {
    const descriptor = Object.getOwnPropertyDescriptor(current, 'toJSON');
    if (descriptor !== undefined) {
      return !('value' in descriptor) || typeof descriptor.value === 'function';
    }
    current = Reflect.getPrototypeOf(current);
  }
  return false;
}

function strictJsonValueKey(
  value: unknown,
  active: Set<object>,
  state: { nodes: number },
  depth: number
): string | null {
  if (++state.nodes > MAX_CACHE_KEY_NODES || depth > MAX_CACHE_KEY_DEPTH) return null;
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : null;
  if (typeof value !== 'object') return null; // undefined, function, symbol, bigint
  const object = value as Record<string, unknown>;
  if (active.has(object)) return null;
  if (Array.isArray(value)) {
    if (mayHaveCallableToJSON(value)) return null;
    active.add(object);
    try {
      const keys = Object.keys(value);
      if (keys.length !== value.length) return null;
      for (const key of keys) {
        if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length) return null;
      }
      const parts: string[] = [];
      for (let index = 0; index < value.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, index);
        if (!descriptor || !('value' in descriptor)) return null;
        const child = strictJsonValueKey(descriptor.value, active, state, depth + 1);
        if (child === null) return null;
        parts.push(child);
      }
      return `[${parts.join(',')}]`;
    } finally {
      active.delete(object);
    }
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null; // boxed primitives, etc.
  if (mayHaveCallableToJSON(value)) return null;
  if (
    Object.getOwnPropertySymbols(value).some(sym =>
      Object.prototype.propertyIsEnumerable.call(value, sym)
    )
  ) {
    return null;
  }
  active.add(object);
  try {
    const parts: string[] = [];
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor)) return null;
      const child = strictJsonValueKey(descriptor.value, active, state, depth + 1);
      if (child === null) return null;
      parts.push(`${JSON.stringify(key)}:${child}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    active.delete(object);
  }
}

function cacheKeyFor(value: unknown): string | null {
  try {
    return strictJsonValueKey(value, new Set(), { nodes: 0 }, 0);
  } catch {
    return null;
  }
}

function cacheGet<T extends { expiresAt: number }>(
  cache: Map<string, T>,
  key: string
): T | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  // Refresh recency for LRU eviction.
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function cacheSet<T extends { expiresAt: number }>(cache: Map<string, T>, key: string, entry: T) {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Clears cached compiled validators and parsed stored schemas. */
export function invalidateWebhookBodySchemaCache(): void {
  validatorCache.clear();
  storedSchemaCache.clear();
}

/**
 * Parses a schema read back from storage. Schemas written before a pattern policy change stay
 * loadable; `validateWebhookBody` reports the patterns that policy no longer accepts.
 */
export function parseStoredWebhookBodySchema(value: unknown): WebhookBodySchema {
  const key = cacheKeyFor(value);
  if (key !== null) {
    const cached = cacheGet(storedSchemaCache, key);
    if (cached) return cached.schema;
  }
  const parsed = storedWebhookBodySchema.parse(value);
  if (key !== null) {
    cacheSet(storedSchemaCache, key, { schema: parsed, expiresAt: Date.now() + CACHE_TTL_MS });
  }
  return parsed;
}

const SUBSCHEMA_KEYWORDS = ['items', 'additionalProperties', 'not'] as const;
const SUBSCHEMA_LIST_KEYWORDS = ['allOf', 'anyOf', 'oneOf'] as const;

function isSchemaObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function childSchemas(node: Record<string, unknown>): [string, Record<string, unknown>][] {
  const children: [string, Record<string, unknown>][] = [];
  for (const keyword of SUBSCHEMA_KEYWORDS) {
    const child = node[keyword];
    if (isSchemaObject(child)) children.push([keyword, child]);
  }
  for (const keyword of SUBSCHEMA_LIST_KEYWORDS) {
    const list = node[keyword];
    if (!isUnknownArray(list)) continue;
    list.forEach((child, index) => {
      if (isSchemaObject(child)) children.push([`${keyword}/${index}`, child]);
    });
  }
  const properties = node['properties'];
  if (isSchemaObject(properties)) {
    for (const [name, child] of Object.entries(properties)) {
      if (isSchemaObject(child)) children.push([`properties/${name}`, child]);
    }
  }
  return children;
}

/** Schema locations of `pattern` keywords that the write path does not accept. */
export function unsupportedPatternPaths(schema: WebhookBodySchema): string[] {
  const paths: string[] = [];
  const walk = (node: Record<string, unknown>, pointer: string) => {
    const source = node['pattern'];
    if (typeof source === 'string' && patternSafetyIssue(source) !== null) {
      paths.push(`${pointer}/pattern`);
    }
    for (const [path, child] of childSchemas(node)) walk(child, `${pointer}/${path}`);
  };
  walk(schema, '');
  return paths;
}

export type WebhookBodyIssue = { path: string; message: string };
export type WebhookBodyValidation =
  | { valid: true; unsupportedPatterns?: string[] }
  | { valid: false; issues: WebhookBodyIssue[] };
export function validateWebhookBody(
  schema: WebhookBodySchema,
  rawBody: string
): WebhookBodyValidation {
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
    nullPrototypeJsonObjectsInPlace(body);
  } catch {
    return { valid: false, issues: [{ path: '/', message: 'Body must be valid JSON' }] };
  }
  const cacheKey = cacheKeyFor(schema);
  let entry = cacheKey === null ? undefined : cacheGet(validatorCache, cacheKey);
  if (!entry) {
    const normalized = normalizeJsonObjects(schema);
    // A schema stored before the current writer accepted it is not applied as a filter, because
    // dropping a keyword can change what its `not`, `anyOf` or `oneOf` parent means.
    const unsupportedPatterns = unsupportedPatternPaths(normalized);
    entry = {
      validator:
        unsupportedPatterns.length > 0
          ? null
          : new Validator(normalized satisfies Schema, '2020-12', true),
      unsupportedPatterns,
      expiresAt: Date.now() + CACHE_TTL_MS,
    };
    if (cacheKey !== null) cacheSet(validatorCache, cacheKey, entry);
  }
  if (entry.validator === null) {
    return { valid: true, unsupportedPatterns: [...entry.unsupportedPatterns] };
  }
  // Short circuit bounds diagnostics and never include payload values in errors.
  const result = entry.validator.validate(body);
  return result.valid
    ? { valid: true }
    : {
        valid: false,
        issues: result.errors.slice(0, 10).map(issue => ({
          path: issue.instanceLocation.slice(0, 256) || '/',
          message: `Body does not satisfy ${issue.keyword.slice(0, 64)}`,
        })),
      };
}

export const WEBHOOK_BODY_SCHEMA_EXAMPLE: WebhookBodySchema = {
  type: 'object',
  properties: { url: { type: 'string', const: 'https://example.com/webhook' } },
  required: ['url'],
  additionalProperties: false,
};
