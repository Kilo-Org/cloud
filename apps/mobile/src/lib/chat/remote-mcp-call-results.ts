import { type RemoteMcpCallAnswered } from '@kilocode/harness-sdk/plugins/remote-mcp';

/**
 * The whole answer a call received, kept for the row that draws it.
 *
 * A transcript holds the text the model read; a view renders the server's own
 * content and structured result, which the harness hands over here because the
 * text does not carry them. What is kept is bounded twice — by how many answers
 * and by how many characters they hold — because this is the one place in the
 * app that holds a server's own payload after the call is over. A reopened
 * transcript draws its views from the text alone, so nothing waits on an answer
 * that has been evicted.
 */

const MAX_ANSWERS = 50;
const MAX_CHARS = 1_000_000;

const kept = new Map<
  string,
  { readonly answered: RemoteMcpCallAnswered; readonly chars: number }
>();
let keptChars = 0;

const OVERSIZED = new Error('oversized');
// oxlint-disable-next-line no-control-regex -- JSON strings escape control characters
const NEEDS_ESCAPE = /["\\\u0000-\u001F\uD800-\uDFFF]/;

function quoteLength(text: string, budget: number): number {
  if (budget < 2 || text.length + 2 > budget) {
    throw OVERSIZED;
  }
  if (!NEEDS_ESCAPE.test(text)) {
    return text.length + 2;
  }
  let length = 2;
  for (let index = 0; index < text.length; index += 1) {
    // oxlint-disable-next-line unicorn/prefer-code-point -- JSON escaping counts UTF-16 code units
    const code = text.charCodeAt(index);
    if (
      code === 34 ||
      code === 92 ||
      code === 8 ||
      code === 9 ||
      code === 10 ||
      code === 12 ||
      code === 13
    ) {
      length += 2;
    } else if (code < 32) {
      length += 6;
    } else if (code >= 55_296 && code <= 56_319) {
      // oxlint-disable-next-line unicorn/prefer-code-point -- pairing is a UTF-16 code-unit operation
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 56_320 && next <= 57_343) {
        length += 2;
        index += 1;
      } else {
        length += 6;
      }
    } else if (code >= 56_320 && code <= 57_343) {
      length += 6;
    } else {
      length += 1;
    }
    if (length > budget) {
      throw OVERSIZED;
    }
  }
  return length;
}

/**
 * JSON.stringify detects boxed primitives through their internal slots, not
 * Symbol.toStringTag. Each builtin valueOf checks only its own slot and throws
 * for every other object, so a spoofed tag cannot change how a value is sized.
 * Number and String wrappers are then converted with ToNumber/ToString, which
 * invokes their conversion methods just as JSON.stringify does; Boolean and
 * BigInt wrappers yield their internal slot directly.
 */
// oxlint-disable-next-line anti-slop/no-object-parameters, anti-slop/no-unknown-returns -- unboxing arbitrary decoded result values before sizing
function unboxed(value: object): unknown {
  let hasNumberSlot = true;
  try {
    Number.prototype.valueOf.call(value);
  } catch {
    hasNumberSlot = false;
  }
  if (hasNumberSlot) {
    return Number(value);
  }

  let hasStringSlot = true;
  try {
    String.prototype.valueOf.call(value);
  } catch {
    hasStringSlot = false;
  }
  if (hasStringSlot) {
    // oxlint-disable-next-line typescript/no-base-to-string -- mirrors JSON.stringify's ToString conversion
    return String(value);
  }

  try {
    return Boolean.prototype.valueOf.call(value);
  } catch {
    // not a Boolean wrapper
  }
  try {
    return BigInt.prototype.valueOf.call(value);
  } catch {
    // not a BigInt wrapper
  }
  return value;
}

/**
 * An answer that cannot be measured is still kept and counted as one character,
 * so it is bounded by the answer count rather than evicted as oversized.
 */
