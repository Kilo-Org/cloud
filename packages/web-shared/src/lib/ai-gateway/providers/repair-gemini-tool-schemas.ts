import {
  CLIENT_SCHEMA_MAX_DEPTH,
  CLIENT_SCHEMA_NODE_BUDGET,
} from '@kilocode/web-shared/lib/ai-gateway/providers/client-schema-budget';
import {
  forEachChildSchema,
  isRecord,
} from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { forEachToolSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/tool-schema-walk';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

// Gemini allows only these keys beside `anyOf`.
const ANY_OF_KEYS = new Set(['anyOf', 'nullable', 'description']);

const NUMERIC_KEYWORDS = [
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
];

// Keywords that constrain a single JSON type. A branch of that type gets only its own.
const TYPE_KEYWORDS = {
  string: new Set([
    'format',
    'pattern',
    'minLength',
    'maxLength',
    'contentEncoding',
    'contentMediaType',
  ]),
  number: new Set(NUMERIC_KEYWORDS),
  integer: new Set(NUMERIC_KEYWORDS),
  boolean: new Set(),
  null: new Set(),
  array: new Set([
    'items',
    'prefixItems',
    'minItems',
    'maxItems',
    'uniqueItems',
    'contains',
    'minContains',
    'maxContains',
  ]),
  object: new Set([
    'properties',
    'required',
    'additionalProperties',
    'patternProperties',
    'propertyNames',
    'minProperties',
    'maxProperties',
    'dependentRequired',
    'dependentSchemas',
  ]),
} satisfies Record<string, ReadonlySet<string>>;

type JsonType = keyof typeof TYPE_KEYWORDS;

const TYPED_KEYWORDS = new Set(Object.values(TYPE_KEYWORDS).flatMap(keywords => [...keywords]));

// Restricting types to the seven JSON types bounds a repaired node to seven branches.
function isJsonType(type: unknown): type is JsonType {
  return typeof type === 'string' && Object.hasOwn(TYPE_KEYWORDS, type);
}

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => jsonValuesEqual(value, b[index]));
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(key => Object.hasOwn(b, key) && jsonValuesEqual(a[key], b[key]));
}

function setJsonProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (!isRecord(value)) return value;
  const clone: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    setJsonProperty(clone, key, cloneJsonValue(child));
  }
  return clone;
}

function jsonStringSerializedLength(value: string, limit: number): number {
  let length = 2;
  if (length > limit) return -1;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      length += 2;
    } else if (code === 0x08 || code === 0x0c || code === 0x0a || code === 0x0d || code === 0x09) {
      length += 2;
    } else if (code < 0x20) {
      length += 6;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 2;
        index++;
      } else {
        length += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      length += 6;
    } else {
      length += 1;
    }
    if (length > limit) return -1;
  }
  return length;
}

function jsonValueSerializedLength(value: unknown, limit: number): number {
  if (value === null) return limit >= 4 ? 4 : -1;
  if (typeof value === 'string') return jsonStringSerializedLength(value, limit);
  if (typeof value === 'number') {
    const length = Number.isFinite(value) ? (Object.is(value, -0) ? 1 : String(value).length) : 4;
    return length <= limit ? length : -1;
  }
  if (typeof value === 'boolean') {
    const length = value ? 4 : 5;
    return length <= limit ? length : -1;
  }
  if (typeof value !== 'object') return -1;
  let length = 2;
  if (length > limit) return -1;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      if (index > 0) {
        if (++length > limit) return -1;
      }
      const item: unknown = value[index];
      const itemLength =
        item === undefined || typeof item === 'function' || typeof item === 'symbol'
          ? limit - length >= 4
            ? 4
            : -1
          : jsonValueSerializedLength(item, limit - length);
      if (itemLength < 0) return -1;
      length += itemLength;
    }
    return length;
  }
  if (!isRecord(value)) return -1;
  let first = true;
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
    if (!first) {
      if (++length > limit) return -1;
    }
    first = false;
    const keyLength = jsonStringSerializedLength(key, limit - length);
    if (keyLength < 0) return -1;
    length += keyLength + 1;
    if (length > limit) return -1;
    const childLength = jsonValueSerializedLength(child, limit - length);
    if (childLength < 0) return -1;
    length += childLength;
  }
  return length;
}

