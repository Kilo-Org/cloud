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

type CallResultOrigin = {
  readonly serverId: string;
  readonly config: string;
};

type CallResultExpected = {
  readonly serverId: string;
  readonly serverToolName: string;
  readonly config: string;
};

type KeptAnswer = {
  readonly answered: RemoteMcpCallAnswered;
  readonly chars: number;
  readonly origin?: CallResultOrigin;
};

const kept = new Map<string, KeptAnswer>();
let keptChars = 0;

const OVERSIZED = new Error('oversized');
const UNMEASURABLE = new Error('unmeasurable');
// oxlint-disable-next-line eslint/no-control-regex -- matching raw control characters is the point of the fast path
const CONTROL_RE = /[\u0000-\u001F]/;
const SURROGATE_RE = /[\uD800-\uDFFF]/;
const QUOTE_CODE = 34;
const BACKSLASH_CODE = 92;
const SPACE_CODE = 32;
const HIGH_SURROGATE_START = 55296;
const SURROGATE_END = 57343;

type MeasureState = { count: number; ancestors: Set<object> };

/**
 * An answer that cannot be measured is still kept and counted as one character,
 * so it is bounded by the answer count rather than evicted as oversized.
 */
// oxlint-disable anti-slop/no-runtime-typeof -- JSON result values arrive with no static shape, and sizing them must match JSON.stringify for arbitrary runtime values
// oxlint-disable anti-slop/no-unknown-returns -- JSON result values arrive with no static shape, and sizing them must match JSON.stringify for arbitrary runtime values
// oxlint-disable anti-slop/no-chained-type-assertions -- boxed built-ins are identified across the JSON.stringify boundary
// oxlint-disable unicorn/no-instanceof-builtins -- boxed primitives must be recognized by built-in boxed type to match JSON.stringify
function addChars(state: MeasureState, count: number): void {
  if (count > MAX_CHARS - state.count) {
    throw OVERSIZED;
  }
  state.count += count;
}

function countString(state: MeasureState, value: string): void {
  if (value.length + 2 > MAX_CHARS - state.count) {
    throw OVERSIZED;
  }
  if (
    !CONTROL_RE.test(value) &&
    !SURROGATE_RE.test(value) &&
    !value.includes('"') &&
    !value.includes('\\')
  ) {
    addChars(state, value.length + 2);
    return;
  }
  addChars(state, 1);
  const length = value.length;
  for (let index = 0; index < length; index += 1) {
    const code = value.codePointAt(index) ?? 0;
    if (code > SURROGATE_END) {
      addChars(state, 2);
      index += 1;
    } else if (code === QUOTE_CODE || code === BACKSLASH_CODE) {
      addChars(state, 2);
    } else if (code < SPACE_CODE) {
      // \b, \t, \n, \f and \r have two-character escapes; other controls use \uXXXX.
      const short = code === 8 || code === 9 || code === 10 || code === 12 || code === 13;
      addChars(state, short ? 2 : 6);
    } else if (code >= HIGH_SURROGATE_START && code <= SURROGATE_END) {
      addChars(state, 6);
    } else {
      addChars(state, 1);
    }
  }
  addChars(state, 1);
}

function resolveValue(value: unknown, key: string): unknown {
  let resolved = value;
  if (
    (typeof resolved === 'object' && resolved !== null) ||
    typeof resolved === 'function' ||
    typeof resolved === 'bigint'
  ) {
    const hook = (resolved as { toJSON?: unknown }).toJSON;
    if (typeof hook === 'function') {
      resolved = (hook as (this: unknown, key: string) => unknown).call(resolved, key);
    }
  }
  if (typeof resolved === 'object' && resolved !== null) {
    if (resolved instanceof Number) {
      return Number.prototype.valueOf.call(resolved);
    }
    if (resolved instanceof String) {
      return String.prototype.valueOf.call(resolved);
    }
    if (resolved instanceof Boolean) {
      return Boolean.prototype.valueOf.call(resolved);
    }
    if (resolved instanceof (BigInt as unknown as typeof Function)) {
      return BigInt.prototype.valueOf.call(resolved);
    }
  }
  return resolved;
}