// oxlint-disable anti-slop/no-runtime-typeof -- sizing walks arbitrary decoded result values, so each node has no static shape to narrow against
function charsOf(answered: RemoteMcpCallAnswered): number {
  const stack = new Set<object>();

  function countValue(input: unknown, key: string, budget: number): number | undefined {
    let value = input;

    if (
      (typeof value === 'object' && value !== null) ||
      typeof value === 'function' ||
      typeof value === 'bigint'
    ) {
      const toJSON = (value as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === 'function') {
        value = toJSON.call(value, key);
      }
    }

    if (typeof value === 'object' && value !== null) {
      value = unboxed(value);
    }

    if (value === null) {
      if (budget < 4) {
        throw OVERSIZED;
      }
      return 4;
    }
    if (typeof value === 'string') {
      return quoteLength(value, budget);
    }
    if (typeof value === 'number') {
      const length = Number.isFinite(value) ? String(value).length : 4;
      if (length > budget) {
        throw OVERSIZED;
      }
      return length;
    }
    if (typeof value === 'boolean') {
      const length = value ? 4 : 5;
      if (length > budget) {
        throw OVERSIZED;
      }
      return length;
    }
    if (typeof value === 'bigint') {
      throw new TypeError('Do not know how to serialize a BigInt');
    }
    if (typeof value !== 'object') {
      return undefined;
    }

    const object = value;
    if (stack.has(object)) {
      throw new TypeError('Converting circular structure to JSON');
    }
    stack.add(object);
    try {
      if (Array.isArray(object)) {
        let used = 1;
        if (used > budget) {
          throw OVERSIZED;
        }
        const rawLength = (object as { readonly length: unknown }).length;
        const elementCount = Number(rawLength);
        const count =
          Number.isNaN(elementCount) || elementCount <= 0
            ? 0
            : Math.min(Math.trunc(elementCount), Number.MAX_SAFE_INTEGER);
        for (let index = 0; index < count; index += 1) {
          const separator = Math.min(index, 1);
          const itemLength = countValue(object[index], String(index), budget - used - separator);
          const length = itemLength ?? 4;
          used += separator + length;
          if (used > budget) {
            throw OVERSIZED;
          }
        }
        used += 1;
        if (used > budget) {
          throw OVERSIZED;
        }
        return used;
      }

      let used = 1;
      if (used > budget) {
        throw OVERSIZED;
      }
      let first = true;
      for (const property of Object.keys(object)) {
        const keyLength = quoteLength(property, Number.MAX_SAFE_INTEGER);
        const prefix = (first ? 0 : 1) + keyLength + 1;
        const valueLength = countValue(
          (object as Record<string, unknown>)[property],
          property,
          budget - used - prefix
        );
        if (valueLength !== undefined) {
          used += prefix + valueLength;
          if (used > budget) {
            throw OVERSIZED;
          }
          first = false;
        }
      }
      used += 1;
      if (used > budget) {
        throw OVERSIZED;
      }
      return used;
    } finally {
      stack.delete(object);
    }
  }

  try {
    return countValue(answered, '', MAX_CHARS) ?? 1;
  } catch (error) {
    return error === OVERSIZED ? Number.POSITIVE_INFINITY : 1;
  }
}
// oxlint-enable anti-slop/no-runtime-typeof

function forget(callId: string): void {
  const held = kept.get(callId);
  if (held !== undefined) {
    keptChars -= held.chars;
    kept.delete(callId);
  }
}

/**
 * Keeps one answer, evicting the oldest until the collected answers fit. An
 * answer that is over the cap on its own is not kept at all: the bound is what
 * keeps a server's payload out of the app's memory, and one payload larger than
 * all the others is exactly what it is for.
 */
export function rememberCallResult(answered: RemoteMcpCallAnswered): void {
  forget(answered.callId);
  const chars = charsOf(answered);
  if (chars > MAX_CHARS) {
    return;
  }
  kept.set(answered.callId, { answered, chars });
  keptChars += chars;
  for (const callId of kept.keys()) {
    const fits = kept.size <= MAX_ANSWERS && keptChars <= MAX_CHARS;
    if (fits) {
      return;
    }
    if (callId !== answered.callId) {
      forget(callId);
    }
  }
}

/** What a call answered, for the view that renders it; the text alone when it is gone. */
export function mcpCallResultOf(callId: string): RemoteMcpCallAnswered | undefined {
  return kept.get(callId)?.answered;
}

/** Drops every answer, as a sign-out or a changed server list does. */
export function forgetCallResults(): void {
  kept.clear();
  keptChars = 0;
}