function jsonObjectKeysSizeWithin(
  node: Record<string, unknown>,
  keys: string[],
  limit: number
): number {
  let length = 2;
  if (length > limit) return -1;
  let first = true;
  for (const key of keys) {
    const value = node[key];
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue;
    if (!first) {
      if (++length > limit) return -1;
    }
    first = false;
    const keyLength = jsonStringSerializedLength(key, limit - length);
    if (keyLength < 0) return -1;
    length += keyLength + 1;
    if (length > limit) return -1;
    const valueLength = jsonValueSerializedLength(value, limit - length);
    if (valueLength < 0) return -1;
    length += valueLength;
  }
  return length;
}

function matchesType(type: JsonType, value: unknown): boolean {
  switch (type) {
    case 'null':
      return value === null;
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return Number.isInteger(value);
    case 'number':
      return typeof value === 'number';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isRecord(value);
  }
  // Every JSON type is handled above; a new type fails to compile here.
  return type satisfies never;
}

/**
 * Copies `keys` of `source` into `target` where they apply to `type`. Enum and
 * example values are narrowed to `type`, and a default of another type is
 * dropped. Returns false when no value of `type` satisfies the enum or const.
 */
function copyKeywordsForType(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  keys: string[],
  type: JsonType
): boolean {
  for (const key of keys) {
    if (key in target) continue;
    const value = source[key];
    if (TYPED_KEYWORDS.has(key) && !TYPE_KEYWORDS[type].has(key)) continue;
    if ((key === 'enum' || key === 'examples') && Array.isArray(value)) {
      const values = value.filter(item => matchesType(type, item));
      if (key === 'enum' && values.length === 0) return false;
      target[key] = values;
    } else if (key === 'const' && !matchesType(type, value)) {
      return false;
    } else if (key !== 'default' || matchesType(type, value)) {
      target[key] = value;
    }
  }
  return true;
}

function replaceContents(node: Record<string, unknown>, contents: Record<string, unknown>) {
  for (const key of Object.keys(node)) delete node[key];
  Object.assign(node, contents);
}

function descriptionOf(node: Record<string, unknown>) {
  return 'description' in node ? { description: node.description } : {};
}

function hasCombinator(node: Record<string, unknown>) {
  return 'anyOf' in node || 'oneOf' in node || 'allOf' in node;
}

const DATA_KEYWORDS = new Set(['enum', 'const', 'default', 'examples']);

/**
 * Whether moving `keys` of `node` into branches of distinct types copies no
 * subschema into more than one branch. Type-specific keywords go to their own
 * type's branch and data values are narrowed per type, so only scalars such as
 * `title` are repeated, and a repaired schema stays about the size of its input.
 */
function movesWithoutCopies(node: Record<string, unknown>, keys: string[]) {
  return keys.every(
    key =>
      TYPED_KEYWORDS.has(key) ||
      DATA_KEYWORDS.has(key) ||
      typeof node[key] !== 'object' ||
      node[key] === null
  );
}

/**
 * A type array is accepted unless its enum or const values span more than one
 * non-null type, which Gemini rejects. Such a node becomes an `anyOf` with one
 * branch per type that has values, plus a null branch when null is a value.
 */