function isEmitted(value: unknown): boolean {
  return value !== undefined && typeof value !== 'function' && typeof value !== 'symbol';
}

function measureArray(state: MeasureState, array: unknown[]): void {
  const length = array.length;
  for (let index = 0; index < length; index += 1) {
    if (index > 0) {
      addChars(state, 1);
    }
    const resolved = resolveValue(array[index], String(index));
    if (isEmitted(resolved)) {
      measureValue(state, resolved);
    } else {
      addChars(state, 4);
    }
  }
}

function measureObject(state: MeasureState, object: Record<string, unknown>): void {
  let first = true;
  for (const key of Object.keys(object)) {
    const resolved = resolveValue(object[key], key);
    if (isEmitted(resolved)) {
      if (!first) {
        addChars(state, 1);
      }
      first = false;
      countString(state, key);
      addChars(state, 1);
      measureValue(state, resolved);
    }
  }
}

function measureValue(state: MeasureState, value: unknown): void {
  if (value === null) {
    addChars(state, 4);
    return;
  }
  switch (typeof value) {
    case 'string': {
      countString(state, value);
      return;
    }
    case 'number': {
      addChars(state, Number.isFinite(value) ? String(value).length : 4);
      return;
    }
    case 'boolean': {
      addChars(state, value ? 4 : 5);
      return;
    }
    case 'bigint': {
      throw UNMEASURABLE;
    }
    case 'function': {
      return;
    }
    case 'symbol': {
      return;
    }
    case 'undefined': {
      return;
    }
    case 'object': {
      break;
    }
    default: {
      return;
    }
  }
  const object = value as object;
  if (state.ancestors.has(object)) {
    throw UNMEASURABLE;
  }
  state.ancestors.add(object);
  try {
    addChars(state, 1);
    if (Array.isArray(object)) {
      measureArray(state, object as unknown[]);
    } else {
      measureObject(state, object as Record<string, unknown>);
    }
    addChars(state, 1);
  } finally {
    state.ancestors.delete(object);
  }
}

function charsOf(answered: RemoteMcpCallAnswered): number {
  try {
    const resolved = resolveValue(answered, '');
    if (!isEmitted(resolved)) {
      return 1;
    }
    const state: MeasureState = { count: 0, ancestors: new Set() };
    measureValue(state, resolved);
    return state.count;
  } catch (error) {
    return error === OVERSIZED ? Number.POSITIVE_INFINITY : 1;
  }
}
// oxlint-enable anti-slop/no-runtime-typeof
// oxlint-enable anti-slop/no-unknown-returns
// oxlint-enable anti-slop/no-chained-type-assertions
// oxlint-enable unicorn/no-instanceof-builtins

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
export function rememberCallResult(
  answered: RemoteMcpCallAnswered,
  origin?: CallResultOrigin
): void {
  forget(answered.callId);
  const chars = charsOf(answered);
  if (chars > MAX_CHARS) {
    return;
  }
  kept.set(
    answered.callId,
    origin === undefined ? { answered, chars } : { answered, chars, origin }
  );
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

/**
 * What a call answered, for the view that renders it; the text alone when it is
 * gone. When the caller names the server it draws for, an answer recorded for
 * another server, config or tool is not delivered.
 */
export function mcpCallResultOf(
  callId: string,
  expected?: CallResultExpected
): RemoteMcpCallAnswered | undefined {
  const held = kept.get(callId);
  if (held === undefined) {
    return undefined;
  }
  if (
    expected !== undefined &&
    (held.origin === undefined ||
      held.origin.serverId !== expected.serverId ||
      held.origin.config !== expected.config ||
      held.answered.tool !== expected.serverToolName)
  ) {
    return undefined;
  }
  return held.answered;
}

/** Drops one server's retained answers, as a config change or deletion does. */
export function forgetCallResultsFor(serverId: string): void {
  for (const [callId, held] of kept) {
    if (held.origin?.serverId === serverId) {
      forget(callId);
    }
  }
}

/** Drops every answer, as a sign-out or a changed server list does. */
export function forgetCallResults(): void {
  kept.clear();
  keptChars = 0;
}
