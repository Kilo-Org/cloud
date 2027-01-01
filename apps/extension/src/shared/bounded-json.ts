/* eslint-disable max-lines -- Exact JSON.stringify prefix equivalence needs explicit escape and traversal branches. */
/**
 * Result of serializing a value to JSON within a character budget.
 */
export interface BoundedJsonResult {
  /**
   * An exact prefix of `JSON.stringify(value)` limited to the requested number
   * of UTF-16 code units, or `undefined` when the top-level value is omitted by
   * JSON serialization (`undefined`, functions, symbols, or `toJSON` results
   * yielding them).
   */
  readonly text: string | undefined;
  /**
   * `true` only when the complete serialization exceeds the requested budget
   * and `text` was truncated; `false` when the full output fits or the value is
   * omitted.
   */
  readonly truncated: boolean;
}

const BUDGET_EXCEEDED = new Error('JSON output budget exceeded');

const CHAR_QUOTE = 34;
const CHAR_BACKSLASH = 92;
const CHAR_SPACE = 32;
const HIGH_SURROGATE_START = 55_296;
const HIGH_SURROGATE_END = 56_319;
const LOW_SURROGATE_START = 56_320;
const LOW_SURROGATE_END = 57_343;

class BoundedJsonWriter {
  readonly #maxChars: number;
  readonly #parts: string[] = [];
  length = 0;

  constructor(maxChars: number) {
    this.#maxChars = maxChars;
  }

  append(chunk: string): void {
    if (chunk.length === 0) {
      return;
    }

    const remaining = this.#maxChars - this.length;

    if (chunk.length > remaining) {
      if (remaining > 0) {
        this.#parts.push(chunk.slice(0, remaining));
        this.length = this.#maxChars;
      }

      throw BUDGET_EXCEEDED;
    }

    this.#parts.push(chunk);
    this.length += chunk.length;
  }

  isFull(): boolean {
    return this.length >= this.#maxChars;
  }

  remaining(): number {
    return this.#maxChars - this.length;
  }

  toString(): string {
    return this.#parts.join('');
  }
}

const isObjectLike = (value: unknown): value is object =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- mirrors JSON.stringify dispatch over arbitrary tool values
  value !== null && typeof value === 'object';

const isBigInt = (value: unknown): value is bigint =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- mirrors JSON.stringify dispatch over arbitrary tool values
  typeof value === 'bigint';

const isString = (value: unknown): value is string =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- mirrors JSON.stringify dispatch over arbitrary tool values
  typeof value === 'string';

const isNumber = (value: unknown): value is number =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- mirrors JSON.stringify dispatch over arbitrary tool values
  typeof value === 'number';

const isBoolean = (value: unknown): value is boolean =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- mirrors JSON.stringify dispatch over arbitrary tool values
  typeof value === 'boolean';

const isObjectOrCallable = (value: unknown): value is object =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- mirrors JSON.stringify reading toJSON from objects and callables
  value !== null && (typeof value === 'object' || typeof value === 'function');

const isOmitted = (value: unknown): boolean =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- mirrors JSON.stringify omission of non-JSON value types
  value === undefined || typeof value === 'function' || typeof value === 'symbol';

const hex4 = (code: number): string => `\\u${code.toString(16).padStart(4, '0')}`;

const escapeControlChar = (code: number): string => {
  switch (code) {
    case 8: {
      return String.raw`\b`;
    }
    case 9: {
      return String.raw`\t`;
    }
    case 10: {
      return String.raw`\n`;
    }
    case 12: {
      return String.raw`\f`;
    }
    case 13: {
      return String.raw`\r`;
    }
    default: {
      return hex4(code);
    }
  }
};

const readCodeUnit = (value: string, index: number): number =>
  // oxlint-disable-next-line unicorn/prefer-code-point -- JSON escapes UTF-16 code units, including lone surrogates
  value.charCodeAt(index);