function lowerMixedTypeArray(node: Record<string, unknown>): boolean {
  const types = node.type;
  if (!Array.isArray(types) || !types.every(isJsonType)) return false;
  if (hasCombinator(node)) return false;
  const values: unknown[] = [
    ...(Array.isArray(node.enum) ? (node.enum as unknown[]) : []),
    ...('const' in node ? [node.const] : []),
  ];
  if (values.length === 0) return false;
  const keys = Object.keys(node).filter(key => key !== 'type' && key !== 'description');
  if (!movesWithoutCopies(node, keys)) return false;
  const branchTypes = new Set<JsonType>(types);
  const branches: Record<string, unknown>[] = [];
  for (const type of branchTypes) {
    if (type === 'null') continue;
    // Every integer is a number, so the number branch already covers it.
    if (type === 'integer' && branchTypes.has('number')) continue;
    const branch: Record<string, unknown> = { type };
    if (copyKeywordsForType(branch, node, keys, type)) branches.push(branch);
  }
  if (branches.length < 2) return false;
  if (branchTypes.has('null') && values.includes(null)) branches.push({ type: 'null' });
  replaceContents(node, { anyOf: branches, ...descriptionOf(node) });
  return true;
}

/**
 * Moves the keys beside an `anyOf`, which Gemini rejects, into its branches.
 *
 * Kilo CLI versions before Kilo-Org/kilocode#16346 send such nodes for JSON
 * Schema type arrays: `{ type: ["string", "null"], enum: ["a", null] }` arrives
 * as `{ anyOf: [{ type: "string" }], nullable: true, enum: ["a", "null"] }`.
 * The CLI stringified every enum value, so with `nullable` the string "null"
 * was a JSON null, a numeric branch whose enum has only strings is the CLI's
 * integer-to-string enum conversion, and "true" and "false" in a boolean
 * branch were booleans. Nullability becomes a null branch, which every Gemini
 * upstream accepts.
 *
 * Only an `anyOf` whose branches each have a distinct JSON `type` is rewritten,
 * so that no subschema is copied into several branches. A node is also left
 * alone when a branch sets one of the moved keys to another value, or when no
 * branch could match, since merging those would change what the schema accepts.
 */
function distributeAnyOfSiblings(node: Record<string, unknown>): boolean {
  if (!Array.isArray(node.anyOf)) return false;
  const keys = Object.keys(node).filter(key => !ANY_OF_KEYS.has(key));
  if (keys.length === 0) return false;
  const anyOf = node.anyOf as unknown[];
  if (anyOf.length > Object.keys(TYPE_KEYWORDS).length) return false;
  const types: (JsonType | undefined)[] = anyOf.map(branch =>
    isRecord(branch) && isJsonType(branch.type) ? branch.type : undefined
  );
  if (types.some(type => type === undefined) || new Set(types).size !== types.length) {
    return false;
  }
  if (!movesWithoutCopies(node, keys)) return false;
  const conflicts = (anyOf as Record<string, unknown>[]).some(branch =>
    keys.some(key => key in branch && !jsonValuesEqual(branch[key], node[key]))
  );
  if (conflicts) return false;

  const nullable = node.nullable === true;
  const source = { ...node };
  if (nullable && Array.isArray(source.enum)) {
    source.enum = source.enum.filter(value => value !== 'null');
  }
  const enumValues = Array.isArray(source.enum) ? (source.enum as unknown[]) : undefined;
  const stringEnum = enumValues?.every(value => typeof value === 'string') ?? false;
  const booleanSource =
    stringEnum && enumValues?.every(value => value === 'true' || value === 'false')
      ? { ...source, enum: enumValues.map(value => value === 'true') }
      : source;

  const branches: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const branch of anyOf as Record<string, unknown>[]) {
    const branchType = branch.type;
    if (!isJsonType(branchType)) continue;
    let type = branchType;
    const out: Record<string, unknown> = { ...branch };
    if (stringEnum && (type === 'integer' || type === 'number')) {
      type = 'string';
      out.type = type;
      if (types.includes('string') || seen.has('string')) {
        // The string branch gets the same enum, so a bare converted branch would repeat it.
        if (Object.keys(branch).length > 1) return false;
        continue;
      }
    }
    if (!copyKeywordsForType(out, type === 'boolean' ? booleanSource : source, keys, type)) {
      continue;
    }
    seen.add(type);
    branches.push(out);
  }

  const onlyNull = nullable && enumValues?.length === 0;
  if (branches.length === 0 && !onlyNull) return false;
  if (nullable && !seen.has('null')) branches.push({ type: 'null' });
  replaceContents(node, { anyOf: branches, ...descriptionOf(node) });
  return true;
}

