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
const UNMEASURABLE = new Error('unmeasurable');

type MeasureState = {
  count: number;
  readonly stack: WeakSet<object>;
  key: string | null;
  comma: boolean;
  arrayElement: boolean;
};

function add(state: MeasureState, chars: number): void {
  state.count += chars;
  if (state.count > MAX_CHARS) {
    throw OVERSIZED;
  }
}

// A string that needs no escaping contributes its length plus its quotes; the
// native checks are much faster than checking every code unit in JavaScript.
// oxlint-disable no-control-regex -- matching control characters is the point of the check
// oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex
const NEEDS_ESCAPE = /[\u0000-\u001F\uD800-\uDFFF]/;
// oxlint-enable unicorn/number-literal-case
// oxlint-enable no-control-regex
const SHORT_SCAN_LIMIT = 64;

// oxlint-disable unicorn/prefer-code-point -- UTF-16 code-unit indexing is required to match JSON.stringify escaping
// oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex
function needsEscape(value: string): boolean {
  if (value.length <= SHORT_SCAN_LIMIT) {
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code < 0x20 || code === 0x22 || code === 0x5c || (code >= 0xd800 && code <= 0xdfff)) {
        return true;
      }
    }
    return false;
  }
  return value.includes('"') || value.includes('\\') || NEEDS_ESCAPE.test(value);
}
// oxlint-enable unicorn/number-literal-case
// oxlint-enable unicorn/prefer-code-point

// Length of a quoted JSON string, including its two quote characters, without
// building the quoted string.
// oxlint-disable unicorn/prefer-code-point -- UTF-16 code-unit indexing is required to match JSON.stringify escaping
// oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex
function quotedLength(state: MeasureState, value: string): number {
  const limit = MAX_CHARS - state.count - 2;
  if (limit < 0 || value.length > limit) {
    throw OVERSIZED;
  }
  if (!needsEscape(value)) {
    return value.length + 2;
  }
  let length = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      length += 2;
    } else if (code < 0x20) {
      length +=
        code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 2;
        index += 1;
      } else {
        length += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      length += 6;
    } else {
      length += 1;
    }
    if (length > limit) {
      throw OVERSIZED;
    }
  }
  return length + 2;
}
// oxlint-enable unicorn/prefer-code-point
// oxlint-enable unicorn/number-literal-case

function measureArray(state: MeasureState, value: readonly unknown[]): void {
  if (state.stack.has(value)) {
    throw UNMEASURABLE;
  }
  state.stack.add(value);
  add(state, 1);
  const length = value.length;
  for (let index = 0; index < length; index += 1) {
    state.arrayElement = true;
    state.key = String(index);
    state.comma = index > 0;
    measureProperty(state, value[index]);
  }
  add(state, 1);
  state.stack.delete(value);
}

function measureObject(state: MeasureState, value: Record<string, unknown>): void {
  if (state.stack.has(value)) {
    throw UNMEASURABLE;
  }
  state.stack.add(value);
  add(state, 1);
  let written = false;
  for (const key of Object.keys(value)) {
    state.key = key;
    state.arrayElement = false;
    state.comma = written;
    if (measureProperty(state, value[key])) {
      written = true;
    }
  }
  add(state, 1);
  state.stack.delete(value);
}

type IntrinsicValueOf<Result> = (this: unknown) => Result;

function intrinsicValueOf<Result>(prototype: {
  readonly valueOf: (this: unknown) => Result;
}): IntrinsicValueOf<Result> {
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'valueOf');
  // SAFETY: The intrinsic prototypes define valueOf as a function; keeping its
  // reference through the descriptor avoids an unbound-method access.
  return descriptor?.value as IntrinsicValueOf<Result>;
}

const numberValueOf = intrinsicValueOf(Number.prototype);
const stringValueOf = intrinsicValueOf(String.prototype);
const booleanValueOf = intrinsicValueOf(Boolean.prototype);
const bigintValueOf = intrinsicValueOf(BigInt.prototype);

// Calls like JSON.stringify's internal-slot brand checks: the intrinsic
// valueOf methods only test the slot without invoking user code or
// Symbol.toStringTag.
function hasInternalSlot(value: unknown, readIntrinsic: IntrinsicValueOf<unknown>): boolean {
  try {
    readIntrinsic.call(value);
    return true;
  } catch {
    return false;
  }
}

// oxlint-disable anti-slop/no-runtime-typeof -- Values come from arbitrary decoded JSON, so their types have no static shape to narrow against
function measureProperty(state: MeasureState, raw: unknown): boolean {
  let value = raw;
  if (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function' || typeof value === 'bigint')
  ) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      value = toJSON.call(value, state.key ?? '');
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (hasInternalSlot(value, numberValueOf)) {
      // JSON.stringify converts boxed numbers with ToNumber, which observes
      // Symbol.toPrimitive/valueOf/toString.
      value = Number(value);
    } else if (hasInternalSlot(value, stringValueOf)) {
      // JSON.stringify converts boxed strings with ToString, observing the
      // object's primitive conversion.
      // oxlint-disable-next-line typescript/no-base-to-string -- ToString is the conversion JSON.stringify performs for a boxed string
      value = String(value);
    } else if (hasInternalSlot(value, booleanValueOf)) {
      value = booleanValueOf.call(value);
    } else if (hasInternalSlot(value, bigintValueOf)) {
      throw UNMEASURABLE;
    }
  }
  const kind = typeof value;
  if (value !== null && (kind === 'undefined' || kind === 'function' || kind === 'symbol')) {
    if (!state.arrayElement) {
      return false;
    }
    if (state.comma) {
      add(state, 1);
    }
    add(state, 4);
    return true;
  }
  if (state.arrayElement) {
    if (state.comma) {
      add(state, 1);
    }
  } else if (state.key !== null) {
    if (state.comma) {
      add(state, 1);
    }
    add(state, quotedLength(state, state.key));
    add(state, 1);
  }
  if (value === null) {
    add(state, 4);
  } else if (typeof value === 'string') {
    add(state, quotedLength(state, value));
  } else if (typeof value === 'number') {
    add(state, Number.isFinite(value) ? String(value).length : 4);
  } else if (typeof value === 'boolean') {
    add(state, value ? 4 : 5);
  } else if (typeof value === 'bigint') {
    throw UNMEASURABLE;
  } else if (Array.isArray(value)) {
    measureArray(state, value);
  } else if (typeof value === 'object') {
    measureObject(state, value as Record<string, unknown>);
  } else {
    throw UNMEASURABLE;
  }
  return true;
}
// oxlint-enable anti-slop/no-runtime-typeof

/**
 * An answer that cannot be measured is still kept and counted as one character,
 * so it is bounded by the answer count rather than evicted as oversized.
 */
function charsOf(answered: RemoteMcpCallAnswered): number {
  const state: MeasureState = {
    count: 0,
    stack: new WeakSet<object>(),
    key: null,
    comma: false,
    arrayElement: false,
  };
  try {
    const emitted = measureProperty(state, answered);
    return emitted ? state.count : 1;
  } catch (error) {
    return error === OVERSIZED ? Number.POSITIVE_INFINITY : 1;
  }
}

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