const appendJsonString = (value: string, writer: BoundedJsonWriter): void => {
  writer.append('"');
  let runStart = 0;
  let index = 0;

  const flushRun = (end: number): void => {
    if (end > runStart) {
      writer.append(value.slice(runStart, end));
    }
  };

  while (index < value.length) {
    if (index - runStart >= writer.remaining()) {
      flushRun(index);
      throw BUDGET_EXCEEDED;
    }

    const code = readCodeUnit(value, index);
    let step = 1;

    if (code === CHAR_QUOTE) {
      flushRun(index);
      writer.append(String.raw`\"`);
      runStart = index + 1;
    } else if (code === CHAR_BACKSLASH) {
      flushRun(index);
      writer.append(String.raw`\\`);
      runStart = index + 1;
    } else if (code < CHAR_SPACE) {
      flushRun(index);
      writer.append(escapeControlChar(code));
      runStart = index + 1;
    } else if (code >= HIGH_SURROGATE_START && code <= LOW_SURROGATE_END) {
      const next = index + 1 < value.length ? readCodeUnit(value, index + 1) : -1;
      const isSurrogatePair =
        code <= HIGH_SURROGATE_END && next >= LOW_SURROGATE_START && next <= LOW_SURROGATE_END;

      if (isSurrogatePair) {
        step = 2;
      } else {
        flushRun(index);
        writer.append(hex4(code));
        runStart = index + 1;
      }
    }

    index += step;
  }

  flushRun(value.length);
  writer.append('"');
};

const NO_BOXED_PRIMITIVE = Symbol('no boxed primitive');

type BoxedPrimitive = string | number | boolean | bigint;

// JSON.stringify unboxes values with genuine wrapper internal slots based on slots, not
// Symbol.toStringTag, then applies the spec's ToNumber/ToString conversions to them.
// oxlint-disable-next-line anti-slop/no-object-parameters -- mirrors JSON.stringify wrapper-slot checks on arbitrary object values
const unboxBoxedPrimitive = (value: object): BoxedPrimitive | typeof NO_BOXED_PRIMITIVE => {
  let isNumberObject = false;
  try {
    Number.prototype.valueOf.call(value);
    isNumberObject = true;
  } catch {
    // Not a boxed Number.
  }

  if (isNumberObject) {
    // Unary plus performs the spec ToNumber conversion, including user conversion hooks, and
    // Throws TypeError when a hook yields a BigInt instead of converting it with ToNumeric.
    // oxlint-disable-next-line no-implicit-coercion -- Number() uses ToNumeric and would accept a BigInt result instead of matching JSON.stringify's ToNumber.
    return +value;
  }

  let isStringObject = false;
  try {
    String.prototype.valueOf.call(value);
    isStringObject = true;
  } catch {
    // Not a boxed String.
  }

  if (isStringObject) {
    // oxlint-disable-next-line typescript/no-base-to-string -- spec ToString conversion is required for boxed String wrappers
    return String(value);
  }

  try {
    return Boolean.prototype.valueOf.call(value);
  } catch {
    // Not a boxed Boolean.
  }

  try {
    return BigInt.prototype.valueOf.call(value);
  } catch {
    // Not a boxed BigInt.
  }

  return NO_BOXED_PRIMITIVE;
};

// Mirrors JSON.stringify's toJSON and boxed-primitive conversion before type dispatch.
// oxlint-disable-next-line anti-slop/no-unknown-returns -- JSON serialization accepts any value shape
const resolveValue = (raw: unknown, key: string): unknown => {
  let value = raw;

  if (isObjectOrCallable(value) || isBigInt(value)) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON.stringify reads toJSON from objects, callables, and boxed bigints alike.
    const holder = value as { toJSON?: unknown };
    const { toJSON } = holder;

    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- JSON.stringify calls a callable toJSON hook
    if (typeof toJSON === 'function') {
      value = toJSON.call(value, key);
    }
  }

  if (!isObjectLike(value)) {
    return value;
  }

  const unboxed = unboxBoxedPrimitive(value);
  return unboxed === NO_BOXED_PRIMITIVE ? value : unboxed;
};

function serializeArray(
  value: readonly unknown[],
  writer: BoundedJsonWriter,
  stack: Set<object>
): void {
  if (stack.has(value)) {
    throw new TypeError('Converting circular structure to JSON');
  }

  stack.add(value);

  try {
    writer.append('[');
    const { length } = value;

    for (let index = 0; index < length; index += 1) {
      if (index > 0) {
        writer.append(',');
      }

      if (writer.isFull()) {
        throw BUDGET_EXCEEDED;
      }

      const resolved = resolveValue(value[index], String(index));

      if (isOmitted(resolved)) {
        writer.append('null');
      } else {
        writeResolved(resolved, writer, stack);
      }
    }

    writer.append(']');
  } finally {
    stack.delete(value);
  }
}