// The JSON characters that copies made by `spreadTypedAnyOf` may add to one
// schema repair, or to all tool schemas of one request.
const SPREAD_COPY_BUDGET = 1_000_000;

/**
 * Moves the keys beside the `anyOf` of a typed node into every branch:
 * `A and anyOf(B, C)` equals `anyOf(A and B, A and C)`. Gemini 3 behind Vercel
 * AI Gateway rejects both the keys beside the `anyOf` and a branch without a
 * type, so `{ type: "object", properties, anyOf: [{ required: ["a"] }, ...] }`
 * and the `{ type: "array", anyOf: [...] }` that Kilo CLI versions before
 * Kilo-Org/kilocode#16540 send for MCP tools both fail there.
 *
 * Unlike `distributeAnyOfSiblings`, this copies subschemas such as `properties`
 * into every branch. `budget` holds the JSON characters all copies may still
 * add, which bounds the size of a repaired schema. A node is left alone when a
 * branch sets a moved key to another value or sets `nullable`, since merging
 * those would change what it accepts. A branch with its own `anyOf` is spread
 * the same way, because the moved keys would otherwise sit beside it.
 */
function spreadTypedAnyOf(node: Record<string, unknown>, budget: { remaining: number }): boolean {
  if (!isJsonType(node.type) || !Array.isArray(node.anyOf)) return false;
  const anyOf = node.anyOf as unknown[];
  if (anyOf.length === 0 || !anyOf.every(isRecord)) return false;
  const keys = Object.keys(node).filter(key => !ANY_OF_KEYS.has(key));
  const branchCount = anyOf.length;
  // Every branch costs at least one character, so an exhausted budget bails out
  // before validating branches or comparing values.
  if (budget.remaining < branchCount) return false;
  const conflicts = anyOf.some(
    branch =>
      'nullable' in branch ||
      keys.some(key => Object.hasOwn(branch, key) && !jsonValuesEqual(branch[key], node[key]))
  );
  if (conflicts) return false;

  const maxMovedSize = Math.floor(budget.remaining / branchCount) - 1;
  const movedSize = jsonObjectKeysSizeWithin(node, keys, maxMovedSize);
  if (movedSize < 0) return false;
  const cost = (movedSize + 1) * branchCount;
  if (cost > budget.remaining) return false;
  budget.remaining -= cost;

  const transferred = new Set<string>();
  const branches = anyOf.map(branch => {
    const merged: Record<string, unknown> = {};
    for (const key of keys) {
      if (Object.hasOwn(branch, key)) continue;
      const value = node[key];
      if (value !== null && typeof value === 'object') {
        if (transferred.has(key)) {
          setJsonProperty(merged, key, cloneJsonValue(value));
        } else {
          transferred.add(key);
          setJsonProperty(merged, key, value);
        }
      } else {
        setJsonProperty(merged, key, value);
      }
    }
    for (const [key, value] of Object.entries(branch)) {
      setJsonProperty(merged, key, value);
    }
    spreadTypedAnyOf(merged, budget);
    return merged;
  });
  const nullable = node.nullable === true ? { nullable: true } : {};
  replaceContents(node, { anyOf: branches, ...nullable, ...descriptionOf(node) });
  return true;
}

/**
 * Gives an array schema without `items` the empty schema, which accepts any
 * item. Gemini behind Vercel AI Gateway rejects such a node with "items: missing
 * field", including a typed array beside an `anyOf` or `oneOf`, which Kilo CLI
 * versions before Kilo-Org/kilocode#16540 send for MCP tools.
 */
function addMissingArrayItems(node: Record<string, unknown>): boolean {
  if ('items' in node) return false;
  const type = node.type;
  if (type !== 'array' && !(Array.isArray(type) && type.includes('array'))) return false;
  node.items = {};
  return true;
}

