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

// oxlint-disable-next-line no-control-regex -- JSON escapes C0 controls and lone surrogates
const NEEDS_ESCAPING = /["\\\u0000-\u001F\uD800-\uDFFF]/;
const LONG_ESCAPE_THRESHOLD = 1024;
const QUOTE_CODE = 34;
const BACKSLASH_CODE = 92;
const BACKSPACE_CODE = 8;
const TAB_CODE = 9;
const LINE_FEED_CODE = 10;
const FORM_FEED_CODE = 12;
const CARRIAGE_RETURN_CODE = 13;
const SPACE_CODE = 32;
const SURROGATE_START = 55_296;
const SURROGATE_END = 57_343;
const BMP_END = 65_535;
const ESCAPE_PROBES = [
  '"',
  '\\',
  ...Array.from({ length: 32 }, (_, code) => String.fromCodePoint(code)),
];
const NEEDS_SURROGATE_ESCAPE = /[\uD800-\uDFFF]/;

function containsEscape(str: string): boolean {
  if (str.length < LONG_ESCAPE_THRESHOLD) {
    return NEEDS_ESCAPING.test(str);
  }
  if (NEEDS_SURROGATE_ESCAPE.test(str)) {
    return true;
  }
  for (const probe of ESCAPE_PROBES) {
    if (str.includes(probe)) {
      return true;
    }
  }
  return false;
}

type Counter = { chars: number };
type MeasureState = { readonly counter: Counter; readonly ancestors: Set<object> };

function addChars(counter: Counter, amount: number): void {
  const next = counter.chars + amount;
  if (next > MAX_CHARS) {
    throw OVERSIZED;
  }
  counter.chars = next;
}

function addQuoted(str: string, counter: Counter): void {
  const budget = MAX_CHARS - counter.chars;
  if (budget < 2) {
    throw OVERSIZED;
  }
  if (!containsEscape(str)) {
    const length = 2 + str.length;
    if (length > budget) {
      throw OVERSIZED;
    }
    counter.chars += length;
    return;
  }
  let length = 2;
  for (let index = 0; index < str.length; index += 1) {
    const code = str.codePointAt(index) ?? 0;
    let step = 1;
    if (
      code === QUOTE_CODE ||
      code === BACKSLASH_CODE ||
      code === BACKSPACE_CODE ||
      code === TAB_CODE ||
      code === LINE_FEED_CODE ||
      code === FORM_FEED_CODE ||
      code === CARRIAGE_RETURN_CODE
    ) {
      step = 2;
    } else if (code < SPACE_CODE) {
      step = 6;
    } else if (code >= SURROGATE_START && code <= SURROGATE_END) {
      step = 6;
    } else if (code > BMP_END) {
      step = 2;
      index += 1;
    }
    length += step;
    if (length > budget) {
      throw OVERSIZED;
    }
  }
  counter.chars += length;
}

type Unboxed = string | number | boolean | bigint | object;

// oxlint-disable-next-line anti-slop/no-object-parameters -- boxed primitives are objects whose internal slot is only reachable through an object receiver
function unbox(value: object): Unboxed {
  try {
    return Number.prototype.valueOf.call(value);
  } catch {
    // Not a Number wrapper.
  }
  try {
    return String.prototype.valueOf.call(value);
  } catch {
    // Not a String wrapper.
  }
  try {
    return Boolean.prototype.valueOf.call(value);
  } catch {
    // Not a Boolean wrapper.
  }
  try {
    return BigInt.prototype.valueOf.call(value);
  } catch {
    // Not a BigInt wrapper or a proxy without internal slots.
  }
  return value;
}

function measureArray(array: readonly unknown[], state: MeasureState): void {
  const { counter } = state;
  addChars(counter, 1);
  const { length } = array;
  for (let index = 0; index < length; index += 1) {
    if (index > 0) {
      addChars(counter, 1);
    }
    if (!measureProperty(array[index], String(index), state)) {
      addChars(counter, 4);
    }
  }
  addChars(counter, 1);
}

// oxlint-disable-next-line anti-slop/no-object-parameters -- JSON values traverse arbitrary objects, including boxed primitives
function measureObject(object: object, state: MeasureState): void {
  const { counter } = state;
  addChars(counter, 1);
  let first = true;
  for (const property of Object.keys(object)) {
    const propertyValue = (object as Record<string, unknown>)[property];
    if (measureProperty(propertyValue, property, state)) {
      if (!first) {
        addChars(counter, 1);
      }
      addQuoted(property, counter);
      addChars(counter, 1);
      first = false;
    }
  }
  addChars(counter, 1);
}

type JsonRuntimeValue = string | number | boolean | bigint | null | undefined | symbol | object;

// oxlint-disable anti-slop/no-runtime-typeof -- sizing depends on JSON runtime value kinds
// oxlint-disable anti-slop/no-object-parameters -- JSON values traverse arbitrary objects, including boxed primitives
function measureProperty(input: unknown, key: string, state: MeasureState): boolean {
  let value = input;
  if ((typeof value === 'object' && value !== null) || typeof value === 'bigint') {
    const toJSON = (value as { readonly toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      value = (toJSON as (this: unknown, key: string) => JsonRuntimeValue).call(value, key);
    }
  }
  if (typeof value === 'object' && value !== null) {
    value = unbox(value);
  }

  const type = typeof value;
  if (type === 'string') {
    addQuoted(value as string, state.counter);
    return true;
  }
  if (type === 'number') {
    const number = value as number;
    addChars(state.counter, Number.isFinite(number) ? String(number).length : 4);
    return true;
  }
  if (type === 'boolean') {
    addChars(state.counter, value ? 4 : 5);
    return true;
  }
  if (type === 'bigint') {
    throw new TypeError('Do not know how to serialize a BigInt');
  }
  if (value === null) {
    addChars(state.counter, 4);
    return true;
  }
  if (type !== 'object') {
    return false;
  }

  const object = value as object;
  if (state.ancestors.has(object)) {
    throw new TypeError('Converting circular structure to JSON');
  }
  state.ancestors.add(object);
  try {
    if (Array.isArray(object)) {
      measureArray(object as readonly unknown[], state);
    } else {
      measureObject(object, state);
    }
  } finally {
    state.ancestors.delete(object);
  }
  return true;
}
// oxlint-enable anti-slop/no-object-parameters
// oxlint-enable anti-slop/no-runtime-typeof

/**
 * An answer that cannot be measured is still kept and counted as one character,
 * so it is bounded by the answer count rather than evicted as oversized.
 */
function charsOf(answered: RemoteMcpCallAnswered): number {
  const counter: Counter = { chars: 0 };
  const state: MeasureState = { counter, ancestors: new Set() };
  try {
    return measureProperty(answered, '', state) ? counter.chars : 1;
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