function serializeObject(
  value: Record<string, unknown>,
  writer: BoundedJsonWriter,
  stack: Set<object>
): void {
  if (stack.has(value)) {
    throw new TypeError('Converting circular structure to JSON');
  }

  stack.add(value);

  try {
    writer.append('{');
    let first = true;

    for (const key of Object.keys(value)) {
      if (writer.isFull()) {
        throw BUDGET_EXCEEDED;
      }

      const resolved = resolveValue(value[key], key);

      if (isOmitted(resolved)) {
        // eslint-disable-next-line no-continue -- undefined object properties are omitted like JSON.stringify.
        continue;
      }

      if (!first) {
        writer.append(',');
      }

      first = false;
      appendJsonString(key, writer);
      writer.append(':');
      writeResolved(resolved, writer, stack);
    }

    writer.append('}');
  } finally {
    stack.delete(value);
  }
}

function writeResolved(value: unknown, writer: BoundedJsonWriter, stack: Set<object>): void {
  if (value === null) {
    writer.append('null');
    return;
  }

  if (isBoolean(value)) {
    writer.append(value ? 'true' : 'false');
    return;
  }

  if (isString(value)) {
    appendJsonString(value, writer);
    return;
  }

  if (isNumber(value)) {
    writer.append(JSON.stringify(value));
    return;
  }

  if (isBigInt(value)) {
    throw new TypeError('Do not know how to serialize a BigInt');
  }

  if (isObjectLike(value)) {
    if (Array.isArray(value)) {
      serializeArray(value as readonly unknown[], writer, stack);
    } else {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- non-array objects serialize by own enumerable string keys.
      serializeObject(value as Record<string, unknown>, writer, stack);
    }
  }
}

/**
 * Serializes a value to a JSON prefix bounded by `maxChars` UTF-16 code units.
 *
 * The returned `text` is an exact prefix of `JSON.stringify(value)`: it is the
 * complete serialization when that fits within the budget, otherwise it is
 * truncated to exactly `maxChars` code units and `truncated` is `true`. The
 * budget is clamped with `Math.max(0, Math.floor(maxChars))`, so fractional
 * values are floored and negative values become `0`.
 *
 * Top-level values omitted by JSON serialization (`undefined`, functions,
 * symbols, and `toJSON` results yielding them) return
 * `{ text: undefined, truncated: false }`.
 *
 * Values that `JSON.stringify` rejects, such as `BigInt` values and circular
 * structures, throw `TypeError`. Errors thrown by `toJSON` conversions,
 * getters, or other value conversions propagate unchanged. Once the budget is
 * exceeded, traversal stops without reading remaining array elements or object
 * properties.
 */
export const serializeJsonBounded = (value: unknown, maxChars: number): BoundedJsonResult => {
  const writer = new BoundedJsonWriter(Math.max(0, Math.floor(maxChars)));

  try {
    const resolved = resolveValue(value, '');

    if (isOmitted(resolved)) {
      return { text: undefined, truncated: false };
    }

    writeResolved(resolved, writer, new Set<object>());
    return { text: writer.toString(), truncated: false };
  } catch (error) {
    if (error === BUDGET_EXCEEDED) {
      return { text: writer.toString(), truncated: true };
    }

    throw error;
  }
};

/**
 * Serializes a value to a JSON prefix bounded by `maxChars` UTF-16 code units,
 * returning only {@link BoundedJsonResult.text}.
 *
 * Behaves like `serializeJsonBounded(value, maxChars).text`: the result is an
 * exact prefix of `JSON.stringify(value)` truncated to
 * `Math.max(0, Math.floor(maxChars))` UTF-16 code units, or `undefined` when
 * the top-level value is omitted by JSON serialization. `TypeError` is thrown
 * for values `JSON.stringify` rejects (`BigInt` values and circular
 * structures), and other conversion errors propagate unchanged. Traversal stops
 * once the budget is exceeded without reading remaining array elements or
 * object properties.
 */
export const stringifyJsonBounded = (value: unknown, maxChars: number): string | undefined =>
  serializeJsonBounded(value, maxChars).text;