/**
 * Rewrites the schema nodes below the root that Gemini rejects. The root of a
 * tool schema stays an object schema, and a schema over the node or depth
 * budget is left untouched. Mutates the schema in place and returns the number
 * of nodes rewritten.
 */
function repairGeminiJsonSchemaWithBudget(schema: unknown, budget: { remaining: number }): number {
  if (!isRecord(schema)) return 0;

  // Collect the schema nodes while checking the walk bounds, so an over-budget
  // schema is left untouched and every node is enumerated only once.
  const nodes: Record<string, unknown>[] = [];
  const parents: number[] = [];
  const pending: { node: unknown; depth: number; parent: number }[] = [
    { node: schema, depth: 0, parent: -1 },
  ];
  let visited = 0;
  let overBudget = false;
  for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
    if (!isRecord(frame.node)) continue;
    if (++visited > CLIENT_SCHEMA_NODE_BUDGET || frame.depth > CLIENT_SCHEMA_MAX_DEPTH) return 0;
    const index = nodes.length;
    nodes.push(frame.node);
    parents.push(frame.parent);
    const depth = frame.depth + 1;
    forEachChildSchema(frame.node, child => {
      if (visited + pending.length >= CLIENT_SCHEMA_NODE_BUDGET) overBudget = true;
      else pending.push({ node: child, depth, parent: index });
    });
    if (overBudget) return 0;
  }

  let repaired = 0;
  const rewritten = new Set<number>();
  for (let index = nodes.length - 1; index >= 1; index--) {
    const node = nodes[index];
    let changed = false;
    if (spreadTypedAnyOf(node, budget)) {
      repaired++;
      changed = true;
    }
    if (lowerMixedTypeArray(node)) {
      repaired++;
      changed = true;
    }
    if (distributeAnyOfSiblings(node)) {
      repaired++;
      changed = true;
    }
    if (changed) rewritten.add(index);
  }

  if (rewritten.size === 0) {
    for (let index = nodes.length - 1; index >= 1; index--) {
      if (addMissingArrayItems(nodes[index])) repaired++;
    }
    return repaired;
  }

  // Only re-check missing `items` inside maximal rewritten subtrees; descendants
  // of branches detached or dropped by a rewrite are never revisited.
  const inRewrittenSubtree = new Array<boolean>(nodes.length).fill(false);
  for (let index = 0; index < nodes.length; index++) {
    const parent = parents[index];
    inRewrittenSubtree[index] = rewritten.has(index) || (parent >= 0 && inRewrittenSubtree[parent]);
  }
  for (let index = nodes.length - 1; index >= 1; index--) {
    if (inRewrittenSubtree[index]) continue;
    if (addMissingArrayItems(nodes[index])) repaired++;
  }
  const addItems = (node: unknown) => {
    if (!isRecord(node)) return;
    forEachChildSchema(node, addItems);
    if (addMissingArrayItems(node)) repaired++;
  };
  for (let index = 1; index < nodes.length; index++) {
    if (!rewritten.has(index)) continue;
    const parent = parents[index];
    if (parent >= 0 && inRewrittenSubtree[parent]) continue;
    addItems(nodes[index]);
  }
  return repaired;
}

export function repairGeminiJsonSchema(schema: unknown): number {
  return repairGeminiJsonSchemaWithBudget(schema, { remaining: SPREAD_COPY_BUDGET });
}

export function repairGeminiToolSchemas(request: GatewayRequest): void {
  const budget = { remaining: SPREAD_COPY_BUDGET };
  let repairedNodes = 0;
  forEachToolSchema(request, (_name, schema) => {
    repairedNodes += repairGeminiJsonSchemaWithBudget(schema, budget);
  });

  if (repairedNodes > 0) {
    warnExceptInTest('[repairGeminiToolSchemas] repaired tool schemas Gemini rejects', {
      model: request.body.model,
      requestKind: request.kind,
      repairedNodes,
    });
  }
}
