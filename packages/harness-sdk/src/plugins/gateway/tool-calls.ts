import { ModelError, type ModelEvent } from '../../core/model.js';
import type { WirePart } from './wire/wire.js';

interface OpenCall {
  readonly id: string;
  name: string;
  text: string;
}

/** The tool-call state one stream collects on the way past. */
interface CallState {
  /** The call open without a key, if any: the common path, held directly. */
  open: OpenCall | undefined;
  /** Calls open with a key, allocated only when one arrives. */
  indexed: Map<string, OpenCall> | undefined;
  called: boolean;
  /** Characters buffered across all open tool calls. */
  buffered: number;
}

/** Generous bounds on what one stream may keep buffered for open tool calls. */
const limits = {
  name: 64 * 1024,
  args: 4 * 1024 * 1024,
  open: 8 * 1024 * 1024,
  indexed: 64,
} as const;

type CallPart = Extract<WirePart, { readonly kind: 'callStart' | 'callArguments' | 'callEnd' }>;
type CallStart = Extract<CallPart, { readonly kind: 'callStart' }>;
type CallArguments = Extract<CallPart, { readonly kind: 'callArguments' }>;
type CallEnd = Extract<CallPart, { readonly kind: 'callEnd' }>;

const callChars = (held: OpenCall): number => held.id.length + held.name.length + held.text.length;

const checkCallSize = (next: number, name: number, text: number): number => {
  if (name > limits.name) {
    throw new ModelError({
      reason: 'stream',
      cause: `tool call name exceeded ${limits.name} characters`,
    });
  }
  if (text > limits.args) {
    throw new ModelError({
      reason: 'stream',
      cause: `tool call arguments exceeded ${limits.args} characters`,
    });
  }
  if (next > limits.open) {
    throw new ModelError({
      reason: 'stream',
      cause: `open tool calls exceeded ${limits.open} characters`,
    });
  }
  return next;
};

const toolCallEvent = (held: OpenCall): ModelEvent => ({
  kind: 'toolCall',
  call: { id: held.id, name: held.name, arguments: held.text },
});

const closedEvent = (held: OpenCall | undefined): ModelEvent | undefined =>
  held === undefined ? undefined : toolCallEvent(held);

const startCall = (state: CallState, part: CallStart, held: OpenCall | undefined): OpenCall => {
  const text = part.text ?? '';
  const previous = held === undefined ? 0 : callChars(held);
  const next = state.buffered - previous + part.id.length + part.name.length + text.length;
  state.buffered = checkCallSize(next, part.name.length, text.length);
  state.called = true;
  return { id: part.id, name: part.name, text };
};

const appendCall = (state: CallState, held: OpenCall, part: CallArguments): void => {
  const name = part.name ?? '';
  const next = state.buffered + name.length + part.text.length;
  state.buffered = checkCallSize(
    next,
    held.name.length + name.length,
    held.text.length + part.text.length
  );
  held.name += name;
  held.text += part.text;
};

const endCall = (
  state: CallState,
  part: CallEnd,
  held: OpenCall | undefined
): OpenCall | undefined => {
  if (held === undefined) {
    return undefined;
  }
  if (held.text.length === 0 && part.emptyArguments !== undefined) {
    const text = part.emptyArguments;
    state.buffered = checkCallSize(state.buffered + text.length, held.name.length, text.length);
    held.text = text;
  }
  state.buffered -= callChars(held);
  return held;
};

const appendHeld = (
  state: CallState,
  held: OpenCall | undefined,
  part: CallArguments
): ModelEvent | undefined => {
  if (held !== undefined) {
    appendCall(state, held, part);
  }
  return undefined;
};

const endSequential = (state: CallState, part: CallEnd): ModelEvent | undefined => {
  const held = endCall(state, part, state.open);
  state.open = undefined;
  return closedEvent(held);
};

const collectSequential = (state: CallState, part: CallPart): ModelEvent | undefined => {
  switch (part.kind) {
    case 'callStart': {
      const held = state.open;
      state.open = startCall(state, part, held);
      return closedEvent(held);
    }
    case 'callArguments': {
      return appendHeld(state, state.open, part);
    }
    case 'callEnd': {
      return endSequential(state, part);
    }
  }
};

const openIndexed = (state: CallState, key: string): Map<string, OpenCall> => {
  const indexed = state.indexed ?? new Map<string, OpenCall>();
  state.indexed = indexed;
  if (indexed.get(key) === undefined && indexed.size >= limits.indexed) {
    throw new ModelError({
      reason: 'stream',
      cause: `open indexed tool calls exceeded ${limits.indexed}`,
    });
  }
  return indexed;
};

const endIndexed = (state: CallState, part: CallEnd, key: string): ModelEvent | undefined => {
  const { indexed } = state;
  const held = endCall(state, part, indexed?.get(key));
  indexed?.delete(key);
  return closedEvent(held);
};

const collectIndexed = (state: CallState, part: CallPart, key: string): ModelEvent | undefined => {
  switch (part.kind) {
    case 'callStart': {
      const indexed = openIndexed(state, key);
      const held = indexed.get(key);
      indexed.set(key, startCall(state, part, held));
      return closedEvent(held);
    }
    case 'callArguments': {
      return appendHeld(state, state.indexed?.get(key), part);
    }
    case 'callEnd': {
      return endIndexed(state, part, key);
    }
  }
};

/** Collects each tool call's pieces into one event; everything else passes through. */
const collectEvent = (state: CallState, part: WirePart): ModelEvent | undefined => {
  switch (part.kind) {
    case 'callStart':
    case 'callArguments':
    case 'callEnd': {
      return part.key === undefined
        ? collectSequential(state, part)
        : collectIndexed(state, part, part.key);
    }
    case 'delta':
    case 'reasoning':
    case 'redacted': {
      return part;
    }
  }
};

/** Closes every call still open at the end of a stream. */
const closeCalls = (state: CallState, ended: ModelEvent[]): void => {
  const { open } = state;
  state.open = undefined;
  if (open !== undefined) {
    ended.push(toolCallEvent(open));
    state.buffered -= callChars(open);
  }
  for (const held of state.indexed?.values() ?? []) {
    ended.push(toolCallEvent(held));
    state.buffered -= callChars(held);
  }
  state.indexed?.clear();
};

export type { CallState };
export { closeCalls, collectEvent, limits };
